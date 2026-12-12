import { execFileSync } from 'node:child_process';
import { existsSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { goToolchain } from './go-toolchain.mjs';
import { root } from './native-targets.mjs';

/**
 * @typedef {{ readonly goarch: string; readonly goos: string }} VetTarget
 */

/** @type {readonly VetTarget[]} */
const VET_TARGETS = [
  { goarch: 'amd64', goos: 'linux' },
  { goarch: 'arm64', goos: 'linux' },
  { goarch: 'arm64', goos: 'darwin' },
  { goarch: 'amd64', goos: 'darwin' },
  { goarch: 'amd64', goos: 'windows' },
  { goarch: 'arm64', goos: 'windows' },
];

/**
 * Resolve the `gofmt` binary that matches the active Go toolchain.
 *
 * @param {string} go - Path or command name for the Go binary.
 * @param {string} nativeDir - Path to the `packages/run/native` directory.
 * @returns {string} Path or command name for the matching `gofmt` binary.
 */
function resolveGofmt(go, nativeDir) {
  const binaryName = process.platform === 'win32' ? 'gofmt.exe' : 'gofmt';
  const goroot = execFileSync(go, ['env', 'GOROOT'], {
    cwd: nativeDir,
    encoding: 'utf8',
  }).trim();
  if (goroot) {
    const gorootGofmt = join(goroot, 'bin', binaryName);
    if (existsSync(gorootGofmt)) {
      return gorootGofmt;
    }
  }
  if (isAbsolute(go)) {
    return join(dirname(go), binaryName);
  }
  return binaryName;
}

const nativeDir = join(root, 'native');
const snapshotPath = join(nativeDir, 'quickjs-snapshot.wasm');
const go = goToolchain();
const gofmt = resolveGofmt(go, nativeDir);

const unformatted = execFileSync(gofmt, ['-s', '-l', '.'], {
  cwd: nativeDir,
  encoding: 'utf8',
}).trim();
if (unformatted) {
  throw new Error(
    `Unformatted Go files in packages/run/native (run \`gofmt -s -w .\`):\n${unformatted}`,
  );
}

let createdPlaceholder = false;
const cleanupPlaceholder = () => {
  if (!createdPlaceholder) {
    return;
  }
  createdPlaceholder = false;
  try {
    // Only remove if still a 0-byte placeholder (never delete a concurrent build).
    if (existsSync(snapshotPath) && statSync(snapshotPath).size === 0) {
      rmSync(snapshotPath, { force: true });
    }
  } catch {
    // Best-effort cleanup.
  }
};
if (!existsSync(snapshotPath)) {
  try {
    writeFileSync(snapshotPath, '', { flag: 'wx' });
    createdPlaceholder = true;
    process.once('SIGINT', () => {
      cleanupPlaceholder();
      process.exit(130);
    });
    process.once('SIGTERM', () => {
      cleanupPlaceholder();
      process.exit(143);
    });
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? error.code
        : undefined;
    if (code !== 'EEXIST') {
      throw error;
    }
  }
}

try {
  for (const { goarch, goos } of VET_TARGETS) {
    execFileSync(go, ['vet', '-mod=readonly', './...'], {
      cwd: nativeDir,
      env: {
        ...process.env,
        CGO_ENABLED: '0',
        GOARCH: goarch,
        GOOS: goos,
      },
      stdio: 'inherit',
    });
  }
} finally {
  cleanupPlaceholder();
}
