import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  RunAbortedError,
  RunBridgeLimitError,
  RunCpuTimeoutError,
  RunDetachedBridgeRequestError,
  RunError,
  RunProtocolError,
  RunTimeoutError,
  deserializeError,
} from '../errors.js';
import {
  buildLinuxOuterSeccompFilter,
  launchCommand,
} from './process-worker.js';
import { assertWorkerToMainMessage } from './protocol-validation.js';

// ---------------------------------------------------------------------------
// 1. Offline cBPF VM simulator for buildLinuxOuterSeccompFilter
// ---------------------------------------------------------------------------

const BPF_CLASS_MODULO = 8;
const BPF_LD = 0x00;
const BPF_JMP = 0x05;
const BPF_RET = 0x06;

const BPF_LD_W_ABS = 0x20;
const BPF_JMP_JA = 0x05;
const BPF_JMP_JEQ_K = 0x15;
const BPF_JMP_JGT_K = 0x25;
const BPF_JMP_JGE_K = 0x35;
const BPF_JMP_JSET_K = 0x45;
const BPF_RET_K = 0x06;
const BPF_RET_A = 0x16;

const BPF_MAXINSNS = 4096;
const SECCOMP_DATA_SIZE = 64;

// Seccomp/audit constants (0x80000000, 0x00050001, 0x7fff0000, 0x40000003,
// 0xc000003e, 0xc00000b7, 0xffffffff). Decimal avoids oxfmt/oxlint hex casing conflict.
const SECCOMP_RET_KILL_PROCESS = 2_147_483_648;
const SECCOMP_RET_ERRNO_EPERM = 327_681;
const SECCOMP_RET_ALLOW = 2_147_418_112;

const AUDIT_ARCH_I386 = 1_073_741_827;
const AUDIT_ARCH_X86_64 = 3_221_225_534;
const AUDIT_ARCH_AARCH64 = 3_221_225_655;
const MAX_UINT32 = 4_294_967_295;

function hasCommonBits(left: number, right: number): boolean {
  let a = Math.trunc(left);
  let b = Math.trunc(right);
  while (a > 0 && b > 0) {
    if (a % 2 === 1 && b % 2 === 1) {
      return true;
    }
    a = Math.floor(a / 2);
    b = Math.floor(b / 2);
  }
  return false;
}

interface SockFilter {
  code: number;
  jt: number;
  jf: number;
  k: number;
}

function decodeBpfProgram(buf: Buffer): SockFilter[] {
  if (buf.byteLength === 0 || buf.byteLength % 8 !== 0) {
    throw new Error(`Invalid BPF program byte length: ${buf.byteLength}`);
  }
  const instructions: SockFilter[] = [];
  for (let offset = 0; offset < buf.byteLength; offset += 8) {
    instructions.push({
      code: buf.readUInt16LE(offset),
      jf: buf.readUInt8(offset + 3),
      jt: buf.readUInt8(offset + 2),
      k: buf.readUInt32LE(offset + 4),
    });
  }
  return instructions;
}

function makeSeccompData(
  nr: number,
  arch: number,
  args: readonly bigint[] = [],
): Buffer {
  const data = Buffer.alloc(SECCOMP_DATA_SIZE);
  data.writeUInt32LE(nr, 0);
  data.writeUInt32LE(arch, 4);
  for (let index = 0; index < Math.min(args.length, 6); index += 1) {
    const arg = args[index];
    if (arg !== undefined) {
      data.writeBigUInt64LE(arg, 16 + index * 8);
    }
  }
  return data;
}

function simulateBpf(
  instructions: readonly SockFilter[],
  data: Buffer,
): number {
  if (data.byteLength !== SECCOMP_DATA_SIZE) {
    throw new Error(`seccomp_data must be ${SECCOMP_DATA_SIZE} bytes`);
  }
  let acc = 0;
  let pc = 0;
  let steps = 0;

  while (pc < instructions.length) {
    steps += 1;
    if (steps > instructions.length) {
      throw new Error('BPF program exceeded maximum step count');
    }
    const insn = instructions[pc];
    if (insn === undefined) {
      throw new Error(`BPF PC out of bounds: ${pc}`);
    }
    switch (insn.code) {
      case BPF_LD_W_ABS: {
        if (insn.k % 4 !== 0 || insn.k + 4 > data.byteLength) {
          throw new Error(`Invalid seccomp_data load offset: ${insn.k}`);
        }
        acc = data.readUInt32LE(insn.k);
        pc += 1;
        break;
      }
      case BPF_JMP_JA: {
        pc = pc + 1 + insn.k;
        break;
      }
      case BPF_JMP_JEQ_K: {
        pc = pc + 1 + (acc === insn.k ? insn.jt : insn.jf);
        break;
      }
      case BPF_JMP_JGT_K: {
        pc = pc + 1 + (acc > insn.k ? insn.jt : insn.jf);
        break;
      }
      case BPF_JMP_JGE_K: {
        pc = pc + 1 + (acc >= insn.k ? insn.jt : insn.jf);
        break;
      }
      case BPF_JMP_JSET_K: {
        pc = pc + 1 + (hasCommonBits(acc, insn.k) ? insn.jt : insn.jf);
        break;
      }
      case BPF_RET_K: {
        return insn.k;
      }
      case BPF_RET_A: {
        return acc;
      }
      default: {
        throw new Error(`Unsupported BPF opcode: 0x${insn.code.toString(16)}`);
      }
    }
  }

  throw new Error('BPF program exited without executing BPF_RET');
}

