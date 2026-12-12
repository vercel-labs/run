import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const targets = ['linux', 'darwin', 'win32'].flatMap(platform =>
  ['x64', 'arm64'].map(arch => ({
    arch,
    goarch: arch === 'x64' ? 'amd64' : arch,
    goos: platform === 'win32' ? 'windows' : platform,
    output: join(
      root,
      'dist/bin',
      `run-${platform}-${arch}${platform === 'win32' ? '.exe' : ''}`,
    ),
    platform,
  })),
);

// Keep this digest in sync with the pinned quickjs-wasi version.
const require = createRequire(import.meta.url);
export const wasm = readFileSync(require.resolve('quickjs-wasi/quickjs.wasm'));
if (
  createHash('sha256').update(wasm).digest('hex') !==
  'd4c9375f2b1ca4dc95f72c8aa2982a7a9951ac8011490d79c6582df732b4bbd9'
) {
  throw new Error('Unexpected QuickJS WASM digest.');
}

function listGoSources(dir, prefix = '') {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listGoSources(full, rel));
    } else if (
      (entry.name.endsWith('.go') && !entry.name.endsWith('_test.go')) ||
      entry.name === 'go.mod' ||
      entry.name === 'go.sum'
    ) {
      files.push({ full, rel });
    }
  }
  return files;
}

export function nativeSourceDigest() {
  const nativeDir = join(root, 'native');
  const hash = createHash('sha256');
  for (const { full, rel } of listGoSources(nativeDir).toSorted((a, b) => {
    if (a.rel < b.rel) {
      return -1;
    }
    return a.rel > b.rel ? 1 : 0;
  })) {
    hash.update(rel);
    hash.update('\0');
    hash.update(readFileSync(full));
    hash.update('\0');
  }
  return hash.digest('hex');
}
