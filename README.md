# clip-worker

> Lightweight, fast, private, cross-device clipboard relay built on Cloudflare Workers.

## Architecture

- **Frontend**: SolidJS + TypeScript + Vite + native CSS, bundled into a single HTML file (`≤ 20 KiB` gzipped first load, 1 static request, 0 external assets).
- **Backend**: Cloudflare Workers + Hono + TypeScript.
- **Database**: Cloudflare D1 (single source of truth with monotonic per-room revision numbers for incremental sync).
- **Attachments**: Cloudflare R2 (direct upload + 5 MiB chunked R2 Multipart Upload up to 100 MiB, client-side WebP thumbnails, 7-day automatic expiration via Cron Trigger).
- **Realtime Sync**: SQLite-backed Durable Objects using the **WebSocket Hibernation API** (auto ping/pong while hibernated, ~0 idle duration, automatic HTTP polling fallback).

## Local Development

```bash
pnpm install

# Optional: set a global password for local testing
cp .dev.vars.example .dev.vars

# Apply local D1 migration
pnpm db:migrate:local

# Build single-file frontend + run Wrangler local runtime (Workers + D1 + R2 + DO)
pnpm dev
```

Open `http://127.0.0.1:8787` (default room) or `http://127.0.0.1:8787/work` (fixed URL room).

## Deploy to Cloudflare

1. Create D1 database and update `database_id` in `wrangler.jsonc`:
   ```bash
   pnpm exec wrangler d1 create clip-worker-db
   ```
2. Create R2 bucket:
   ```bash
   pnpm exec wrangler r2 bucket create clip-worker-files
   ```
3. Run remote D1 migration:
   ```bash
   pnpm db:migrate:remote
   ```
4. Set global access password (recommended):
   ```bash
   pnpm exec wrangler secret put AUTH_PASSWORD
   ```
5. Build & deploy:
   ```bash
   pnpm deploy
   ```

## CLI / Apple Shortcuts Quick API

When `AUTH_PASSWORD` is configured, pass `Authorization: Bearer <password>` (browser sessions use a 7-day `HttpOnly` cookie):

```bash
# Send plain text
curl -X POST "https://your-worker.workers.dev/api/items?room=default&device=iPhone" \
  -H "Authorization: Bearer YOUR_PASSWORD" \
  -H "Content-Type: text/plain; charset=utf-8" \
  --data-binary "hello from curl"

# Get latest item (raw text)
curl "https://your-worker.workers.dev/api/items/latest?room=default&raw=1" \
  -H "Authorization: Bearer YOUR_PASSWORD"

# Upload file
curl -X POST "https://your-worker.workers.dev/api/upload?room=default&device=Mac" \
  -H "Authorization: Bearer YOUR_PASSWORD" \
  -F "file=@./photo.png"
```

## Verification

```bash
pnpm build   # Vite single-file build + <= 20 KiB gzip budget check + TypeScript check
pnpm test    # Unit tests
```
