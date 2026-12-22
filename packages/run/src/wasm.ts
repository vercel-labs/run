import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import {
  RunAbortedError,
  RunConcurrencyError,
  RunSourceTooLargeError,
  deserializeError,
} from './errors.js';
import { exitHostFunctionContext } from './host-function-context.js';
import {
  getActiveWorkerReservations,
  getMaxWorkers,
  markWorkerMemoryStarted,
  releaseWorkerMemory,
  reserveWorkerMemory,
} from './runtime/max-workers.js';
import { executeWasmInProcess } from './runtime/process-worker.js';
import type {
  WasmWireValue,
  WasmWorkerRequest,
} from './runtime/process-worker.js';
import type {
  RunWasmDeterminism,
  RunWasmInput,
  RunWasmLimits,
  RunWasmResult,
  WasmFunctionArgument,
  WasmValue,
} from './types.js';
import { isPlainRecord } from './utils/object-validation.js';

const DEFAULT_WASM_TIMEOUT_MS = 30_000;
const DEFAULT_WASM_MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
const DEFAULT_WASM_MAX_MODULE_BYTES = 16 * 1024 * 1024;
const DEFAULT_WASM_MAX_STDOUT_BYTES = 1024 * 1024;
const DEFAULT_WASM_MAX_STDERR_BYTES = 1024 * 1024;
const DEFAULT_WASM_MAX_STDIN_BYTES = 4 * 1024 * 1024;
const DEFAULT_WASM_MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_WASM_OUTPUT_LIMIT = 16 * 1024 * 1024;
const MAX_WASM_WIRE_PAYLOAD_BYTES = 40 * 1024 * 1024;
const MAX_WASM_ARGS_ENV_BYTES = 256 * 1024;
const MAX_WASI_DATE_NOW_MS = 18_446_744_073_709;
const MAX_WASM_LIMIT_VALUE = 2_147_483_647;
const MAX_WASM_ARGS_COUNT = 1024;
const MAX_WASM_ENV_COUNT = 1024;
const MAX_WASM_FILES_COUNT = 1024;
const MAX_WASM_EXPORT_NAME_BYTES = 1024;
const MIN_I32 = -2_147_483_648;
const MAX_U32 = 4_294_967_295;
const MIN_I64 = -(2n ** 63n);
const MAX_U64 = 2n ** 64n - 1n;

let wasmInvocationCounter = 0;

interface NormalizedWasmLimits {
  timeoutMs: number;
  memoryLimitBytes: number;
  maxModuleBytes: number;
  maxStdoutBytes: number;
  maxStderrBytes: number;
  maxStdinBytes: number;
  maxFileBytes: number;
}

const positiveInteger = (
  value: unknown,
  fallback: number,
  path: string,
  max = MAX_WASM_LIMIT_VALUE,
): number => {
  const resolved = value === undefined ? fallback : value;
  if (
    typeof resolved !== 'number' ||
    !Number.isInteger(resolved) ||
    resolved <= 0
  ) {
    throw new TypeError(`${path} must be a positive integer.`);
  }
  if (resolved > max) {
    throw new TypeError(`${path} must be at most ${max}.`);
  }
  return resolved;
};

