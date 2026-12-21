import { Buffer } from 'node:buffer';
import { createSignedContinuationCodec } from './continuation-codec.js';
import { exitHostFunctionContext } from './host-function-context.js';
import { createRunnerToken } from './runtime/invocation-sentinel.js';
import type {
  HostFunctionSnapshot,
  InvokableHostFunction,
} from './runtime/invocation-sentinel.js';
import { runManaged } from './runtime/manager.js';
import { warmup as warmupRuntime } from './runtime/process-worker.js';
import type {
  ContinuationCodec,
  HostFunctionManifest,
  HostFunctions,
  RunInput,
  RunModuleLoader,
  RunResult,
  Runner,
  RunnerOptions,
  SyncHostFunctions,
  WarmupOptions,
  WarmupResult,
} from './types.js';

const isRunSourceType = (
  value: unknown,
): value is NonNullable<RunInput['sourceType']> =>
  value === 'function-body' || value === 'module';

function missingContinuationCodec<TOKEN>(): ContinuationCodec<TOKEN> {
  const message =
    'Continuation signing is not configured. Set RUN_CONTINUATION_SECRET or pass continuationSecret or continuationCodec to createRunner().';
  const error = (): never => {
    throw new TypeError(message);
  };
  return { decode: error, encode: error };
}

const RESERVED_GLOBALS = new Set([
  'AggregateError',
  'Array',
  'ArrayBuffer',
  'Atomics',
  'BigInt',
  'BigInt64Array',
  'BigUint64Array',
  'Boolean',
  'DataView',
  'Date',
  'Error',
  'EvalError',
  'FinalizationRegistry',
  'Float16Array',
  'Float32Array',
  'Float64Array',
  'Infinity',
  'Int16Array',
  'Int32Array',
  'Int8Array',
  'InternalError',
  'Intl',
  'Iterator',
  'JSON',
  'Map',
  'Math',
  'NaN',
  'Number',
  'Object',
  'Promise',
  'Proxy',
  'RangeError',
  'ReferenceError',
  'Reflect',
  'RegExp',
  'Set',
  'SharedArrayBuffer',
  'String',
  'Symbol',
  'SyntaxError',
  'TypeError',
  'URIError',
  'Uint16Array',
  'Uint32Array',
  'Uint8Array',
  'Uint8ClampedArray',
  'WeakMap',
  'WeakRef',
  'WeakSet',
  'WebAssembly',
  'console',
  'decodeURI',
  'decodeURIComponent',
  'encodeURI',
  'encodeURIComponent',
  'escape',
  'eval',
  'Function',
  'globalThis',
  'isFinite',
  'isNaN',
  'parseFloat',
  'parseInt',
  'performance',
  'crypto',
  'undefined',
  'unescape',
]);

const RESERVED_HOST_FUNCTION_NAMES = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'then',
]);

const HOST_FUNCTION_IDENTIFIER_PATTERN = /^[A-Za-z_$][\w$]*$/u;

const readEnumerableDataEntries = (
  value: object,
  label: (name: string) => string,
): [string, unknown][] => {
  const entries: [string, unknown][] = [];
  for (const [name, descriptor] of Object.entries(
    Object.getOwnPropertyDescriptors(value),
  )) {
    if (descriptor.enumerable !== true) {
      throw new TypeError(`${label(name)} must be enumerable.`);
    }
    if (!Object.hasOwn(descriptor, 'value')) {
      throw new TypeError(`${label(name)} must be a data property.`);
    }
    entries.push([name, descriptor.value]);
  }
  return entries;
};

