import { Hono } from 'hono';
import { renderSVG } from 'uqr';
import type { BootstrapResponse, MultipartPartResult } from '../../shared/types';
import {
  buildSessionCookie,
  isAuthRequired,
  isRequestAuthenticated,
  issueSessionToken,
  normalizeRoom,
  sanitizeDeviceName,
  verifyPassword,
} from './auth';
import { sweepExpiredItems } from './cleanup';
import {
  clearRoomItems,
  createTextItem,
  getChangesSince,
  getItemRowById,
  getLatestItemRow,
  getRoomState,
  listActiveItems,
  rowToClipItem,
  softDeleteItem,
  updateTextItem,
} from './db';
import { getAppConfig, getDefaultPageSize, type Env } from './env';
import { notifyRoomChanged, RoomHub } from './room-hub';
import {
  buildContentDisposition,
  deleteR2KeysBestEffort,
  handleDirectUpload,
  handleMultipartAbort,
  handleMultipartComplete,
  handleMultipartInit,
  handleMultipartPart,
} from './upload';

export { RoomHub };

const app = new Hono<{ Bindings: Env }>();

function roomFromQuery(raw: string | undefined): string {
  return normalizeRoom(raw);
}

async function requireAuth(c: { req: { raw: Request }; env: Env }): Promise<boolean> {
  return isRequestAuthenticated(c.req.raw, c.env);
}

// Health check
app.get('/api/health', (c) => c.json({ ok: true }));

const ALLOWED_SHORTCUTS = new Set([
  'Clip-Send-Text.shortcut',
  'Clip-Send-File.shortcut',
  'Clip-Receive.shortcut',
]);

// On-demand SVG QR code for Apple Shortcut downloads (zero frontend QR library overhead)
app.get('/api/shortcuts/qr', (c) => {
  const file = c.req.query('file') || '';
  if (!ALLOWED_SHORTCUTS.has(file)) {
    return c.json({ error: 'Unknown shortcut' }, 404);
  }
  const downloadUrl = new URL(`/shortcuts/${file}`, c.req.url).toString();
  const svg = renderSVG(downloadUrl, { ecc: 'M', border: 2 });
  return new Response(svg, {
    status: 200,
    headers: {
      'Content-Type': 'image/svg+xml; charset=utf-8',
      'Cache-Control': 'public, max-age=86400',
    },
  });
});

// Login -> issues 7-day HttpOnly session cookie
app.post('/api/login', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { password?: string };
  const password = String(body.password ?? '');

  if (!isAuthRequired(c.env)) {
    return c.json({ ok: true, authRequired: false });
  }

  if (!(await verifyPassword(c.env, password))) {
    return c.json({ error: 'Invalid password' }, 401);
  }

  const token = await issueSessionToken(c.env);
  c.header('Set-Cookie', buildSessionCookie(token, c.req.url));
  return c.json({ ok: true, authRequired: true });
});

// Logout -> clears session cookie
app.post('/api/logout', (c) => {
  c.header('Set-Cookie', buildSessionCookie('', c.req.url, 0));
  return c.json({ ok: true });
});

// Single initial bootstrap request
app.get('/api/bootstrap', async (c) => {
  const room = roomFromQuery(c.req.query('room'));
  const authRequired = isAuthRequired(c.env);
  const authenticated = await requireAuth(c);
  const config = getAppConfig(c.env);

  c.header('Cache-Control', 'no-store');

  if (!authenticated) {
    const resp: BootstrapResponse = {
      authRequired,
      authenticated: false,
      room,
      revision: 0,
      items: [],
      hasMore: false,
      nextBeforeId: null,
      config,
    };
    return c.json(resp);
  }

  const limitParam = Number(c.req.query('limit'));
  const limit =
    Number.isFinite(limitParam) && limitParam > 0
      ? Math.min(50, Math.floor(limitParam))
      : getDefaultPageSize(c.env);

  const [state, page] = await Promise.all([
    getRoomState(c.env.DB, room),
    listActiveItems(c.env.DB, room, limit),
  ]);

  const resp: BootstrapResponse = {
    authRequired,
    authenticated: true,
    room,
    revision: state.revision,
    items: page.items,
    hasMore: page.hasMore,
    nextBeforeId: page.nextBeforeId,
    config,
  };
  return c.json(resp);
});

