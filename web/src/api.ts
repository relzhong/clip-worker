import type {
  BootstrapResponse,
  ChangesResponse,
  ClipItem,
  ItemsPageResponse,
  MultipartInitResponse,
  MultipartPartResult,
} from '../../shared/types';

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}

async function reqJson<T>(url: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(url, { credentials: 'same-origin', ...init });
  const data = (await resp.json().catch(() => ({}))) as { error?: string };
  if (!resp.ok) {
    throw new ApiError(data.error || `Request failed (${resp.status})`, resp.status);
  }
  return data as T;
}

export function fetchBootstrap(room: string): Promise<BootstrapResponse> {
  return reqJson(`/api/bootstrap?room=${encodeURIComponent(room)}`);
}

export function fetchItemsPage(room: string, before: number, limit = 20): Promise<ItemsPageResponse> {
  return reqJson(`/api/items?room=${encodeURIComponent(room)}&before=${before}&limit=${limit}`);
}

export function fetchChanges(room: string, since: number): Promise<ChangesResponse> {
  return reqJson(`/api/changes?room=${encodeURIComponent(room)}&since=${since}`);
}

export function apiLogin(password: string): Promise<{ ok: boolean }> {
  return reqJson('/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
}

export function apiLogout(): Promise<{ ok: boolean }> {
  return reqJson('/api/logout', { method: 'POST' });
}

export function apiCreateText(
  room: string,
  content: string,
  deviceName: string,
): Promise<{ item: ClipItem }> {
  return reqJson(`/api/items?room=${encodeURIComponent(room)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, deviceName }),
  });
}

export function apiUpdateText(room: string, id: number, content: string): Promise<{ item: ClipItem }> {
  return reqJson(`/api/items/${id}?room=${encodeURIComponent(room)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content }),
  });
}

export function apiDeleteItem(room: string, id: number): Promise<{ ok: boolean; revision: number }> {
  return reqJson(`/api/items/${id}?room=${encodeURIComponent(room)}`, { method: 'DELETE' });
}

export function apiClearRoom(room: string): Promise<{ ok: boolean; revision: number }> {
  return reqJson(`/api/items?room=${encodeURIComponent(room)}`, { method: 'DELETE' });
}

export function fileUrl(room: string, id: number, download = false): string {
  return `/api/files/${id}?room=${encodeURIComponent(room)}${download ? '&download=1' : ''}`;
}

export function thumbUrl(room: string, id: number): string {
  return `/api/files/${id}/thumb?room=${encodeURIComponent(room)}`;
}

async function generateThumbnail(file: File): Promise<Blob | null> {
  if (!file.type.startsWith('image/') || file.type === 'image/svg+xml' || file.size < 24 * 1024) {
    return null;
  }
  try {
    const bmp = await createImageBitmap(file);
    const maxDim = 480;
    const scale = Math.min(1, maxDim / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      bmp.close();
      return null;
    }
    ctx.drawImage(bmp, 0, 0, w, h);
    bmp.close();

    return await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(
        (blob) => {
          if (blob && blob.size < file.size && blob.size <= 240 * 1024) {
            resolve(blob);
          } else {
            resolve(null);
          }
        },
        'image/webp',
        0.78,
      );
    });
  } catch {
    return null;
  }
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Failed to encode thumbnail'));
    reader.readAsDataURL(blob);
  });
}

function xhrUpload(
  method: string,
  url: string,
  body: FormData | Blob,
  onProgress: (loaded: number, total: number) => void,
  signal: AbortSignal,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, url);
    xhr.withCredentials = true;

    const onAbort = () => xhr.abort();
    signal.addEventListener('abort', onAbort, { once: true });

    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded, e.total);
    };

    xhr.onload = () => {
      signal.removeEventListener('abort', onAbort);
      let data: { error?: string } = {};
      try {
        data = JSON.parse(xhr.responseText || '{}') as { error?: string };
      } catch {
        // ignore
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data);
      } else {
        reject(new ApiError(data.error || `Upload failed (${xhr.status})`, xhr.status));
      }
    };

    xhr.onerror = () => {
      signal.removeEventListener('abort', onAbort);
      reject(new ApiError('Network error during upload', 0));
    };

    xhr.onabort = () => {
      signal.removeEventListener('abort', onAbort);
      reject(new ApiError('Upload cancelled', 0));
    };

    xhr.send(body);
  });
}

export async function uploadFileSmart(params: {
  room: string;
  file: File;
  deviceName: string;
  chunkSize: number;
  onProgress: (pct: number) => void;
  signal: AbortSignal;
}): Promise<ClipItem> {
  const { room, file, deviceName, chunkSize, onProgress, signal } = params;
  const thumb = await generateThumbnail(file);

  // Small files -> single request with progress
  if (file.size <= chunkSize) {
    const form = new FormData();
    form.append('file', file, file.name || 'file.bin');
    form.append('deviceName', deviceName);
    if (thumb) {
      form.append('thumb', thumb, 'thumb.webp');
    }
    const res = (await xhrUpload(
      'POST',
      `/api/upload?room=${encodeURIComponent(room)}`,
      form,
      (loaded, total) => onProgress(Math.min(99, Math.round((loaded / total) * 100))),
      signal,
    )) as { item: ClipItem };
    onProgress(100);
    return res.item;
  }

  // Larger files -> resumable chunked R2 multipart upload with per-part retries
  const init = await reqJson<MultipartInitResponse>(
    `/api/upload/multipart/init?room=${encodeURIComponent(room)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileName: file.name || 'file.bin',
        mimeType: file.type || 'application/octet-stream',
        fileSize: file.size,
        deviceName,
      }),
      signal,
    },
  );

  const parts: MultipartPartResult[] = [];
  let completedBytes = 0;

  try {
    for (let partNumber = 1; partNumber <= init.totalParts; partNumber++) {
      if (signal.aborted) throw new ApiError('Upload cancelled', 0);
      const start = (partNumber - 1) * init.partSize;
      const end = Math.min(file.size, start + init.partSize);
      const slice = file.slice(start, end);

      let partRes: MultipartPartResult | null = null;
      let lastErr: unknown;

      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          partRes = (await xhrUpload(
            'PUT',
            `/api/upload/multipart/part?uploadToken=${encodeURIComponent(init.uploadToken)}&partNumber=${partNumber}`,
            slice,
            (loaded) => {
              const pct = Math.min(99, Math.round(((completedBytes + loaded) / file.size) * 100));
              onProgress(pct);
            },
            signal,
          )) as MultipartPartResult;
          break;
        } catch (err) {
          lastErr = err;
          if (signal.aborted || (err instanceof ApiError && err.status >= 400 && err.status < 500)) {
            throw err;
          }
          await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
        }
      }

      if (!partRes) throw lastErr;
      parts.push(partRes);
      completedBytes += slice.size;
      onProgress(Math.min(99, Math.round((completedBytes / file.size) * 100)));
    }

    const thumbBase64 = thumb ? await blobToDataUrl(thumb) : undefined;
    const completed = await reqJson<{ item: ClipItem }>('/api/upload/multipart/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uploadToken: init.uploadToken, parts, thumbBase64 }),
      signal,
    });
    onProgress(100);
    return completed.item;
  } catch (err) {
    // Clean up aborted multipart upload on R2
    fetch(`/api/upload/multipart?uploadToken=${encodeURIComponent(init.uploadToken)}`, {
      method: 'DELETE',
      credentials: 'same-origin',
    }).catch(() => {});
    throw err;
  }
}