const validateAndSnapshotHostFunctions = (
  hostFunctions: HostFunctions,
): { manifest: HostFunctionManifest; snapshot: HostFunctionSnapshot } => {
  const hostFunctionManifest = new Map<string, ReadonlySet<string>>();
  const snapshot = new Map<string, InvokableHostFunction>();
  for (const [namespace, group] of readEnumerableDataEntries(
    hostFunctions,
    name => `Host function namespace "${name}"`,
  )) {
    if (
      Buffer.byteLength(namespace) > 512 ||
      !HOST_FUNCTION_IDENTIFIER_PATTERN.test(namespace)
    ) {
      throw new TypeError(`Invalid host function namespace: ${namespace}`);
    }
    if (
      RESERVED_GLOBALS.has(namespace) ||
      RESERVED_HOST_FUNCTION_NAMES.has(namespace) ||
      namespace.startsWith('__run')
    ) {
      throw new TypeError(`Reserved host function namespace: ${namespace}`);
    }
    if (typeof group !== 'object' || group === null || Array.isArray(group)) {
      throw new TypeError(
        `Host function namespace "${namespace}" must be an object.`,
      );
    }
    const hostFunctionNames = new Set<string>();
    for (const [name, hostFunction] of readEnumerableDataEntries(
      group,
      entryName => `Host function "${namespace}.${entryName}"`,
    )) {
      if (
        !HOST_FUNCTION_IDENTIFIER_PATTERN.test(name) ||
        Buffer.byteLength(`${namespace}.${name}`) > 1024 ||
        RESERVED_HOST_FUNCTION_NAMES.has(name) ||
        name.startsWith('__run')
      ) {
        throw new TypeError(`Invalid host function name: ${namespace}.${name}`);
      }
      if (typeof hostFunction !== 'function') {
        throw new TypeError(
          `Host function "${namespace}.${name}" must be a function.`,
        );
      }
      hostFunctionNames.add(name);
      snapshot.set(
        `${namespace}.${name}`,
        hostFunction as InvokableHostFunction,
      );
    }
    hostFunctionManifest.set(namespace, hostFunctionNames);
  }
  return { manifest: hostFunctionManifest, snapshot };
};

const snapshotModuleLoader = (
  moduleLoader: RunModuleLoader | undefined,
): RunModuleLoader | undefined => {
  if (moduleLoader === undefined) {
    return undefined;
  }
  if (typeof moduleLoader !== 'object' || moduleLoader === null) {
    throw new TypeError('Invalid moduleLoader configuration.');
  }
  const { identity, load, normalize } = moduleLoader;
  if (
    typeof load !== 'function' ||
    (normalize !== undefined && typeof normalize !== 'function') ||
    (identity !== undefined &&
      (typeof identity !== 'string' || Buffer.byteLength(identity) > 512))
  ) {
    throw new TypeError('Invalid moduleLoader configuration.');
  }
  return Object.freeze({
    ...(identity === undefined ? {} : { identity }),
    load: load.bind(moduleLoader),
    ...(normalize === undefined
      ? {}
      : { normalize: normalize.bind(moduleLoader) }),
  });
};

const copyRunInput = <TOKEN>(
  input: RunInput<TOKEN>,
): RunInput<TOKEN> & { reserveWorkers: number } => {
  // Spread reads own enumerable getters once, with the original receiver.
  // Read inherited or non-enumerable reserves only when spread omitted it.
  const copy = { ...input };
  const value = Object.hasOwn(copy, 'reserveWorkers')
    ? copy.reserveWorkers
    : input.reserveWorkers;
  const reserveWorkers = value === undefined ? 0 : value;
  if (!Number.isSafeInteger(reserveWorkers) || reserveWorkers < 0) {
    throw new TypeError('reserveWorkers must be a non-negative safe integer.');
  }
  return { ...copy, reserveWorkers };
};