// Auth guard for all remaining /api/* routes
app.use('/api/*', async (c, next) => {
  const path = c.req.path;
  if (
    path === '/api/health' ||
    path === '/api/login' ||
    path === '/api/logout' ||
    path === '/api/bootstrap' ||
    path === '/api/shortcuts/qr'
  ) {
    return next();
  }
  if (!(await requireAuth(c))) {
    return c.json({ error: 'Unauthorized' }, 401);
  }
  return next();
});

// Paginated history
app.get('/api/items', async (c) => {
  const room = roomFromQuery(c.req.query('room'));
  const before = Number(c.req.query('before'));
  const limitParam = Number(c.req.query('limit'));
  const limit =
    Number.isFinite(limitParam) && limitParam > 0 ? Math.min(50, Math.floor(limitParam)) : 20;

  c.header('Cache-Control', 'no-store');
  const page = await listActiveItems(
    c.env.DB,
    room,
    limit,
    Number.isFinite(before) && before > 0 ? Math.floor(before) : undefined,
  );
  return c.json(page);
});

// Latest item (convenient for Apple Shortcuts / curl)
app.get('/api/items/latest', async (c) => {
  const room = roomFromQuery(c.req.query('room'));
  const row = await getLatestItemRow(c.env.DB, room);
  c.header('Cache-Control', 'no-store');
  if (!row) {
    return c.json({ error: 'Empty room' }, 404);
  }
  if (c.req.query('raw') === '1' && row.kind === 'text') {
    return c.text(row.content ?? '');
  }
  return c.json({ item: rowToClipItem(row) });
});

// Single item by ID
app.get('/api/items/:id', async (c) => {
  const room = roomFromQuery(c.req.query('room'));
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id) || id <= 0) {
    return c.json({ error: 'Invalid item id' }, 400);
  }
  const row = await getItemRowById(c.env.DB, room, id);
  c.header('Cache-Control', 'no-store');
  if (!row || (row.expires_at !== null && row.expires_at <= Date.now())) {
    return c.json({ error: 'Not found' }, 404);
  }
  return c.json({ item: rowToClipItem(row) });
});

// Incremental sync by revision
app.get('/api/changes', async (c) => {
  const room = roomFromQuery(c.req.query('room'));
  const sinceRaw = Number(c.req.query('since'));
  const since = Number.isFinite(sinceRaw) && sinceRaw >= 0 ? Math.floor(sinceRaw) : 0;

  c.header('Cache-Control', 'no-store');
  const changes = await getChangesSince(c.env.DB, room, since, getDefaultPageSize(c.env));
  return c.json(changes);
});

// Create text item (supports JSON and plain text body for Shortcuts/curl)
app.post('/api/items', async (c) => {
  const room = roomFromQuery(c.req.query('room'));
  const contentType = c.req.header('Content-Type') || '';
  let content = '';
  let deviceNameRaw = c.req.query('device') || c.req.header('X-Device-Name') || '';

  if (contentType.includes('application/json')) {
    const body = (await c.req.json().catch(() => null)) as
      | { content?: string; deviceName?: string }
      | null;
    if (!body || typeof body.content !== 'string') {
      return c.json({ error: 'Invalid JSON payload' }, 400);
    }
    content = body.content;
    if (body.deviceName) deviceNameRaw = body.deviceName;
  } else {
    content = await c.req.text();
  }

  if (content.trim().length === 0) {
    return c.json({ error: 'Content cannot be empty' }, 400);
  }

  const config = getAppConfig(c.env);
  if (content.length > config.maxTextLength) {
    return c.json({ error: `Text exceeds limit (${config.maxTextLength} chars)` }, 413);
  }

  const deviceName = sanitizeDeviceName(deviceNameRaw, c.req.header('User-Agent') ?? null);
  const item = await createTextItem(c.env.DB, { room, content, deviceName });
  await notifyRoomChanged(c.env, room, item.revision);

  return c.json({ item }, 201);
});

