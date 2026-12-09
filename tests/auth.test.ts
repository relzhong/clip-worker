import { describe, expect, it } from 'vitest';
import {
  buildSessionCookie,
  isRequestAuthenticated,
  issueSessionToken,
  normalizeRoom,
  sanitizeDeviceName,
  verifyPassword,
  verifySessionToken,
} from '../worker/src/auth';
import type { Env } from '../worker/src/env';
import { buildContentDisposition, inferKind, sanitizeFileName } from '../worker/src/upload';

function makeEnv(password = ''): Env {
  return {
    AUTH_PASSWORD: password,
  } as unknown as Env;
}

describe('auth', () => {
  it('allows all requests when AUTH_PASSWORD is empty', async () => {
    const env = makeEnv('');
    const req = new Request('https://clip.example.com/api/items');
    expect(await isRequestAuthenticated(req, env)).toBe(true);
  });

  it('validates global password and rejects wrong password', async () => {
    const env = makeEnv('s3cr3t-pass');
    expect(await verifyPassword(env, 's3cr3t-pass')).toBe(true);
    expect(await verifyPassword(env, 'wrong-pass')).toBe(false);
    expect(await verifyPassword(env, '')).toBe(false);
  });

  it('issues 7-day session tokens that auto-revoke when password changes', async () => {
    const env1 = makeEnv('pass-v1');
    const env2 = makeEnv('pass-v2');
    const now = 1_700_000_000_000;

    const token = await issueSessionToken(env1, now);
    expect(await verifySessionToken(env1, token, now + 1000)).toBe(true);
    // Expired after 7 days + 1s
    expect(await verifySessionToken(env1, token, now + 7 * 86400 * 1000 + 2000)).toBe(false);
    // Password rotation immediately invalidates all tokens
    expect(await verifySessionToken(env2, token, now + 1000)).toBe(false);
  });

  it('authenticates via session cookie or Bearer token', async () => {
    const env = makeEnv('my-secret');
    const token = await issueSessionToken(env);

    const unauthReq = new Request('https://clip.example.com/api/items');
    expect(await isRequestAuthenticated(unauthReq, env)).toBe(false);

    const cookieReq = new Request('https://clip.example.com/api/items', {
      headers: { Cookie: `clip_session=${encodeURIComponent(token)}` },
    });
    expect(await isRequestAuthenticated(cookieReq, env)).toBe(true);

    const bearerPassReq = new Request('https://clip.example.com/api/items', {
      headers: { Authorization: 'Bearer my-secret' },
    });
    expect(await isRequestAuthenticated(bearerPassReq, env)).toBe(true);

    const bearerTokenReq = new Request('https://clip.example.com/api/items', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(await isRequestAuthenticated(bearerTokenReq, env)).toBe(true);
  });

  it('sets Secure cookie only on https URLs', () => {
    const httpsCookie = buildSessionCookie('tok', 'https://clip.example.com/api/login');
    expect(httpsCookie).toContain('HttpOnly');
    expect(httpsCookie).toContain('SameSite=Lax');
    expect(httpsCookie).toContain('Secure');

    const httpCookie = buildSessionCookie('tok', 'http://127.0.0.1:8787/api/login');
    expect(httpCookie).toContain('HttpOnly');
    expect(httpCookie).not.toContain('Secure');
  });
});

describe('normalization & safety helpers', () => {
  it('normalizes room names safely', () => {
    expect(normalizeRoom('')).toBe('default');
    expect(normalizeRoom('/')).toBe('default');
    expect(normalizeRoom('/work/')).toBe('work');
    expect(normalizeRoom('my room!@#')).toBe('my-room---');
  });

  it('infers device name from User-Agent when omitted', () => {
    expect(sanitizeDeviceName('My Phone', 'Mozilla/5.0')).toBe('My Phone');
    expect(sanitizeDeviceName('', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)')).toBe('iPhone');
    expect(sanitizeDeviceName('', 'Mozilla/5.0 (Macintosh; Intel Mac OS X)')).toBe('Mac');
    expect(sanitizeDeviceName('', 'curl/8.7.1')).toBe('curl');
  });

  it('treats SVG as attachment file rather than inline image', () => {
    expect(inferKind('image/png', 'photo.png')).toBe('image');
    expect(inferKind('image/svg+xml', 'xss.svg')).toBe('file');
    expect(buildContentDisposition('xss.svg', 'image/svg+xml', false)).toMatch(/^attachment;/);
    expect(buildContentDisposition('photo.png', 'image/png', false)).toMatch(/^inline;/);
    expect(buildContentDisposition('photo.png', 'image/png', true)).toMatch(/^attachment;/);
    expect(sanitizeFileName('../../etc/passwd')).toBe('.._.._etc_passwd');
  });
});
