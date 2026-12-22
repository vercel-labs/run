import { afterEach, describe, expect, it } from 'vitest';
import {
  RunAbortedError,
  RunConcurrencyError,
  RunError,
  RunSourceTooLargeError,
  RunTimeoutError,
  getHostFunctionContext,
  run,
  runWasm,
  setMaxWorkers,
} from './index.js';

// Minimal zero-dependency WebAssembly binary builder for test modules.
const uleb = (value: number): number[] => {
  const out: number[] = [];
  let v = Math.trunc(value);
  do {
    let byte = v % 128;
    v = Math.floor(v / 128);
    if (v !== 0) {
      byte += 128;
    }
    out.push(byte);
  } while (v !== 0);
  return out;
};

const sleb = (value: number): number[] => {
  const out: number[] = [];
  let v = Math.trunc(value);
  let more = true;
  while (more) {
    let byte = ((v % 128) + 128) % 128;
    v = Math.floor(v / 128);
    const signBitSet = byte >= 64;
    if ((v === 0 && !signBitSet) || (v === -1 && signBitSet)) {
      more = false;
    } else {
      byte += 128;
    }
    out.push(byte);
  }
  return out;
};

const encodeStr = (text: string): number[] => {
  const bytes = [...new TextEncoder().encode(text)];
  return [...uleb(bytes.length), ...bytes];
};

const section = (id: number, body: number[]): number[] => [
  id,
  ...uleb(body.length),
  ...body,
];

const vec = (items: number[][]): number[] => [
  ...uleb(items.length),
  ...items.flat(),
];

const wasmModule = (...sections: number[][]): Uint8Array =>
  new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, ...sections.flat()]);

const VAL_I32 = 127;
const VAL_I64 = 126;
const VAL_F32 = 125;
const VAL_F64 = 124;

const funcType = (params: number[], results: number[]): number[] => [
  96,
  ...uleb(params.length),
  ...params,
  ...uleb(results.length),
  ...results,
];

const codeBody = (locals: number[][], body: number[]): number[] => {
  const payload = [...vec(locals), ...body, 11];
  return [...uleb(payload.length), ...payload];
};

const importFunc = (mod: string, name: string, typeIdx: number): number[] => [
  ...encodeStr(mod),
  ...encodeStr(name),
  0,
  ...uleb(typeIdx),
];

const exportItem = (name: string, kind: number, idx: number): number[] => [
  ...encodeStr(name),
  kind,
  ...uleb(idx),
];

const dataSegment = (offset: number, bytes: Uint8Array | string): number[] => {
  const raw =
    typeof bytes === 'string'
      ? [...new TextEncoder().encode(bytes)]
      : [...bytes];
  return [0, 65, ...sleb(offset), 11, ...uleb(raw.length), ...raw];
};

// (module (func (export "add") (param i32 i32) (result i32) local.get 0 local.get 1 i32.add))
const addI32Wasm = wasmModule(
  section(1, vec([funcType([VAL_I32, VAL_I32], [VAL_I32])])),
  section(3, vec([[0]])),
  section(7, vec([exportItem('add', 0, 0)])),
  section(10, vec([codeBody([], [32, 0, 32, 1, 106])])),
);

// (module (func (export "add64") (param i64 i64) (result i64) local.get 0 local.get 1 i64.add))
const addI64Wasm = wasmModule(
  section(1, vec([funcType([VAL_I64, VAL_I64], [VAL_I64])])),
  section(3, vec([[0]])),
  section(7, vec([exportItem('add64', 0, 0)])),
  section(10, vec([codeBody([], [32, 0, 32, 1, 124])])),
);

// (module
//   (func (export "idF32") (param f32) (result f32) local.get 0)
//   (func (export "idF64") (param f64) (result f64) local.get 0))
const floatIdWasm = wasmModule(
  section(
    1,
    vec([funcType([VAL_F32], [VAL_F32]), funcType([VAL_F64], [VAL_F64])]),
  ),
  section(3, vec([[0], [1]])),
  section(7, vec([exportItem('idF32', 0, 0), exportItem('idF64', 0, 1)])),
  section(10, vec([codeBody([], [32, 0]), codeBody([], [32, 0])])),
);

// (module (func (export "spin") (loop (br 0))))
const spinWasm = wasmModule(
  section(1, vec([funcType([], [])])),
  section(3, vec([[0]])),
  section(7, vec([exportItem('spin', 0, 0)])),
  section(10, vec([codeBody([], [3, 64, 12, 0, 11])])),
);