interface ArchSyscallSpec {
  arch: 'arm64' | 'x64';
  auditArch: number;
  swappedAuditArch: number;
  denied: readonly (readonly [name: string, nr: number])[];
  allowed: readonly (readonly [name: string, nr: number])[];
}

const ARCH_SPECS: readonly ArchSyscallSpec[] = [
  {
    allowed: [
      ['read', 0],
      ['write', 1],
      ['openat', 257],
      ['close', 3],
      ['mmap', 9],
      ['mprotect', 10],
      ['futex', 202],
      ['execve', 59],
      ['exit_group', 231],
      ['seccomp', 317],
      ['prctl', 157],
    ],
    arch: 'x64',
    auditArch: AUDIT_ARCH_X86_64,
    denied: [
      ['socket', 41],
      ['connect', 42],
      ['bind', 49],
      ['listen', 50],
      ['ptrace', 101],
      ['mount', 165],
      ['unshare', 272],
      ['setns', 308],
      ['pivot_root', 155],
      ['bpf', 321],
      ['io_uring_setup', 425],
      ['io_uring_enter', 426],
      ['io_uring_register', 427],
      ['memfd_create', 319],
      ['userfaultfd', 323],
      ['perf_event_open', 298],
      ['kexec_load', 246],
      ['init_module', 175],
      ['finit_module', 313],
    ],
    swappedAuditArch: AUDIT_ARCH_AARCH64,
  },
  {
    allowed: [
      ['read', 63],
      ['write', 64],
      ['openat', 56],
      ['close', 57],
      ['mmap', 222],
      ['mprotect', 226],
      ['futex', 98],
      ['execve', 221],
      ['exit_group', 94],
      ['seccomp', 277],
      ['prctl', 167],
    ],
    arch: 'arm64',
    auditArch: AUDIT_ARCH_AARCH64,
    denied: [
      ['socket', 198],
      ['connect', 203],
      ['bind', 200],
      ['listen', 201],
      ['ptrace', 117],
      ['mount', 40],
      ['unshare', 97],
      ['setns', 268],
      ['pivot_root', 41],
      ['bpf', 280],
      ['io_uring_setup', 425],
      ['io_uring_enter', 426],
      ['io_uring_register', 427],
      ['memfd_create', 279],
      ['userfaultfd', 282],
      ['perf_event_open', 241],
      ['kexec_load', 104],
      ['init_module', 105],
      ['finit_module', 273],
    ],
    swappedAuditArch: AUDIT_ARCH_X86_64,
  },
];

