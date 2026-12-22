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
import {
  MAX_SERIALIZED_ERROR_BYTES,
  RunBridgeLimitError,
  RunProtocolError,
} from '../errors.js';
import { createPromiseWithResolvers } from '../utils/promise-with-resolvers.js';
import { hasExactKeys, isPlainRecord } from '../utils/object-validation.js';
import { parseJson } from '../utils/parse-json.js';
import { wrapUserCode } from './guest-sources.js';
import { getStandbyWorkerBudget, onWorkerLimitChange } from './max-workers.js';
import { assertMainToWorkerMessage } from './protocol-validation.js';
import type { MainToWorkerMessage, WorkerRunMessage } from './protocol.js';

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
  mode?: 'interpret' | 'precompile' | 'run' | 'wasm';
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
// Seccomp BPF constants (0x80000000, 0x00050001, 0x7fff0000, 0xc000003e, 0xc00000b7, 0x40000000).
const BPF_LD_W_ABS = 0x20;
const BPF_JMP_JEQ_K = 0x15;
const BPF_JMP_JSET_K = 0x45;
const BPF_RET_K = 0x06;
const SECCOMP_RET_KILL_PROCESS = 2_147_483_648;
const SECCOMP_RET_ERRNO_EPERM = 327_681;
const SECCOMP_RET_ALLOW = 2_147_418_112;
const AUDIT_ARCH_X86_64 = 3_221_225_534;
const AUDIT_ARCH_AARCH64 = 3_221_225_655;
const X32_SYSCALL_BIT = 1_073_741_824;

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
  const checkX32 = arch === 'x64';
  const total = 4 + (checkX32 ? 2 : 0) + n + 2;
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
  // On x86_64 kernels with CONFIG_X86_X32_ABI=y, x32 syscalls share
  // AUDIT_ARCH_X86_64 with bit 30 (__X32_SYSCALL_BIT) set. Reject all x32
  // syscalls so callers cannot bypass the exact-match denylist.
  if (checkX32) {
    emit(BPF_JMP_JSET_K, 0, 1, X32_SYSCALL_BIT);
    emit(BPF_RET_K, 0, 0, SECCOMP_RET_KILL_PROCESS);
  }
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

// The message kind isn't known until the body arrives. Allow the largest
// configured field with worst-case JSON escaping, plus 8 KiB for the escaped
// 1 KiB binding name, generated IDs, counters and envelope. Exact per-kind
// limits are checked by the protocol validator after decoding.
type FrameLimits = Pick<
  WorkerRunMessage['options'],
  'maxHostFunctionInputBytes' | 'maxConsoleOutputBytes' | 'maxResultBytes'
>;

// Frames are length-prefixed, not line-delimited. Hold at most one partial
// frame. Reject oversized announcements before allocating or parsing a body.
export class FrameReader {
  private readonly maxBytes: number;
  private readonly header = Buffer.alloc(4);
  private headerBytes = 0;
  private body: Buffer | undefined;
  private offset = 0;
  private readonly decoder = new TextDecoder('utf-8', { fatal: true });