// (module (func (export "trap") unreachable))
const trapWasm = wasmModule(
  section(1, vec([funcType([], [])])),
  section(3, vec([[0]])),
  section(7, vec([exportItem('trap', 0, 0)])),
  section(10, vec([codeBody([], [0])])),
);

// (module (memory (export "memory") 1) (func (export "grow") (param i32) (result i32) local.get 0 memory.grow 0))
const memoryGrowWasm = wasmModule(
  section(1, vec([funcType([VAL_I32], [VAL_I32])])),
  section(3, vec([[0]])),
  section(5, vec([[0, ...uleb(1)]])),
  section(7, vec([exportItem('memory', 2, 0), exportItem('grow', 0, 0)])),
  section(10, vec([codeBody([], [32, 0, 64, 0])])),
);

// (module (memory (export "memory") 512) (func (export "_start")))
const largeMemoryWasm = wasmModule(
  section(1, vec([funcType([], [])])),
  section(3, vec([[0]])),
  section(5, vec([[0, ...uleb(512)]])),
  section(7, vec([exportItem('memory', 2, 0), exportItem('_start', 0, 0)])),
  section(10, vec([codeBody([], [])])),
);

// WASI module: writes "out-msg\n" to fd 1, "err-msg\n" to fd 2, calls proc_exit(7).
const wasiStdoutStderrExitWasm = wasmModule(
  section(
    1,
    vec([
      funcType([VAL_I32, VAL_I32, VAL_I32, VAL_I32], [VAL_I32]),
      funcType([VAL_I32], []),
      funcType([], []),
    ]),
  ),
  section(
    2,
    vec([
      importFunc('wasi_snapshot_preview1', 'fd_write', 0),
      importFunc('wasi_snapshot_preview1', 'proc_exit', 1),
    ]),
  ),
  section(3, vec([[2]])),
  section(5, vec([[0, ...uleb(1)]])),
  section(7, vec([exportItem('memory', 2, 0), exportItem('_start', 0, 2)])),
  section(
    10,
    vec([
      codeBody(
        [],
        [
          // iov[0] = { ptr: 100, len: 8 } ("out-msg\n")
          65,
          ...sleb(0),
          65,
          ...sleb(100),
          54,
          2,
          0,
          65,
          ...sleb(4),
          65,
          ...sleb(8),
          54,
          2,
          0,
          65,
          ...sleb(1),
          65,
          ...sleb(0),
          65,
          ...sleb(1),
          65,
          ...sleb(32),
          16,
          0,
          26,
          // iov[0] = { ptr: 120, len: 8 } ("err-msg\n")
          65,
          ...sleb(0),
          65,
          ...sleb(120),
          54,
          2,
          0,
          65,
          ...sleb(4),
          65,
          ...sleb(8),
          54,
          2,
          0,
          65,
          ...sleb(2),
          65,
          ...sleb(0),
          65,
          ...sleb(1),
          65,
          ...sleb(32),
          16,
          0,
          26,
          // proc_exit(7)
          65,
          ...sleb(7),
          16,
          1,
        ],
      ),
    ]),
  ),
  section(
    11,
    vec([dataSegment(100, 'out-msg\n'), dataSegment(120, 'err-msg\n')]),
  ),
);

// WASI module: reads up to 64 bytes from stdin (fd 0) and writes them to stdout (fd 1).
const wasiEchoStdinWasm = wasmModule(
  section(
    1,
    vec([
      funcType([VAL_I32, VAL_I32, VAL_I32, VAL_I32], [VAL_I32]),
      funcType([], []),
    ]),
  ),
  section(
    2,
    vec([
      importFunc('wasi_snapshot_preview1', 'fd_read', 0),
      importFunc('wasi_snapshot_preview1', 'fd_write', 0),
    ]),
  ),
  section(3, vec([[1]])),
  section(5, vec([[0, ...uleb(1)]])),
  section(7, vec([exportItem('memory', 2, 0), exportItem('_start', 0, 2)])),
  section(
    10,
    vec([
      codeBody(
        [],
        [
          // iov at 0: { ptr: 64, len: 64 }
          65,
          ...sleb(0),
          65,
          ...sleb(64),
          54,
          2,
          0,
          65,
          ...sleb(4),
          65,
          ...sleb(64),
          54,
          2,
          0,
          // fd_read(0, 0, 1, 16) -> nread stored at [16]
          65,
          ...sleb(0),
          65,
          ...sleb(0),
          65,
          ...sleb(1),
          65,
          ...sleb(16),
          16,
          0,
          26,
          // iov.len = memory[16]
          65,
          ...sleb(4),
          65,
          ...sleb(16),
          40,
          2,
          0,
          54,
          2,
          0,
          // fd_write(1, 0, 1, 20)
          65,
          ...sleb(1),
          65,
          ...sleb(0),
          65,
          ...sleb(1),
          65,
          ...sleb(20),
          16,
          1,
          26,
        ],
      ),
    ]),
  ),
);