describe('Linux outer seccomp-bpf filter invariants', () => {
  for (const spec of ARCH_SPECS) {
    describe(`architecture ${spec.arch}`, () => {
      it('satisfies structural cBPF invariants', () => {
        const raw = buildLinuxOuterSeccompFilter(spec.arch);
        expect(raw).toBeInstanceOf(Buffer);
        if (raw === undefined) {
          return;
        }

        expect(raw.byteLength).toBeGreaterThan(0);
        expect(raw.byteLength % 8).toBe(0);

        const instructions = decodeBpfProgram(raw);
        const count = instructions.length;
        expect(count).toBeGreaterThan(3);
        expect(count).toBeLessThanOrEqual(BPF_MAXINSNS);

        // Instructions 0-2 must validate seccomp_data.arch and kill on mismatch.
        expect(instructions[0]).toEqual({
          code: BPF_LD_W_ABS,
          jf: 0,
          jt: 0,
          k: 4,
        });
        expect(instructions[1]).toEqual({
          code: BPF_JMP_JEQ_K,
          jf: 0,
          jt: 1,
          k: spec.auditArch,
        });
        expect(instructions[2]).toEqual({
          code: BPF_RET_K,
          jf: 0,
          jt: 0,
          k: SECCOMP_RET_KILL_PROCESS,
        });

        // Every jump offset must be strictly forward and in bounds, and every
        // instruction path must terminate in BPF_RET.
        const terminatesInRet = Array.from({ length: count }, () => false);
        for (let pc = count - 1; pc >= 0; pc -= 1) {
          const insn = instructions[pc];
          if (insn === undefined) {
            throw new Error(`Missing instruction at pc=${pc}`);
          }
          const insnClass = insn.code % BPF_CLASS_MODULO;
          if (insnClass === BPF_RET) {
            terminatesInRet[pc] = true;
          } else if (insnClass === BPF_JMP) {
            if (insn.code === BPF_JMP_JA) {
              const target = pc + 1 + insn.k;
              expect(target).toBeGreaterThan(pc);
              expect(target).toBeLessThan(count);
              terminatesInRet[pc] = terminatesInRet[target] === true;
            } else {
              const trueTarget = pc + 1 + insn.jt;
              const falseTarget = pc + 1 + insn.jf;
              expect(trueTarget).toBeGreaterThan(pc);
              expect(trueTarget).toBeLessThan(count);
              expect(falseTarget).toBeGreaterThan(pc);
              expect(falseTarget).toBeLessThan(count);
              terminatesInRet[pc] =
                terminatesInRet[trueTarget] === true &&
                terminatesInRet[falseTarget] === true;
            }
          } else {
            expect(insnClass).toBe(BPF_LD);
            expect(pc + 1).toBeLessThan(count);
            terminatesInRet[pc] = terminatesInRet[pc + 1] === true;
          }
        }
        expect(terminatesInRet.every(Boolean)).toBe(true);

        // No duplicate syscall numbers in the denylist checks.
        expect(instructions[3]).toEqual({
          code: BPF_LD_W_ABS,
          jf: 0,
          jt: 0,
          k: 0,
        });
        const checkedSyscalls: number[] = [];
        for (let pc = 4; pc < count; pc += 1) {
          const insn = instructions[pc];
          if (insn !== undefined && insn.code === BPF_JMP_JEQ_K) {
            checkedSyscalls.push(insn.k);
          }
        }
        expect(checkedSyscalls.length).toBeGreaterThan(0);
        expect(new Set(checkedSyscalls).size).toBe(checkedSyscalls.length);
      });

      it('kills the process on wrong seccomp_data.arch', () => {
        const raw = buildLinuxOuterSeccompFilter(spec.arch);
        expect(raw).toBeInstanceOf(Buffer);
        if (raw === undefined) {
          return;
        }
        const instructions = decodeBpfProgram(raw);
        const readNr = spec.allowed[0]?.[1] ?? 0;

        for (const wrongArch of [
          AUDIT_ARCH_I386,
          spec.swappedAuditArch,
          0,
          MAX_UINT32,
        ]) {
          const verdict = simulateBpf(
            instructions,
            makeSeccompData(readNr, wrongArch),
          );
          expect(verdict, `wrong arch 0x${wrongArch.toString(16)}`).toBe(
            SECCOMP_RET_KILL_PROCESS,
          );
        }
      });

      it('denies every critical dangerous syscall with EPERM', () => {
        const raw = buildLinuxOuterSeccompFilter(spec.arch);
        expect(raw).toBeInstanceOf(Buffer);
        if (raw === undefined) {
          return;
        }
        const instructions = decodeBpfProgram(raw);

        for (const [name, nr] of spec.denied) {
          const verdict = simulateBpf(
            instructions,
            makeSeccompData(nr, spec.auditArch),
          );
          expect(verdict, `${spec.arch} denied syscall ${name} (${nr})`).toBe(
            SECCOMP_RET_ERRNO_EPERM,
          );
        }
      });

      it('allows every required startup and runtime syscall', () => {
        const raw = buildLinuxOuterSeccompFilter(spec.arch);
        expect(raw).toBeInstanceOf(Buffer);
        if (raw === undefined) {
          return;
        }
        const instructions = decodeBpfProgram(raw);

        for (const [name, nr] of spec.allowed) {
          const verdict = simulateBpf(
            instructions,
            makeSeccompData(nr, spec.auditArch),
          );
          expect(verdict, `${spec.arch} allowed syscall ${name} (${nr})`).toBe(
            SECCOMP_RET_ALLOW,
          );
        }
      });

      if (spec.arch === 'x64') {
        it('kills x32 ABI syscalls (bit 30 set) so callers cannot bypass the denylist', () => {
          const raw = buildLinuxOuterSeccompFilter('x64');
          expect(raw).toBeInstanceOf(Buffer);
          if (raw === undefined) {
            return;
          }
          const instructions = decodeBpfProgram(raw);
          // 0x40000000 (__X32_SYSCALL_BIT)
          const x32Bit = 1_073_741_824;
          for (const nr of [0, 1, 41, 321, 425]) {
            const verdict = simulateBpf(
              instructions,
              makeSeccompData(nr + x32Bit, AUDIT_ARCH_X86_64),
            );
            expect(verdict, `x32 syscall ${nr}`).toBe(SECCOMP_RET_KILL_PROCESS);
          }
        });
      }
    });
  }

  it.each(['ia32', 'riscv64', 'ppc64', 's390x', ''])(
    'returns undefined for unsupported architecture %j',
    arch => {
      expect(buildLinuxOuterSeccompFilter(arch)).toBeUndefined();
    },
  );
});

// ---------------------------------------------------------------------------
// 2. Exhaustive Bubblewrap jail invariants for launchCommand('linux', ...)
// ---------------------------------------------------------------------------

interface ParsedBwrapFlag {
  flag: string;
  index: number;
  values: string[];
}

const BWRAP_FLAG_ARITY = new Map<string, number>([
  ['--bind', 2],
  ['--cap-drop', 1],
  ['--chdir', 1],
  ['--clearenv', 0],
  ['--die-with-parent', 0],
  ['--disable-userns', 0],
  ['--gid', 1],
  ['--hostname', 1],
  ['--new-session', 0],
  ['--remount-ro', 1],
  ['--ro-bind', 2],
  ['--seccomp', 1],
  ['--uid', 1],
  ['--unshare-all', 0],
  ['--unshare-user', 0],
]);

