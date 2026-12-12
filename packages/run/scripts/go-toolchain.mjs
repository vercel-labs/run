import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Some Linux build images have no Go installation. Bootstrap only when building
// from source, never at package installation or when starting a guest. Verify
// the official archive before extraction and don't reuse shared temp files.
export function goToolchain() {
  const check = spawnSync('go', ['version']);
  if (check.status === 0) {
    return 'go';
  }
  if (
    check.error?.code !== 'ENOENT' ||
    process.platform !== 'linux' ||
    process.arch !== 'x64'
  ) {
    throw new Error('Install Go 1.24 or later to build the native runner.');
  }
  const archive = execFileSync(
    'curl',
    [
      '--fail',
      '--silent',
      '--show-error',
      '--location',
      '--proto',
      '=https',
      '--max-time',
      '90',
      '--max-filesize',
      '59768009',
      'https://go.dev/dl/go1.25.5.linux-amd64.tar.gz',
    ],
    { maxBuffer: 60_000_000 },
  );
  if (
    createHash('sha256').update(archive).digest('hex') !==
    '9e9b755d63b36acf30c12a9a3fc379243714c1c6d3dd72861da637f336ebb35b'
  ) {
    throw new Error('Unexpected Go toolchain digest.');
  }
  const root = mkdtempSync(join(tmpdir(), 'run-go-'));
  process.once('exit', () => rmSync(root, { force: true, recursive: true }));
  execFileSync('tar', ['-xz', '-C', root], { input: archive });
  return join(root, 'go', 'bin', 'go');
}
