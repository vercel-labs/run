import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const GO_VERSION = '1.25.5';
const GO_SHA256 =
  '9e9b755d63b36acf30c12a9a3fc379243714c1c6d3dd72861da637f336ebb35b';

function hasSupportedGo(binary) {
  const check = spawnSync(binary, ['version'], { encoding: 'utf8' });
  if (check.status !== 0) {
    const { error } = check;
    return {
      code:
        error && 'code' in error && typeof error.code === 'string'
          ? error.code
          : undefined,
      ok: false,
    };
  }
  const match = /go(\d+)\.(\d+)/u.exec(check.stdout);
  if (!match) {
    return { ok: false };
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const minMinor = process.env.GOTOOLCHAIN === 'local' ? 24 : 21;
  return { ok: major > 1 || (major === 1 && minor >= minMinor) };
}

function isPrivateOwnedDir(dir) {
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return false;
    }
    if (process.platform !== 'win32') {
      if (st.mode % 0o100 !== 0) {
        return false;
      }
      if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

// Some Linux build images have no Go installation. Bootstrap only when building
// from source, never at package installation or when starting a guest. Verify
// the official archive before extraction and cache it in a user-private path.
export function goToolchain() {
  const installed = hasSupportedGo('go');
  if (installed.ok) {
    return 'go';
  }
  if (
    installed.code !== 'ENOENT' ||
    process.platform !== 'linux' ||
    process.arch !== 'x64'
  ) {
    throw new Error('Install Go 1.24 or later to build the native runner.');
  }

  const cacheBase = process.env.XDG_CACHE_HOME || join(homedir(), '.cache');
  const cacheParent = join(cacheBase, 'run-go-toolchain');
  const cachedDir = join(cacheParent, `go${GO_VERSION}`);
  const cachedGo = join(cachedDir, 'go', 'bin', 'go');
  if (
    isPrivateOwnedDir(cacheParent) &&
    isPrivateOwnedDir(cachedDir) &&
    existsSync(cachedGo) &&
    hasSupportedGo(cachedGo).ok
  ) {
    return cachedGo;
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
      '--proto-redir',
      '=https',
      '--max-time',
      '90',
      '--max-filesize',
      '59768009',
      `https://go.dev/dl/go${GO_VERSION}.linux-amd64.tar.gz`,
    ],
    { maxBuffer: 60_000_000 },
  );
  if (createHash('sha256').update(archive).digest('hex') !== GO_SHA256) {
    throw new Error('Unexpected Go toolchain digest.');
  }

  try {
    mkdirSync(cacheParent, {
      mode: 0o700,
      recursive: true,
    });
    if (isPrivateOwnedDir(cacheParent)) {
      const staging = mkdtempSync(join(cacheParent, 'staging-'));
      try {
        execFileSync('tar', ['-xz', '-C', staging], { input: archive });
        try {
          renameSync(staging, cachedDir);
        } catch {
          rmSync(staging, { force: true, recursive: true });
        }
      } catch (error) {
        rmSync(staging, { force: true, recursive: true });
        throw error;
      }
      if (
        isPrivateOwnedDir(cachedDir) &&
        existsSync(cachedGo) &&
        hasSupportedGo(cachedGo).ok
      ) {
        return cachedGo;
      }
    }
  } catch {
    // Fall back to a process-private temporary directory if home cache is read-only.
  }

  const root = mkdtempSync(join(tmpdir(), 'run-go-'));
  process.once('exit', () => rmSync(root, { force: true, recursive: true }));
  execFileSync('tar', ['-xz', '-C', root], { input: archive });
  return join(root, 'go', 'bin', 'go');
}
