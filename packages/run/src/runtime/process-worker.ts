import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
// @banned-pattern-ignore: audited worker transport manages only verified binary stat keys and private AOT cache directories with no user input
import nodeFs from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { RunBridgeLimitError, RunProtocolError } from '../errors.js';
import { createPromiseWithResolvers } from '../utils/promise-with-resolvers.js';
import { parseJson } from '../utils/parse-json.js';
import { wrapUserCode } from './guest-sources.js';
import { assertMainToWorkerMessage } from './protocol-validation.js';
import type { MainToWorkerMessage } from './protocol.js';

const {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} = nodeFs;

export interface RuntimeWorker {
  on(event: 'error', fn: (error: Error) => void): unknown;
  on(event: 'exit', fn: (code: number) => void): unknown;
  on(event: 'message', fn: (value: unknown) => void): unknown;
  off(event: 'error', fn: (error: Error) => void): unknown;
  off(event: 'exit', fn: (code: number) => void): unknown;
  off(event: 'message', fn: (value: unknown) => void): unknown;
  postMessage(message: MainToWorkerMessage): void;
  terminate(): Promise<number>;
}

export interface LaunchCommandOptions {
  arch?: string;
  cacheDir?: string;
  darwinNestedSeatbelt?: boolean;
  mode?: 'interpret' | 'precompile' | 'run';
  seccompFd?: number;
}

const MAX_FRAME = 64 * 1024 * 1024;
const MAX_LAUNCH_STDERR_BYTES = 512;
const STANDBY_POOL_SIZE = 4;
const MAX_STANDBY_POOL_SIZE = 8;
const STANDBY_IDLE_MS = 10_000;
const STALE_STAGING_MS = 5 * 60 * 1000;
const FRAME_QUEUE_HIGH_WATER = 16;
const FRAME_QUEUE_LOW_WATER = 4;
const BENIGN_STDIN_ERROR_CODES = new Set([
  'ECONNRESET',
  'EPIPE',
  'ERR_STREAM_DESTROYED',
]);

// Outer seccomp-bpf denylist applied by `bwrap --seccomp 3` before execve.
// Blocks networking, io_uring, bpf, ptrace, namespaces, mounts, kernel modules,
// keyrings, userfaultfd, and memfd_create from instruction 0 of `/runner`.
// The Go child then stacks a stricter inner allowlist (blocking openat, execve,
// and PROT_EXEC) right before executing any untrusted guest code.
// Seccomp BPF constants (0x80000000, 0x00050001, 0x7fff0000, 0xc000003e, 0xc00000b7).
const BPF_LD_W_ABS = 0x20;
const BPF_JMP_JEQ_K = 0x15;
const BPF_RET_K = 0x06;
const SECCOMP_RET_KILL_PROCESS = 2_147_483_648;
const SECCOMP_RET_ERRNO_EPERM = 327_681;
const SECCOMP_RET_ALLOW = 2_147_418_112;
const AUDIT_ARCH_X86_64 = 3_221_225_534;
const AUDIT_ARCH_AARCH64 = 3_221_225_655;

const OUTER_DENY_SYSCALLS: Record<
  string,
  { arch: number; syscalls: readonly number[] }
> = {
  arm64: {
    arch: AUDIT_ARCH_AARCH64,
    syscalls: [
      39, 40, 41, 51, 97, 104, 105, 106, 116, 117, 142, 186, 190, 194, 196, 198,
      199, 200, 201, 202, 203, 206, 207, 208, 209, 211, 212, 217, 218, 219, 224,
      225, 241, 242, 268, 270, 271, 273, 279, 280, 282, 294, 425, 426, 427,
    ],
  },
  x64: {
    arch: AUDIT_ARCH_X86_64,
    syscalls: [
      29, 30, 41, 42, 43, 44, 45, 46, 47, 49, 50, 53, 54, 55, 64, 68, 101, 103,
      155, 161, 165, 166, 167, 168, 169, 175, 176, 246, 248, 249, 250, 272, 288,
      298, 308, 310, 311, 313, 319, 320, 321, 323, 425, 426, 427,
    ],
  },
};

export function buildLinuxOuterSeccompFilter(arch: string): Buffer | undefined {
  const spec = OUTER_DENY_SYSCALLS[arch];
  if (!spec) {
    return undefined;
  }
  const n = spec.syscalls.length;
  const total = 4 + n + 2;
  const buf = Buffer.alloc(total * 8);
  let offset = 0;
  const emit = (code: number, jt: number, jf: number, k: number) => {
    buf.writeUInt16LE(code, offset);
    buf.writeUInt8(jt, offset + 2);
    buf.writeUInt8(jf, offset + 3);
    buf.writeUInt32LE(k, offset + 4);
    offset += 8;
  };
  // Validate architecture, kill on mismatch.
  emit(BPF_LD_W_ABS, 0, 0, 4);
  emit(BPF_JMP_JEQ_K, 1, 0, spec.arch);
  emit(BPF_RET_K, 0, 0, SECCOMP_RET_KILL_PROCESS);
  // Load syscall number.
  emit(BPF_LD_W_ABS, 0, 0, 0);
  // Jump to deny return on any denylisted syscall.
  for (let i = 0; i < n; i += 1) {
    emit(BPF_JMP_JEQ_K, n - i, 0, spec.syscalls[i] as number);
  }
  emit(BPF_RET_K, 0, 0, SECCOMP_RET_ALLOW);
  emit(BPF_RET_K, 0, 0, SECCOMP_RET_ERRNO_EPERM);
  return buf;
}

