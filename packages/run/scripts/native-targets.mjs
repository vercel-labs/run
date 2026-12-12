import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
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
