import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

const PORT = 8791;
const BASE = `http://127.0.0.1:${PORT}`;
const PASS = 'smoke-test-pass';

async function waitForServer(timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('wrangler dev did not become ready in time');
}

async function runTests() {
  // 1. SPA HTML on / and fixed URL room /work
  const rootHtml = await fetch(`${BASE}/`);
  assert.equal(rootHtml.status, 200);
  assert.match(rootHtml.headers.get('content-type') || '', /text\/html/);
  const htmlBody = await rootHtml.text();
  assert.ok(htmlBody.includes('<div id="app">'), 'Expected SPA root element');

  const roomHtml = await fetch(`${BASE}/work`);
  assert.equal(roomHtml.status, 200);
  assert.match(roomHtml.headers.get('content-type') || '', /text\/html/);

  // 2. Auth enforcement
  const bootUnauth = await (await fetch(`${BASE}/api/bootstrap?room=work`)).json();
  assert.equal(bootUnauth.authRequired, true);
  assert.equal(bootUnauth.authenticated, false);

  const denied = await fetch(`${BASE}/api/items?room=work`);
  assert.equal(denied.status, 401);

  const badLogin = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'wrong' }),
  });
  assert.equal(badLogin.status, 401);

  const goodLogin = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: PASS }),
  });
  assert.equal(goodLogin.status, 200);
  const setCookie = goodLogin.headers.get('set-cookie') || '';
  assert.ok(setCookie.includes('clip_session='), 'Expected session cookie');
  assert.ok(setCookie.includes('HttpOnly'), 'Expected HttpOnly cookie');
  const cookieHeader = setCookie.split(';')[0];

  // Clear room first to ensure clean state
  await fetch(`${BASE}/api/items?room=work`, {
    method: 'DELETE',
    headers: { Cookie: cookieHeader },
  });

  // 3. Authenticated bootstrap
  const boot = await (
    await fetch(`${BASE}/api/bootstrap?room=work`, { headers: { Cookie: cookieHeader } })
  ).json();
  assert.equal(boot.authenticated, true);
  assert.equal(boot.room, 'work');
  const startRev = boot.revision;

  // 4. Connect WebSocket to SQLite-backed Hibernation DO
  const wsEvents = [];
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/ws?room=work`, {
    headers: { Cookie: cookieHeader },
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS open timeout')), 5000);
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve();
    });
    ws.addEventListener('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  ws.addEventListener('message', (evt) => {
    wsEvents.push(String(evt.data));
  });

  // Auto-response ping/pong test
  ws.send('ping');
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(wsEvents.includes('pong'), `Expected pong from DO Hibernation auto-response, got: ${JSON.stringify(wsEvents)}`);

  // 5. Text CRUD + Bearer auth (Shortcuts/curl style) + DO change broadcast
  const createPlain = await fetch(`${BASE}/api/items?room=work&device=iPhone`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${PASS}`,
      'Content-Type': 'text/plain; charset=utf-8',
    },
    body: 'hello from iPhone shortcut',
  });
  assert.equal(createPlain.status, 201);
  const { item: textItem } = await createPlain.json();
  assert.equal(textItem.kind, 'text');
  assert.equal(textItem.deviceName, 'iPhone');
  assert.equal(textItem.content, 'hello from iPhone shortcut');
  assert.ok(textItem.revision > startRev);

  // Wait briefly for DO push
  await new Promise((r) => setTimeout(r, 250));
  const changedMsg = wsEvents.find((e) => e.includes('"changed"') && e.includes(String(textItem.revision)));
  assert.ok(changedMsg, `Expected DO changed event for rev ${textItem.revision}, got: ${JSON.stringify(wsEvents)}`);

  // Latest raw endpoint
  const latestRaw = await fetch(`${BASE}/api/items/latest?room=work&raw=1`, {
    headers: { Authorization: `Bearer ${PASS}` },
  });
  assert.equal(latestRaw.status, 200);
  assert.equal(await latestRaw.text(), 'hello from iPhone shortcut');

  // Edit text item
  const editRes = await fetch(`${BASE}/api/items/${textItem.id}?room=work`, {
    method: 'PATCH',
    headers: { Cookie: cookieHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: 'edited content' }),
  });
  assert.equal(editRes.status, 200);
  const { item: editedItem } = await editRes.json();
  assert.equal(editedItem.content, 'edited content');

  // Incremental changes check
  const changes = await (
    await fetch(`${BASE}/api/changes?room=work&since=${startRev}`, {
      headers: { Cookie: cookieHeader },
    })
  ).json();
  assert.equal(changes.reset, false);
  assert.equal(changes.items.length, 1);
  assert.equal(changes.items[0].content, 'edited content');

  // 6. Direct file upload + thumb + download + Range + SVG safety
  const form = new FormData();
  const imgBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
  const thumbBytes = new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4]);
  form.append('file', new Blob([imgBytes], { type: 'image/png' }), 'test.png');
  form.append('thumb', new Blob([thumbBytes], { type: 'image/webp' }), 'thumb.webp');
  form.append('deviceName', 'Mac');

  const uploadRes = await fetch(`${BASE}/api/upload?room=work`, {
    method: 'POST',
    headers: { Cookie: cookieHeader },
    body: form,
  });
  assert.equal(uploadRes.status, 201);
  const { item: imgItem } = await uploadRes.json();
  assert.equal(imgItem.kind, 'image');
  assert.equal(imgItem.hasThumb, true);
  assert.equal(imgItem.deviceName, 'Mac');

  const thumbResp = await fetch(`${BASE}/api/files/${imgItem.id}/thumb?room=work`, {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(thumbResp.status, 200);
  assert.deepEqual(new Uint8Array(await thumbResp.arrayBuffer()), thumbBytes);

  const fileResp = await fetch(`${BASE}/api/files/${imgItem.id}?room=work`, {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(fileResp.status, 200);
  assert.equal(fileResp.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(new Uint8Array(await fileResp.arrayBuffer()), imgBytes);

  // Range request
  const rangeResp = await fetch(`${BASE}/api/files/${imgItem.id}?room=work`, {
    headers: { Cookie: cookieHeader, Range: 'bytes=0-3' },
  });
  assert.equal(rangeResp.status, 206);
  assert.deepEqual(new Uint8Array(await rangeResp.arrayBuffer()), imgBytes.slice(0, 4));

  // 7. Chunked R2 Multipart Upload
  const payloadText = 'chunked-r2-multipart-payload-verified';
  const payloadBytes = new TextEncoder().encode(payloadText);
  const initRes = await fetch(`${BASE}/api/upload/multipart/init?room=work`, {
    method: 'POST',
    headers: { Cookie: cookieHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fileName: 'archive.bin',
      mimeType: 'application/octet-stream',
      fileSize: payloadBytes.length,
      deviceName: 'Linux',
    }),
  });
  assert.equal(initRes.status, 200);
  const initData = await initRes.json();

  const partRes = await fetch(
    `${BASE}/api/upload/multipart/part?uploadToken=${encodeURIComponent(initData.uploadToken)}&partNumber=1`,
    {
      method: 'PUT',
      headers: { Cookie: cookieHeader },
      body: payloadBytes,
    },
  );
  assert.equal(partRes.status, 200);
  const partData = await partRes.json();

  const compRes = await fetch(`${BASE}/api/upload/multipart/complete`, {
    method: 'POST',
    headers: { Cookie: cookieHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      uploadToken: initData.uploadToken,
      parts: [partData],
    }),
  });
  assert.equal(compRes.status, 201);
  const { item: multiItem } = await compRes.json();
  assert.equal(multiItem.fileName, 'archive.bin');

  const multiDownload = await fetch(`${BASE}/api/files/${multiItem.id}?room=work`, {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(multiDownload.status, 200);
  assert.equal(await multiDownload.text(), payloadText);

  // 8. Delete single item -> tombstone appears in /api/changes
  const revBeforeDel = multiItem.revision;
  const delRes = await fetch(`${BASE}/api/items/${textItem.id}?room=work`, {
    method: 'DELETE',
    headers: { Cookie: cookieHeader },
  });
  assert.equal(delRes.status, 200);
  const delChanges = await (
    await fetch(`${BASE}/api/changes?room=work&since=${revBeforeDel}`, {
      headers: { Cookie: cookieHeader },
    })
  ).json();
  assert.ok(delChanges.deletedIds.includes(textItem.id));

  // 9. Clear room -> older clients receive reset: true
  const clearRes = await fetch(`${BASE}/api/items?room=work`, {
    method: 'DELETE',
    headers: { Cookie: cookieHeader },
  });
  assert.equal(clearRes.status, 200);
  const resetChanges = await (
    await fetch(`${BASE}/api/changes?room=work&since=${startRev}`, {
      headers: { Cookie: cookieHeader },
    })
  ).json();
  assert.equal(resetChanges.reset, true);
  assert.equal(resetChanges.items.length, 0);

  // 10. Apple Shortcuts QR SVG & missing shortcut 404 (not SPA HTML)
  const qrRes = await fetch(`${BASE}/api/shortcuts/qr?file=Clip-Send-Text.shortcut`);
  assert.equal(qrRes.status, 200);
  assert.match(qrRes.headers.get('content-type') || '', /image\/svg\+xml/);
  assert.ok((await qrRes.text()).includes('<svg'));

  const badQrRes = await fetch(`${BASE}/api/shortcuts/qr?file=evil.shortcut`);
  assert.equal(badQrRes.status, 404);

  const missingShortcut = await fetch(`${BASE}/shortcuts/Clip-Send-Text.shortcut`);
  assert.equal(missingShortcut.status, 404);

  ws.close();
  console.log('ALL E2E SMOKE TESTS PASSED!');
}

const server = spawn(
  'pnpm',
  ['exec', 'wrangler', 'dev', '--port', String(PORT), '--var', `AUTH_PASSWORD:${PASS}`],
  { stdio: ['ignore', 'pipe', 'pipe'] },
);

let stderr = '';
server.stderr.on('data', (d) => {
  stderr += d.toString();
});

try {
  await waitForServer();
  await runTests();
} catch (err) {
  console.error('Smoke test failed:', err);
  if (stderr) console.error('wrangler stderr:\n', stderr);
  process.exitCode = 1;
} finally {
  server.kill('SIGTERM');
}
