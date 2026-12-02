import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const FIXTURES_DIR = dirname(fileURLToPath(import.meta.url));

/** Load and decompress a gzipped CAD raw-entity JSON fixture synchronously. */
export function loadCadFixture(filename: string): any {
  const gz = readFileSync(resolve(FIXTURES_DIR, filename));
  return JSON.parse(gunzipSync(gz).toString('utf-8'));
}