function parseBwrapFlags(bwrapArgs: readonly string[]): ParsedBwrapFlag[] {
  const parsed: ParsedBwrapFlag[] = [];
  let index = 0;
  while (index < bwrapArgs.length) {
    const flag = bwrapArgs[index];
    if (flag === undefined) {
      break;
    }
    const arity = BWRAP_FLAG_ARITY.get(flag);
    if (arity === undefined) {
      throw new Error(`Unexpected bwrap flag at index ${index}: ${flag}`);
    }
    const values = bwrapArgs.slice(index + 1, index + 1 + arity);
    if (values.length !== arity) {
      throw new Error(`Truncated bwrap flag ${flag} at index ${index}`);
    }
    parsed.push({ flag, index, values });
    index += 1 + arity;
  }
  return parsed;
}

function findFlagSequence(
  args: readonly string[],
  sequence: readonly string[],
): number {
  for (let start = 0; start <= args.length - sequence.length; start += 1) {
    if (sequence.every((token, offset) => args[start + offset] === token)) {
      return start;
    }
  }
  return -1;
}

interface BwrapCase {
  label: string;
  options: {
    cacheDir?: string;
    mode?: 'interpret' | 'precompile' | 'run';
    seccompFd?: number;
  };
  expectedRunnerArgs: readonly string[];
  expectWritableCacheBind: boolean;
  expectReadOnlyCacheBind: boolean;
}

const EXECUTABLE_PATH = '/opt/vercel-run/bin/run-linux-x64';
const CACHE_DIR_PATH = '/var/cache/run-aot/key';

const BASE_BWRAP_CASES: readonly BwrapCase[] = [
  {
    expectReadOnlyCacheBind: false,
    expectWritableCacheBind: false,
    expectedRunnerArgs: ['/runner'],
    label: 'default run without cache',
    options: { mode: 'run' },
  },
  {
    expectReadOnlyCacheBind: true,
    expectWritableCacheBind: false,
    expectedRunnerArgs: ['/runner', '--cache', '/cache'],
    label: 'run with cache',
    options: { cacheDir: CACHE_DIR_PATH, mode: 'run' },
  },
  {
    expectReadOnlyCacheBind: false,
    expectWritableCacheBind: true,
    expectedRunnerArgs: ['/runner', '--precompile', '/cache'],
    label: 'precompile with cache',
    options: { cacheDir: CACHE_DIR_PATH, mode: 'precompile' },
  },
  {
    expectReadOnlyCacheBind: false,
    expectWritableCacheBind: false,
    expectedRunnerArgs: ['/runner', '--interpret'],
    label: 'interpret without cache',
    options: { mode: 'interpret' },
  },
  {
    expectReadOnlyCacheBind: false,
    expectWritableCacheBind: false,
    expectedRunnerArgs: ['/runner', '--interpret'],
    label: 'interpret with cacheDir ignored',
    options: { cacheDir: CACHE_DIR_PATH, mode: 'interpret' },
  },
];

const BWRAP_CASES: readonly BwrapCase[] = [
  ...BASE_BWRAP_CASES,
  ...BASE_BWRAP_CASES.map(entry => ({
    ...entry,
    label: `${entry.label} (with seccomp fd 3)`,
    options: { ...entry.options, seccompFd: 3 },
  })),
];

const REQUIRED_BWRAP_SEQUENCES: readonly (readonly string[])[] = [
  ['--unshare-user'],
  ['--unshare-all'],
  ['--disable-userns'],
  ['--uid', '65534'],
  ['--gid', '65534'],
  ['--hostname', 'sandbox'],
  ['--chdir', '/'],
  ['--cap-drop', 'ALL'],
  ['--die-with-parent'],
  ['--new-session'],
  ['--clearenv'],
  ['--ro-bind', EXECUTABLE_PATH, '/runner'],
  ['--remount-ro', '/'],
];

const FORBIDDEN_BWRAP_FLAGS = [
  '--dev',
  '--dev-bind',
  '--proc',
  '--tmpfs',
  '--share-net',
  '--unshare-net',
] as const;