  constructor(limits?: FrameLimits) {
    this.maxBytes = limits
      ? Math.min(
          MAX_FRAME,
          8192 +
            Math.max(
              MAX_SERIALIZED_ERROR_BYTES,
              6 * limits.maxHostFunctionInputBytes,
              6 * limits.maxConsoleOutputBytes,
              6 * limits.maxResultBytes,
            ),
        )
      : MAX_FRAME;
  }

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
        if (!size || size > this.maxBytes) {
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

// Count the validated, plain protocol data before allocating escaped JSON.
// A code unit can expand to six bytes, so raw UTF-8 length alone isn't enough.
function stringBytes(text: string, remaining: number): number {
  if (text.length + 2 > remaining) {
    throw invalidFrame();
  }
  let bytes = Buffer.byteLength(text) + 2;
  if (/["\\\p{Cc}\p{Cs}]/u.test(text)) {
    for (const character of text) {
      const code = character.codePointAt(0) as number;
      if (character === '"' || character === '\\') {
        bytes += 1;
      } else if (code < 32) {
        bytes += '\b\t\n\f\r'.includes(character) ? 1 : 5;
      } else if (code >= 55_296 && code <= 57_343) {
        // JSON.stringify escapes lone surrogates; Buffer counted U+FFFD.
        bytes += 3;
      }
      if (bytes > remaining) {
        throw invalidFrame();
      }
    }
  }
  return bytes;
}

/** @internal */
export function measureJsonBytes(value: unknown, limit = MAX_FRAME): number {
  let bytes = 0;
  function count(item: unknown): void {
    if (typeof item === 'string') {
      bytes += stringBytes(item, limit - bytes);
    } else if (Array.isArray(item)) {
      bytes += 2 + Math.max(0, item.length - 1);
      for (const entry of item) {
        count(entry ?? null);
      }
    } else if (item !== null && typeof item === 'object') {
      bytes += 2;
      let comma = 0;
      for (const [key, entry] of Object.entries(item)) {
        if (entry !== undefined) {
          bytes += comma + stringBytes(key, limit - bytes) + 1;
          comma = 1;
          count(entry);
        }
      }
    } else {
      bytes += String(item).length;
    }
    if (bytes > limit) {
      throw invalidFrame();
    }
  }
  count(value);
  return bytes;
}

export function encodeFrame(value: unknown): Buffer {
  measureJsonBytes(value);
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
  mode: 'interpret' | 'precompile' | 'run' | 'wasm',
  cacheDir?: string,
) {
  const realExe = canonicalizeDarwinPath(executable);
  const realCache =
    cacheDir && mode !== 'interpret' && mode !== 'wasm'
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
  // Allow only the specific hardware/OS sysctls needed by Go runtime and dyld
  // (denying process-table enumeration like kern.proc.all / kern.procargs2).
  lines.push(
    '(allow sysctl-read',
    '  (sysctl-name "hw.activecpu")',
    '  (sysctl-name "hw.busfrequency")',
    '  (sysctl-name "hw.byteorder")',
    '  (sysctl-name "hw.cacheconfig")',
    '  (sysctl-name "hw.cachelinesize")',
    '  (sysctl-name "hw.cachesize")',
    '  (sysctl-name "hw.cpufamily")',
    '  (sysctl-name "hw.cpusubtype")',
    '  (sysctl-name "hw.cputype")',
    '  (sysctl-name "hw.l1dcachesize")',
    '  (sysctl-name "hw.l1icachesize")',
    '  (sysctl-name "hw.l2cachesize")',
    '  (sysctl-name "hw.l3cachesize")',
    '  (sysctl-name "hw.logicalcpu")',
    '  (sysctl-name "hw.logicalcpu_max")',
    '  (sysctl-name "hw.machine")',
    '  (sysctl-name "hw.memsize")',
    '  (sysctl-name "hw.model")',
    '  (sysctl-name "hw.ncpu")',
    '  (sysctl-name "hw.packages")',
    '  (sysctl-name "hw.pagesize")',
    '  (sysctl-name "hw.pagesize32")',
    '  (sysctl-name "hw.pagesize_compat")',
    '  (sysctl-name "hw.physicalcpu")',
    '  (sysctl-name "hw.physicalcpu_max")',
    '  (sysctl-name "hw.tbfrequency")',
    '  (sysctl-name-prefix "hw.optional.")',
    '  (sysctl-name "kern.hostname")',
    '  (sysctl-name "kern.maxfilesperproc")',
    '  (sysctl-name "kern.osproductversion")',
    '  (sysctl-name "kern.osrelease")',
    '  (sysctl-name "kern.ostype")',
    '  (sysctl-name "kern.osversion")',
    '  (sysctl-name "kern.version")',
    '  (sysctl-name "machdep.cpu.brand_string")',
    '  (sysctl-name-prefix "machdep.cpu.features")',
    '  (sysctl-name "security.mac.sandbox.sentinel")',
    '  (sysctl-name "vm.pagesize"))',
  );

  const runnerArgs: string[] = [];
  if (mode === 'interpret') {
    runnerArgs.push('--interpret');
  } else if (mode === 'wasm') {
    runnerArgs.push('--wasm');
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
  mode: 'interpret' | 'precompile' | 'run' | 'wasm',
  cacheDir?: string,
): string[] {
  if (mode === 'interpret') {
    return ['--interpret'];
  }
  if (mode === 'wasm') {
    return ['--wasm'];
  }
  if (cacheDir) {
    return [mode === 'precompile' ? '--precompile' : '--cache', cacheDir];
  }
  return [];
}

function buildLinuxBwrapLaunch(
  executable: string,
  mode: 'interpret' | 'precompile' | 'run' | 'wasm',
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
  const useDarwinNestedFallback =
    process.platform === 'darwin' &&
    darwinNestedSeatbelt &&
    process.env.RUN_REQUIRE_SANDBOX !== '1';
  const { command, args } = launchCommand(process.platform, executable, {
    ...options,
    ...(process.platform === 'darwin'
      ? { darwinNestedSeatbelt: useDarwinNestedFallback }
      : undefined),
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
      // Never fall back to a potentially shared tmpdir() on Windows where
      // POSIX ownership checks do not apply; return undefined to force a
      // process-private ephemeral mkdtempSync cache directory instead.
      const base = process.env.LOCALAPPDATA;
      return base ? join(base, 'run-aot') : undefined;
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
type StandbyState = 'warming' | 'claimed' | 'discarded';

interface StandbyEntry {
  claimedBySentinel: string | undefined;
  closed: Promise<number>;
  earlyStdoutBytes: number;
  idleTimer: ReturnType<typeof setTimeout>;
  onClose: (code: number | null) => void;
  onEarlyStdout: (chunk: Buffer) => void;
  onError: () => void;
  onStderrData: (chunk: Buffer) => void;
  onStderrError: () => void;
  onStdinError: () => void;
  onStdoutError: () => void;
  proc: ChildProcess;
  resolveClosed: (code: number) => void;
  readonly standbyId: symbol;
  state: StandbyState;
  stderrBytes: number;
  stderrChunks: Buffer[];
  stdinBytesWritten: number;
  readonly usedSeatbelt: boolean;
}

const standbyPools = new Map<string, StandbyEntry[]>();
const claimedChildren = new WeakSet<ChildProcess>();

/** @internal */
export function getStandbyWorkerCount(): number {
  let count = 0;
  for (const pool of standbyPools.values()) {
    count += pool.length;
  }
  return count;
}

// Never signal a ChildProcess without a valid positive PID: after a failed
// spawn (e.g. EMFILE/ENFILE), Node leaves proc.pid undefined while the handle
// is still live, and proc.kill('SIGKILL') would signal PID 0 (the host group).
function killChildProcess(proc: ChildProcess): boolean {
  if (typeof proc.pid !== 'number' || proc.pid <= 0) {
    return false;
  }
  try {
    return proc.kill('SIGKILL');
  } catch {
    return false;
  }
}

let exitCleanupRegistered = false;
function ensureExitCleanup(): void {
  if (exitCleanupRegistered) {
    return;
  }
  exitCleanupRegistered = true;
  process.once('exit', () => {
    for (const proc of precompileProcs) {
      killChildProcess(proc);
    }
    precompileProcs = new Set();
    for (const pool of standbyPools.values()) {
      for (const entry of pool) {
        if (entry.state === 'warming') {
          entry.state = 'discarded';
          clearTimeout(entry.idleTimer);
          killChildProcess(entry.proc);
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

const TERMINATE_FALLBACK_MS = 5000;
// Sending a signal does not free a process slot. Count discarded workers until
// exit, including when a foreground call arrives during idle-pool teardown.
const retiring = new Set<Promise<number>>();

function stopBackgroundWorker(proc: ChildProcess): void {
  if (!proc.pid || proc.exitCode !== null || proc.signalCode !== null) {
    return;
  }
  const { promise, resolve } = createPromiseWithResolvers<number>();
  retiring.add(promise);
  const finish = (code: number | null) => {
    retiring.delete(promise);
    resolve(code ?? -1);
  };
  const timer = setTimeout(() => {
    killChildProcess(proc);
    finish(-1);
  }, TERMINATE_FALLBACK_MS);
  timer.unref();
  proc.once('close', code => {
    clearTimeout(timer);
    finish(code);
  });
  proc.stdin?.destroy();
  killChildProcess(proc);
}

function discardStandby(executable: string, entry: StandbyEntry): void {
  if (entry.state !== 'warming') {
    return;
  }
  entry.state = 'discarded';
  clearTimeout(entry.idleTimer);
  removeStandbyEntry(executable, entry);
  stopBackgroundWorker(entry.proc);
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
    const entry = pool.pop();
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

function invalidateCache(executable: string, removeCorruptDir = false): void {
  const previousDir = readyCacheDirs.get(executable);
  readyCacheDirs.delete(executable);
  binaryHashes.delete(executable);
  discardStandbyPool(executable);
  if (removeCorruptDir && previousDir && isPrivateOwnedDirectory(previousDir)) {
    cleanupDir(previousDir);
  }
}

function spawnStandby(executable: string, cacheDir: string): void {
  ensureExitCleanup();
  const usedSeatbelt =
    process.platform === 'darwin' &&
    (!darwinNestedSeatbelt || process.env.RUN_REQUIRE_SANDBOX === '1');
  let proc: ChildProcess;
  try {
    proc = spawnRunner(executable, { cacheDir, mode: 'run' });
  } catch {
    return;
  }
  const { promise: closed, resolve: resolveClosed } =
    createPromiseWithResolvers<number>();
  const entry: StandbyEntry = {
    claimedBySentinel: undefined,
    closed,
    earlyStdoutBytes: 0,
    idleTimer: setTimeout(
      () => discardStandby(executable, entry),
      STANDBY_IDLE_MS,
    ),
    onClose: code => {
      if (entry.state !== 'warming') {
        return;
      }
      entry.state = 'discarded';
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
    },
    onEarlyStdout: (chunk: Buffer) => {
      entry.earlyStdoutBytes += chunk.length;
      discardStandby(executable, entry);
    },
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
    onStderrError: () => {
      // Diagnostic-only stream.
    },
    onStdinError: () => discardStandby(executable, entry),
    onStdoutError: () => discardStandby(executable, entry),
    proc,
    resolveClosed,
    standbyId: Symbol('run.standby-worker'),
    state: 'warming',
    stderrBytes: 0,
    stderrChunks: [],
    stdinBytesWritten: 0,
    usedSeatbelt,
  };
  entry.idleTimer.unref();
  // Register process error/close handlers before touching stdio streams so
  // EMFILE/ENFILE spawns (where Node leaves stdio null) cannot throw unhandled.
  proc.on('error', entry.onError);
  proc.once('close', entry.onClose);
  if (!proc.stdin || !proc.stdout || !proc.stderr) {
    // Failed spawn (e.g. EMFILE/ENFILE) leaves stdio null and proc.pid
    // undefined; mark dead without signaling PID 0.
    discardStandby(executable, entry);
    return;
  }
  proc.unref();
  unrefStream(proc.stdin);
  unrefStream(proc.stdout);
  unrefStream(proc.stderr);

  proc.stdin.on('error', entry.onStdinError);
  proc.stdout.once('data', entry.onEarlyStdout);
  proc.stdout.on('error', entry.onStdoutError);
  proc.stderr.on('data', entry.onStderrData);
  proc.stderr.on('error', entry.onStderrError);

  let pool = standbyPools.get(executable);
  if (!pool) {
    pool = [];
    standbyPools.set(executable, pool);
  }
  pool.push(entry);
}

function backgroundWorkerCount(): number {
  return getStandbyWorkerCount() + precompileProcs.size + retiring.size;
}

function trimBackgroundWorkers(limit: number): void {
  let excess = getStandbyWorkerCount() + precompileProcs.size - limit;
  for (const [executable, pool] of standbyPools) {
    while (excess > 0 && pool.length > 0) {
      const entry = pool.at(-1);
      if (entry) {
        discardStandby(executable, entry);
      }
      excess -= 1;
    }
  }
  for (const proc of precompileProcs) {
    if (excess <= 0) {
      break;
    }
    precompileProcs.delete(proc);
    stopBackgroundWorker(proc);
    excess -= 1;
  }
}

onWorkerLimitChange(() => trimBackgroundWorkers(getStandbyWorkerBudget()));

/** Reclaim speculative processes before denying foreground work. @internal */
export function reclaimBackgroundWorkers(
  limit = 0,
): Promise<number[]> | undefined {
  trimBackgroundWorkers(limit);
  if (backgroundWorkerCount() > limit) {
    return Promise.all(retiring);
  }
  return undefined;
}

function replenishStandby(executable: string, cacheDir: string): void {
  if (readyCacheDirs.get(executable) !== cacheDir) {
    discardStandbyPool(executable);
    return;
  }
  const budget = getStandbyWorkerBudget();
  const limit = getStandbyPoolLimit();
  trimBackgroundWorkers(Math.min(budget, limit + precompileProcs.size));
  const remaining = Math.min(
    limit - getStandbyWorkerCount(),
    budget - backgroundWorkerCount(),
  );
  for (let i = 0; i < remaining; i += 1) {
    spawnStandby(executable, cacheDir);
  }
}

function startBackgroundPrecompile(executable: string): void {
  if (
    readyCacheDirs.has(executable) ||
    precompilingExecutables.has(executable) ||
    backgroundWorkerCount() >= getStandbyWorkerBudget()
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
      if (isPrivateOwnedDirectory(base)) {
        pruneStaleStagingDirs(base);
        stagingDir = mkdtempSync(join(base, `staging-${key}-`));
        targetDir = join(base, key);
      }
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

  const launchedWithSeatbelt =
    process.platform === 'darwin' &&
    !darwinNestedSeatbelt &&
    process.env.RUN_REQUIRE_SANDBOX !== '1';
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
    const cancelled = !precompileProcs.delete(proc);
    precompilingExecutables.delete(executable);
    if (cancelled || !ok) {
      cleanupDir(stagingDir as string);
      if (
        !cancelled &&
        launchedWithSeatbelt &&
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
    let publishedDir = targetDir;
    if (!ephemeral && targetDir && base && stagingDir !== targetDir) {
      try {
        renameSync(stagingDir as string, targetDir);
        activeTempDirs.delete(stagingDir as string);
      } catch {
        if (isTrustedCacheDir(base, targetDir)) {
          // Another process published a valid cache concurrently.
          cleanupDir(stagingDir as string);
        } else {
          // Existing target is corrupt/partial or locked (e.g. Windows EEXIST).
          // Attempt one safe replacement if we own it; otherwise keep our
          // verified stagingDir as an ephemeral cache to avoid looping.
          let replaced = false;
          if (isPrivateOwnedDirectory(targetDir)) {
            cleanupDir(targetDir);
            try {
              renameSync(stagingDir as string, targetDir);
              activeTempDirs.delete(stagingDir as string);
              replaced = true;
            } catch {
              replaced = false;
            }
          }
          if (!replaced) {
            publishedDir = stagingDir;
          }
        }
      }
    }
    if (publishedDir) {
      readyCacheDirs.set(executable, publishedDir);
      replenishStandby(executable, publishedDir);
    }
  };

  proc.on('error', () => {
    if (!proc.pid) {
      finish(false);
    }
  });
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

function isClaimableStandby(entry: StandbyEntry): boolean {
  const requireSeatbelt =
    process.platform === 'darwin' && process.env.RUN_REQUIRE_SANDBOX === '1';
  if (
    entry.state !== 'warming' ||
    entry.claimedBySentinel !== undefined ||
    entry.earlyStdoutBytes !== 0 ||
    entry.stdinBytesWritten !== 0 ||
    (requireSeatbelt && !entry.usedSeatbelt) ||
    claimedChildren.has(entry.proc)
  ) {
    return false;
  }
  return (
    typeof entry.proc.pid === 'number' &&
    entry.proc.pid > 0 &&
    entry.proc.exitCode === null &&
    entry.proc.signalCode === null &&
    entry.proc.stdin !== null &&
    !entry.proc.stdin.destroyed &&
    entry.proc.stdout !== null &&
    !entry.proc.stdout.readableEnded &&
    entry.proc.stderr !== null
  );
}

function claimStandby(
  executable: string,
  sentinel: string,
): StandbyEntry | undefined {
  const pool = standbyPools.get(executable);
  if (!pool) {
    return undefined;
  }
  while (pool.length > 0) {
    const entry = pool.shift();
    if (!entry) {
      continue;
    }
    if (
      isClaimableStandby(entry) &&
      entry.proc.stdin &&
      entry.proc.stdout &&
      entry.proc.stderr
    ) {
      entry.state = 'claimed';
      entry.claimedBySentinel = sentinel;
      claimedChildren.add(entry.proc);
      clearTimeout(entry.idleTimer);
      entry.proc.off('close', entry.onClose);
      entry.proc.off('error', entry.onError);
      entry.proc.stdin.off('error', entry.onStdinError);
      entry.proc.stdout.off('data', entry.onEarlyStdout);
      entry.proc.stdout.off('error', entry.onStdoutError);
      entry.proc.stderr.off('data', entry.onStderrData);
      entry.proc.stderr.off('error', entry.onStderrError);
      entry.proc.ref();
      refStream(entry.proc.stdin);
      refStream(entry.proc.stdout);
      refStream(entry.proc.stderr);
      return entry;
    }
    discardStandby(executable, entry);
  }
  return undefined;
}

export function createRuntimeWorker(): RuntimeWorker {
  // Defer spawn until all listeners, cancellation and the deadline are armed.
  // eslint-disable-next-line unicorn/prefer-event-target -- The transport implements the on/off contract used by the manager.
  const events = new EventEmitter();
  let limits: FrameLimits;
  let reader: FrameReader;
  let child: ChildProcess | undefined;
  let boundInvocationId: string | undefined;
  let boundSentinel: string | undefined;
  let expectedHostSeq = 1;
  let expectedWorkerSeq = 1;
  let closed = Promise.resolve(0);
  let stopping = false;
  let launchFailed = false;
  let ready = false;
  let receivedFrame = false;
  let usedCache = false;
  let activeExecutable = '';
  let lastRunFrame: Buffer | undefined;
  let retriedNestedSeatbelt = false;
  const retryRef: {
    start: ((runFrame: Buffer, sentinel: string) => void) | undefined;
  } = {
    start: undefined,
  };
  let stderrChunks: Buffer[] = [];
  let stderrBytes = 0;
  const queuedFrames: unknown[] = [];
  let queueHead = 0;
  let drainingFrames = false;
  let stdoutPaused = false;
  let closeCode: number | undefined;
  let closeSignal: NodeJS.Signals | null = null;
  let stdoutEnded = false;

  const pendingQueuedCount = () => queuedFrames.length - queueHead;

  const launchFailure = (detail?: string, allowCacheInvalidation = true) => {
    if (stopping || launchFailed) {
      return;
    }
    launchFailed = true;
    if (allowCacheInvalidation && usedCache && activeExecutable) {
      usedCache = false;
      invalidateCache(activeExecutable);
      startBackgroundPrecompile(activeExecutable);
    }
    const stderrDetail =
      detail ??
      sanitizeDiagnostic(Buffer.concat(stderrChunks).toString('utf8'));
    events.emit('error', createLaunchError(stderrDetail || undefined));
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
      if (stopping) {
        return;
      }
      const stderrText = Buffer.concat(stderrChunks).toString('utf8');
      if (
        !retriedNestedSeatbelt &&
        lastRunFrame !== undefined &&
        boundSentinel !== undefined &&
        isDarwinNestedSeatbeltFailure(closeCode, stderrText)
      ) {
        if (activateDarwinNestedSeatbeltFallback(activeExecutable)) {
          retriedNestedSeatbelt = true;
          closeCode = undefined;
          closeSignal = null;
          stdoutEnded = false;
          stdoutPaused = false;
          reader = new FrameReader(limits);
          stderrChunks = [];
          stderrBytes = 0;
          child = undefined;
          queuedFrames.length = 0;
          queueHead = 0;
          drainingFrames = false;
          expectedWorkerSeq = 1;
          try {
            retryRef.start?.(lastRunFrame, boundSentinel);
          } catch (error) {
            launchFailure(
              sanitizeDiagnostic(
                error instanceof Error ? error.message : String(error),
              ),
              false,
            );
          }
          return;
        }
        launchFailure(
          'Nested macOS Seatbelt sandbox blocked by RUN_REQUIRE_SANDBOX=1',
          false,
        );
        return;
      }
      // Do not blame the AOT cache when a child died by signal (e.g. external SIGKILL).
      launchFailure(undefined, closeSignal === null);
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
    if (
      typeof message !== 'object' ||
      message === null ||
      Array.isArray(message)
    ) {
      fail();
      return;
    }
    const envelope = message as {
      frameSeq?: unknown;
      invocationId?: unknown;
      sentinel?: unknown;
      type?: unknown;
    };
    if (
      boundInvocationId === undefined ||
      boundSentinel === undefined ||
      envelope.invocationId !== boundInvocationId ||
      envelope.sentinel !== boundSentinel ||
      envelope.frameSeq !== expectedWorkerSeq
    ) {
      fail();
      return;
    }
    expectedWorkerSeq += 1;
    if (!receivedFrame) {
      receivedFrame = true;
      lastRunFrame = undefined;
      if (usedCache && activeExecutable && stderrBytes > 0) {
        const startupStderr = Buffer.concat(stderrChunks).toString('utf8');
        if (startupStderr.includes('run-aot-cache-miss')) {
          usedCache = false;
          invalidateCache(activeExecutable, true);
          startBackgroundPrecompile(activeExecutable);
        }
      }
      stderrChunks = [];
      stderrBytes = 0;
    }
    ready = envelope.type === 'ready';
    if (ready && pendingQueuedCount() > 0) {
      fail();
      return;
    }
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
    let closeResolved = false;
    const resolveCloseOnce = (code: number) => {
      if (closeResolved) {
        return;
      }
      closeResolved = true;
      onProcClose?.(code);
    };
    // Register process-level error and close listeners before inspecting stdio
    // streams so EMFILE/ENFILE spawns (null stdio in Node 22) fail cleanly.
    proc.once('close', (code, signal) => {
      const resolvedCode = code ?? -1;
      resolveCloseOnce(resolvedCode);
      closeCode = resolvedCode;
      closeSignal = signal;
      finalizeIfClosed();
    });
    proc.on('error', error => {
      if (typeof proc.pid !== 'number' || proc.pid <= 0) {
        resolveCloseOnce(-1);
      }
      if (receivedFrame) {
        fail();
      } else {
        launchFailure(sanitizeDiagnostic(error.message), false);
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
        const frames = [...reader.read(chunk)];
        if (frames.length === 0 || stopping) {
          return;
        }
        const deliverFirstNow = !drainingFrames && pendingQueuedCount() === 0;
        const startIndex = deliverFirstNow ? 1 : 0;
        // Enqueue any trailing frames BEFORE delivering frames[0] so that if
        // frames[0] is 'ready', deliverFrame sees pendingQueuedCount() > 0 and
        // fails closed instead of letting synchronous termination drop them.
        for (let i = startIndex; i < frames.length; i += 1) {
          queuedFrames.push(frames[i]);
        }
        if (deliverFirstNow) {
          deliverFrame(frames[0]);
        }
        if (stopping) {
          queuedFrames.length = 0;
          queueHead = 0;
          return;
        }
        if (!stdoutPaused && pendingQueuedCount() >= FRAME_QUEUE_HIGH_WATER) {
          stdoutPaused = true;
          proc.stdout?.pause();
        }
        if (pendingQueuedCount() > 0 && !drainingFrames) {
          drainingFrames = true;
          setImmediate(drainFrameQueue);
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

  async function startAfterReclaim(draining: Promise<number[]>) {
    await draining;
    if (!stopping && lastRunFrame && boundSentinel) {
      try {
        retryRef.start?.(lastRunFrame, boundSentinel);
      } catch {
        launchFailure(undefined, false);
      }
    }
  }

  function start(runFrame: Buffer, sentinel: string) {
    lastRunFrame = runFrame;
    const executable = runnerPath();
    activeExecutable = executable;
    const cacheDir = resolveReadyCacheDir(executable);
    // Transfer a pristine process directly into the foreground reservation.
    // Only a fresh spawn needs to wait for a displaced warm process to close.
    const standby = cacheDir ? claimStandby(executable, sentinel) : undefined;
    if (backgroundWorkerCount() > 0) {
      const budget = getStandbyWorkerBudget();
      if (standby) {
        trimBackgroundWorkers(budget);
      } else {
        const draining = reclaimBackgroundWorkers(budget);
        if (draining) {
          startAfterReclaim(draining);
          return;
        }
      }
    }
    if (cacheDir) {
      usedCache = true;
      if (standby) {
        stderrChunks = standby.stderrChunks.map(chunk => Buffer.from(chunk));
        ({ stderrBytes } = standby);
        standby.stdinBytesWritten += runFrame.length;
        wireProcess(
          standby.proc,
          standby.closed,
          standby.resolveClosed,
        ).stdin?.write(runFrame);
        setImmediate(() => replenishStandby(executable, cacheDir));
        return;
      }
      const proc = spawnRunner(executable, { cacheDir, mode: 'run' });
      if (claimedChildren.has(proc)) {
        throw invalidFrame();
      }
      claimedChildren.add(proc);
      const { promise, resolve } = createPromiseWithResolvers<number>();
      wireProcess(proc, promise, resolve).stdin?.write(runFrame);
      setImmediate(() => replenishStandby(executable, cacheDir));
      return;
    }

    // Empty AOT cache on disk: run this cold invocation immediately via the
    // Wizer-snapshotted interpreter (~25 ms, zero compilation wait) while
    // building the persistent AOT cache in the background for subsequent calls.
    usedCache = false;
    const proc = spawnRunner(executable, { mode: 'interpret' });
    if (claimedChildren.has(proc)) {
      throw invalidFrame();
    }
    claimedChildren.add(proc);
    const { promise, resolve } = createPromiseWithResolvers<number>();
    wireProcess(proc, promise, resolve).stdin?.write(runFrame);
    setImmediate(() => {
      if (!stopping) {
        startBackgroundPrecompile(executable);
      }
    });
  }
  retryRef.start = start;

  return Object.assign(events, {
    postMessage(message: MainToWorkerMessage) {
      assertMainToWorkerMessage(message);
      if (stopping) {
        throw invalidFrame();
      }
      if (message.type === 'run') {
        if (
          child ||
          lastRunFrame ||
          boundInvocationId !== undefined ||
          boundSentinel !== undefined ||
          message.frameSeq !== 1
        ) {
          throw invalidFrame();
        }
        boundInvocationId = message.invocationId;
        boundSentinel = message.sentinel;
        expectedHostSeq = 2;
        limits = message.options;
        reader = new FrameReader(limits);
        const { source, ...run } = message;
        const frame = encodeFrame({
          ...run,
          wrappedSource:
            message.sourceType === 'module' ? source : wrapUserCode(source),
        });
        start(frame, boundSentinel);
        return;
      }
      if (
        !child ||
        ready ||
        message.invocationId !== boundInvocationId ||
        message.sentinel !== boundSentinel ||
        message.frameSeq !== expectedHostSeq
      ) {
        throw invalidFrame();
      }
      expectedHostSeq += 1;
      const frame = encodeFrame(message);
      if ((child.stdin?.writableLength ?? 0) + frame.length > MAX_FRAME) {
        throw new RunBridgeLimitError(
          `Queued worker input exceeds the ${MAX_FRAME} byte limit.`,
          { maxBytes: MAX_FRAME },
        );
      }
      child.stdin?.write(frame);
    },
    async terminate() {
      stopping = true;
      lastRunFrame = undefined;
      queuedFrames.length = 0;
      queueHead = 0;
      const activeChild = child;
      if (
        activeChild &&
        activeChild.exitCode === null &&
        activeChild.signalCode === null
      ) {
        // Parent EOF independently cancels the reactor. Never signal without a
        // valid positive PID (a failed EMFILE spawn leaves pid undefined).
        activeChild.stdin?.destroy();
        if (!killChildProcess(activeChild)) {
          activeChild.stdout?.destroy();
          activeChild.stderr?.destroy();
        }
      }
      // Guard against a wedged OS child whose 'close' event never arrives so
      // invocation slots and memory reservations cannot be held indefinitely.
      const fallback = createPromiseWithResolvers<number>();
      const timer = setTimeout(() => {
        if (activeChild) {
          killChildProcess(activeChild);
          activeChild.stdin?.destroy();
          activeChild.stdout?.destroy();
          activeChild.stderr?.destroy();
        }
        fallback.resolve(-1);
      }, TERMINATE_FALLBACK_MS);
      timer.unref();
      try {
        return await Promise.race([closed, fallback.promise]);
      } finally {
        clearTimeout(timer);
      }
    },
  });
}

/** @internal */
export interface WasmWireValue {
  type: 'i32' | 'i64' | 'f32' | 'f64' | 'number';
  bits: string;
}

/** @internal */
export interface WasmWorkerRequest {
  type: 'wasm-run';
  invocationId: string;
  sentinel: string;
  frameSeq: 1;
  wasmBase64: string;
  exportName?: string;
  functionArgs?: WasmWireValue[];
  args?: string[];
  env?: Record<string, string>;
  stdinBase64?: string;
  files?: { path: string; contentBase64: string }[];
  determinism?: {
    dateNowMs?: number;
    randomSeed?: string;
  };
  options: {
    timeoutMs: number;
    memoryLimitBytes: number;
    maxModuleBytes: number;
    maxStdoutBytes: number;
    maxStderrBytes: number;
    maxStdinBytes: number;
    maxFileBytes: number;
  };
}

/** @internal */
export interface WasmWorkerSuccessFrame {
  type: 'wasm-result';
  invocationId: string;
  sentinel: string;
  frameSeq: number;
  success: true;
  exitCode: number;
  stdoutBase64: string;
  stderrBase64: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  values: { type: 'i32' | 'i64' | 'f32' | 'f64'; bits: string }[];
}

/** @internal */
export interface WasmWorkerErrorFrame {
  type: 'wasm-result';
  invocationId: string;
  sentinel: string;
  frameSeq: number;
  success: false;
  error: {
    code?: string;
    name: string;
    message: string;
    stack?: string;
    details?: unknown;
  };
}

/** @internal */
export type WasmWorkerResultFrame =
  | WasmWorkerSuccessFrame
  | WasmWorkerErrorFrame;

const isValidWasmWireResultValue = (
  value: unknown,
): value is { type: 'i32' | 'i64' | 'f32' | 'f64'; bits: string } => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const entry = value as Record<string, unknown>;
  const keys = Object.keys(entry);
  if (keys.length !== 2) {
    return false;
  }
  return (
    (entry.type === 'i32' ||
      entry.type === 'i64' ||
      entry.type === 'f32' ||
      entry.type === 'f64') &&
    typeof entry.bits === 'string' &&
    /^[0-9a-f]{16}$/u.test(entry.bits)
  );
};

const BASE64_PATTERN =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

const decodeValidatedBase64 = (encoded: string, maxBytes: number): Buffer => {
  if (!BASE64_PATTERN.test(encoded)) {
    throw invalidFrame();
  }
  const decoded = Buffer.from(encoded, 'base64');
  if (decoded.byteLength > maxBytes) {
    throw invalidFrame();
  }
  return decoded;
};

function parseWasmResultFrame(
  raw: Record<string, unknown>,
  limits: { maxStdoutBytes: number; maxStderrBytes: number },
): WasmWorkerResultFrame {
  if (raw.success === true) {
    if (
      !hasExactKeys(raw, [
        'type',
        'invocationId',
        'sentinel',
        'frameSeq',
        'success',
        'exitCode',
        'stdoutBase64',
        'stderrBase64',
        'stdoutTruncated',
        'stderrTruncated',
        'values',
      ]) ||
      typeof raw.exitCode !== 'number' ||
      !Number.isInteger(raw.exitCode) ||
      typeof raw.stdoutBase64 !== 'string' ||
      typeof raw.stderrBase64 !== 'string' ||
      typeof raw.stdoutTruncated !== 'boolean' ||
      typeof raw.stderrTruncated !== 'boolean' ||
      !Array.isArray(raw.values) ||
      !raw.values.every(isValidWasmWireResultValue)
    ) {
      throw invalidFrame();
    }
    decodeValidatedBase64(raw.stdoutBase64, limits.maxStdoutBytes);
    decodeValidatedBase64(raw.stderrBase64, limits.maxStderrBytes);
    return raw as unknown as WasmWorkerSuccessFrame;
  }
  if (
    raw.success === false &&
    hasExactKeys(raw, [
      'type',
      'invocationId',
      'sentinel',
      'frameSeq',
      'success',
      'error',
    ]) &&
    isPlainRecord(raw.error)
  ) {
    const errObj = raw.error;
    if (
      typeof errObj.name !== 'string' ||
      typeof errObj.message !== 'string' ||
      (errObj.code !== undefined && typeof errObj.code !== 'string') ||
      (errObj.stack !== undefined && typeof errObj.stack !== 'string')
    ) {
      throw invalidFrame();
    }
    return raw as unknown as WasmWorkerErrorFrame;
  }
  throw invalidFrame();
}

/**
 * Executes a single untrusted WebAssembly module inside a fresh, one-shot,
 * OS-jailed native worker (`--wasm`). Awaits worker process exit before
 * resolving or rejecting so admission reservations are never released while
 * the OS child is still alive.
 *
 * @internal
 */
export async function executeWasmInProcess(
  request: WasmWorkerRequest,
  options: {
    abortSignal?: AbortSignal;
    onStarted?: () => void;
    timeoutMs: number;
  },
): Promise<WasmWorkerResultFrame> {
  const executable = runnerPath();
  const runFrame = encodeFrame(request);
  const { abortSignal, onStarted, timeoutMs } = options;

  const runOnce = (retried: boolean): Promise<WasmWorkerResultFrame> => {
    const { promise, reject, resolve } =
      createPromiseWithResolvers<WasmWorkerResultFrame>();
    let proc: ChildProcess;
    try {
      proc = spawnRunner(executable, { mode: 'wasm' });
    } catch (error) {
      reject(
        createLaunchError(
          sanitizeDiagnostic(
            error instanceof Error ? error.message : String(error),
          ) || undefined,
        ),
      );
      return promise;
    }

    if (claimedChildren.has(proc)) {
      killChildProcess(proc);
      reject(invalidFrame());
      return promise;
    }
    claimedChildren.add(proc);

    let settled = false;
    let started = false;
    let expectedSeq = 1;
    let resultFrame: WasmWorkerResultFrame | undefined;
    let stderrBytes = 0;
    const stderrChunks: Buffer[] = [];
    const { promise: closedPromise, resolve: resolveClosed } =
      createPromiseWithResolvers<number>();
    const reader = new FrameReader({
      maxConsoleOutputBytes: request.options.maxStderrBytes,
      maxHostFunctionInputBytes: request.options.maxStdoutBytes,
      maxResultBytes:
        request.options.maxStdoutBytes + request.options.maxStderrBytes,
    });

    const terminateChild = () => {
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.stdin?.destroy();
        if (!killChildProcess(proc)) {
          proc.stdout?.destroy();
          proc.stderr?.destroy();
        }
      }
    };

    async function awaitChildExit(): Promise<number> {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        resolveClosed(proc.exitCode ?? -1);
      }
      const fallback = createPromiseWithResolvers<number>();
      const timer = setTimeout(() => {
        killChildProcess(proc);
        proc.stdin?.destroy();
        proc.stdout?.destroy();
        proc.stderr?.destroy();
        fallback.resolve(-1);
      }, TERMINATE_FALLBACK_MS);
      timer.unref();
      try {
        return await Promise.race([closedPromise, fallback.promise]);
      } finally {
        clearTimeout(timer);
      }
    }

    const makeAbortedFrame = (): WasmWorkerErrorFrame => ({
      error: {
        code: 'RUN_ABORTED',
        message: 'WebAssembly execution was aborted.',
        name: 'RunAbortedError',
      },
      frameSeq: 2,
      invocationId: request.invocationId,
      sentinel: request.sentinel,
      success: false,
      type: 'wasm-result',
    });

    let hostTimer: ReturnType<typeof setTimeout> | undefined;
    let removeAbortListener: (() => void) | undefined;

    function cleanup(): void {
      if (hostTimer !== undefined) {
        clearTimeout(hostTimer);
        hostTimer = undefined;
      }
      removeAbortListener?.();
      removeAbortListener = undefined;
      terminateChild();
    }

    function finishOk(value: WasmWorkerResultFrame): void {
      if (settled) {
        return;
      }
      settled = true;
      const finalValue =
        abortSignal?.aborted && value.success ? makeAbortedFrame() : value;
      cleanup();
      const settleAfterExit = async (): Promise<WasmWorkerResultFrame> => {
        await awaitChildExit();
        return finalValue;
      };
      resolve(settleAfterExit());
    }

    function finishErr(error: Error): void {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      const rejectAfterExit = async (): Promise<WasmWorkerResultFrame> => {
        await awaitChildExit();
        throw error;
      };
      resolve(rejectAfterExit());
    }

    function onAbort(): void {
      if (settled) {
        return;
      }
      try {
        if (proc.stdin && !proc.stdin.destroyed) {
          proc.stdin.write(
            encodeFrame({
              frameSeq: 2,
              invocationId: request.invocationId,
              sentinel: request.sentinel,
              type: 'cancel',
            }),
          );
        }
      } catch {
        // Child may already be closing.
      }
      terminateChild();
      finishOk(makeAbortedFrame());
    }

    function armHostTimer(delayMs: number): void {
      if (hostTimer !== undefined) {
        clearTimeout(hostTimer);
      }
      hostTimer = setTimeout(
        () => {
          finishOk({
            error: {
              code: 'RUN_TIMEOUT',
              details: { timeoutMs },
              message: `WebAssembly execution timed out after ${timeoutMs}ms.`,
              name: 'RunTimeoutError',
            },
            frameSeq: 2,
            invocationId: request.invocationId,
            sentinel: request.sentinel,
            success: false,
            type: 'wasm-result',
          });
        },
        Math.min(2_147_483_647, delayMs),
      );
      hostTimer.unref();
    }

    const handleFrame = (raw: unknown, isLast: boolean): boolean => {
      if (!isPlainRecord(raw)) {
        throw invalidFrame();
      }
      if (
        raw.invocationId !== request.invocationId ||
        raw.sentinel !== request.sentinel ||
        raw.frameSeq !== expectedSeq
      ) {
        throw invalidFrame();
      }
      expectedSeq += 1;
      if (raw.type === 'started') {
        if (started || resultFrame !== undefined) {
          throw invalidFrame();
        }
        started = true;
        // Re-arm host backstop once the worker has finished spawning and
        // reading the run frame so OS launch latency never steals guest time.
        armHostTimer(timeoutMs + 1000);
        onStarted?.();
        return false;
      }
      if (raw.type === 'wasm-result') {
        if (resultFrame !== undefined) {
          throw invalidFrame();
        }
        const parsed = parseWasmResultFrame(raw, request.options);
        if (parsed.success && !started) {
          throw invalidFrame();
        }
        resultFrame = parsed;
        return false;
      }
      if (raw.type === 'ready') {
        if (resultFrame === undefined || !isLast) {
          throw invalidFrame();
        }
        finishOk(resultFrame);
        return true;
      }
      throw invalidFrame();
    };

    if (abortSignal) {
      abortSignal.addEventListener('abort', onAbort, { once: true });
      removeAbortListener = () => {
        abortSignal.removeEventListener('abort', onAbort);
      };
    }
    if (abortSignal?.aborted) {
      finishOk(makeAbortedFrame());
      return promise;
    }

    // Generous launch/transfer watchdog until 'started' arrives; tightened to
    // timeoutMs + 1000ms once the worker begins executing the Wasm module.
    armHostTimer(Math.max(10_000, timeoutMs + 5000));

    proc.on('error', error => {
      resolveClosed(-1);
      finishErr(createLaunchError(sanitizeDiagnostic(error.message)));
    });

    proc.stderr?.on('error', () => {
      // Stderr is diagnostic-only.
    });
    proc.stderr?.on('data', (chunk: Buffer) => {
      if (started || settled || stderrBytes >= MAX_LAUNCH_STDERR_BYTES) {
        return;
      }
      const slice = chunk.subarray(0, MAX_LAUNCH_STDERR_BYTES - stderrBytes);
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });

    proc.stdin?.on('error', () => {
      // Child close / protocol handlers report termination.
    });

    proc.stdout?.on('error', () => {
      finishErr(invalidFrame());
    });

    proc.stdout?.on('data', (chunk: Buffer) => {
      if (settled) {
        return;
      }
      try {
        const frames = [...reader.read(chunk)];
        for (let i = 0; i < frames.length; i += 1) {
          if (handleFrame(frames[i], i === frames.length - 1)) {
            return;
          }
        }
      } catch {
        finishErr(invalidFrame());
      }
    });

    proc.stdout?.on('end', () => {
      if (settled) {
        return;
      }
      try {
        reader.finish();
      } catch {
        finishErr(invalidFrame());
      }
    });

    proc.once('close', code => {
      resolveClosed(code ?? -1);
      if (settled) {
        return;
      }
      if (abortSignal?.aborted) {
        finishOk(makeAbortedFrame());
        return;
      }
      if (!started && resultFrame === undefined) {
        const stderrText = Buffer.concat(stderrChunks).toString('utf8');
        if (!retried && isDarwinNestedSeatbeltFailure(code, stderrText)) {
          if (activateDarwinNestedSeatbeltFallback(executable)) {
            settled = true;
            cleanup();
            resolve(runOnce(true));
            return;
          }
          finishErr(
            createLaunchError(
              'Nested macOS Seatbelt sandbox blocked by RUN_REQUIRE_SANDBOX=1',
            ),
          );
          return;
        }
        finishErr(
          createLaunchError(sanitizeDiagnostic(stderrText) || undefined),
        );
        return;
      }
      finishErr(invalidFrame());
    });

    proc.stdin?.write(runFrame);
    return promise;
  };

  return await runOnce(false);
}
