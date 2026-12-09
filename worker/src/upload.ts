import type { ClipItem, MultipartInitResponse, MultipartPartResult } from '../../shared/types';
import {
  fromBase64Url,
  getConfiguredPassword,
  signPayload,
  toBase64Url,
  verifySignedPayload,
} from './auth';
import { createFileItem, getTotalActiveFileBytes } from './db';
import { getAppConfig, getTotalFileLimit, R2_MULTIPART_CHUNK_SIZE, type Env } from './env';
import { notifyRoomChanged } from './room-hub';

const MAX_THUMB_BYTES = 256 * 1024; // 256 KiB cap for client-generated thumbnails
const MULTIPART_TOKEN_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours

interface UploadTokenPayload {
  room: string;
  fileKey: string;
  uploadId: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  deviceName: string;
  exp: number;
}

const SAFE_INLINE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'application/pdf',
]);

export function sanitizeFileName(raw: string | null | undefined): string {
  const base = String(raw ?? '')
    .replace(/[/\\]/g, '_')
    .replace(/[\r\n\0]/g, '')
    .trim()
    .slice(0, 180);
  return base || 'file.bin';
}

export function inferKind(mimeType: string, fileName: string): 'image' | 'file' {
  const mime = mimeType.toLowerCase();
  // Treat SVG as a downloadable file rather than inline image to avoid active script content.
  if (mime.startsWith('image/') && mime !== 'image/svg+xml') {
    return 'image';
  }
  if (/\.(png|jpe?g|webp|gif|avif|bmp|heic)$/i.test(fileName)) {
    return 'image';
  }
  return 'file';
}