describe('Linux Bubblewrap jail invariants', () => {
  it.each(BWRAP_CASES)('enforces hardening invariants for $label', testCase => {
    const { command, args } = launchCommand(
      'linux',
      EXECUTABLE_PATH,
      testCase.options,
    );

    expect(command).toBe('/usr/bin/bwrap');

    const separatorIndices = args
      .map((token, index) => (token === '--' ? index : -1))
      .filter(index => index >= 0);
    expect(separatorIndices).toHaveLength(1);
    const separatorIndex = separatorIndices[0] ?? -1;

    const bwrapArgs = args.slice(0, separatorIndex);
    const runnerArgs = args.slice(separatorIndex + 1);

    // Every required hardening flag must be present before `--`.
    for (const sequence of REQUIRED_BWRAP_SEQUENCES) {
      expect(
        findFlagSequence(bwrapArgs, sequence),
        `missing required bwrap sequence: ${sequence.join(' ')}`,
      ).toBeGreaterThanOrEqual(0);
    }

    // Forbidden flags and root bind mounts must never appear before `--`.
    for (const forbidden of FORBIDDEN_BWRAP_FLAGS) {
      expect(bwrapArgs).not.toContain(forbidden);
    }
    expect(findFlagSequence(bwrapArgs, ['--bind', '/'])).toBe(-1);
    expect(findFlagSequence(bwrapArgs, ['--ro-bind', '/'])).toBe(-1);

    // Parse bwrap flags with arities to verify mount ordering & write scope.
    const parsedFlags = parseBwrapFlags(bwrapArgs);
    const remountFlags = parsedFlags.filter(
      item => item.flag === '--remount-ro' && item.values[0] === '/',
    );
    expect(remountFlags).toHaveLength(1);
    const remountIndex = remountFlags[0]?.index ?? -1;
    expect(remountIndex).toBeGreaterThan(0);

    const mountFlags = parsedFlags.filter(
      item => item.flag === '--ro-bind' || item.flag === '--bind',
    );
    expect(mountFlags.length).toBeGreaterThanOrEqual(1);
    for (const mount of mountFlags) {
      expect(mount.index).toBeLessThan(remountIndex);
      expect(mount.values[0]).not.toBe('/');
      expect(mount.values[1]).not.toBe('/');
    }

    const writableBinds = parsedFlags.filter(item => item.flag === '--bind');
    if (testCase.expectWritableCacheBind) {
      expect(writableBinds).toHaveLength(1);
      expect(writableBinds[0]?.values).toEqual([CACHE_DIR_PATH, '/cache']);
    } else {
      expect(writableBinds).toHaveLength(0);
    }

    const cacheReadOnlyBinds = parsedFlags.filter(
      item => item.flag === '--ro-bind' && item.values[1] === '/cache',
    );
    if (testCase.expectReadOnlyCacheBind) {
      expect(cacheReadOnlyBinds).toHaveLength(1);
      expect(cacheReadOnlyBinds[0]?.values).toEqual([CACHE_DIR_PATH, '/cache']);
    } else {
      expect(cacheReadOnlyBinds).toHaveLength(0);
    }

    // --seccomp <fd> must appear before `--` iff seccompFd is provided.
    const seccompFlags = parsedFlags.filter(item => item.flag === '--seccomp');
    if (testCase.options.seccompFd === undefined) {
      expect(seccompFlags).toHaveLength(0);
    } else {
      expect(seccompFlags).toHaveLength(1);
      expect(seccompFlags[0]?.values).toEqual([
        String(testCase.options.seccompFd),
      ]);
    }

    // Runner arguments after `--` must begin with /runner and match mode.
    expect(runnerArgs[0]).toBe('/runner');
    expect(runnerArgs).toEqual(testCase.expectedRunnerArgs);
  });
});

// ---------------------------------------------------------------------------
// 3. Static TS <-> Go wire protocol parity checks
// ---------------------------------------------------------------------------

function readRelative(relativePath: string): string {
  return readFileSync(new URL(relativePath, import.meta.url), 'utf8');
}

function goFieldToCamelCase(field: string): string {
  return field
    .replace(
      /^([A-Z]+)([A-Z][a-z])/u,
      (_match, acronym: string, next: string) =>
        `${acronym.toLowerCase()}${next}`,
    )
    .replace(/^[A-Z]/u, first => first.toLowerCase());
}

function extractRegexGroup(source: string, pattern: RegExp): string[] {
  const matches: string[] = [];
  for (const match of source.matchAll(pattern)) {
    const [, captured] = match;
    if (captured !== undefined) {
      matches.push(captured);
    }
  }
  return matches;
}