// WASI module: writes raw environ_get buffer (all env vars) to stdout (fd 1).
const wasiDumpEnvWasm = wasmModule(
  section(
    1,
    vec([
      // environ_sizes_get / environ_get
      funcType([VAL_I32, VAL_I32], [VAL_I32]),
      // fd_write
      funcType([VAL_I32, VAL_I32, VAL_I32, VAL_I32], [VAL_I32]),
      funcType([], []),
    ]),
  ),
  section(
    2,
    vec([
      importFunc('wasi_snapshot_preview1', 'environ_sizes_get', 0),
      importFunc('wasi_snapshot_preview1', 'environ_get', 0),
      importFunc('wasi_snapshot_preview1', 'fd_write', 1),
    ]),
  ),
  section(3, vec([[2]])),
  section(5, vec([[0, ...uleb(1)]])),
  section(7, vec([exportItem('memory', 2, 0), exportItem('_start', 0, 3)])),
  section(
    10,
    vec([
      codeBody(
        [],
        [
          // environ_sizes_get(countPtr=0, bufSizePtr=4)
          65,
          ...sleb(0),
          65,
          ...sleb(4),
          16,
          0,
          26,
          // environ_get(ptrs=64, buf=1024)
          65,
          ...sleb(64),
          65,
          ...sleb(1024),
          16,
          1,
          26,
          // iov at 16: { ptr: 1024, len: memory[4] }
          65,
          ...sleb(16),
          65,
          ...sleb(1024),
          54,
          2,
          0,
          65,
          ...sleb(20),
          65,
          ...sleb(4),
          40,
          2,
          0,
          54,
          2,
          0,
          // fd_write(1, 16, 1, 24)
          65,
          ...sleb(1),
          65,
          ...sleb(16),
          65,
          ...sleb(1),
          65,
          ...sleb(24),
          16,
          2,
          26,
        ],
      ),
    ]),
  ),
);

// WASI module: opens virtual file "hello.txt" under preopened fd 3 (/) and writes contents to stdout.
// Returns errno as exit code if path_open fails.
const wasiReadVirtualFileWasm = (fileName: string) =>
  wasmModule(
    section(
      1,
      vec([
        // path_open(dirfd, dirflags, path, path_len, oflags, rights_base, rights_inh, fdflags, out_fd) -> errno
        funcType(
          [
            VAL_I32,
            VAL_I32,
            VAL_I32,
            VAL_I32,
            VAL_I32,
            VAL_I64,
            VAL_I64,
            VAL_I32,
            VAL_I32,
          ],
          [VAL_I32],
        ),
        // fd_read / fd_write
        funcType([VAL_I32, VAL_I32, VAL_I32, VAL_I32], [VAL_I32]),
        // proc_exit
        funcType([VAL_I32], []),
        funcType([], []),
      ]),
    ),
    section(
      2,
      vec([
        importFunc('wasi_snapshot_preview1', 'path_open', 0),
        importFunc('wasi_snapshot_preview1', 'fd_read', 1),
        importFunc('wasi_snapshot_preview1', 'fd_write', 1),
        importFunc('wasi_snapshot_preview1', 'proc_exit', 2),
      ]),
    ),
    section(3, vec([[3]])),
    section(5, vec([[0, ...uleb(1)]])),
    section(7, vec([exportItem('memory', 2, 0), exportItem('_start', 0, 4)])),
    section(
      10,
      vec([
        codeBody(
          // local 0: errno
          [[1, VAL_I32]],
          [
            // path_open(fd=3, dirflags=0, path=200, len, oflags=0, rights_base=2, rights_inh=0, fdflags=0, out_fd_ptr=32)
            65,
            ...sleb(3),
            65,
            ...sleb(0),
            65,
            ...sleb(200),
            65,
            ...sleb(fileName.length),
            65,
            ...sleb(0),
            66,
            2,
            66,
            0,
            65,
            ...sleb(0),
            65,
            ...sleb(32),
            16,
            0,
            34,
            0,
            4,
            64,
            32,
            0,
            16,
            3,
            11,
            // iov at 0: { ptr: 512, len: 256 }
            65,
            ...sleb(0),
            65,
            ...sleb(512),
            54,
            2,
            0,
            65,
            ...sleb(4),
            65,
            ...sleb(256),
            54,
            2,
            0,
            // fd_read(memory[32], 0, 1, 40)
            65,
            ...sleb(32),
            40,
            2,
            0,
            65,
            ...sleb(0),
            65,
            ...sleb(1),
            65,
            ...sleb(40),
            16,
            1,
            26,
            // iov.len = memory[40]
            65,
            ...sleb(4),
            65,
            ...sleb(40),
            40,
            2,
            0,
            54,
            2,
            0,
            // fd_write(1, 0, 1, 44)
            65,
            ...sleb(1),
            65,
            ...sleb(0),
            65,
            ...sleb(1),
            65,
            ...sleb(44),
            16,
            2,
            26,
          ],
        ),
      ]),
    ),
    section(11, vec([dataSegment(200, fileName)])),
  );