const normalizeWasmLimits = (
  limits: RunWasmLimits | undefined,
): NormalizedWasmLimits => {
  if (limits !== undefined && !isPlainRecord(limits)) {
    throw new TypeError('limits must be a plain object when provided.');
  }
  return {
    maxFileBytes: positiveInteger(
      limits?.maxFileBytes,
      DEFAULT_WASM_MAX_FILE_BYTES,
      'limits.maxFileBytes',
      MAX_WASM_WIRE_PAYLOAD_BYTES,
    ),
    maxModuleBytes: positiveInteger(
      limits?.maxModuleBytes,
      DEFAULT_WASM_MAX_MODULE_BYTES,
      'limits.maxModuleBytes',
      MAX_WASM_WIRE_PAYLOAD_BYTES,
    ),
    maxStderrBytes: positiveInteger(
      limits?.maxStderrBytes,
      DEFAULT_WASM_MAX_STDERR_BYTES,
      'limits.maxStderrBytes',
      MAX_WASM_OUTPUT_LIMIT,
    ),
    maxStdinBytes: positiveInteger(
      limits?.maxStdinBytes,
      DEFAULT_WASM_MAX_STDIN_BYTES,
      'limits.maxStdinBytes',
      MAX_WASM_WIRE_PAYLOAD_BYTES,
    ),
    maxStdoutBytes: positiveInteger(
      limits?.maxStdoutBytes,
      DEFAULT_WASM_MAX_STDOUT_BYTES,
      'limits.maxStdoutBytes',
      MAX_WASM_OUTPUT_LIMIT,
    ),
    memoryLimitBytes: positiveInteger(
      limits?.memoryLimitBytes,
      DEFAULT_WASM_MEMORY_LIMIT_BYTES,
      'limits.memoryLimitBytes',
    ),
    timeoutMs: positiveInteger(
      limits?.timeoutMs,
      DEFAULT_WASM_TIMEOUT_MS,
      'limits.timeoutMs',
    ),
  };
};

const toBytes = (value: Uint8Array | ArrayBuffer, label: string): Buffer => {
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) {
    return Buffer.from(value);
  }
  throw new TypeError(`${label} must be a Uint8Array or ArrayBuffer.`);
};

const encodeUint64Hex = (value: bigint): string =>
  BigInt.asUintN(64, value).toString(16).padStart(16, '0');

const encodeFloat64Hex = (value: number): string => {
  const buf = new ArrayBuffer(8);
  const view = new DataView(buf);
  view.setFloat64(0, value, false);
  return encodeUint64Hex(view.getBigUint64(0, false));
};

const encodeFloat32Hex = (value: number): string => {
  const buf = new ArrayBuffer(4);
  const view = new DataView(buf);
  view.setFloat32(0, value, false);
  return encodeUint64Hex(BigInt(view.getUint32(0, false)));
};

const encodeI32Hex = (value: number, index: number): string => {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < MIN_I32 ||
    value > MAX_U32
  ) {
    throw new TypeError(
      `functionArgs[${index}] must be a 32-bit integer for i32.`,
    );
  }
  return encodeUint64Hex(BigInt.asUintN(32, BigInt(value)));
};

const encodeI64Hex = (value: bigint, index: number): string => {
  if (typeof value !== 'bigint' || value < MIN_I64 || value > MAX_U64) {
    throw new TypeError(
      `functionArgs[${index}] must be a 64-bit bigint for i64.`,
    );
  }
  return encodeUint64Hex(value);
};

const encodeFunctionArgument = (
  arg: WasmFunctionArgument,
  index: number,
): WasmWireValue => {
  if (typeof arg === 'number') {
    return { bits: encodeFloat64Hex(arg), type: 'number' };
  }
  if (typeof arg === 'bigint') {
    return { bits: encodeI64Hex(arg, index), type: 'i64' };
  }
  if (!isPlainRecord(arg)) {
    throw new TypeError(
      `functionArgs[${index}] must be a number, bigint, or typed Wasm value object.`,
    );
  }
  const { type, value } = arg as { type?: unknown; value?: unknown };
  if (type === 'i32') {
    return { bits: encodeI32Hex(value as number, index), type: 'i32' };
  }
  if (type === 'i64') {
    return { bits: encodeI64Hex(value as bigint, index), type: 'i64' };
  }
  if (type === 'f32') {
    if (typeof value !== 'number') {
      throw new TypeError(`functionArgs[${index}].value must be a number.`);
    }
    return { bits: encodeFloat32Hex(value), type: 'f32' };
  }
  if (type === 'f64') {
    if (typeof value !== 'number') {
      throw new TypeError(`functionArgs[${index}].value must be a number.`);
    }
    return { bits: encodeFloat64Hex(value), type: 'f64' };
  }
  throw new TypeError(
    `functionArgs[${index}].type must be 'i32', 'i64', 'f32', or 'f64'.`,
  );
};

