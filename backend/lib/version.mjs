import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let APP_VERSION = '0.0.0';

try {
  const packageJson = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, '../package.json'), 'utf8'));
  if (typeof packageJson.version === 'string' && packageJson.version.trim()) {
    APP_VERSION = packageJson.version.trim();
  }
} catch {}

export { APP_VERSION };