const outerSeccompFilter =
  process.platform === 'linux'
    ? buildLinuxOuterSeccompFilter(process.arch)
    : undefined;

const invalidFrame = () =>
  new RunProtocolError('Invalid standalone runner frame.');

const sanitizeDiagnostic = (text: string): string =>
  text
    .replaceAll(/[\p{Cc}]+/gu, ' ')
    .trim()
    .slice(0, MAX_LAUNCH_STDERR_BYTES);

const createLaunchError = (detail?: string): Error => {
  let hint = ' Check the installed native binary for this platform.';
  if (process.platform === 'linux') {
    hint =
      ' Check /usr/bin/bwrap, user namespaces and the installed Linux binary.';
  } else if (process.platform === 'darwin') {
    hint =
      ' Check /usr/bin/sandbox-exec and the installed macOS binary (set RUN_REQUIRE_SANDBOX=1 to fail closed under nested Seatbelt).';
  }
  const suffix = detail ? ` (${detail})` : '';
  return new Error(
    `Standalone runner failed before its first message.${hint}${suffix}`,
  );
};

// Frames are length-prefixed, not line-delimited. Hold at most one partial
// frame. Reject oversized announcements before allocating or parsing a body.
export class FrameReader {
  private readonly header = Buffer.alloc(4);
  private headerBytes = 0;
  private body: Buffer | undefined;
  private offset = 0;
  private readonly decoder = new TextDecoder('utf-8', { fatal: true });

  *read(chunk: Buffer): Generator<unknown> {
    let pos = 0;
    while (pos < chunk.length) {
      if (!this.body) {
        const n = chunk.copy(
          this.header,
          this.headerBytes,
          pos,
          pos + 4 - this.headerBytes,
        );
        this.headerBytes += n;
        pos += n;
        if (this.headerBytes !== 4) {
          return;
        }
        const size = this.header.readUInt32BE();
        if (!size || size > MAX_FRAME) {
          throw invalidFrame();
        }
        this.body = Buffer.alloc(size);
        this.headerBytes = 0;
      }
      const n = chunk.copy(
        this.body,
        this.offset,
        pos,
        pos + this.body.length - this.offset,
      );
      this.offset += n;
      pos += n;
      if (this.offset === this.body.length) {
        const bytes = this.body;
        this.body = undefined;
        this.offset = 0;
        yield parseJson(this.decoder.decode(bytes));
      }
    }
  }

  finish(): void {
    if (this.headerBytes || this.body) {
      throw invalidFrame();
    }
  }
}

export function encodeFrame(value: unknown): Buffer {
  const json = JSON.stringify(value);
  const bytes = Buffer.byteLength(json);
  if (!bytes || bytes > MAX_FRAME) {
    throw invalidFrame();
  }
  const frame = Buffer.alloc(bytes + 4);
  frame.writeUInt32BE(bytes);
  frame.write(json, 4);
  return frame;
}

const DARWIN_NESTED_SEATBELT_EXIT = 71;
const DARWIN_NESTED_SEATBELT_MARKER = 'sandbox_apply: Operation not permitted';

let darwinNestedSeatbelt = false;

/** @internal */
export function getSandboxMode(): string {
  if (process.platform === 'linux') {
    return 'bwrap-seccomp';
  }
  if (process.platform === 'darwin') {
    return darwinNestedSeatbelt ? 'darwin-nested-inherited' : 'seatbelt';
  }
  if (process.platform === 'win32') {
    return 'windows-jail';
  }
  return 'none';
}

function canonicalizeDarwinPath(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return filePath;
  }
}

function collectPathAncestors(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const target of paths) {
    let cur = dirname(target);
    while (cur && cur !== '/' && cur !== '.') {
      seen.add(cur);
      const parent = dirname(cur);
      if (parent === cur) {
        break;
      }
      cur = parent;
    }
  }
  return [...seen].toSorted();
}