// Edit text item
app.patch('/api/items/:id', async (c) => {
  const room = roomFromQuery(c.req.query('room'));
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id) || id <= 0) {
    return c.json({ error: 'Invalid item id' }, 400);
  }

  const body = (await c.req.json().catch(() => null)) as { content?: string } | null;
  if (!body || typeof body.content !== 'string' || body.content.trim().length === 0) {
    return c.json({ error: 'Content cannot be empty' }, 400);
  }

  const config = getAppConfig(c.env);
  if (body.content.length > config.maxTextLength) {
    return c.json({ error: `Text exceeds limit (${config.maxTextLength} chars)` }, 413);
  }

  const updated = await updateTextItem(c.env.DB, { room, id, content: body.content });
  if (!updated) {
    return c.json({ error: 'Text item not found' }, 404);
  }

  await notifyRoomChanged(c.env, room, updated.revision);
  return c.json({ item: updated });
});

// Delete single item
app.delete('/api/items/:id', async (c) => {
  const room = roomFromQuery(c.req.query('room'));
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id) || id <= 0) {
    return c.json({ error: 'Invalid item id' }, 400);
  }

  const deleted = await softDeleteItem(c.env.DB, room, id);
  if (!deleted) {
    return c.json({ error: 'Item not found' }, 404);
  }

  await deleteR2KeysBestEffort(c.env.BUCKET, [
    deleted.row.file_key ?? '',
    deleted.row.thumb_key ?? '',
  ]);
  await notifyRoomChanged(c.env, room, deleted.revision);

  return c.json({ ok: true, id, revision: deleted.revision });
});

// Clear room
app.delete('/api/items', async (c) => {
  const room = roomFromQuery(c.req.query('room'));
  const result = await clearRoomItems(c.env.DB, room);

  await deleteR2KeysBestEffort(c.env.BUCKET, result.fileKeys);
  await notifyRoomChanged(c.env, room, result.revision);

  return c.json({ ok: true, revision: result.revision });
});

// Direct multipart/form-data file upload
app.post('/api/upload', async (c) => {
  const room = roomFromQuery(c.req.query('room'));
  const form = await c.req.formData().catch(() => null);
  if (!form) {
    return c.json({ error: 'Expected multipart/form-data' }, 400);
  }

  const fileEntry = form.get('file');
  if (!fileEntry || typeof fileEntry === 'string') {
    return c.json({ error: 'Missing file field' }, 400);
  }

  const thumbEntry = form.get('thumb');
  const thumb = thumbEntry && typeof thumbEntry !== 'string' ? thumbEntry : null;
  const deviceField = form.get('deviceName');
  const deviceNameRaw =
    (typeof deviceField === 'string' ? deviceField : '') ||
    c.req.query('device') ||
    c.req.header('X-Device-Name') ||
    '';

  const deviceName = sanitizeDeviceName(deviceNameRaw, c.req.header('User-Agent') ?? null);
  const result = await handleDirectUpload(c.env, { room, file: fileEntry, thumb, deviceName });

  if (result.error) {
    return c.json({ error: result.error }, (result.status ?? 400) as 400 | 413);
  }
  return c.json({ item: result.item }, 201);
});

