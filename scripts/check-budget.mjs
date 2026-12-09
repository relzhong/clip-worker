import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { brotliCompressSync, gzipSync } from 'node:zlib';

const DIST_DIR = 'dist/client';
const MAX_GZIP_BYTES = 20 * 1024; // 20 KiB budget

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walk(full));
    } else {
      out.push(full);
    }
  }
  return out;
}

const files = walk(DIST_DIR).filter((f) => !f.replace(/\\/g, '/').includes('/shortcuts/'));
let totalRaw = 0;
let totalGzip = 0;
let totalBrotli = 0;

for (const file of files) {
  const buf = readFileSync(file);
  const gz = gzipSync(buf, { level: 9 }).length;
  const br = brotliCompressSync(buf).length;
  totalRaw += buf.length;
  totalGzip += gz;
  totalBrotli += br;
  console.log(
    `  ${file}: raw ${(buf.length / 1024).toFixed(2)} KiB | gzip ${(gz / 1024).toFixed(2)} KiB | brotli ${(br / 1024).toFixed(2)} KiB`,
  );
}

console.log(
  `\nFirst-load static bundle (${files.length} file${files.length === 1 ? '' : 's'}): gzip ${(totalGzip / 1024).toFixed(2)} KiB / ${(MAX_GZIP_BYTES / 1024).toFixed(0)} KiB budget (brotli ${(totalBrotli / 1024).toFixed(2)} KiB, raw ${(totalRaw / 1024).toFixed(2)} KiB)`,
);

if (totalGzip > MAX_GZIP_BYTES) {
  console.error(
    `ERROR: Gzipped first-load size (${totalGzip} B) exceeds ${MAX_GZIP_BYTES} B (20 KiB) budget!`,
  );
  process.exit(1);
}