function buildDarwinSeatbeltLaunch(
  executable: string,
  arch: string,
  mode: 'interpret' | 'precompile' | 'run',
  cacheDir?: string,
) {
  const realExe = canonicalizeDarwinPath(executable);
  const realCache =
    cacheDir && mode !== 'interpret'
      ? canonicalizeDarwinPath(cacheDir)
      : undefined;

  const params: string[] = ['-D', `EXE=${realExe}`];
  const lines: string[] = [
    '(version 1)',
    '(deny default)',
    '(allow process-exec (literal (param "EXE")))',
    '(allow file-read* (literal (param "EXE")))',
    '(allow file-map-executable (literal (param "EXE")))',
  ];
  if (realCache) {
    params.push('-D', `CACHE=${realCache}`);
    lines.push('(allow file-read* (subpath (param "CACHE")))');
    if (mode === 'precompile') {
      lines.push('(allow file-write* (subpath (param "CACHE")))');
    }
  }

  const systemPaths = [
    '/usr/lib',
    '/System/Library/dyld',
    '/System/Cryptexes/OS',
    '/System/Volumes/Preboot/Cryptexes/OS',
  ];
  if (arch === 'x64') {
    systemPaths.push(
      '/System/Cryptexes/Rosetta',
      '/System/Volumes/Preboot/Cryptexes/Rosetta',
    );
  }

  // macOS dyld / libignition opens "/" as an openat root; literal "/" does not
  // allow reading files beneath "/" without explicit allow rules.
  lines.push('(allow file-read* (literal "/"))');
  const ancestors = collectPathAncestors([
    realExe,
    ...(realCache ? [realCache] : []),
    ...systemPaths,
  ]);
  for (let i = 0; i < ancestors.length; i += 1) {
    const key = `A${i}`;
    params.push('-D', `${key}=${ancestors[i] as string}`);
    lines.push(`(allow file-read-metadata (literal (param "${key}")))`);
  }

  for (const sysPath of systemPaths) {
    lines.push(
      `(allow file-read* (subpath "${sysPath}"))`,
      `(allow file-map-executable (subpath "${sysPath}"))`,
    );
  }
  lines.push('(allow sysctl-read)');

  const runnerArgs: string[] = [];
  if (mode === 'interpret') {
    runnerArgs.push('--interpret');
  } else if (realCache) {
    runnerArgs.push(
      mode === 'precompile' ? '--precompile' : '--cache',
      realCache,
    );
  }

  return {
    args: [...params, '-p', `${lines.join('\n')}\n`, realExe, ...runnerArgs],
    command: '/usr/bin/sandbox-exec',
  };
}

function buildModeArgs(
  mode: 'interpret' | 'precompile' | 'run',
  cacheDir?: string,
): string[] {
  if (mode === 'interpret') {
    return ['--interpret'];
  }
  if (cacheDir) {
    return [mode === 'precompile' ? '--precompile' : '--cache', cacheDir];
  }
  return [];
}

function buildLinuxBwrapLaunch(
  executable: string,
  mode: 'interpret' | 'precompile' | 'run',
  cacheDir?: string,
  seccompFd?: number,
) {
  // No PATH lookup, shell, writable scratch, /proc, /dev, network relay,
  // home, or fallback to running outside the jail. Guest invocations run as
  // nobody (65534:65534), scrubbed hostname, CWD /, outer --seccomp BPF, and
  // read-only /runner + /cache. Bind /cache before --remount-ro / because
  // bwrap creates mountpoints in argument order and --remount-ro / is
  // non-recursive (leaving only the precompile --bind writable).
  const args = [
    '--unshare-user',
    '--unshare-all',
    '--disable-userns',
    '--uid',
    '65534',
    '--gid',
    '65534',
    '--hostname',
    'sandbox',
    '--chdir',
    '/',
    '--cap-drop',
    'ALL',
    '--die-with-parent',
    '--new-session',
    '--clearenv',
    '--ro-bind',
    executable,
    '/runner',
  ];
  if (cacheDir && mode === 'run') {
    args.push('--ro-bind', cacheDir, '/cache');
  } else if (cacheDir && mode === 'precompile') {
    args.push('--bind', cacheDir, '/cache');
  }
  args.push('--remount-ro', '/');
  if (seccompFd !== undefined) {
    args.push('--seccomp', String(seccompFd));
  }
  args.push(
    '--',
    '/runner',
    ...buildModeArgs(mode, cacheDir ? '/cache' : undefined),
  );
  return {
    args,
    command: '/usr/bin/bwrap',
  };
}

export function launchCommand(
  platform: string,
  executable: string,
  options: LaunchCommandOptions = {},
) {
  const {
    arch = process.arch,
    cacheDir,
    darwinNestedSeatbelt: nestedSeatbelt = false,
    mode = 'run',
    seccompFd,
  } = options;
  if (platform === 'linux') {
    return buildLinuxBwrapLaunch(executable, mode, cacheDir, seccompFd);
  }
  if (platform === 'darwin') {
    if (!nestedSeatbelt) {
      return buildDarwinSeatbeltLaunch(executable, arch, mode, cacheDir);
    }
    return { args: buildModeArgs(mode, cacheDir), command: executable };
  }
  if (platform === 'win32') {
    return {
      args: ['--jail', ...buildModeArgs(mode, cacheDir)],
      command: executable,
    };
  }
  throw new Error('Unsupported standalone runner platform.');
}

function runnerPath(): string {
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const name = `run-${process.platform}-${process.arch}${suffix}`;
  let root: string;
  try {
    root = import.meta.resolve('run/package.json');
  } catch {
    // A copied dist directory has no installed package manifest.
    return fileURLToPath(new URL(`../bin/${name}`, import.meta.url));
  }
  return fileURLToPath(new URL(`dist/bin/${name}`, root));
}