const decodeWasmWireValue = (entry: {
  type: 'i32' | 'i64' | 'f32' | 'f64';
  bits: string;
}): WasmValue => {
  const raw = BigInt(`0x${entry.bits}`);
  if (entry.type === 'i32') {
    return Number(BigInt.asIntN(32, raw));
  }
  if (entry.type === 'i64') {
    return BigInt.asIntN(64, raw);
  }
  const buf = new ArrayBuffer(8);
  const view = new DataView(buf);
  if (entry.type === 'f32') {
    view.setUint32(0, Number(BigInt.asUintN(32, raw)), false);
    return view.getFloat32(0, false);
  }
  view.setBigUint64(0, raw, false);
  return view.getFloat64(0, false);
};

const normalizeArgs = (args: readonly string[] | undefined): string[] => {
  if (args === undefined) {
    return [];
  }
  if (!Array.isArray(args)) {
    throw new TypeError('args must be an array of strings when provided.');
  }
  if (args.length > MAX_WASM_ARGS_COUNT) {
    throw new RangeError(
      `args cannot contain more than ${MAX_WASM_ARGS_COUNT} entries.`,
    );
  }
  const out: string[] = [];
  let totalBytes = 0;
  for (let i = 0; i < args.length; i += 1) {
    const item = args[i];
    if (typeof item !== 'string' || item.includes('\u0000')) {
      throw new TypeError(
        `args[${i}] must be a string without NUL characters.`,
      );
    }
    totalBytes += Buffer.byteLength(item);
    if (totalBytes > MAX_WASM_ARGS_ENV_BYTES) {
      throw new RunSourceTooLargeError(totalBytes, MAX_WASM_ARGS_ENV_BYTES);
    }
    out.push(item);
  }
  return out;
};

const normalizeEnv = (
  env: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined => {
  if (env === undefined) {
    return undefined;
  }
  if (!isPlainRecord(env)) {
    throw new TypeError('env must be a plain object when provided.');
  }
  const descriptors = Object.getOwnPropertyDescriptors(env);
  const entries = Object.entries(descriptors);
  if (entries.length > MAX_WASM_ENV_COUNT) {
    throw new RangeError(
      `env cannot contain more than ${MAX_WASM_ENV_COUNT} entries.`,
    );
  }
  const out: Record<string, string> = Object.create(null);
  let totalBytes = 0;
  for (const [key, descriptor] of entries) {
    if (!descriptor.enumerable) {
      continue;
    }
    if (!Object.hasOwn(descriptor, 'value')) {
      throw new TypeError(`env.${key} must be a data property.`);
    }
    if (
      key.length === 0 ||
      key.includes('=') ||
      key.includes('\u0000') ||
      typeof descriptor.value !== 'string' ||
      descriptor.value.includes('\u0000')
    ) {
      throw new TypeError(
        `env.${key} must have a valid key and string value without NUL bytes.`,
      );
    }
    totalBytes += Buffer.byteLength(key) + Buffer.byteLength(descriptor.value);
    if (totalBytes > MAX_WASM_ARGS_ENV_BYTES) {
      throw new RunSourceTooLargeError(totalBytes, MAX_WASM_ARGS_ENV_BYTES);
    }
    out[key] = descriptor.value;
  }
  return out;
};

const validateVirtualFilePath = (raw: string): string => {
  if (raw.length === 0 || raw.includes('\u0000') || raw.includes('\\')) {
    throw new TypeError(`Invalid virtual file path "${raw}".`);
  }
  const trimmed = raw.startsWith('/') ? raw.slice(1) : raw;
  if (trimmed.length === 0 || trimmed.endsWith('/')) {
    throw new TypeError(`Invalid virtual file path "${raw}".`);
  }
  const parts = trimmed.split('/');
  for (const seg of parts) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw new TypeError(`Invalid virtual file path "${raw}".`);
    }
  }
  return parts.join('/');
};