// Chunked R2 multipart upload: init
app.post('/api/upload/multipart/init', async (c) => {
  const room = roomFromQuery(c.req.query('room'));
  const body = (await c.req.json().catch(() => null)) as {
    fileName?: string;
    mimeType?: string;
    fileSize?: number;
    deviceName?: string;
  } | null;

  if (!body || typeof body.fileSize !== 'number' || !Number.isFinite(body.fileSize)) {
    return c.json({ error: 'Invalid upload metadata' }, 400);
  }

  const deviceName = sanitizeDeviceName(
    body.deviceName || c.req.header('X-Device-Name') || '',
    c.req.header('User-Agent') ?? null,
  );

  const result = await handleMultipartInit(c.env, {
    room,
    fileName: body.fileName || 'file.bin',
    mimeType: body.mimeType || 'application/octet-stream',
    fileSize: Math.floor(body.fileSize),
    deviceName,
  });

  if (result.error) {
    return c.json({ error: result.error }, (result.status ?? 400) as 400 | 413);
  }
  return c.json(result.data);
});

// Chunked R2 multipart upload: upload part
app.put('/api/upload/multipart/part', async (c) => {
  const uploadToken = c.req.query('uploadToken') || '';
  const partNumber = Number(c.req.query('partNumber'));
  const body = c.req.raw.body;

  if (!uploadToken || !body) {
    return c.json({ error: 'Missing uploadToken or body' }, 400);
  }

  const result = await handleMultipartPart(c.env, { uploadToken, partNumber, body });
  if (result.error) {
    return c.json({ error: result.error }, (result.status ?? 400) as 400);
  }
  return c.json(result.part);
});

// Chunked R2 multipart upload: complete
app.post('/api/upload/multipart/complete', async (c) => {
  const body = (await c.req.json().catch(() => null)) as {
    uploadToken?: string;
    parts?: MultipartPartResult[];
    thumbBase64?: string;
  } | null;

  if (!body || typeof body.uploadToken !== 'string' || !Array.isArray(body.parts)) {
    return c.json({ error: 'Invalid completion payload' }, 400);
  }

  const result = await handleMultipartComplete(c.env, {
    uploadToken: body.uploadToken,
    parts: body.parts,
    thumbBase64: body.thumbBase64,
  });

  if (result.error) {
    return c.json({ error: result.error }, (result.status ?? 400) as 400 | 413);
  }
  return c.json({ item: result.item }, 201);
});

// Chunked R2 multipart upload: abort
app.delete('/api/upload/multipart', async (c) => {
  const uploadToken = c.req.query('uploadToken') || '';
  await handleMultipartAbort(c.env, uploadToken);
  return c.json({ ok: true });
});

async function serveFile(
  c: {
    req: { param: (k: string) => string; query: (k: string) => string | undefined; raw: Request };
    env: Env;
  },
  isThumb: boolean,
): Promise<Response> {
  const room = roomFromQuery(c.req.query('room'));
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id) || id <= 0) {
    return Response.json({ error: 'Invalid file id' }, { status: 400 });
  }

  const row = await getItemRowById(c.env.DB, room, id);
  if (!row || !row.file_key) {
    return Response.json({ error: 'File not found' }, { status: 404 });
  }

  // Lazy expiration check
  if (row.expires_at !== null && row.expires_at <= Date.now()) {
    const deleted = await softDeleteItem(c.env.DB, room, id);
    await deleteR2KeysBestEffort(c.env.BUCKET, [row.file_key, row.thumb_key ?? '']);
    if (deleted) {
      await notifyRoomChanged(c.env, room, deleted.revision);
    }
    return Response.json({ error: 'File expired' }, { status: 410 });
  }

  const r2Key = isThumb && row.thumb_key ? row.thumb_key : row.file_key;
  const rangeHeader = c.req.raw.headers.get('Range');
  const object = await c.env.BUCKET.get(
    r2Key,
    rangeHeader ? { range: c.req.raw.headers } : undefined,
  );

  if (!object) {
    return Response.json({ error: 'File object missing' }, { status: 404 });
  }

  const headers = new Headers();
  const mimeType =
    object.httpMetadata?.contentType ||
    (isThumb && row.thumb_key ? 'image/webp' : row.mime_type || 'application/octet-stream');
  headers.set('Content-Type', mimeType);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('ETag', object.httpEtag);
  headers.set('Accept-Ranges', 'bytes');
  headers.set('Cache-Control', 'private, max-age=3600');

  if (!isThumb) {
    const forceDownload = c.req.query('download') === '1';
    headers.set(
      'Content-Disposition',
      buildContentDisposition(row.file_name || 'file.bin', mimeType, forceDownload),
    );
  }

  let status = 200;
  if (rangeHeader && object.range && 'offset' in object.range && 'length' in object.range) {
    const start = object.range.offset ?? 0;
    const len = object.range.length ?? object.size - start;
    const end = start + len - 1;
    headers.set('Content-Range', `bytes ${start}-${end}/${object.size}`);
    headers.set('Content-Length', String(len));
    status = 206;
  } else {
    headers.set('Content-Length', String(object.size));
  }

  return new Response(object.body, { status, headers });
}