// WASI module: writes 16 bytes from random_get and 8 bytes from clock_time_get(REALTIME) to stdout.
const wasiDeterminismWasm = wasmModule(
  section(
    1,
    vec([
      // random_get
      funcType([VAL_I32, VAL_I32], [VAL_I32]),
      // clock_time_get
      funcType([VAL_I32, VAL_I64, VAL_I32], [VAL_I32]),
      // fd_write
      funcType([VAL_I32, VAL_I32, VAL_I32, VAL_I32], [VAL_I32]),
      funcType([], []),
    ]),
  ),
  section(
    2,
    vec([
      importFunc('wasi_snapshot_preview1', 'random_get', 0),
      importFunc('wasi_snapshot_preview1', 'clock_time_get', 1),
      importFunc('wasi_snapshot_preview1', 'fd_write', 2),
    ]),
  ),
  section(3, vec([[3]])),
  section(5, vec([[0, ...uleb(1)]])),
  section(7, vec([exportItem('memory', 2, 0), exportItem('_start', 0, 3)])),
  section(
    10,
    vec([
      codeBody(
        [],
        [
          // random_get(buf=64, len=16)
          65,
          ...sleb(64),
          65,
          ...sleb(16),
          16,
          0,
          26,
          // clock_time_get(clock_id=0 REALTIME, precision=1000, out=80)
          65,
          ...sleb(0),
          66,
          ...sleb(1000),
          65,
          ...sleb(80),
          16,
          1,
          26,
          // iov at 0: { ptr: 64, len: 24 }
          65,
          ...sleb(0),
          65,
          ...sleb(64),
          54,
          2,
          0,
          65,
          ...sleb(4),
          65,
          ...sleb(24),
          54,
          2,
          0,
          // fd_write(1, 0, 1, 16)
          65,
          ...sleb(1),
          65,
          ...sleb(0),
          65,
          ...sleb(1),
          65,
          ...sleb(16),
          16,
          2,
          26,
        ],
      ),
    ]),
  ),
);

