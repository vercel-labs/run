import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { goToolchain } from './go-toolchain.mjs';
import { root, targets, wasm } from './native-targets.mjs';

const selected = process.argv.includes('--host')
  ? targets.filter(
      ({ platform, arch }) =>
        platform === process.platform && arch === process.arch,
    )
  : targets;
if (selected.length === 0) {
  throw new Error(
    `Unsupported run platform: ${process.platform}-${process.arch}`,
  );
}
const cwd = join(root, 'native');
mkdirSync(join(root, 'dist/bin'), { recursive: true });
writeFileSync(join(cwd, 'quickjs.wasm'), wasm);
const go = goToolchain();
for (const { goarch, goos, output } of selected) {
  execFileSync(
    go,
    [
      'build',
      '-mod=readonly',
      '-buildvcs=false',
      '-trimpath',
      '-ldflags=-s -w',
      '-o',
      output,
      '.',
    ],
    {
      cwd,
      env: { ...process.env, CGO_ENABLED: '0', GOARCH: goarch, GOOS: goos },
      stdio: 'inherit',
    },
  );
  chmodSync(output, 0o755);
}