describe('TS <-> Go wire protocol static parity', () => {
  const protocolTs = readRelative('./protocol.ts');
  const protocolValidationTs = readRelative('./protocol-validation.ts');
  const errorsTs = readRelative('../errors.ts');
  const managerTs = readRelative('./manager.ts');
  const serializationTs = readRelative('../utils/serialization.ts');
  const mainGo = readRelative('../../native/main.go');
  const runGo = readRelative('../../native/run.go');
  const bridgeGo = readRelative('../../native/bridge.go');

  it('handles every MainToWorker message type in native/main.go', () => {
    const expectedMainToWorker = [
      'bridge-response',
      'cancel',
      'run',
      'sync-response',
    ];

    // Extract types validated by assertMainToWorkerMessage in protocol-validation.ts.
    const mainValidatorStart = protocolValidationTs.indexOf(
      'export const assertMainToWorkerMessage',
    );
    const workerValidatorStart = protocolValidationTs.indexOf(
      'function assertSyncRequest',
    );
    expect(mainValidatorStart).toBeGreaterThan(-1);
    expect(workerValidatorStart).toBeGreaterThan(mainValidatorStart);
    const mainValidatorSlice = protocolValidationTs.slice(
      mainValidatorStart,
      workerValidatorStart,
    );
    const tsValidatedTypes = [
      ...new Set(
        extractRegexGroup(mainValidatorSlice, /value\.type === '([^']+)'/gu),
      ),
    ].toSorted();
    expect(tsValidatedTypes).toEqual(expectedMainToWorker);

    // Every MainToWorker type must appear in protocol.ts.
    for (const messageType of expectedMainToWorker) {
      expect(protocolTs).toContain(`type: '${messageType}'`);
    }

    // Extract types handled by native/main.go (initial run frame + readResponses switch).
    const goHandledTypes = new Set<string>();
    for (const runType of extractRegexGroup(mainGo, /m\.Type != "([^"]+)"/gu)) {
      goHandledTypes.add(runType);
    }
    const switchMatch =
      /switch m\.Type \{([\s\S]*?)default:/u.exec(mainGo)?.[1] ?? '';
    expect(switchMatch.length).toBeGreaterThan(0);
    for (const caseLine of extractRegexGroup(
      switchMatch,
      /case ([^\n:]+):/gu,
    )) {
      for (const quoted of extractRegexGroup(caseLine, /"([^"]+)"/gu)) {
        goHandledTypes.add(quoted);
      }
    }

    expect([...goHandledTypes].toSorted()).toEqual(expectedMainToWorker);
  });

  it('accepts every Go-emitted WorkerToMain message type in TS protocol & validation', () => {
    const expectedWorkerToMain = [
      'bridge-idle',
      'console',
      'host-function-request',
      'ready',
      'result',
      'started',
      'sync-request',
    ];

    const goCombined = [mainGo, runGo, bridgeGo].join('\n');
    const goEmittedTypes = [
      ...new Set(
        extractRegexGroup(goCombined, /w\.send(?:Frame)?\(\s*"([^"]+)"/gu),
      ),
    ].toSorted();
    expect(goEmittedTypes).toEqual(expectedWorkerToMain);

    // Every Go-emitted type must be defined in protocol.ts.
    for (const messageType of goEmittedTypes) {
      expect(protocolTs).toContain(`type: '${messageType}'`);
    }

    // Every Go-emitted type must be accepted in assertWorkerToMainMessage.
    const workerValidatorStart = protocolValidationTs.indexOf(
      'export const assertWorkerToMainMessage',
    );
    expect(workerValidatorStart).toBeGreaterThan(-1);
    const workerValidatorSlice =
      protocolValidationTs.slice(workerValidatorStart);
    const tsAcceptedTypes = [
      ...new Set(
        extractRegexGroup(workerValidatorSlice, /value\.type === '([^']+)'/gu),
      ),
    ].toSorted();
    expect(tsAcceptedTypes).toEqual(goEmittedTypes);

    // Runtime check: a valid sample of every Go-emitted message passes assertWorkerToMainMessage.
    const sampleSentinel = '0123456789abcdef0123456789abcdef';
    const validSamples: readonly unknown[] = [
      {
        frameSeq: 1,
        invocationId: 'inv-1',
        sentinel: sampleSentinel,
        type: 'started',
      },
      {
        frameSeq: 2,
        invocationId: 'inv-1',
        line: 'hello\n',
        sentinel: sampleSentinel,
        stream: 'stdout',
        type: 'console',
      },
      {
        frameSeq: 3,
        hostFunctionName: 'tools.ping',
        inputJson: '[]',
        invocationId: 'inv-1',
        requestId: 'inv-1:bridge-1',
        requestIndex: 1,
        sentinel: sampleSentinel,
        type: 'host-function-request',
      },
      {
        frameSeq: 4,
        invocationId: 'inv-1',
        kind: 1,
        name: 'tools.syncPing',
        payload: '[]',
        requestIndex: 1,
        sentinel: sampleSentinel,
        sequence: 1,
        type: 'sync-request',
      },
      {
        frameSeq: 5,
        invocationId: 'inv-1',
        requestCount: 1,
        responseCount: 1,
        sentinel: sampleSentinel,
        type: 'bridge-idle',
      },
      {
        frameSeq: 6,
        invocationId: 'inv-1',
        sentinel: sampleSentinel,
        success: true,
        type: 'result',
        valueJson: 'null',
      },
      {
        frameSeq: 7,
        invocationId: 'inv-1',
        sentinel: sampleSentinel,
        type: 'ready',
      },
    ];
    expect(validSamples).toHaveLength(goEmittedTypes.length);
    for (const sample of validSamples) {
      expect(() => assertWorkerToMainMessage(sample)).not.toThrow();
    }
  });

  it('keeps RunOptions keys validated in native/main.go in sync with protocol.ts', () => {
    const expectedOptionKeys = [
      'cpuTimeoutMs',
      'executionTimeoutMs',
      'maxBridgeRequests',
      'maxConsoleOutputBytes',
      'maxHostFunctionInputBytes',
      'maxResultBytes',
      'maxStackSizeBytes',
      'memoryLimitBytes',
      'timeoutMs',
    ];

    // Extract option fields validated in native/main.go's serve() loop.
    const limitLoopMatch =
      /for _, limit := range \[\]int\{([\s\S]*?)\}/u.exec(mainGo)?.[1] ?? '';
    expect(limitLoopMatch.length).toBeGreaterThan(0);
    const goValidatedKeys = [
      ...new Set(
        extractRegexGroup(limitLoopMatch, /o\.([A-Za-z0-9]+)/gu).map(
          goFieldToCamelCase,
        ),
      ),
    ].toSorted();
    expect(goValidatedKeys).toEqual(expectedOptionKeys);

    // Verify every Go-validated key exists in protocol.ts's WorkerRunMessage.options.
    const runMessageBlock =
      /export interface WorkerRunMessage \{([\s\S]*?)\n\}/u.exec(
        protocolTs,
      )?.[1] ?? '';
    expect(runMessageBlock.length).toBeGreaterThan(0);
    const optionsIndex = runMessageBlock.indexOf('options:');
    expect(optionsIndex).toBeGreaterThan(-1);
    const optionsBlock = runMessageBlock.slice(optionsIndex);

    for (const key of goValidatedKeys) {
      const appearsInPick = optionsBlock.includes(`'${key}'`);
      const appearsAsProperty = new RegExp(`\\b${key}\\s*:`, 'u').test(
        optionsBlock,
      );
      expect(
        appearsInPick || appearsAsProperty,
        `RunOptions key "${key}" missing from WorkerRunMessage.options in protocol.ts`,
      ).toBe(true);
    }

    // Also verify exact key parity with isRunOptions in protocol-validation.ts.
    const isRunOptionsBlock =
      /const isRunOptions = [\s\S]*?assertExactKeys\(value, \[([\s\S]*?)\]\);/u.exec(
        protocolValidationTs,
      )?.[1] ?? '';
    expect(isRunOptionsBlock.length).toBeGreaterThan(0);
    const tsValidatedOptionKeys = extractRegexGroup(
      isRunOptionsBlock,
      /'([^']+)'/gu,
    ).toSorted();
    expect(tsValidatedOptionKeys).toEqual(goValidatedKeys);
  });

  it('matches every Go-emitted RUN_* error code with packages/run/src/errors.ts', () => {
    const expectedGoEmittedCodes = [
      'RUN_ABORTED',
      'RUN_BRIDGE_LIMIT',
      'RUN_CPU_TIMEOUT',
      'RUN_DETACHED_BRIDGE_REQUEST',
      'RUN_ERROR',
      'RUN_PROTOCOL_ERROR',
      'RUN_SERIALIZATION_ERROR',
      'RUN_TIMEOUT',
      'RUN_USER_SOURCE_ERROR',
    ];
    const allowedInboundOnlyGoCodes = new Set(['RUN_HOST_BRIDGE_ERROR']);

    const goCombined = [mainGo, runGo, bridgeGo].join('\n');
    const allGoRunCodes = [
      ...new Set(extractRegexGroup(goCombined, /"(RUN_[A-Z0-9_]+)"/gu)),
    ].toSorted();
    const goEmittedCodes = allGoRunCodes.filter(
      code => !allowedInboundOnlyGoCodes.has(code),
    );
    expect(goEmittedCodes).toEqual(expectedGoEmittedCodes);

    // Every specialized error code in Go must appear in errors.ts, and the
    // remaining RunError codes must be referenced by the TS runtime.
    const specializedCodesInErrorsTs = [
      'RUN_ABORTED',
      'RUN_BRIDGE_LIMIT',
      'RUN_CPU_TIMEOUT',
      'RUN_DETACHED_BRIDGE_REQUEST',
      'RUN_ERROR',
      'RUN_HOST_BRIDGE_ERROR',
      'RUN_PROTOCOL_ERROR',
      'RUN_TIMEOUT',
    ];
    for (const code of specializedCodesInErrorsTs) {
      expect(errorsTs, `missing ${code} in errors.ts`).toContain(`'${code}'`);
    }
    expect(serializationTs).toContain("'RUN_SERIALIZATION_ERROR'");
    expect(managerTs).toContain("'RUN_USER_SOURCE_ERROR'");

    // Functional parity: deserializeError in errors.ts must rehydrate every
    // Go-emitted code with the exact expected Error subclass and code.
    const expectedClasses = new Map<string, new (...args: never[]) => RunError>(
      [
        ['RUN_ABORTED', RunAbortedError],
        ['RUN_BRIDGE_LIMIT', RunBridgeLimitError],
        ['RUN_CPU_TIMEOUT', RunCpuTimeoutError],
        ['RUN_DETACHED_BRIDGE_REQUEST', RunDetachedBridgeRequestError],
        ['RUN_ERROR', RunError],
        ['RUN_PROTOCOL_ERROR', RunProtocolError],
        ['RUN_SERIALIZATION_ERROR', RunError],
        ['RUN_TIMEOUT', RunTimeoutError],
        ['RUN_USER_SOURCE_ERROR', RunError],
      ],
    );

    for (const code of goEmittedCodes) {
      const expectedClass = expectedClasses.get(code);
      expect(expectedClass, `unmapped Go error code ${code}`).toBeDefined();
      const restored = deserializeError({
        code,
        message: `synthetic ${code}`,
        name: 'RunError',
      });
      if (expectedClass !== undefined) {
        expect(restored).toBeInstanceOf(expectedClass);
      }
      expect(restored).toMatchObject({ code });
    }
  });
});