describe('runWasm()', () => {
  afterEach(() => {
    setMaxWorkers();
  });

  it('executes exported numeric functions across i32, i64, f32, and f64 losslessly', async () => {
    const i32Res = await runWasm({
      exportName: 'add',
      functionArgs: [20, 22],
      wasm: addI32Wasm,
    });
    expect(i32Res.exitCode).toBe(0);
    expect(i32Res.values).toEqual([42]);

    const typedI32 = await runWasm({
      exportName: 'add',
      functionArgs: [
        { type: 'i32', value: -10 },
        { type: 'i32', value: 3 },
      ],
      wasm: addI32Wasm,
    });
    expect(typedI32.values).toEqual([-7]);

    const bigA = 2n ** 55n + 123n;
    const bigB = 987_654_321n;
    const i64Res = await runWasm({
      exportName: 'add64',
      functionArgs: [bigA, bigB],
      wasm: addI64Wasm,
    });
    expect(i64Res.values).toEqual([bigA + bigB]);

    const nanRes = await runWasm({
      exportName: 'idF64',
      functionArgs: [Number.NaN],
      wasm: floatIdWasm,
    });
    expect(Number.isNaN(nanRes.values[0] as number)).toBe(true);

    const negZeroRes = await runWasm({
      exportName: 'idF64',
      functionArgs: [-0],
      wasm: floatIdWasm,
    });
    expect(Object.is(negZeroRes.values[0], -0)).toBe(true);

    const f32Res = await runWasm({
      exportName: 'idF32',
      functionArgs: [{ type: 'f32', value: Number.POSITIVE_INFINITY }],
      wasm: floatIdWasm,
    });
    expect(f32Res.values).toEqual([Number.POSITIVE_INFINITY]);
  });

  it('captures WASI stdout, stderr, truncation flags, stdin, and non-zero exit codes', async () => {
    const res = await runWasm({ wasm: wasiStdoutStderrExitWasm });
    expect(res.exitCode).toBe(7);
    expect(new TextDecoder().decode(res.stdout)).toBe('out-msg\n');
    expect(new TextDecoder().decode(res.stderr)).toBe('err-msg\n');
    expect(res.stdoutTruncated).toBe(false);
    expect(res.stderrTruncated).toBe(false);

    const truncated = await runWasm({
      limits: { maxStderrBytes: 3, maxStdoutBytes: 3 },
      wasm: wasiStdoutStderrExitWasm,
    });
    expect(truncated.exitCode).toBe(7);
    expect(new TextDecoder().decode(truncated.stdout)).toBe('out');
    expect(new TextDecoder().decode(truncated.stderr)).toBe('err');
    expect(truncated.stdoutTruncated).toBe(true);
    expect(truncated.stderrTruncated).toBe(true);

    const echoed = await runWasm({
      stdin: 'sandboxed stdin payload',
      wasm: wasiEchoStdinWasm,
    });
    expect(echoed.exitCode).toBe(0);
    expect(new TextDecoder().decode(echoed.stdout)).toBe(
      'sandboxed stdin payload',
    );
  });

  it('isolates WASI env from host process.env and serves only virtual read-only files', async () => {
    process.env.RUN_WASM_HOST_SECRET_CANARY = 'top-secret-host-value';
    try {
      const envRes = await runWasm({
        env: { GREETING: 'hi' },
        wasm: wasiDumpEnvWasm,
      });
      const envText = new TextDecoder().decode(envRes.stdout);
      expect(envText).toContain('GREETING=hi');
      expect(envText).not.toContain('RUN_WASM_HOST_SECRET_CANARY');
      expect(envText).not.toContain('top-secret-host-value');
    } finally {
      delete process.env.RUN_WASM_HOST_SECRET_CANARY;
    }

    const fileRes = await runWasm({
      files: { '/sub/hello.txt': 'virtual file contents' },
      wasm: wasiReadVirtualFileWasm('sub/hello.txt'),
    });
    expect(fileRes.exitCode).toBe(0);
    expect(new TextDecoder().decode(fileRes.stdout)).toBe(
      'virtual file contents',
    );

    // Host filesystem must NEVER be reachable from WASI.
    const hostProbe = await runWasm({
      files: { 'allowed.txt': 'ok' },
      wasm: wasiReadVirtualFileWasm('etc/hosts'),
    });
    expect(hostProbe.exitCode).not.toBe(0);
    expect(hostProbe.stdout.byteLength).toBe(0);
  });

  it('supports deterministic WASI clock and CSPRNG seeding', async () => {
    const determinism = {
      dateNowMs: 1_700_000_000_000,
      randomSeed: '0123456789abcdef0123456789abcdef',
    };
    const first = await runWasm({ determinism, wasm: wasiDeterminismWasm });
    const second = await runWasm({ determinism, wasm: wasiDeterminismWasm });
    expect(first.exitCode).toBe(0);
    expect(first.stdout).toEqual(second.stdout);
    const view = new DataView(
      first.stdout.buffer,
      first.stdout.byteOffset,
      first.stdout.byteLength,
    );
    expect(view.getBigUint64(16, true)).toBe(1_700_000_000_000n * 1_000_000n);
  });

  it('enforces timeoutMs, AbortSignal, memory limits, and traps cleanly', async () => {
    await expect(
      runWasm({
        exportName: 'spin',
        limits: { timeoutMs: 80 },
        wasm: spinWasm,
      }),
    ).rejects.toBeInstanceOf(RunTimeoutError);

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await expect(
      runWasm({
        abortSignal: controller.signal,
        exportName: 'spin',
        limits: { timeoutMs: 10_000 },
        wasm: spinWasm,
      }),
    ).rejects.toBeInstanceOf(RunAbortedError);

    await expect(
      runWasm({
        limits: { memoryLimitBytes: 4 * 1024 * 1024 },
        wasm: largeMemoryWasm,
      }),
    ).rejects.toMatchObject({ code: 'RUN_WASM_COMPILE_ERROR' });

    // Growing memory past memoryLimitBytes (32 pages max) fails cleanly with -1.
    const growRes = await runWasm({
      exportName: 'grow',
      functionArgs: [100],
      limits: { memoryLimitBytes: 2 * 1024 * 1024 },
      wasm: memoryGrowWasm,
    });
    expect(growRes.values).toEqual([-1]);

    await expect(
      runWasm({ exportName: 'trap', wasm: trapWasm }),
    ).rejects.toMatchObject({ code: 'RUN_WASM_TRAP' });

    await expect(
      runWasm({ wasm: new TextEncoder().encode('not-wasm') }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof RunError && err.code === 'RUN_WASM_COMPILE_ERROR',
    );
  });

  it('validates inputs strictly, rejects traversal/getters/oversize payloads, and respects concurrency limits', async () => {
    await expect(
      runWasm({
        limits: { maxModuleBytes: 8 },
        wasm: addI32Wasm,
      }),
    ).rejects.toBeInstanceOf(RunSourceTooLargeError);

    await expect(
      runWasm({
        files: { '../escape.txt': 'nope' },
        wasm: addI32Wasm,
      }),
    ).rejects.toBeInstanceOf(TypeError);

    let getterRan = false;
    const trickyEnv = {};
    Object.defineProperty(trickyEnv, 'SECRET', {
      enumerable: true,
      get() {
        getterRan = true;
        return 'leaked';
      },
    });
    await expect(
      runWasm({
        env: trickyEnv as Record<string, string>,
        wasm: addI32Wasm,
      }),
    ).rejects.toBeInstanceOf(TypeError);
    expect(getterRan).toBe(false);

    setMaxWorkers(1);
    const controller = new AbortController();
    const first = runWasm({
      abortSignal: controller.signal,
      exportName: 'spin',
      limits: { timeoutMs: 5000 },
      wasm: spinWasm,
    });
    try {
      await expect(
        runWasm({ exportName: 'add', functionArgs: [1, 2], wasm: addI32Wasm }),
      ).rejects.toBeInstanceOf(RunConcurrencyError);
      // Shared admission: run() must also see the active runWasm() worker slot.
      await expect(run({ source: 'return 1;' })).rejects.toBeInstanceOf(
        RunConcurrencyError,
      );
    } finally {
      controller.abort();
      await first.catch(() => {});
    }

    // WASI uint64 nanosecond ceiling for determinism.dateNowMs.
    await expect(
      runWasm({
        determinism: { dateNowMs: 18_446_744_073_710 },
        wasm: addI32Wasm,
      }),
    ).rejects.toBeInstanceOf(TypeError);

    // Oversized Wasm table declaration must be rejected before allocation.
    const hugeTableWasm = wasmModule(
      section(1, vec([funcType([], [])])),
      section(3, vec([[0]])),
      section(4, vec([[112, 0, ...uleb(100_000_000)]])),
      section(7, vec([exportItem('_start', 0, 0)])),
      section(10, vec([codeBody([], [])])),
    );
    await expect(runWasm({ wasm: hugeTableWasm })).rejects.toMatchObject({
      code: 'RUN_WASM_COMPILE_ERROR',
    });
  });

  it('preserves outer HostFunctionContext ALS when called nested inside run()', async () => {
    setMaxWorkers(4);
    const result = await run({
      hostFunctions: {
        tools: {
          compute: async (a: unknown, b: unknown) => {
            const before = getHostFunctionContext().invocationId;
            const wasmRes = await runWasm({
              exportName: 'add',
              functionArgs: [a as number, b as number],
              wasm: addI32Wasm,
            });
            const after = getHostFunctionContext().invocationId;
            expect(after).toBe(before);
            return wasmRes.values[0];
          },
        },
      },
      source: 'return await tools.compute(19, 23);',
    });
    expect(result).toEqual({ status: 'completed', value: 42 });
  });
});
