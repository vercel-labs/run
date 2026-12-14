import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildGuestSnapshotSetupSource } from './build-runtime-sources.mjs';
import { goToolchain } from './go-toolchain.mjs';
import { nativeSourceDigest, root, targets, wasm } from './native-targets.mjs';

export async function generateSnapshot(go, outPath) {
  const cwd = join(root, 'native');
  const setupSource = await buildGuestSnapshotSetupSource();
  const tempDir = mkdtempSync(join(tmpdir(), 'run-snapshot-'));
  try {
    const wasmInput = join(tempDir, 'quickjs.wasm');
    const setupInput = join(tempDir, 'setup.js');
    writeFileSync(wasmInput, wasm);
    writeFileSync(setupInput, setupSource);
    // Clear any inherited target GOOS/GOARCH so the host snapshot generator
    // always builds and executes for the host architecture.
    /** @type {NodeJS.ProcessEnv} */
    const hostEnv = { ...process.env, CGO_ENABLED: '0' };
    delete hostEnv.GOOS;
    delete hostEnv.GOARCH;
    execFileSync(
      go,
      [
        'run',
        '-mod=readonly',
        './cmd/snapshot',
        '-wasm',
        wasmInput,
        '-setup',
        setupInput,
        '-out',
        outPath,
      ],
      {
        cwd,
        env: hostEnv,
        stdio: 'inherit',
      },
    );
  } finally {
    rmSync(tempDir, { force: true, recursive: true });
  }
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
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
  const go = goToolchain();
  await generateSnapshot(go, join(cwd, 'quickjs-snapshot.wasm'));
  const digest = `run-native-source-digest:${nativeSourceDigest()}`;
  for (const { goarch, goos, output } of selected) {
    execFileSync(
      go,
      [
        'build',
        '-mod=readonly',
        '-buildvcs=false',
        '-trimpath',
        `-ldflags=-s -w -X main.sourceDigest=${digest}`,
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
}
