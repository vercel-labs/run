/**
 * A host function made available to sandboxed JavaScript.
 */
export type HostFunction<
  ARGUMENTS extends unknown[] = unknown[],
  OUTPUT = unknown,
> = (...args: ARGUMENTS) => OUTPUT | Promise<OUTPUT>;

/**
 * Context supplied to each host function invocation.
 */
export interface HostFunctionContext {
  /** Signal aborted when the run is aborted, times out, or fails. */
  abortSignal: AbortSignal;
  /** Stable identifier for the current run attempt. */
  invocationId: string;
  /** Stable identifier for the logical run across every replay attempt. */
  logicalRunId: string;
  /** Stable identifier for this host function request within the run attempt. */
  requestId: string;
  /** One-based request order within the run attempt. */
  requestIndex: number;
  /** Fully qualified host function path, for example `tools.search`. */
  hostFunctionName: string;
  /** Interrupts this host function and suspends the run. */
  interrupt(payload: unknown): never;
  /** Present when an interrupted host function is reinvoked during replay. */
  resume?: HostFunctionResumeContext;
}

export interface HostFunctionResumeContext {
  interruptionId: string;
  payload: unknown;
  resolution: unknown;
}

/** A named collection of host functions. */
export type HostFunctionGroup = Record<string, HostFunction<never[], unknown>>;

/**
 * Host function groups installed as guest globals.
 *
 * A group named `tools` containing `search` is called as `tools.search()` in
 * sandboxed code.
 */
export type HostFunctions = Record<string, HostFunctionGroup>;

/** Host functions exposed to guest JavaScript with synchronous call semantics. */
export type SyncHostFunctions = HostFunctions;

/** Native ES module resolver used by QuickJS. */
export interface RunModuleLoader {
  /** Stable identity authenticated by continuations that use this loader. */
  identity?: string;
  /** Resolve a raw specifier relative to its importing module. */
  normalize?(specifier: string, importer: string): string | Promise<string>;
  /** Return source code for a normalized module specifier. */
  load(specifier: string): string | Promise<string>;
}

/** @internal */
export type HostFunctionManifest = ReadonlyMap<string, ReadonlySet<string>>;

/** Resource limits applied to one sandbox invocation. */
export interface RunLimits {
  /**
   * Wall-clock ceiling for the complete invocation, including time spent
   * waiting on host functions, module loaders, and continuation codecs.
   * Exceeding it fails with `RUN_TIMEOUT`.
   *
   * @default `30_000`
   */
  timeoutMs?: number;
  /**
   * Time the worker may spend running guest JavaScript in one invocation.
   * Time spent awaiting asynchronous host functions or blocked in synchronous
   * host functions and module loaders does not count. Each invocation,
   * including each continuation resume, starts with a fresh budget. Exceeding
   * it fails with `RUN_CPU_TIMEOUT`.
   *
   * This measures elapsed time while guest code runs, so it approximates CPU
   * time rather than reading per-thread CPU counters. Guest time never exceeds
   * wall time, so this limit only takes effect when it is lower than
   * `timeoutMs`.
   *
   * @default `10_000`
   */
  cpuTimeoutMs?: number;
  /** @default `64 * 1024 * 1024` */
  memoryLimitBytes?: number;
  /** @default `2 * 1024 * 1024` */
  maxStackSizeBytes?: number;
  /** @default `1024 * 1024` */
  maxResultBytes?: number;
  /** @default `64 * 1024` */
  maxConsoleOutputBytes?: number;
  /** @default `256 * 1024` */
  maxSourceBytes?: number;
  /** @default `1024 * 1024` */
  maxHostFunctionArgumentsBytes?: number;
  /** @default `4 * 1024 * 1024` */
  maxHostFunctionOutputBytes?: number;
  /** @default `256` */
  maxBridgeRequests?: number;
  /** @default `32` */
  maxInFlightBridgeRequests?: number;
  /** @default `32 * 1024 * 1024` */
  maxContinuationBytes?: number;
}