/** Creates a runner with shared defaults. */
export const createRunner = <TOKEN = string>(
  options: RunnerOptions<TOKEN> = {},
): Runner<TOKEN> => {
  if (
    options.continuationCodec !== undefined &&
    options.continuationSecret !== undefined
  ) {
    throw new TypeError(
      'Runner continuationCodec and continuationSecret cannot be used together.',
    );
  }
  if (
    options.requireContinuationContext !== undefined &&
    typeof options.requireContinuationContext !== 'boolean'
  ) {
    throw new TypeError('Runner requireContinuationContext must be a boolean.');
  }
  const configuredSecret =
    options.continuationSecret ?? process.env.RUN_CONTINUATION_SECRET;
  const continuationCodec =
    options.continuationCodec ??
    (configuredSecret === undefined
      ? missingContinuationCodec<TOKEN>()
      : (createSignedContinuationCodec({
          secret: configuredSecret,
        }) as ContinuationCodec<TOKEN>));
  const continuationAudience = options.continuationAudience ?? 'run';
  const requireContinuationContext =
    continuationCodec.requiresContinuationContext === true ||
    options.requireContinuationContext === true;
  const syncHostFunctions: SyncHostFunctions =
    options.syncHostFunctions ?? Object.create(null);
  const {
    manifest: syncHostFunctionManifest,
    snapshot: syncHostFunctionSnapshot,
  } = validateAndSnapshotHostFunctions(syncHostFunctions);
  const runnerToken = createRunnerToken();
  if (
    continuationAudience.length === 0 ||
    Buffer.byteLength(continuationAudience) > 512
  ) {
    throw new TypeError(
      'Runner continuationAudience must contain between 1 and 512 bytes.',
    );
  }
  return {
    run<OUTPUT = unknown>(
      input: RunInput<TOKEN>,
    ): Promise<RunResult<OUTPUT, TOKEN>> {
      return exitHostFunctionContext(async () => {
        const copiedInput = copyRunInput(input);
        const hostFunctions = copiedInput.hostFunctions ?? Object.create(null);
        const {
          manifest: hostFunctionManifest,
          snapshot: hostFunctionSnapshot,
        } = validateAndSnapshotHostFunctions(hostFunctions);
        for (const namespace of syncHostFunctionManifest.keys()) {
          if (hostFunctionManifest.has(namespace)) {
            throw new TypeError(
              `Host function namespace "${namespace}" cannot be both asynchronous and synchronous.`,
            );
          }
        }
        if (
          copiedInput.sourceType !== undefined &&
          !isRunSourceType(copiedInput.sourceType)
        ) {
          throw new TypeError('Invalid sourceType configuration.');
        }
        const moduleLoader = snapshotModuleLoader(copiedInput.moduleLoader);
        if (
          moduleLoader !== undefined &&
          copiedInput.continuation !== undefined &&
          (moduleLoader.identity === undefined ||
            moduleLoader.identity.length === 0)
        ) {
          throw new TypeError(
            'A module loader must have a non-empty identity to resume a continuation.',
          );
        }
        const value = await runManaged({
          ...copiedInput,
          continuationAudience,
          continuationCodec,
          continuationEnabled:
            options.continuationCodec !== undefined ||
            configuredSecret !== undefined,
          hostFunctionManifest,
          hostFunctionSnapshot,
          hostFunctions,
          limits: {
            ...options.limits,
            ...copiedInput.limits,
          },
          ...(moduleLoader === undefined ? {} : { moduleLoader }),
          requireContinuationContext,
          runnerToken,
          syncHostFunctionManifest,
          syncHostFunctionSnapshot,
          syncHostFunctions,
        });
        return value as RunResult<OUTPUT, TOKEN>;
      });
    },
  };
};

let defaultRunner:
  | {
      continuationSecret: string | undefined;
      runner: Runner<string>;
    }
  | undefined;

/** Executes JavaScript in a fresh, hardened QuickJS context. */
export const run = async <OUTPUT = unknown>(
  input: RunInput<string>,
): Promise<RunResult<OUTPUT, string>> => {
  const continuationSecret = process.env.RUN_CONTINUATION_SECRET;
  if (
    defaultRunner === undefined ||
    defaultRunner.continuationSecret !== continuationSecret
  ) {
    defaultRunner = {
      continuationSecret,
      runner: createRunner({
        continuationAudience: 'run',
        ...(continuationSecret === undefined ? {} : { continuationSecret }),
      }),
    };
  }
  return await defaultRunner.runner.run<OUTPUT>(input);
};

/**
 * Prepares the native QuickJS compilation cache when capacity permits.
 * A ready result describes the cache. Standby startup is best effort and
 * can still be in progress when this promise settles.
 */
export const warmup = (options?: WarmupOptions): Promise<WarmupResult> =>
  warmupRuntime(options);