const normalizeFiles = (
  files: Readonly<Record<string, Uint8Array | string>> | undefined,
  maxFileBytes: number,
  remainingWireBytes: number,
): {
  entries: { path: string; contentBase64: string }[] | undefined;
  totalBytes: number;
} => {
  if (files === undefined) {
    return { entries: undefined, totalBytes: 0 };
  }
  if (!isPlainRecord(files)) {
    throw new TypeError('files must be a plain object when provided.');
  }
  const descriptors = Object.getOwnPropertyDescriptors(files);
  const entries = Object.entries(descriptors);
  if (entries.length > MAX_WASM_FILES_COUNT) {
    throw new RangeError(
      `files cannot contain more than ${MAX_WASM_FILES_COUNT} entries.`,
    );
  }
  const out: { path: string; contentBase64: string }[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;
  for (const [rawPath, descriptor] of entries) {
    if (!descriptor.enumerable) {
      continue;
    }
    if (!Object.hasOwn(descriptor, 'value')) {
      throw new TypeError(`files[${rawPath}] must be a data property.`);
    }
    const normalizedPath = validateVirtualFilePath(rawPath);
    if (seen.has(normalizedPath)) {
      throw new TypeError(`Duplicate virtual file path "${normalizedPath}".`);
    }
    seen.add(normalizedPath);
    let bytes: Buffer;
    if (typeof descriptor.value === 'string') {
      bytes = Buffer.from(descriptor.value, 'utf8');
    } else if (descriptor.value instanceof Uint8Array) {
      bytes = Buffer.from(
        descriptor.value.buffer,
        descriptor.value.byteOffset,
        descriptor.value.byteLength,
      );
    } else {
      throw new TypeError(
        `files["${rawPath}"] must be a string or Uint8Array.`,
      );
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > maxFileBytes) {
      throw new RunSourceTooLargeError(totalBytes, maxFileBytes);
    }
    if (totalBytes > remainingWireBytes) {
      throw new RunSourceTooLargeError(
        totalBytes + (MAX_WASM_WIRE_PAYLOAD_BYTES - remainingWireBytes),
        MAX_WASM_WIRE_PAYLOAD_BYTES,
      );
    }
    out.push({
      contentBase64: bytes.toString('base64'),
      path: normalizedPath,
    });
  }
  return { entries: out.length > 0 ? out : undefined, totalBytes };
};

const normalizeDeterminism = (
  determinism: RunWasmDeterminism | undefined,
): WasmWorkerRequest['determinism'] => {
  if (determinism === undefined) {
    return undefined;
  }
  if (!isPlainRecord(determinism)) {
    throw new TypeError('determinism must be a plain object when provided.');
  }
  let dateNowMs: number | undefined;
  if (determinism.dateNowMs !== undefined) {
    if (
      typeof determinism.dateNowMs !== 'number' ||
      !Number.isSafeInteger(determinism.dateNowMs) ||
      determinism.dateNowMs < 0 ||
      determinism.dateNowMs > MAX_WASI_DATE_NOW_MS
    ) {
      throw new TypeError(
        `determinism.dateNowMs must be an integer between 0 and ${MAX_WASI_DATE_NOW_MS}.`,
      );
    }
    ({ dateNowMs } = determinism);
  }
  let randomSeed: string | undefined;
  if (determinism.randomSeed !== undefined) {
    if (determinism.randomSeed instanceof Uint8Array) {
      if (
        determinism.randomSeed.byteLength !== 16 &&
        determinism.randomSeed.byteLength !== 32
      ) {
        throw new TypeError(
          'determinism.randomSeed Uint8Array must be 16 or 32 bytes.',
        );
      }
      randomSeed = Buffer.from(
        determinism.randomSeed.buffer,
        determinism.randomSeed.byteOffset,
        determinism.randomSeed.byteLength,
      ).toString('hex');
    } else if (typeof determinism.randomSeed === 'string') {
      if (
        !/^(?:[0-9a-fA-F]{32}|[0-9a-fA-F]{64})$/u.test(determinism.randomSeed)
      ) {
        throw new TypeError(
          'determinism.randomSeed string must be 32 or 64 hexadecimal characters.',
        );
      }
      randomSeed = determinism.randomSeed.toLowerCase();
    } else {
      throw new TypeError(
        'determinism.randomSeed must be a hex string or Uint8Array.',
      );
    }
  }
  if (dateNowMs === undefined && randomSeed === undefined) {
    return undefined;
  }
  return {
    ...(dateNowMs === undefined ? {} : { dateNowMs }),
    ...(randomSeed === undefined ? {} : { randomSeed }),
  };
};

const normalizeExportName = (
  exportName: string | undefined,
): string | undefined => {
  if (exportName === undefined) {
    return undefined;
  }
  if (
    typeof exportName !== 'string' ||
    exportName.length === 0 ||
    exportName.includes('\u0000') ||
    Buffer.byteLength(exportName) > MAX_WASM_EXPORT_NAME_BYTES
  ) {
    throw new TypeError(
      'exportName must be a non-empty string without NUL characters.',
    );
  }
  return exportName;
};

const normalizeFunctionArgs = (
  functionArgs: readonly WasmFunctionArgument[] | undefined,
  exportName: string | undefined,
): WasmWireValue[] | undefined => {
  if (functionArgs === undefined) {
    return undefined;
  }
  if (!Array.isArray(functionArgs)) {
    throw new TypeError('functionArgs must be an array when provided.');
  }
  if (exportName === undefined && functionArgs.length > 0) {
    throw new TypeError('functionArgs requires exportName to be specified.');
  }
  return functionArgs.length > 0
    ? functionArgs.map((arg, index) => encodeFunctionArgument(arg, index))
    : undefined;
};

const normalizeStdin = (
  stdin: Uint8Array | string | undefined,
  maxStdinBytes: number,
  remainingWireBytes: number,
): { base64: string | undefined; bytes: number } => {
  if (stdin === undefined) {
    return { base64: undefined, bytes: 0 };
  }
  let stdinBytes: Buffer;
  if (typeof stdin === 'string') {
    stdinBytes = Buffer.from(stdin, 'utf8');
  } else if (stdin instanceof Uint8Array) {
    stdinBytes = Buffer.from(stdin.buffer, stdin.byteOffset, stdin.byteLength);
  } else {
    throw new TypeError('stdin must be a string or Uint8Array.');
  }
  if (stdinBytes.byteLength > maxStdinBytes) {
    throw new RunSourceTooLargeError(stdinBytes.byteLength, maxStdinBytes);
  }
  if (stdinBytes.byteLength > remainingWireBytes) {
    throw new RunSourceTooLargeError(
      stdinBytes.byteLength +
        (MAX_WASM_WIRE_PAYLOAD_BYTES - remainingWireBytes),
      MAX_WASM_WIRE_PAYLOAD_BYTES,
    );
  }
  return {
    base64:
      stdinBytes.byteLength > 0 ? stdinBytes.toString('base64') : undefined,
    bytes: stdinBytes.byteLength,
  };
};

const normalizeReserveWorkers = (
  reserveWorkers: number | undefined,
): number => {
  if (reserveWorkers === undefined) {
    return 0;
  }
  if (!Number.isInteger(reserveWorkers) || reserveWorkers < 0) {
    throw new TypeError('reserveWorkers must be a non-negative integer.');
  }
  return reserveWorkers;
};

const normalizeWasmRequest = (
  input: RunWasmInput,
): {
  abortSignal: AbortSignal | undefined;
  additionalMemoryBytes: number;
  limits: NormalizedWasmLimits;
  request: WasmWorkerRequest;
  reserveWorkers: number;
} => {
  if (!isPlainRecord(input)) {
    throw new TypeError('runWasm input must be a plain object.');
  }
  const limits = normalizeWasmLimits(input.limits);
  const wasmBytes = toBytes(input.wasm, 'wasm');
  if (wasmBytes.byteLength === 0) {
    throw new TypeError('wasm must not be empty.');
  }
  if (wasmBytes.byteLength > limits.maxModuleBytes) {
    throw new RunSourceTooLargeError(
      wasmBytes.byteLength,
      limits.maxModuleBytes,
    );
  }

  const exportName = normalizeExportName(input.exportName);
  const functionArgs = normalizeFunctionArgs(input.functionArgs, exportName);
  const args = normalizeArgs(input.args);
  const env = normalizeEnv(input.env);
  const stdinResult = normalizeStdin(
    input.stdin,
    limits.maxStdinBytes,
    MAX_WASM_WIRE_PAYLOAD_BYTES - wasmBytes.byteLength,
  );
  const filesResult = normalizeFiles(
    input.files,
    limits.maxFileBytes,
    MAX_WASM_WIRE_PAYLOAD_BYTES - wasmBytes.byteLength - stdinResult.bytes,
  );
  const determinism = normalizeDeterminism(input.determinism);
  const reserveWorkers = normalizeReserveWorkers(input.reserveWorkers);

  if (
    input.abortSignal !== undefined &&
    !(input.abortSignal instanceof AbortSignal)
  ) {
    throw new TypeError('abortSignal must be an AbortSignal when provided.');
  }

  wasmInvocationCounter += 1;
  const invocationId = `wasm-${wasmInvocationCounter}-${randomBytes(8).toString('hex')}`;
  const sentinel = randomBytes(16).toString('hex');

  const request: WasmWorkerRequest = {
    frameSeq: 1,
    invocationId,
    options: limits,
    sentinel,
    type: 'wasm-run',
    wasmBase64: wasmBytes.toString('base64'),
    ...(exportName === undefined ? {} : { exportName }),
    ...(functionArgs === undefined ? {} : { functionArgs }),
    ...(args.length === 0 ? {} : { args }),
    ...(env === undefined ? {} : { env }),
    ...(stdinResult.base64 === undefined
      ? {}
      : { stdinBase64: stdinResult.base64 }),
    ...(filesResult.entries === undefined
      ? {}
      : { files: filesResult.entries }),
    ...(determinism === undefined ? {} : { determinism }),
  };

  return {
    abortSignal: input.abortSignal,
    additionalMemoryBytes:
      wasmBytes.byteLength + stdinResult.bytes + filesResult.totalBytes,
    limits,
    request,
    reserveWorkers,
  };
};

/**
 * Executes an untrusted WebAssembly module inside a fresh, one-shot, OS-jailed
 * interpreter worker process.
 *
 * The worker locks down OS sandboxing (Linux Bubblewrap + stacked seccomp-bpf
 * with W^X, macOS Seatbelt + rlimits, or Windows 0-capability AppContainer +
 * Job Object + ACG W^X) before decoding, validating, or running any WebAssembly
 * bytecode. Zero JIT/PROT_EXEC pages and zero host filesystem/network/env
 * capabilities are ever exposed.
 */
export const runWasm = async (input: RunWasmInput): Promise<RunWasmResult> =>
  await exitHostFunctionContext(async () => {
    const {
      abortSignal,
      additionalMemoryBytes,
      limits,
      request,
      reserveWorkers,
    } = normalizeWasmRequest(input);

    if (abortSignal?.aborted) {
      throw new RunAbortedError();
    }

    const active = getActiveWorkerReservations();
    const maxWorkers = getMaxWorkers({
      activeInvocations: active,
      additionalMemoryBytes,
      memoryLimitBytes: limits.memoryLimitBytes,
    });
    if (active + reserveWorkers >= maxWorkers) {
      throw new RunConcurrencyError(
        maxWorkers,
        reserveWorkers > 0 ? reserveWorkers : undefined,
      );
    }

    const reservation = reserveWorkerMemory(
      limits.memoryLimitBytes,
      additionalMemoryBytes,
      reserveWorkers,
    );
    if (reservation === undefined) {
      throw new RunConcurrencyError(maxWorkers);
    }
    if (reservation === 'reserve') {
      throw new RunConcurrencyError(maxWorkers, reserveWorkers);
    }

    try {
      const outcome = await executeWasmInProcess(request, {
        ...(abortSignal === undefined ? {} : { abortSignal }),
        onStarted: () => {
          markWorkerMemoryStarted(reservation);
        },
        timeoutMs: limits.timeoutMs,
      });

      if (!outcome.success) {
        throw deserializeError(outcome.error);
      }

      return {
        exitCode: outcome.exitCode,
        stderr: new Uint8Array(Buffer.from(outcome.stderrBase64, 'base64')),
        stderrTruncated: outcome.stderrTruncated,
        stdout: new Uint8Array(Buffer.from(outcome.stdoutBase64, 'base64')),
        stdoutTruncated: outcome.stdoutTruncated,
        values: outcome.values.map(decodeWasmWireValue),
      };
    } finally {
      releaseWorkerMemory(reservation);
    }
  });