/** Shared defaults used by a runner. */
export interface RunnerOptions<TOKEN = string> {
  limits?: RunLimits;
  /** Host functions exposed with synchronous guest call semantics. */
  syncHostFunctions?: SyncHostFunctions;
  /** HMAC key used for signed continuations. Cannot be combined with continuationCodec. */
  continuationSecret?: string | Uint8Array;
  continuationCodec?: ContinuationCodec<TOKEN>;
  /** Authenticated application/endpoint audience for every continuation. */
  continuationAudience?: string;
  /**
   * When `true`, every invocation on this runner must provide a non-undefined
   * `continuationContext` (for example, a tenant or principal identifier).
   */
  requireContinuationContext?: boolean;
}

/** How the entry source is evaluated. */
export type RunSourceType = 'function-body' | 'module';

/** Input accepted by `run` and `Runner.run`. */
export interface RunInput<TOKEN = unknown> {
  /**
   * JavaScript or type-stripped TypeScript function-body source. Runtime type
   * stripping is used when provided natively by Node or Bun, or through the
   * optional TypeScript peer dependency on Node 20.
   * Top-level `await` and `return` are supported.
   */
  source: string;
  /**
   * Entry-source evaluation mode. A function body supports top-level `await`
   * and `return`; a module supports static imports and has no return value.
   * Defaults to `module` when `moduleLoader` is present and `function-body`
   * otherwise.
   */
  sourceType?: RunSourceType;
  hostFunctions?: HostFunctions;
  /**
   * Optional native ES module loader. It enables native dynamic imports in a
   * function body and static and dynamic imports in a module.
   */
  moduleLoader?: RunModuleLoader;
  abortSignal?: AbortSignal;
  limits?: RunLimits;
  /**
   * Minimum worker headroom required after admitting this invocation.
   * Must be a non-negative safe integer. Under the dynamic default, memory
   * headroom is estimated at this invocation's size, including bridge buffers.
   * Rejects with `RUN_CONCURRENCY_LIMIT` when headroom is unavailable.
   *
   * @default `0`
   */
  reserveWorkers?: number;
  continuation?: TOKEN;
  /**
   * Resolutions for a non-empty subset of pending interruptions. Required when
   * resuming a continuation; interruptions without a resolution remain pending.
   */
  resolutions?: RunResolution[];
  /**
   * Serializable tenant, principal, or policy context authenticated by a
   * continuation and required unchanged when it is resumed.
   */
  continuationContext?: unknown;
}

/** Result of a completed sandbox invocation. */
export interface RunCompletedResult<OUTPUT = unknown> {
  status: 'completed';
  value: OUTPUT;
}

export interface RunInterruption<PAYLOAD = unknown> {
  id: string;
  hostFunctionName: string;
  /** Complete guest argument list for the interrupted host function call. */
  arguments: unknown[];
  payload: PAYLOAD;
}

export interface RunInterruptedResult<TOKEN = unknown> {
  status: 'interrupted';
  interruptions: RunInterruption[];
  /** Opaque bearer capability. Persist it without modifying it. */
  continuation: TOKEN;
}

export interface RunResolution<VALUE = unknown> {
  interruptionId: string;
  value: VALUE;
}

/**
 * Result of a sandbox invocation.
 */
export type RunResult<OUTPUT = unknown, TOKEN = unknown> =
  | RunCompletedResult<OUTPUT>
  | RunInterruptedResult<TOKEN>;

export interface ContinuationCodec<TOKEN = unknown> {
  /** Require a non-empty, authenticated continuationContext on the runner. */
  readonly requiresContinuationContext?: boolean;
  encode(
    state: RunContinuationState,
    context?: ContinuationOperationContext,
  ): TOKEN | Promise<TOKEN>;
  decode(
    token: TOKEN,
    context?: ContinuationOperationContext,
  ): RunContinuationState | Promise<RunContinuationState>;
  /**
   * Optionally acquires a continuation for validation before consuming it.
   * The runtime commits valid continuations and rolls back failed or cancelled
   * decode attempts.
   */
  decodeTransaction?(
    token: TOKEN,
    context?: ContinuationOperationContext,
  ): ContinuationDecodeTransaction | Promise<ContinuationDecodeTransaction>;
}

export interface ContinuationDecodeTransaction {
  state: RunContinuationState;
  commit(): void | Promise<void>;
  rollback(): void | Promise<void>;
}

export interface ContinuationOperationContext {
  abortSignal: AbortSignal;
  deadlineMs: number;
}