export function buildContentDisposition(fileName: string, mimeType: string, forceDownload: boolean): string {
  const safe = sanitizeFileName(fileName);
  const encoded = encodeURIComponent(safe);
  const asciiFallback = safe.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, "'");
  const mode = !forceDownload && SAFE_INLINE_MIMES.has(mimeType.toLowerCase()) ? 'inline' : 'attachment';
  return `${mode}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

function getUploadSigningSecret(env: Env): string {
  return getConfiguredPassword(env) || 'clip-worker-open-upload-secret';
}

async function signUploadToken(env: Env, payload: UploadTokenPayload): Promise<string> {
  const json = JSON.stringify(payload);
  const b64 = toBase64Url(new TextEncoder().encode(json));
  const sig = await signPayload(getUploadSigningSecret(env), 'multipart', b64);
  return `${b64}.${sig}`;
}

async function verifyUploadToken(env: Env, token: string): Promise<UploadTokenPayload | null> {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [b64, sig] = parts;
  const ok = await verifySignedPayload(getUploadSigningSecret(env), 'multipart', b64, sig);
  if (!ok) return null;

  const bytes = fromBase64Url(b64);
  if (!bytes) return null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(bytes)) as UploadTokenPayload;
    if (!payload || typeof payload.exp !== 'number' || payload.exp <= Date.now()) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

function decodeBase64Thumb(input: string): { bytes: Uint8Array; mimeType: string } | null {
  let mimeType = 'image/webp';
  let rawB64 = input.trim();
  const dataUrlMatch = /^data:(image\/(?:webp|jpeg|png));base64,(.+)$/i.exec(rawB64);
  if (dataUrlMatch) {
    mimeType = dataUrlMatch[1].toLowerCase();
    rawB64 = dataUrlMatch[2];
  }
  try {
    const binary = atob(rawB64);
    if (binary.length === 0 || binary.length > MAX_THUMB_BYTES) return null;
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return { bytes, mimeType };
  } catch {
    return null;
  }
}

export async function deleteR2KeysBestEffort(bucket: R2Bucket, keys: string[]): Promise<void> {
  const unique = [...new Set(keys.filter(Boolean))];
  if (unique.length === 0) return;
  for (let i = 0; i < unique.length; i += 1000) {
    try {
      await bucket.delete(unique.slice(i, i + 1000));
    } catch {
      // ignore best-effort cleanup errors
    }
  }
}

async function checkQuota(env: Env, fileSize: number): Promise<string | null> {
  const config = getAppConfig(env);
  if (fileSize <= 0) return 'File is empty';
  if (fileSize > config.maxFileSize) {
    return `File exceeds limit (${Math.round(config.maxFileSize / (1024 * 1024))} MiB)`;
  }

  const totalLimit = getTotalFileLimit(env);
  const currentTotal = await getTotalActiveFileBytes(env.DB);
  if (currentTotal + fileSize > totalLimit) {
    return 'Storage quota reached. Delete old files or wait for expiration.';
  }
  return null;
}

export async function handleDirectUpload(
  env: Env,
  params: {
    room: string;
    file: File;
    thumb?: File | null;
    deviceName: string;
  },
): Promise<{ item?: ClipItem; error?: string; status?: number }> {
  const quotaErr = await checkQuota(env, params.file.size);
  if (quotaErr) {
    return { error: quotaErr, status: 413 };
  }

  const fileName = sanitizeFileName(params.file.name);
  const mimeType = params.file.type || 'application/octet-stream';
  const kind = inferKind(mimeType, fileName);
  const fileKey = `files/${params.room}/${crypto.randomUUID()}`;
  let thumbKey: string | null = null;

  await env.BUCKET.put(fileKey, params.file.stream(), {
    httpMetadata: { contentType: mimeType },
  });

  if (params.thumb && params.thumb.size > 0 && params.thumb.size <= MAX_THUMB_BYTES) {
    thumbKey = `thumbs/${params.room}/${crypto.randomUUID()}`;
    await env.BUCKET.put(thumbKey, await params.thumb.arrayBuffer(), {
      httpMetadata: { contentType: params.thumb.type || 'image/webp' },
    });
  }

  const now = Date.now();
  const config = getAppConfig(env);
  const expiresAt = now + config.fileExpireSeconds * 1000;

  try {
    const item = await createFileItem(env.DB, {
      room: params.room,
      kind,
      fileKey,
      thumbKey,
      fileName,
      mimeType,
      fileSize: params.file.size,
      deviceName: params.deviceName,
      expiresAt,
      now,
    });
    await notifyRoomChanged(env, params.room, item.revision);
    return { item };
  } catch (err) {
    await deleteR2KeysBestEffort(env.BUCKET, [fileKey, ...(thumbKey ? [thumbKey] : [])]);
    throw err;
  }
}

export async function handleMultipartInit(
  env: Env,
  params: {
    room: string;
    fileName: string;
    mimeType: string;
    fileSize: number;
    deviceName: string;
  },
): Promise<{ data?: MultipartInitResponse; error?: string; status?: number }> {
  const quotaErr = await checkQuota(env, params.fileSize);
  if (quotaErr) {
    return { error: quotaErr, status: 413 };
  }

  const fileName = sanitizeFileName(params.fileName);
  const mimeType = params.mimeType || 'application/octet-stream';
  const fileKey = `files/${params.room}/${crypto.randomUUID()}`;
  const multipart = await env.BUCKET.createMultipartUpload(fileKey, {
    httpMetadata: { contentType: mimeType },
  });

  const payload: UploadTokenPayload = {
    room: params.room,
    fileKey,
    uploadId: multipart.uploadId,
    fileName,
    mimeType,
    fileSize: params.fileSize,
    deviceName: params.deviceName,
    exp: Date.now() + MULTIPART_TOKEN_TTL_MS,
  };

  const uploadToken = await signUploadToken(env, payload);
  const totalParts = Math.ceil(params.fileSize / R2_MULTIPART_CHUNK_SIZE);

  return {
    data: {
      uploadToken,
      partSize: R2_MULTIPART_CHUNK_SIZE,
      totalParts,
    },
  };
}

export async function handleMultipartPart(
  env: Env,
  params: {
    uploadToken: string;
    partNumber: number;
    body: ReadableStream | ArrayBuffer;
  },
): Promise<{ part?: MultipartPartResult; error?: string; status?: number }> {
  const payload = await verifyUploadToken(env, params.uploadToken);
  if (!payload) {
    return { error: 'Invalid or expired upload token', status: 400 };
  }
  if (!Number.isInteger(params.partNumber) || params.partNumber < 1 || params.partNumber > 1000) {
    return { error: 'Invalid part number', status: 400 };
  }

  const multipart = env.BUCKET.resumeMultipartUpload(payload.fileKey, payload.uploadId);
  const uploaded = await multipart.uploadPart(params.partNumber, params.body);
  return {
    part: {
      partNumber: uploaded.partNumber,
      etag: uploaded.etag,
    },
  };
}

export async function handleMultipartComplete(
  env: Env,
  params: {
    uploadToken: string;
    parts: MultipartPartResult[];
    thumbBase64?: string;
  },
): Promise<{ item?: ClipItem; error?: string; status?: number }> {
  const payload = await verifyUploadToken(env, params.uploadToken);
  if (!payload) {
    return { error: 'Invalid or expired upload token', status: 400 };
  }

  const quotaErr = await checkQuota(env, payload.fileSize);
  if (quotaErr) {
    try {
      await env.BUCKET.resumeMultipartUpload(payload.fileKey, payload.uploadId).abort();
    } catch {
      // ignore
    }
    return { error: quotaErr, status: 413 };
  }

  const sortedParts = [...params.parts]
    .filter((p) => Number.isInteger(p.partNumber) && typeof p.etag === 'string' && p.etag.length > 0)
    .sort((a, b) => a.partNumber - b.partNumber);

  if (sortedParts.length === 0) {
    return { error: 'Missing uploaded parts', status: 400 };
  }

  const multipart = env.BUCKET.resumeMultipartUpload(payload.fileKey, payload.uploadId);
  const completedObj = await multipart.complete(sortedParts);

  let thumbKey: string | null = null;
  if (params.thumbBase64) {
    const decoded = decodeBase64Thumb(params.thumbBase64);
    if (decoded) {
      thumbKey = `thumbs/${payload.room}/${crypto.randomUUID()}`;
      await env.BUCKET.put(thumbKey, decoded.bytes, {
        httpMetadata: { contentType: decoded.mimeType },
      });
    }
  }

  const now = Date.now();
  const config = getAppConfig(env);
  const expiresAt = now + config.fileExpireSeconds * 1000;
  const kind = inferKind(payload.mimeType, payload.fileName);

  try {
    const item = await createFileItem(env.DB, {
      room: payload.room,
      kind,
      fileKey: payload.fileKey,
      thumbKey,
      fileName: payload.fileName,
      mimeType: payload.mimeType,
      fileSize: completedObj.size || payload.fileSize,
      deviceName: payload.deviceName,
      expiresAt,
      now,
    });
    await notifyRoomChanged(env, payload.room, item.revision);
    return { item };
  } catch (err) {
    await deleteR2KeysBestEffort(env.BUCKET, [payload.fileKey, ...(thumbKey ? [thumbKey] : [])]);
    throw err;
  }
}

export async function handleMultipartAbort(env: Env, uploadToken: string): Promise<boolean> {
  const payload = await verifyUploadToken(env, uploadToken);
  if (!payload) return false;
  try {
    await env.BUCKET.resumeMultipartUpload(payload.fileKey, payload.uploadId).abort();
  } catch {
    // ignore already aborted/completed uploads
  }
  return true;
}