describe('macOS Seatbelt and Windows --jail launch invariants', () => {
  it('enforces strict (deny default) Seatbelt profile across macOS modes', () => {
    const cases: {
      arch: string;
      cacheDir?: string;
      mode: 'interpret' | 'precompile' | 'run';
    }[] = [
      { arch: 'arm64', mode: 'run' },
      { arch: 'arm64', cacheDir: '/opt/cache/aot', mode: 'run' },
      { arch: 'arm64', cacheDir: '/opt/cache/staging', mode: 'precompile' },
      { arch: 'arm64', cacheDir: '/opt/cache/aot', mode: 'interpret' },
      { arch: 'x64', cacheDir: '/opt/cache/aot', mode: 'run' },
    ];

    for (const tc of cases) {
      const cmd = launchCommand('darwin', '/opt/run/run-darwin', tc);
      expect(cmd.command).toBe('/usr/bin/sandbox-exec');
      const pIdx = cmd.args.indexOf('-p');
      expect(pIdx).toBeGreaterThan(-1);
      const profile = cmd.args[pIdx + 1] ?? '';
      expect(profile).toContain('(version 1)');
      expect(profile).toContain('(deny default)');
      expect(profile).toContain('(allow process-exec (literal (param "EXE")))');
      expect(profile).not.toContain('network');
      expect(profile).not.toContain('mach-lookup');
      expect(profile).not.toContain('mach-bootstrap');
      expect(profile).not.toContain('process-fork');
      expect(profile).not.toContain('(import');
      expect(profile).not.toContain('(allow sysctl-read)');
      expect(profile).not.toContain('kern.proc');
      expect(profile).toContain('(sysctl-name "hw.ncpu")');
      if (tc.mode === 'precompile') {
        expect(profile).toContain(
          '(allow file-write* (subpath (param "CACHE")))',
        );
      } else {
        expect(profile).not.toContain('file-write*');
      }
      if (tc.arch === 'x64') {
        expect(profile).toContain('/System/Cryptexes/Rosetta');
      } else {
        expect(profile).not.toContain('/System/Cryptexes/Rosetta');
      }
    }
  });

  it('uses direct execution on macOS only when darwinNestedSeatbelt is explicitly set', () => {
    const nested = launchCommand('darwin', '/opt/run/run-darwin', {
      cacheDir: '/opt/cache/aot',
      darwinNestedSeatbelt: true,
      mode: 'run',
    });
    expect(nested).toEqual({
      args: ['--cache', '/opt/cache/aot'],
      command: '/opt/run/run-darwin',
    });
  });

  it('always wraps Windows launches with --jail before mode flags', () => {
    const exe = String.raw`C:\Program Files\run\run-win32-x64.exe`;
    expect(launchCommand('win32', exe)).toEqual({
      args: ['--jail'],
      command: exe,
    });
    expect(launchCommand('win32', exe, { mode: 'interpret' })).toEqual({
      args: ['--jail', '--interpret'],
      command: exe,
    });
    expect(
      launchCommand('win32', exe, {
        cacheDir: String.raw`C:\cache\aot`,
        mode: 'run',
      }),
    ).toEqual({
      args: ['--jail', '--cache', String.raw`C:\cache\aot`],
      command: exe,
    });
    expect(
      launchCommand('win32', exe, {
        cacheDir: String.raw`C:\cache\staging`,
        mode: 'precompile',
      }),
    ).toEqual({
      args: ['--jail', '--precompile', String.raw`C:\cache\staging`],
      command: exe,
    });
  });

  it('launches --wasm mode with zero cache mounts on Linux, macOS, and Windows', () => {
    const linux = launchCommand('linux', '/opt/run/run-linux-x64', {
      cacheDir: '/tmp/should-be-ignored',
      mode: 'wasm',
      seccompFd: 3,
    });
    expect(linux.command).toBe('/usr/bin/bwrap');
    expect(linux.args).not.toContain('/cache');
    expect(linux.args.slice(-2)).toEqual(['/runner', '--wasm']);

    const darwin = launchCommand('darwin', '/opt/run/run-darwin-arm64', {
      arch: 'arm64',
      cacheDir: '/tmp/should-be-ignored',
      mode: 'wasm',
    });
    expect(darwin.command).toBe('/usr/bin/sandbox-exec');
    const profileIdx = darwin.args.indexOf('-p');
    const profile = darwin.args[profileIdx + 1] as string;
    expect(profile).not.toContain('CACHE');
    expect(profile).not.toContain('file-write*');
    expect(darwin.args.slice(-1)).toEqual(['--wasm']);

    expect(
      launchCommand('win32', String.raw`C:\run\run-win32-x64.exe`, {
        cacheDir: String.raw`C:\ignored`,
        mode: 'wasm',
      }),
    ).toEqual({
      args: ['--jail', '--wasm'],
      command: String.raw`C:\run\run-win32-x64.exe`,
    });
  });
});