/** Serializable replay state passed to a configured continuation codec. */
export interface RunContinuationState {
  version: 2;
  runtime: 'run-replay-v2';
  /** Present for workflows using aggregate attempt accounting; absent on legacy state. */
  bridgeRequestLimits?: {
    maxBridgeRequests: number;
    maxHostFunctionArgumentsBytes: number;
  };
  serde: 'run-js-v1';
  source: string;
  logicalRunId: string;
  scopeHash: string;
  determinism: RunDeterminismState;
  ledger: RunLedgerEntry[];
}

export interface RunDeterminismState {
  /** Initial Unix timestamp used by deterministic guest date APIs. */
  dateNowMs: number;
  /** 128-bit seed used by deterministic guest `Math.random()`. */
  randomSeed: string;
}

/**
 * One recorded host function outcome in a continuation ledger.
 *
 * The `bindingName` property name is part of the persisted continuation wire
 * format and must remain stable across package releases.
 */
export type RunLedgerEntry =
  | {
      bindingName: string;
      inputJson: string;
      status: 'fulfilled';
      settledOrder: number;
      dateNowMs: number;
      valueJson: string;
    }
  | {
      bindingName: string;
      inputJson: string;
      status: 'rejected';
      settledOrder: number;
      dateNowMs: number;
      error: SerializableError;
    }
  | {
      bindingName: string;
      inputJson: string;
      status: 'interrupted';
      interruptionId: string;
      payloadJson: string;
    }
  | {
      bridgeKind: 'sync-host' | 'module-normalize' | 'module-load';
      bindingName: string;
      /** Host settlement timestamp; absent on legacy synchronous entries. */
      dateNowMs?: number;
      inputJson: string;
      status: 'fulfilled';
      valueJson: string;
    }
  | {
      bridgeKind: 'sync-host' | 'module-normalize' | 'module-load';
      bindingName: string;
      /** Host settlement timestamp; absent on legacy synchronous entries. */
      dateNowMs?: number;
      inputJson: string;
      status: 'rejected';
      error: SerializableError;
    };

/** Configured JavaScript runner. */
export interface Runner<TOKEN = unknown> {
  run<OUTPUT = unknown>(
    input: RunInput<TOKEN>,
  ): Promise<RunResult<OUTPUT, TOKEN>>;
}

/** @internal */
export interface InternalRunInput extends RunInput<unknown> {
  reserveWorkers: number;
  runnerToken: symbol;
  hostFunctions: HostFunctions;
  hostFunctionManifest: HostFunctionManifest;
  hostFunctionSnapshot: ReadonlyMap<
    string,
    (...args: unknown[]) => unknown | Promise<unknown>
  >;
  syncHostFunctions: SyncHostFunctions;
  syncHostFunctionManifest: HostFunctionManifest;
  syncHostFunctionSnapshot: ReadonlyMap<
    string,
    (...args: unknown[]) => unknown | Promise<unknown>
  >;
  limits: RunLimits;
  continuationCodec: ContinuationCodec;
  continuationEnabled: boolean;
  continuationAudience: string;
  requireContinuationContext: boolean;
}

/** @internal */
export interface NormalizedRunOptions {
  timeoutMs: number;
  cpuTimeoutMs: number;
  memoryLimitBytes: number;
  maxStackSizeBytes: number;
  maxResultBytes: number;
  maxConsoleOutputBytes: number;
  maxSourceBytes: number;
  maxHostFunctionInputBytes: number;
  maxHostFunctionOutputBytes: number;
  maxBridgeRequests: number;
  maxInFlightBridgeRequests: number;
  maxContinuationBytes: number;
}

/** @internal */
export interface SerializableError {
  name: string;
  message: string;
  stack?: string;
  code?: string;
  details?: unknown;
}

/** Supported WebAssembly numeric value types for exported function calls. */
export type WasmValueType = 'i32' | 'i64' | 'f32' | 'f64';

/** A JavaScript value representing a WebAssembly numeric scalar (`i64` uses `bigint`). */
export type WasmValue = number | bigint;

/** Explicitly typed WebAssembly numeric argument. */
export type WasmTypedValue =
  | { type: 'i32' | 'f32' | 'f64'; value: number }
  | { type: 'i64'; value: bigint };

/** Argument accepted by `runWasm({ exportName, functionArgs })`. */
export type WasmFunctionArgument = WasmValue | WasmTypedValue;