function spawnRunner(
  executable: string,
  options: LaunchCommandOptions,
  ignoreStdio = false,
): ChildProcess {
  const useOuterSeccomp =
    process.platform === 'linux' && outerSeccompFilter !== undefined;
  const { command, args } = launchCommand(process.platform, executable, {
    ...options,
    ...(process.platform === 'darwin' ? { darwinNestedSeatbelt } : undefined),
    ...(useOuterSeccomp ? { seccompFd: 3 } : undefined),
  });
  const stdio: ('ignore' | 'pipe')[] = ignoreStdio
    ? ['ignore', 'ignore', 'pipe']
    : ['pipe', 'pipe', 'pipe'];
  if (useOuterSeccomp) {
    stdio.push('pipe');
  }
  const env: NodeJS.ProcessEnv = Object.create(null);
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    // Windows CreateProcessW with PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES
    // requires LOCALAPPDATA in the --jail launcher's environment to resolve the
    // AppContainer profile; the launcher passes an empty env block to the child.
    env.LOCALAPPDATA = process.env.LOCALAPPDATA;
  }
  const proc = spawn(command, args, {
    env,
    shell: false,
    stdio,
    windowsHide: true,
  });
  if (useOuterSeccomp && outerSeccompFilter !== undefined) {
    const seccompPipe = proc.stdio?.[3] as Writable | null | undefined;
    if (seccompPipe) {
      seccompPipe.on('error', () => {
        // Bwrap error/close handlers report launch failures.
      });
      seccompPipe.end(outerSeccompFilter);
    }
  }
  return proc;
}

const readyCacheDirs = new Map<string, string>();
const precompilingExecutables = new Set<string>();
const binaryHashes = new Map<string, string>();
const activeTempDirs = new Set<string>();
let precompileProcs = new Set<ChildProcess>();

function getBinaryKey(executable: string): string | undefined {
  const cached = binaryHashes.get(executable);
  if (cached !== undefined) {
    return cached;
  }
  try {
    // Wazero keys individual cache files by SHA-256 of the embedded Wasm,
    // wazero version, OS, arch, CPU features, and CRC32C. Keying the cache
    // directory by binary stat avoids reading ~6.5 MB on every cold start.
    const st = statSync(executable);
    const key = `${process.platform}-${process.arch}-${st.size}-${Math.trunc(st.mtimeMs)}`;
    binaryHashes.set(executable, key);
    return key;
  } catch {
    return undefined;
  }
}

function getPersistentCacheBase(): string | undefined {
  try {
    if (process.platform === 'win32') {
      const base = process.env.LOCALAPPDATA || tmpdir();
      return join(base, 'run-aot');
    }
    const base = process.env.XDG_CACHE_HOME || join(homedir(), '.cache');
    return join(base, 'run-aot');
  } catch {
    return undefined;
  }
}