app.get('/api/files/:id', (c) => serveFile(c, false));
app.get('/api/files/:id/thumb', (c) => serveFile(c, true));

// WebSocket endpoint -> forwards to per-room SQLite-backed Hibernation DO
app.get('/api/ws', async (c) => {
  if (c.req.header('Upgrade')?.toLowerCase() !== 'websocket') {
    return c.json({ error: 'Expected WebSocket upgrade' }, 426);
  }

  const room = roomFromQuery(c.req.query('room'));
  const state = await getRoomState(c.env.DB, room);
  const id = c.env.ROOM_HUB.idFromName(room);
  const stub = c.env.ROOM_HUB.get(id);

  const forwardUrl = new URL('https://room-hub/ws');
  forwardUrl.searchParams.set('revision', String(state.revision));

  return stub.fetch(
    new Request(forwardUrl.toString(), {
      headers: c.req.raw.headers,
    }),
  );
});

// Self-destructing Service Worker to cleanly evict legacy clip9 PWA caches & SW registrations
// on browsers that previously visited this domain.
const KILL_SW_JS = `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
      .then(() => self.registration.unregister())
      .then(() => self.clients.matchAll({ type: 'window' }))
      .then((clients) => Promise.all(clients.map((c) => c.navigate(c.url))))
  );
});
`;

app.get('/sw.js', () => {
  return new Response(KILL_SW_JS, {
    status: 200,
    headers: {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'no-store',
      'Service-Worker-Allowed': '/',
    },
  });
});

// Unknown /api/* routes -> JSON 404 (never fall through to SPA HTML)
app.all('/api/*', (c) => c.json({ error: 'API route not found' }, 404));

const STATIC_EXT_RE = /\.(?:js|mjs|css|map|json|webmanifest|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|shortcut)$/i;

// SPA fallback for fixed URL room paths (e.g. /, /work, /iphone)
app.all('*', async (c) => {
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
    return c.text('Method Not Allowed', 405);
  }
  // Never serve index.html for missing downloadable shortcuts or static assets
  if (c.req.path.startsWith('/shortcuts/') || STATIC_EXT_RE.test(c.req.path)) {
    return c.text('Not Found', 404);
  }
  if (!c.env.ASSETS) {
    return c.text('Frontend assets not configured', 404);
  }

  const assetUrl = new URL('/index.html', c.req.url);
  const resp = await c.env.ASSETS.fetch(new Request(assetUrl.toString(), { method: c.req.method }));
  if (!resp.ok) {
    return c.text('App shell not found', 404);
  }

  const headers = new Headers(resp.headers);
  headers.set('Content-Type', 'text/html; charset=utf-8');
  headers.set('Cache-Control', 'no-cache');
  return new Response(c.req.method === 'HEAD' ? null : resp.body, {
    status: 200,
    headers,
  });
});

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      sweepExpiredItems(env).then((report) => {
        if (report.expired > 0 || report.prunedTombstones > 0) {
          console.log(
            `cleanup: expired=${report.expired} r2=${report.deletedR2Keys} items=${report.deletedItems} pruned=${report.prunedTombstones} rooms=${report.roomsNotified}`,
          );
        }
      }),
    );
  },
};
