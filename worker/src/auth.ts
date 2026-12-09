import type { Env } from './env';

export const SESSION_COOKIE_NAME = 'clip_session';
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days

const encoder = new TextEncoder();

export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(input: string): Uint8Array | null {
  try {
    const padded = input + '==='.slice(0, (4 - (input.length % 4)) % 4);
    const binary = atob(padded.replace(/-/g, '+').replace(/_/g, '/'));
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

async function sha256Bytes(value: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return new Uint8Array(digest);
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export function getConfiguredPassword(env: Env): string {
  return String(env.AUTH_PASSWORD ?? '').trim();
}

export function isAuthRequired(env: Env): boolean {
  return getConfiguredPassword(env).length > 0;
}

export async function verifyPassword(env: Env, candidate: string): Promise<boolean> {
  const configured = getConfiguredPassword(env);
  if (!configured) return true;
  if (!candidate) return false;
  const [a, b] = await Promise.all([sha256Bytes(configured), sha256Bytes(candidate)]);
  return timingSafeEqual(a, b);
}

async function importSigningKey(secret: string, purpose: string): Promise<CryptoKey> {
  const raw = await sha256Bytes(`clip-worker:${purpose}:${secret}`);
  return crypto.subtle.importKey(
    'raw',
    raw,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

export async function signPayload(secret: string, purpose: string, payload: string): Promise<string> {
  const key = await importSigningKey(secret, purpose);
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(payload));
  return toBase64Url(new Uint8Array(sig));
}

export async function verifySignedPayload(
  secret: string,
  purpose: string,
  payload: string,
  sigB64: string,
): Promise<boolean> {
  const expected = await signPayload(secret, purpose, payload);
  const a = encoder.encode(expected);
  const b = encoder.encode(sigB64);
  return timingSafeEqual(a, b);
}

export async function issueSessionToken(env: Env, nowMs = Date.now()): Promise<string> {
  const password = getConfiguredPassword(env);
  const exp = Math.floor(nowMs / 1000) + SESSION_TTL_SECONDS;
  const body = `v1.${exp}`;
  const sig = await signPayload(password, 'session', body);
  return `${body}.${sig}`;
}

export async function verifySessionToken(
  env: Env,
  token: string,
  nowMs = Date.now(),
): Promise<boolean> {
  const password = getConfiguredPassword(env);
  if (!password) return true;
  if (!token) return false;

  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return false;
  const exp = Number(parts[1]);
  if (!Number.isInteger(exp) || exp <= Math.floor(nowMs / 1000)) return false;

  const body = `${parts[0]}.${parts[1]}`;
  return verifySignedPayload(password, 'session', body, parts[2]);
}

export function getCookie(request: Request, name: string): string {
  const raw = request.headers.get('Cookie');
  if (!raw) return '';
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return '';
}

export function getBearerToken(request: Request): string {
  const header = request.headers.get('Authorization');
  if (!header) return '';
  const trimmed = header.trim();
  if (trimmed.toLowerCase().startsWith('bearer ')) {
    return trimmed.slice(7).trim();
  }
  return trimmed;
}

export async function isRequestAuthenticated(request: Request, env: Env): Promise<boolean> {
  if (!isAuthRequired(env)) return true;

  // 1. Check HttpOnly session cookie (browser & WebSocket)
  const cookieToken = getCookie(request, SESSION_COOKIE_NAME);
  if (cookieToken && (await verifySessionToken(env, cookieToken))) {
    return true;
  }

  // 2. Check Authorization: Bearer <password | session_token> (Shortcuts / CLI)
  const bearer = getBearerToken(request);
  if (bearer) {
    if (await verifySessionToken(env, bearer)) return true;
    if (await verifyPassword(env, bearer)) return true;
  }

  return false;
}

export function buildSessionCookie(token: string, requestUrl: string, maxAge = SESSION_TTL_SECONDS): string {
  const isHttps = new URL(requestUrl).protocol === 'https:';
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ];
  if (isHttps) parts.push('Secure');
  return parts.join('; ');
}

export function normalizeRoom(raw: string | null | undefined): string {
  const trimmed = String(raw ?? '').trim().replace(/^\/+|\/+$/g, '');
  if (!trimmed) return 'default';
  // Keep URL-safe room names up to 64 chars
  const cleaned = trimmed.slice(0, 64).replace(/[^a-zA-Z0-9._-]/g, '-');
  return cleaned || 'default';
}

export function sanitizeDeviceName(raw: string | null | undefined, userAgent: string | null): string {
  const cleaned = String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 40);
  if (cleaned) return cleaned;

  const ua = userAgent || '';
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/Android/i.test(ua)) return 'Android';
  if (/Macintosh|Mac OS X/i.test(ua)) return 'Mac';
  if (/Windows/i.test(ua)) return 'Windows';
  if (/Linux/i.test(ua)) return 'Linux';
  if (/curl/i.test(ua)) return 'curl';
  if (/BackgroundShortcutRunner|Shortcuts/i.test(ua)) return 'Shortcuts';
  return 'Web';
}