function isPrivateOwnedDirectory(dir: string): boolean {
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

function isPrivateOwnedFile(filePath: string): boolean {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size <= 0) {
      return false;
    }
    if (
      process.platform !== 'win32' &&
      typeof process.getuid === 'function' &&
      st.uid !== process.getuid()
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function isTrustedCacheDir(baseDir: string, dir: string): boolean {
  if (!isPrivateOwnedDirectory(baseDir) || !isPrivateOwnedDirectory(dir)) {
    return false;
  }
  try {
    for (const entry of readdirSync(dir)) {
      if (!entry.startsWith('wazero-')) {
        continue;
      }
      const sub = join(dir, entry);
      if (!isPrivateOwnedDirectory(sub)) {
        continue;
      }
      for (const artifact of readdirSync(sub)) {
        if (isPrivateOwnedFile(join(sub, artifact))) {
          return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

function cleanupDir(dir: string): void {
  activeTempDirs.delete(dir);
  try {
    rmSync(dir, { force: true, recursive: true });
  } catch {
    // Best-effort cleanup on process exit or failed precompile.
  }
}

function pruneStaleStagingDirs(base: string): void {
  if (!isPrivateOwnedDirectory(base)) {
    return;
  }
  const cutoff = Date.now() - STALE_STAGING_MS;
  try {
    for (const entry of readdirSync(base)) {
      if (!entry.startsWith('staging-')) {
        continue;
      }
      const fullPath = join(base, entry);
      if (activeTempDirs.has(fullPath) || !isPrivateOwnedDirectory(fullPath)) {
        continue;
      }
      const st = lstatSync(fullPath);
      if (st.mtimeMs < cutoff) {
        cleanupDir(fullPath);
      }
    }
  } catch {
    // Best-effort pruning of abandoned staging directories.
  }
}

function resolveReadyCacheDir(executable: string): string | undefined {
  const cached = readyCacheDirs.get(executable);
  if (cached !== undefined) {
    if (isPrivateOwnedDirectory(cached)) {
      return cached;
    }
    readyCacheDirs.delete(executable);
  }
  const key = getBinaryKey(executable);
  const base = getPersistentCacheBase();
  if (key && base) {
    const persistentDir = join(base, key);
    if (isTrustedCacheDir(base, persistentDir)) {
      readyCacheDirs.set(executable, persistentDir);
      return persistentDir;
    }
  }
  return undefined;
}

// Pristine, never-used one-shot jailed processes that pre-load the AOT cache
// and instantiate the Wizer snapshot while waiting on stdin for a single job.
// They are never reused after handling an invocation.
interface StandbyEntry {
  alive: boolean;
  closed: Promise<number>;
  idleTimer: ReturnType<typeof setTimeout>;
  onEarlyStdout: () => void;
  onError: () => void;
  onStderrData: (chunk: Buffer) => void;
  onStdinError: () => void;
  proc: ChildProcess;
  resolveClosed: (code: number) => void;
  stderrBytes: number;
  stderrChunks: Buffer[];
}

const standbyPools = new Map<string, StandbyEntry[]>();

/** @internal */
export function getStandbyWorkerCount(): number {
  let count = 0;
  for (const pool of standbyPools.values()) {
    count += pool.length;
  }
  return count;
}

let exitCleanupRegistered = false;
function ensureExitCleanup(): void {
  if (exitCleanupRegistered) {
    return;
  }
  exitCleanupRegistered = true;
  process.once('exit', () => {
    for (const proc of precompileProcs) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // Ignore already-exited precompile children.
      }
    }
    precompileProcs = new Set();
    for (const pool of standbyPools.values()) {
      for (const entry of pool) {
        clearTimeout(entry.idleTimer);
        try {
          entry.proc.kill('SIGKILL');
        } catch {
          // Ignore already-exited standby children.
        }
      }
      pool.length = 0;
    }
    for (const dir of activeTempDirs) {
      cleanupDir(dir);
    }
  });
}

function getStandbyPoolLimit(): number {
  const raw = process.env.RUN_STANDBY_WORKERS;
  if (raw === undefined) {
    return STANDBY_POOL_SIZE;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    return STANDBY_POOL_SIZE;
  }
  return Math.min(MAX_STANDBY_POOL_SIZE, parsed);
}

function unrefStream(stream: Readable | Writable | null | undefined): void {
  const unrefable = stream as unknown as { unref?: () => void } | undefined;
  unrefable?.unref?.();
}

function refStream(stream: Readable | Writable | null | undefined): void {
  const refable = stream as unknown as { ref?: () => void } | undefined;
  refable?.ref?.();
}

function removeStandbyEntry(executable: string, entry: StandbyEntry): void {
  const pool = standbyPools.get(executable);
  if (!pool) {
    return;
  }
  const index = pool.indexOf(entry);
  if (index !== -1) {
    pool.splice(index, 1);
  }
}

function discardStandby(executable: string, entry: StandbyEntry): void {
  entry.alive = false;
  clearTimeout(entry.idleTimer);
  removeStandbyEntry(executable, entry);
  try {
    entry.proc.stdin?.destroy();
    entry.proc.kill('SIGKILL');
  } catch {
    // Ignore already-exited standby child.
  }
}

function isDarwinNestedSeatbeltFailure(
  code: number | null | undefined,
  stderrText: string,
): boolean {
  return (
    process.platform === 'darwin' &&
    code === DARWIN_NESTED_SEATBELT_EXIT &&
    stderrText.includes(DARWIN_NESTED_SEATBELT_MARKER)
  );
}

function discardStandbyPool(executable: string): void {
  const pool = standbyPools.get(executable);
  if (!pool) {
    return;
  }
  while (pool.length > 0) {
    const [entry] = pool;
    if (entry) {
      discardStandby(executable, entry);
    }
  }
}

function activateDarwinNestedSeatbeltFallback(executable: string): boolean {
  if (process.env.RUN_REQUIRE_SANDBOX === '1') {
    return false;
  }
  darwinNestedSeatbelt = true;
  discardStandbyPool(executable);
  return true;
}

function invalidateCache(executable: string): void {
  readyCacheDirs.delete(executable);
  binaryHashes.delete(executable);
  discardStandbyPool(executable);
}

function spawnStandby(executable: string, cacheDir: string): void {
  ensureExitCleanup();
  let proc: ChildProcess;
  try {
    proc = spawnRunner(executable, { cacheDir, mode: 'run' });
  } catch {
    return;
  }
  const { promise: closed, resolve: resolveClosed } =
    createPromiseWithResolvers<number>();
  const entry: StandbyEntry = {
    alive: true,
    closed,
    idleTimer: setTimeout(
      () => discardStandby(executable, entry),
      STANDBY_IDLE_MS,
    ),
    onEarlyStdout: () => discardStandby(executable, entry),
    onError: () => discardStandby(executable, entry),
    onStderrData: (chunk: Buffer) => {
      if (entry.stderrBytes >= MAX_LAUNCH_STDERR_BYTES) {
        return;
      }
      const slice = chunk.subarray(
        0,
        MAX_LAUNCH_STDERR_BYTES - entry.stderrBytes,
      );
      entry.stderrChunks.push(slice);
      entry.stderrBytes += slice.length;
    },
    onStdinError: () => discardStandby(executable, entry),
    proc,
    resolveClosed,
    stderrBytes: 0,
    stderrChunks: [],
  };
  entry.idleTimer.unref();
  // Register process error/close handlers before touching stdio streams so
  // EMFILE/ENFILE spawns (where Node leaves stdio null) cannot throw unhandled.
  proc.on('error', entry.onError);
  proc.once('close', code => {
    entry.alive = false;
    clearTimeout(entry.idleTimer);
    removeStandbyEntry(executable, entry);
    if (
      !darwinNestedSeatbelt &&
      isDarwinNestedSeatbeltFailure(
        code,
        Buffer.concat(entry.stderrChunks).toString('utf8'),
      )
    ) {
      activateDarwinNestedSeatbeltFallback(executable);
    }
    resolveClosed(code ?? -1);
  });
  if (!proc.stdin || !proc.stdout || !proc.stderr) {
    discardStandby(executable, entry);
    return;
  }
  proc.unref();
  unrefStream(proc.stdin);
  unrefStream(proc.stdout);
  unrefStream(proc.stderr);

  proc.stdin.on('error', entry.onStdinError);
  proc.stdout.once('data', entry.onEarlyStdout);
  proc.stderr.on('data', entry.onStderrData);
  proc.stderr.on('error', () => {
    // Diagnostic-only stream.
  });

  let pool = standbyPools.get(executable);
  if (!pool) {
    pool = [];
    standbyPools.set(executable, pool);
  }
  pool.push(entry);
}

function replenishStandby(executable: string, cacheDir: string): void {
  const limit = getStandbyPoolLimit();
  if (limit === 0) {
    return;
  }
  const pool = standbyPools.get(executable);
  const current = pool ? pool.length : 0;
  for (let i = current; i < limit; i += 1) {
    spawnStandby(executable, cacheDir);
  }
}

function startBackgroundPrecompile(executable: string): void {
  if (
    readyCacheDirs.has(executable) ||
    precompilingExecutables.has(executable)
  ) {
    return;
  }
  const key = getBinaryKey(executable);
  const base = getPersistentCacheBase();
  let stagingDir: string | undefined;
  let targetDir: string | undefined;
  let ephemeral = false;

  if (key && base) {
    try {
      mkdirSync(base, { mode: 0o700, recursive: true });
      pruneStaleStagingDirs(base);
      stagingDir = mkdtempSync(join(base, `staging-${key}-`));
      targetDir = join(base, key);
    } catch {
      stagingDir = undefined;
      targetDir = undefined;
    }
  }
  if (!stagingDir) {
    try {
      stagingDir = mkdtempSync(join(tmpdir(), 'run-aot-'));
      targetDir = stagingDir;
      ephemeral = true;
    } catch {
      return;
    }
  }

  activeTempDirs.add(stagingDir);
  precompilingExecutables.add(executable);
  ensureExitCleanup();

  let proc: ChildProcess;
  try {
    proc = spawnRunner(
      executable,
      { cacheDir: stagingDir, mode: 'precompile' },
      true,
    );
  } catch {
    precompilingExecutables.delete(executable);
    cleanupDir(stagingDir);
    return;
  }
  precompileProcs.add(proc);

  const precompileStderr: Buffer[] = [];
  let precompileStderrBytes = 0;
  let done = false;
  const finish = (ok: boolean, code?: number | null) => {
    if (done) {
      return;
    }
    done = true;
    precompileProcs.delete(proc);
    precompilingExecutables.delete(executable);
    if (!ok) {
      cleanupDir(stagingDir as string);
      if (
        !darwinNestedSeatbelt &&
        isDarwinNestedSeatbeltFailure(
          code,
          Buffer.concat(precompileStderr).toString('utf8'),
        ) &&
        activateDarwinNestedSeatbeltFallback(executable)
      ) {
        startBackgroundPrecompile(executable);
      }
      return;
    }
    if (!ephemeral && targetDir && base && stagingDir !== targetDir) {
      try {
        renameSync(stagingDir as string, targetDir);
        activeTempDirs.delete(stagingDir as string);
      } catch {
        // Another process may have published the same cache concurrently.
        cleanupDir(stagingDir as string);
        if (!isTrustedCacheDir(base, targetDir)) {
          return;
        }
      }
    }
    if (targetDir) {
      readyCacheDirs.set(executable, targetDir);
      replenishStandby(executable, targetDir);
    }
  };

  proc.once('error', () => finish(false));
  proc.once('close', code => finish(code === 0, code));
  proc.unref();
  if (proc.stderr) {
    unrefStream(proc.stderr);
    proc.stderr.on('data', (chunk: Buffer) => {
      if (precompileStderrBytes >= MAX_LAUNCH_STDERR_BYTES) {
        return;
      }
      const slice = chunk.subarray(
        0,
        MAX_LAUNCH_STDERR_BYTES - precompileStderrBytes,
      );
      precompileStderr.push(slice);
      precompileStderrBytes += slice.length;
    });
    proc.stderr.on('error', () => {
      // Diagnostic-only stream.
    });
  }
}

function claimStandby(executable: string): StandbyEntry | undefined {
  const pool = standbyPools.get(executable);
  if (!pool) {
    return undefined;
  }
  while (pool.length > 0) {
    const entry = pool.shift();
    if (
      entry &&
      entry.alive &&
      entry.proc.exitCode === null &&
      entry.proc.signalCode === null &&
      entry.proc.stdin &&
      entry.proc.stdout &&
      entry.proc.stderr
    ) {
      clearTimeout(entry.idleTimer);
      entry.proc.off('error', entry.onError);
      entry.proc.stdin.off('error', entry.onStdinError);
      entry.proc.stdout.off('data', entry.onEarlyStdout);
      entry.proc.stderr.off('data', entry.onStderrData);
      entry.proc.ref();
      refStream(entry.proc.stdin);
      refStream(entry.proc.stdout);
      refStream(entry.proc.stderr);
      return entry;
    }
  }
  return undefined;
}

export function createRuntimeWorker(): RuntimeWorker {
  // Defer spawn until all listeners, cancellation and the deadline are armed.
  // eslint-disable-next-line unicorn/prefer-event-target -- The transport implements the on/off contract used by the manager.
  const events = new EventEmitter();
  const reader = new FrameReader();
  let child: ChildProcess | undefined;
  let closed = Promise.resolve(0);
  let stopping = false;
  let ready = false;
  let receivedFrame = false;
  let usedCache = false;
  let activeExecutable = '';
  let lastRunFrame: Buffer | undefined;
  let retriedNestedSeatbelt = false;
  const retryRef: { start: ((runFrame: Buffer) => void) | undefined } = {
    start: undefined,
  };
  let stderrChunks: Buffer[] = [];
  let stderrBytes = 0;
  const queuedFrames: unknown[] = [];
  let queueHead = 0;
  let drainingFrames = false;
  let stdoutPaused = false;
  let closeCode: number | undefined;
  let stdoutEnded = false;

  const pendingQueuedCount = () => queuedFrames.length - queueHead;

  const launchFailure = (detail?: string) => {
    if (usedCache && activeExecutable) {
      usedCache = false;
      invalidateCache(activeExecutable);
      startBackgroundPrecompile(activeExecutable);
    }
    if (!stopping) {
      const stderrDetail =
        detail ??
        sanitizeDiagnostic(Buffer.concat(stderrChunks).toString('utf8'));
      events.emit('error', createLaunchError(stderrDetail || undefined));
    }
  };
  const fail = () => {
    if (!stopping) {
      events.emit('error', invalidFrame());
    }
  };

  function finalizeIfClosed() {
    if (closeCode === undefined || pendingQueuedCount() > 0) {
      return;
    }
    if (!receivedFrame) {
      const stderrText = Buffer.concat(stderrChunks).toString('utf8');
      if (
        !stopping &&
        !retriedNestedSeatbelt &&
        lastRunFrame !== undefined &&
        isDarwinNestedSeatbeltFailure(closeCode, stderrText)
      ) {
        if (activateDarwinNestedSeatbeltFallback(activeExecutable)) {
          retriedNestedSeatbelt = true;
          closeCode = undefined;
          stdoutEnded = false;
          stderrChunks = [];
          stderrBytes = 0;
          child = undefined;
          retryRef.start?.(lastRunFrame);
          return;
        }
        launchFailure(
          'Nested macOS Seatbelt sandbox blocked by RUN_REQUIRE_SANDBOX=1',
        );
        return;
      }
      launchFailure();
    } else if (!stopping && !ready) {
      events.emit('exit', closeCode);
    }
  }

  function deliverFrame(message: unknown) {
    if (stopping) {
      return;
    }
    if (ready) {
      fail();
      return;
    }
    if (!receivedFrame) {
      receivedFrame = true;
      stderrChunks = [];
    }
    ready = (message as { type?: unknown } | null)?.type === 'ready';
    events.emit('message', message);
  }

  function drainFrameQueue() {
    if (stopping) {
      queuedFrames.length = 0;
      queueHead = 0;
      drainingFrames = false;
      return;
    }
    if (queueHead < queuedFrames.length) {
      const next = queuedFrames[queueHead];
      queuedFrames[queueHead] = undefined;
      queueHead += 1;
      deliverFrame(next);
    }
    if (queueHead === queuedFrames.length) {
      queuedFrames.length = 0;
      queueHead = 0;
    } else if (queueHead >= 64) {
      queuedFrames.splice(0, queueHead);
      queueHead = 0;
    }
    if (stdoutPaused && pendingQueuedCount() <= FRAME_QUEUE_LOW_WATER) {
      stdoutPaused = false;
      child?.stdout?.resume();
    }
    if (pendingQueuedCount() > 0 && !stopping) {
      setImmediate(drainFrameQueue);
      return;
    }
    drainingFrames = false;
    if (stdoutEnded) {
      try {
        reader.finish();
      } catch {
        fail();
      }
    }
    finalizeIfClosed();
  }

  function wireProcess(
    proc: ChildProcess,
    closePromise: Promise<number>,
    onProcClose?: (code: number) => void,
  ) {
    child = proc;
    closed = closePromise;
    // Register process-level error and close listeners before inspecting stdio
    // streams so EMFILE/ENFILE spawns (null stdio in Node 22) fail cleanly.
    proc.once('close', code => {
      const resolvedCode = code ?? -1;
      onProcClose?.(resolvedCode);
      closeCode = resolvedCode;
      finalizeIfClosed();
    });
    proc.on('error', error => {
      if (receivedFrame) {
        fail();
      } else {
        launchFailure(sanitizeDiagnostic(error.message));
      }
    });
    if (!proc.stdin || !proc.stdout || !proc.stderr) {
      return proc;
    }
    proc.stdin.on('error', (error: NodeJS.ErrnoException) => {
      // Child may exit right after writing result+ready to stdout (or before
      // first frame, e.g. nested Seatbelt exit 71) while the host writes to
      // stdin. Let stdout/close determine the outcome with full stderr.
      if (error.code && BENIGN_STDIN_ERROR_CODES.has(error.code)) {
        return;
      }
      if (!receivedFrame) {
        launchFailure(sanitizeDiagnostic(error.message));
        return;
      }
      fail();
    });
    proc.stdout.on('error', fail);
    proc.stderr.on('error', () => {
      // Stderr is diagnostic-only and never part of the protocol.
    });
    proc.stderr.on('data', (chunk: Buffer) => {
      if (receivedFrame || stopping || stderrBytes >= MAX_LAUNCH_STDERR_BYTES) {
        return;
      }
      const slice = chunk.subarray(0, MAX_LAUNCH_STDERR_BYTES - stderrBytes);
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });
    proc.stdout.on('data', (chunk: Buffer) => {
      try {
        let deliveredNow = false;
        for (const message of reader.read(chunk)) {
          if (stopping) {
            return;
          }
          // Deliver the first frame immediately when idle; yield a turn between
          // coalesced frames so async host-call handlers observe each message
          // before subsequent frames (matching MessagePort semantics).
          if (!deliveredNow && !drainingFrames && pendingQueuedCount() === 0) {
            deliveredNow = true;
            deliverFrame(message);
          } else {
            queuedFrames.push(message);
            if (
              !stdoutPaused &&
              pendingQueuedCount() >= FRAME_QUEUE_HIGH_WATER
            ) {
              stdoutPaused = true;
              proc.stdout?.pause();
            }
            if (!drainingFrames) {
              drainingFrames = true;
              setImmediate(drainFrameQueue);
            }
          }
        }
      } catch {
        fail();
      }
    });
    proc.stdout.on('end', () => {
      stdoutEnded = true;
      if (!drainingFrames && pendingQueuedCount() === 0) {
        try {
          reader.finish();
        } catch {
          fail();
        }
      }
    });
    return proc;
  }

  function start(runFrame: Buffer) {
    lastRunFrame = runFrame;
    const executable = runnerPath();
    activeExecutable = executable;
    const cacheDir = resolveReadyCacheDir(executable);
    if (cacheDir) {
      usedCache = true;
      const standby = claimStandby(executable);
      if (standby) {
        ({ stderrChunks } = standby);
        ({ stderrBytes } = standby);
        wireProcess(standby.proc, standby.closed).stdin?.write(runFrame);
        setImmediate(() => replenishStandby(executable, cacheDir));
        return;
      }
      const proc = spawnRunner(executable, { cacheDir, mode: 'run' });
      const { promise, resolve } = createPromiseWithResolvers<number>();
      wireProcess(proc, promise, resolve).stdin?.write(runFrame);
      setImmediate(() => replenishStandby(executable, cacheDir));
      return;
    }

    // Empty AOT cache on disk: run this cold invocation immediately via the
    // Wizer-snapshotted interpreter (~25 ms, zero compilation wait) while
    // building the persistent AOT cache in the background for subsequent calls.
    usedCache = false;
    startBackgroundPrecompile(executable);
    const proc = spawnRunner(executable, { mode: 'interpret' });
    const { promise, resolve } = createPromiseWithResolvers<number>();
    wireProcess(proc, promise, resolve).stdin?.write(runFrame);
  }
  retryRef.start = start;

  return Object.assign(events, {
    postMessage(message: MainToWorkerMessage) {
      assertMainToWorkerMessage(message);
      if (stopping) {
        throw invalidFrame();
      }
      if (message.type === 'run') {
        if (child) {
          throw invalidFrame();
        }
        const { source, ...run } = message;
        const frame = encodeFrame({
          ...run,
          wrappedSource:
            message.sourceType === 'module' ? source : wrapUserCode(source),
        });
        start(frame);
        return;
      }
      if (!child || ready) {
        throw invalidFrame();
      }
      const frame = encodeFrame(message);
      if ((child.stdin?.writableLength ?? 0) + frame.length > MAX_FRAME) {
        throw new RunBridgeLimitError(
          `Queued worker input exceeds the ${MAX_FRAME} byte limit.`,
          { maxBytes: MAX_FRAME },
        );
      }
      child.stdin?.write(frame);
    },
    terminate() {
      stopping = true;
      queuedFrames.length = 0;
      queueHead = 0;
      if (child && child.exitCode === null && child.signalCode === null) {
        // Parent EOF independently cancels the reactor. A false kill result can
        // mean the child already exited; only 'close' releases the reservation.
        child.stdin?.destroy();
        try {
          if (!child.kill('SIGKILL')) {
            child.stdout?.destroy();
            child.stderr?.destroy();
          }
        } catch {
          child.stdout?.destroy();
          child.stderr?.destroy();
        }
      }
      return closed;
    },
  });
}