/** Resource ceilings applied to one WebAssembly sandbox invocation. */
export interface RunWasmLimits {
  /**
   * Wall-clock ceiling for compiling, instantiating, and executing the module.
   * Exceeding it fails with `RUN_TIMEOUT`.
   *
   * @default `30_000`
   */
  timeoutMs?: number;
  /**
   * Maximum WebAssembly linear memory in bytes (rounded up to 64 KiB pages).
   *
   * @default `64 * 1024 * 1024`
   */
  memoryLimitBytes?: number;
  /**
   * Maximum WebAssembly binary size in bytes.
   *
   * @default `16 * 1024 * 1024`
   */
  maxModuleBytes?: number;
  /**
   * Maximum captured WASI stdout bytes before truncation.
   *
   * @default `1024 * 1024`
   */
  maxStdoutBytes?: number;
  /**
   * Maximum captured WASI stderr bytes before truncation.
   *
   * @default `1024 * 1024`
   */
  maxStderrBytes?: number;
  /**
   * Maximum WASI stdin bytes.
   *
   * @default `4 * 1024 * 1024`
   */
  maxStdinBytes?: number;
  /**
   * Maximum combined byte size across all virtual read-only `files`.
   *
   * @default `16 * 1024 * 1024`
   */
  maxFileBytes?: number;
}

/** Optional deterministic WASI clock and randomness settings for `runWasm()`. */
export interface RunWasmDeterminism {
  /**
   * Fixed WASI realtime clock timestamp in epoch milliseconds
   * (`0` to `18_446_744_073_709`, the maximum uint64 WASI nanosecond value).
   */
  dateNowMs?: number;
  /**
   * Deterministic seed for WASI `random_get` (`16` or `32` bytes as a
   * `Uint8Array`, or a `32`-/`64`-character hex string).
   */
  randomSeed?: string | Uint8Array;
}

/** Input accepted by `runWasm()`. */
export interface RunWasmInput {
  /** Raw WebAssembly binary (`.wasm`). */
  wasm: Uint8Array | ArrayBuffer;
  /**
   * Exported function name to invoke (for library or WASI reactor modules).
   *
   * - When omitted, executes the module's WASI `_start` entrypoint.
   * - When provided, runs `_initialize` first if exported (unless
   *   `exportName === '_initialize'`), then invokes `exportName` with
   *   `functionArgs`.
   */
  exportName?: string;
  /** Arguments passed to `exportName`. */
  functionArgs?: readonly WasmFunctionArgument[];
  /** Command-line arguments exposed to WASI `args_get`. Host argv is never inherited. */
  args?: readonly string[];
  /** Environment variables exposed to WASI `environ_get`. Host env is never inherited. */
  env?: Readonly<Record<string, string>>;
  /** Standard input exposed to WASI fd 0. */
  stdin?: Uint8Array | string;
  /**
   * Virtual in-memory read-only filesystem mounted at `/` for WASI.
   * Host filesystems are never exposed.
   */
  files?: Readonly<Record<string, Uint8Array | string>>;
  /** Optional deterministic WASI clock / PRNG configuration. */
  determinism?: RunWasmDeterminism;
  /** Resource ceilings for this invocation. */
  limits?: RunWasmLimits;
  /** Signal that aborts the invocation and terminates the sandboxed worker. */
  abortSignal?: AbortSignal;
  /**
   * Number of worker slots to leave free for concurrent invocations (same
   * admission semantics as `run()`).
   */
  reserveWorkers?: number;
}

/** Result returned by `runWasm()`. */
export interface RunWasmResult {
  /** WASI process exit code (`0` on normal return or `proc_exit(0)`). */
  exitCode: number;
  /** Captured WASI stdout bytes. */
  stdout: Uint8Array;
  /** Captured WASI stderr bytes. */
  stderr: Uint8Array;
  /** `true` if stdout exceeded `limits.maxStdoutBytes` and was truncated. */
  stdoutTruncated: boolean;
  /** `true` if stderr exceeded `limits.maxStderrBytes` and was truncated. */
  stderrTruncated: boolean;
  /** Return values from `exportName` (`number` for `i32`/`f32`/`f64`, `bigint` for `i64`). */
  values: WasmValue[];
}
