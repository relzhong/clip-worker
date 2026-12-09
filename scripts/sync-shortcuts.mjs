import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC_DIR = 'shortcuts/apple';
const DEST_DIR = 'web/public/shortcuts';
const EXPECTED = [
  'Clip-Send-Text.shortcut',
  'Clip-Send-File.shortcut',
  'Clip-Receive.shortcut',
];

mkdirSync(DEST_DIR, { recursive: true });

const found = existsSync(SRC_DIR)
  ? readdirSync(SRC_DIR).filter((name) => EXPECTED.includes(name))
  : [];

for (const existing of readdirSync(DEST_DIR)) {
  if (existing.endsWith('.shortcut') && !found.includes(existing)) {
    rmSync(join(DEST_DIR, existing), { force: true });
  }
}

for (const name of found) {
  cpSync(join(SRC_DIR, name), join(DEST_DIR, name));
}

writeFileSync(
  join(DEST_DIR, 'manifest.json'),
  `${JSON.stringify({ files: found }, null, 2)}\n`,
);

console.log(`[shortcuts] synced ${found.length} signed Apple shortcut(s) -> ${DEST_DIR}`);
