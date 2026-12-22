import { AsyncResource } from 'node:async_hooks';
import { Buffer } from 'node:buffer';
import { createHash, randomBytes } from 'node:crypto';
import {
  createRuntimeWorker,
  getSandboxMode,
  getStandbyWorkerCount,
  measureJsonBytes,
  reclaimBackgroundWorkers,
} from './process-worker.js';
import type { RuntimeWorker as Worker } from './process-worker.js';
import { normalizeUserSourceStack } from './source-stack.js';
import {
  RunAbortedError,
  RunBridgeLimitError,
  RunConcurrencyError,
  RunDetachedBridgeRequestError,
  RunError,
  RunProtocolError,
  RunTimeoutError,
  MAX_SERIALIZED_ERROR_BYTES,
  deserializeError,
  serializeBridgeErrorForGuest,
} from '../errors.js';
import {
  invokeHostFunction,
  raceAgainstAbort,
} from '../host-function-invocation.js';
import {
  exitHostFunctionContext,
  getActiveHostFunctionContextStore,
  runWithHostFunctionContext,
} from '../host-function-context.js';
import {
  assertContinuationState,
  assertContinuationTokenSize,
} from '../continuation-validation.js';
import {
  createScopedInterrupt,
  getHostFunctionInterruptOwner,
  isHostFunctionInterruptSignal,
} from '../interrupt.js';
import {
  createInvocationCapability,
  isUserThrownError,
  isValidStrictContinuationContext,
  markUserThrownError,
} from './invocation-sentinel.js';
import { normalizeOptions } from '../utils/options.js';
import {
  hasExactKeys as hasExactOwnKeys,
  isPlainRecord,
} from '../utils/object-validation.js';
import {
  assertJsonPayloadSize,
  normalizeJsonPayload,
  parseJsonPayload,
  toJsonPayload,
} from '../utils/serialization.js';
import { createPromiseWithResolvers } from '../utils/promise-with-resolvers.js';
import { assertSourceSize, transformSource } from '../utils/source-cache.js';
import type {
  HostFunctionContext,
  InternalRunInput,
  NormalizedRunOptions,
  RunContinuationState,
  ContinuationDecodeTransaction,
  RunDeterminismState,
  RunInterruptedResult,
  RunLedgerEntry,
  RunResult,
  ContinuationOperationContext,
} from '../types.js';
import {
  canReclaimWorkerMemory,
  getActiveWorkerReservations,
  getMaxWorkers,
  markWorkerMemoryStarted,
  releaseWorkerMemory,
  reserveWorkerMemory,
} from './max-workers.js';
import type { WorkerMemoryReservation } from './max-workers.js';
import type {
  MainToWorkerMessage,
  WorkerBridgeResponse,
  WorkerReadyMessage,
  WorkerResultMessage,
  WorkerHostFunctionRequest,
  WorkerToMainMessage,
} from './protocol.js';
import { assertWorkerToMainMessage } from './protocol-validation.js';
import {
  SyncBridgeRequestKind,
  MAX_SYNC_BRIDGE_BUFFER_BYTES,
  getSyncBridgeBufferBytes,
} from './sync-bridge-protocol.js';
import type {
  SyncBridgeRequest,
  SyncBridgeResponse,
} from './sync-bridge-protocol.js';

const getSyncBridgeHostFunctionName = (
  kind: SyncBridgeRequestKind,
  name: string,
): string => {
  if (kind === SyncBridgeRequestKind.HostFunction) {
    return name;
  }
  if (kind === SyncBridgeRequestKind.ModuleNormalize) {
    return 'moduleLoader.normalize';
  }
  return 'moduleLoader.load';
};

const getSyncBridgeLedgerKind = (
  kind: SyncBridgeRequestKind,
): 'sync-host' | 'module-normalize' | 'module-load' => {
  if (kind === SyncBridgeRequestKind.HostFunction) {
    return 'sync-host';
  }
  if (kind === SyncBridgeRequestKind.ModuleNormalize) {
    return 'module-normalize';
  }
  return 'module-load';
};

type AsyncLedgerEntry = Exclude<RunLedgerEntry, { bridgeKind: string }>;

const getLedgerSettlementOrder = (entry: RunLedgerEntry): number =>
  'bridgeKind' in entry || entry.status === 'interrupted'
    ? 0
    : entry.settledOrder;

interface ManagedWorkerRun {
  result: Promise<RunResult>;
}

type DecodedContinuation =
  | { state: unknown; transaction?: never }
  | { transaction: ContinuationDecodeTransaction; state?: never };

let activeInvocations = 0;
let terminatingWorkers = 0;
let workerFactory: () => Worker = createRuntimeWorker;
// Budget failures the worker reports for guest work. They end the invocation
// even when an interruption is pending, so suspending never resets a budget
// that guest code has already exhausted.
const TERMINAL_BUDGET_ERROR_CODES: ReadonlySet<string> = new Set([
  'RUN_BRIDGE_LIMIT',
  'RUN_CPU_TIMEOUT',
  'RUN_TIMEOUT',
]);

const isTerminalBudgetFailure = (message: WorkerResultMessage): boolean =>
  !message.success &&
  message.error?.code !== undefined &&
  TERMINAL_BUDGET_ERROR_CODES.has(message.error.code);

const runInBackground = async (operation: Promise<unknown>): Promise<void> => {
  await operation;
};

/**
 * Test-only worker protocol injection point.
 *
 * @internal
 */
export function setRuntimeWorkerFactoryForTest(
  factory: (() => Worker) | undefined,
): void {
  workerFactory = factory ?? createRuntimeWorker;
}

/** @internal */
export function getRuntimeDiagnostics(): {
  activeInvocations: number;
  idleWorkers: number;
  destroyedIdleWorkers: number;
  sandboxMode: string;
  standbyWorkers: number;
  terminatingWorkers: number;
} {
  return {
    activeInvocations,
    destroyedIdleWorkers: 0,
    idleWorkers: 0,
    sandboxMode: getSandboxMode(),
    standbyWorkers: getStandbyWorkerCount(),
    terminatingWorkers,
  };
}

async function prepareExecution(
  input: InternalRunInput,
  options: NormalizedRunOptions,
  deadlineMs: number,
  moduleMode: boolean,
) {
  const originalScope = createContinuationScopeHash(input, options);
  // Prior transforms differed on lone surrogates across Node and Bun. Bind
  // lossless execution to a distinct digest only for affected source. Keep
  // the original scope and transform throughout an existing workflow.
  const scopeHash = /\p{Cs}/u.test(input.source)
    ? createHash('sha256')
        .update('run:source-utf16:')
        .update(originalScope)
        .update(input.source, 'utf16le')
        .digest('hex')
    : originalScope;
  const prepare = (legacy: boolean, state?: RunContinuationState) => {
    const source = transformSource(input.source, moduleMode, legacy);
    assertSourceSize(source, options.maxSourceBytes);
    return { scopeHash: legacy ? originalScope : scopeHash, source, state };
  };
  if (input.continuation === undefined) {
    if ((input.resolutions?.length ?? 0) > 0) {
      throw new RunProtocolError(
        'Interruption resolutions require a continuation.',
      );
    }
    return { ...prepare(false), resolutions: [] };
  }
  assertContinuationTokenSize(input.continuation, options.maxContinuationBytes);
  const decoded = await decodeContinuation(
    input,
    input.continuation,
    deadlineMs,
    options.timeoutMs,
  );
  const { transaction } = decoded;
  const finalize = async (operation: () => void | Promise<void>) => {
    // Start cleanup even if the caller has already left. The race skips its
    // callback on pre-abort, which can also happen inside the finalizer itself.
    const pending = exitHostFunctionContext(async () => {
      await operation();
    });
    if (input.abortSignal?.aborted || Date.now() >= deadlineMs) {
      runInBackground(Promise.allSettled([pending]));
      throw input.abortSignal?.aborted
        ? new RunAbortedError()
        : new RunTimeoutError(options.timeoutMs);
    }
    await raceContinuationOperation(
      () => pending,
      input.abortSignal,
      deadlineMs,
      options.timeoutMs,
    );
  };
  let commitStarted = false;
  try {
    // Accessors on custom codec results must never be read again after validation.
    let state: unknown;
    try {
      state = structuredClone(transaction ? transaction.state : decoded.state);
    } catch {
      throw new RunProtocolError('Continuation state could not be cloned.');
    }
    const legacy =
      scopeHash !== originalScope &&
      isPlainRecord(state) &&
      state.scopeHash === originalScope;
    assertContinuationState(
      state,
      input.source,
      legacy ? originalScope : scopeHash,
      options,
    );
    const normalizedResolutions = assertAndNormalizeContinuationResolutions(
      state,
      input,
      options,
    );
    const execution = prepare(legacy, state);
    if (transaction !== undefined) {
      if (input.abortSignal?.aborted) {
        throw new RunAbortedError();
      }
      if (Date.now() >= deadlineMs) {
        throw new RunTimeoutError(options.timeoutMs);
      }
      commitStarted = true;
      await finalize(() => transaction.commit());
    }
    return { ...execution, resolutions: normalizedResolutions };
  } catch (error) {
    if (transaction !== undefined && !commitStarted) {
      await finalize(() => transaction.rollback());
    }
    throw error;
  }
}

async function decodeContinuation(
  input: InternalRunInput,
  token: unknown,
  deadlineMs: number,
  timeoutMs: number,
): Promise<DecodedContinuation> {
  try {
    const { continuationCodec } = input;
    const { decodeTransaction } = continuationCodec;
    if (decodeTransaction === undefined) {
      const state = await raceContinuationOperation(
        context =>
          exitHostFunctionContext(() =>
            continuationCodec.decode(token, context),
          ),
        input.abortSignal,
        deadlineMs,
        timeoutMs,
      );
      return { state };
    }
    const transaction = await raceContinuationOperation(
      context =>
        exitHostFunctionContext(() =>
          decodeTransaction.call(continuationCodec, token, context),
        ),
      input.abortSignal,
      deadlineMs,
      timeoutMs,
      rollbackDiscardedTransaction,
    );
    return { transaction };
  } catch (error) {
    if (RunError.isInstance(error)) {
      throw error;
    }
    throw new RunProtocolError('Continuation codec failed to decode token.', {
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

function assertAndNormalizeContinuationResolutions(
  state: RunContinuationState,
  input: InternalRunInput,
  options: NormalizedRunOptions,
): { interruptionId: string; value: string }[] {
  const pendingIds = new Set(
    state.ledger
      .filter(entry => entry.status === 'interrupted')
      .map(entry => entry.interruptionId),
  );
  const seen = new Set<string>();
  const normalized: { interruptionId: string; value: string }[] = [];
  for (const resolution of input.resolutions ?? []) {
    if (
      !isPlainRecord(resolution) ||
      !hasExactOwnKeys(resolution, ['interruptionId', 'value'])
    ) {
      throw new RunProtocolError('An interruption resolution is malformed.');
    }
    // Serializing the value may run user code. Bind it to the ID we checked,
    // never to a second read from the caller's resolution object.
    const { interruptionId, value } = resolution;
    if (
      typeof interruptionId !== 'string' ||
      !pendingIds.has(interruptionId) ||
      seen.has(interruptionId)
    ) {
      throw new RunProtocolError(
        'A resolution does not match exactly one pending interruption.',
        { interruptionId },
      );
    }
    seen.add(interruptionId);
    normalized.push({
      interruptionId,
      value: toJsonPayload(
        value,
        options.maxHostFunctionOutputBytes,
        `Resolution "${interruptionId}"`,
      ),
    });
  }
  if (pendingIds.size === 0 || seen.size === 0) {
    throw new RunProtocolError(
      'A continuation requires at least one resolution for a pending interruption.',
      { pending: pendingIds.size, received: seen.size },
    );
  }
  return normalized;
}

async function rollbackDiscardedTransaction(
  transaction: ContinuationDecodeTransaction,
): Promise<void> {
  await exitHostFunctionContext(() => transaction.rollback());
}

function raceContinuationOperation<T>(
  operation: (context: ContinuationOperationContext) => T | Promise<T>,
  abortSignal: AbortSignal | undefined,
  deadlineMs: number,
  timeoutMs: number,
  onDiscardedResult?: (result: T) => void | Promise<void>,
): Promise<T> {
  return exitHostFunctionContext(async () => {
    if (abortSignal?.aborted) {
      throw new RunAbortedError();
    }
    const operationAbortController = new AbortController();
    const aborted = createPromiseWithResolvers<never>();
    const rejectOnAbort = () => {
      operationAbortController.abort(abortSignal?.reason);
      aborted.reject(new RunAbortedError());
    };
    abortSignal?.addEventListener('abort', rejectOnAbort, { once: true });
    const remainingMs = Math.max(0, deadlineMs - Date.now());
    const timedOut = createPromiseWithResolvers<never>();
    const timeoutHandle = setTimeout(() => {
      operationAbortController.abort(new RunTimeoutError(timeoutMs));
      timedOut.reject(new RunTimeoutError(timeoutMs));
    }, remainingMs);
    const startOperation = async (): Promise<T> => {
      await Promise.resolve();
      return operation({
        abortSignal: operationAbortController.signal,
        deadlineMs,
      });
    };
    const operationPromise = startOperation();
    try {
      return await Promise.race([
        operationPromise,
        aborted.promise,
        timedOut.promise,
      ]);
    } catch (error) {
      if (
        operationAbortController.signal.aborted &&
        onDiscardedResult !== undefined
      ) {
        runInBackground(
          discardContinuationOperationResult(
            operationPromise,
            onDiscardedResult,
          ),
        );
      }
      throw error;
    } finally {
      clearTimeout(timeoutHandle);
      abortSignal?.removeEventListener('abort', rejectOnAbort);
    }
  });
}

async function discardContinuationOperationResult<T>(
  operation: Promise<T>,
  onDiscardedResult: (result: T) => void | Promise<void>,
): Promise<void> {
  try {
    const result = await operation;
    await onDiscardedResult(result);
  } catch {
    // Expiring storage claims recover abandoned work if cleanup cannot finish.
  }
}

export async function runManaged(input: InternalRunInput): Promise<RunResult> {
  const { reserveWorkers } = input;
  const normalizedOptions = normalizeOptions(input.limits);
  const deadlineMs = Date.now() + normalizedOptions.timeoutMs;
  if (input.abortSignal?.aborted) {
    throw new RunAbortedError();
  }
  const needsSyncBridge =
    input.moduleLoader !== undefined || input.syncHostFunctionManifest.size > 0;
  const syncBridgeBytes = needsSyncBridge
    ? getSyncBridgeBufferBytes(
        normalizedOptions.maxHostFunctionInputBytes,
        normalizedOptions.maxHostFunctionOutputBytes,
      )
    : 0;
  if (syncBridgeBytes > normalizedOptions.memoryLimitBytes) {
    throw new RunBridgeLimitError(
      `Synchronous bridge requires ${syncBridgeBytes} bytes, exceeding the ${normalizedOptions.memoryLimitBytes} byte invocation memory limit.`,
      {
        memoryLimitBytes: normalizedOptions.memoryLimitBytes,
        syncBridgeBytes,
      },
    );
  }
  if (syncBridgeBytes > MAX_SYNC_BRIDGE_BUFFER_BYTES) {
    throw new RunBridgeLimitError(
      `Synchronous bridge requires ${syncBridgeBytes} bytes, exceeding the ${MAX_SYNC_BRIDGE_BUFFER_BYTES} byte bridge capacity limit.`,
      {
        maxSyncBridgeBytes: MAX_SYNC_BRIDGE_BUFFER_BYTES,
        syncBridgeBytes,
      },
    );
  }
  const totalActive = () =>
    Math.max(activeInvocations, getActiveWorkerReservations());
  const capacity = () =>
    getMaxWorkers({
      activeInvocations: totalActive(),
      additionalMemoryBytes: syncBridgeBytes,
      memoryLimitBytes: normalizedOptions.memoryLimitBytes,
    });
  let maxWorkers = capacity();
  // Live memory can include a speculative child. Recheck after reclaiming it,
  // but never queue behind other invocations or bypass the hard worker cap.
  if (canReclaimWorkerMemory(maxWorkers, reserveWorkers)) {
    const draining = reclaimBackgroundWorkers();
    if (draining) {
      await raceContinuationOperation(
        () => draining,
        input.abortSignal,
        deadlineMs,
        normalizedOptions.timeoutMs,
      );
      maxWorkers = capacity();
    }
  }
  const activeCount = totalActive();
  if (activeCount >= maxWorkers) {
    throw new RunConcurrencyError(maxWorkers);
  }
  const memoryReservation = reserveWorkerMemory(
    normalizedOptions.memoryLimitBytes,
    syncBridgeBytes,
    reserveWorkers,
  );
  if (memoryReservation === undefined) {
    throw new RunConcurrencyError(Math.max(1, activeCount));
  }
  if (
    reserveWorkers > maxWorkers - activeCount - 1 ||
    memoryReservation === 'reserve'
  ) {
    if (memoryReservation !== 'reserve') {
      releaseWorkerMemory(memoryReservation);
    }
    throw new RunConcurrencyError(maxWorkers, reserveWorkers);
  }
  activeInvocations += 1;
  try {
    assertSourceSize(input.source, normalizedOptions.maxSourceBytes);
    const sourceType =
      input.sourceType ??
      (input.moduleLoader === undefined ? 'function-body' : 'module');
    const {
      source: transformedSource,
      scopeHash,
      state: continuationState,
      resolutions: normalizedResolutions,
    } = await exitHostFunctionContext(() =>
      prepareExecution(
        input,
        normalizedOptions,
        deadlineMs,
        sourceType === 'module',
      ),
    );
    if (input.abortSignal?.aborted) {
      throw new RunAbortedError();
    }
    const workerOptions = {
      ...normalizedOptions,
      timeoutMs: Math.max(1, deadlineMs - Date.now()),
    };
    const run = exitHostFunctionContext(() =>
      startWorkerRun({
        ...input,
        ...(continuationState === undefined ? {} : { continuationState }),
        deadlineMs,
        memoryReservation,
        normalizedOptions: workerOptions,
        originalSource: input.source,
        resolutions: normalizedResolutions,
        scopeHash,
        source: transformedSource,
        sourceType,
        timeoutErrorMs: normalizedOptions.timeoutMs,
      }),
    );
    return await run.result;
  } finally {
    activeInvocations -= 1;
    releaseWorkerMemory(memoryReservation);
  }
}

const getBridgeRequestAccounting = (
  state: RunContinuationState | undefined,
): 'admitted' | 'attempts' =>
  state !== undefined && state.bridgeRequestLimits === undefined
    ? 'admitted'
    : 'attempts';

function startWorkerRun({
  source,
  sourceType,
  originalSource,
  runnerToken,
  hostFunctions,
  hostFunctionManifest,
  hostFunctionSnapshot,
  syncHostFunctions,
  syncHostFunctionManifest,
  syncHostFunctionSnapshot,
  moduleLoader,
  abortSignal,
  resolutions,
  continuationCodec,
  continuationEnabled,
  continuationState,
  normalizedOptions,
  timeoutErrorMs,
  memoryReservation,
  scopeHash,
  deadlineMs,
}: InternalRunInput & {
  originalSource: string;
  sourceType: 'function-body' | 'module';
  continuationState?: RunContinuationState;
  normalizedOptions: NormalizedRunOptions;
  timeoutErrorMs: number;
  memoryReservation: WorkerMemoryReservation;
  scopeHash: string;
  deadlineMs: number;
}): ManagedWorkerRun {
  const capability = createInvocationCapability({
    hostFunctions: hostFunctionSnapshot,
    runnerToken,
    syncHostFunctions: syncHostFunctionSnapshot,
  });
  const { invocationId, wireSentinel } = capability;
  const worker = workerFactory();
  let consoleBytes = 0;
  const invocationContext = exitHostFunctionContext(
    () => new AsyncResource('run:invocation'),
  );
  const bindInvocationContext =
    <Args extends unknown[]>(
      handler: (...args: Args) => void,
    ): ((...args: Args) => void) =>
    (...args: Args): void => {
      invocationContext.runInAsyncScope(handler, undefined, ...args);
    };

  const outerAbortSignal = abortSignal;
  const bridgeRequestAccounting = getBridgeRequestAccounting(continuationState);
  const invocationAbortController = new AbortController();

  let resultMessage: WorkerResultMessage | undefined;
  let callerSettled = false;
  let terminalReached = false;
  let workerCleanup: Promise<void> | undefined;
  let totalBridgeRequests = 0;
  let asyncBridgeRequests = 0;
  let syncBridgeRequests = 0;
  let syncBridgeOperationInFlight = false;
  let activeSyncRequest: { requestIndex: number; sequence: number } | undefined;
  let inFlightBridgeRequests = 0;
  let suspensionSettling = false;
  let interruptedResultPending: RunInterruptedResult | undefined;
  let workerReady = false;
  let workerStarted = false;
  let workerIdleRequestCount = 0;
  let workerIdleResponseCount = 0;
  let bridgeResponsesSent = 0;
  let nextHostFrameSeq = 1;
  let expectedWorkerFrameSeq = 1;
  const seenWorkerRequestIds = new Set<string>();
  const pendingAsyncRequests = new Set<string>();
  const replayedLedgerIndexes = new Set<number>();
  const appliedResolutionIds = new Set<string>();
  const initialLedgerLength = continuationState?.ledger.length ?? 0;
  const ledger: RunLedgerEntry[] = structuredClone(
    continuationState?.ledger ?? [],
  );
  let ledgerBytes = Buffer.byteLength(originalSource) + 128;
  const resolutionMap = new Map(
    (resolutions ?? []).map(item => [item.interruptionId, item.value]),
  );
  const pendingInterruptionIndexes = new Set<number>();
  let nextSettlementOrder = 0;
  for (const entry of ledger) {
    ledgerBytes += ledgerEntryBytes(entry);
    nextSettlementOrder = Math.max(
      nextSettlementOrder,
      getLedgerSettlementOrder(entry),
    );
  }
  let nextResponseOrder = 1;
  type QueuedBridgeResponse = Omit<
    WorkerBridgeResponse,
    'frameSeq' | 'sentinel'
  >;
  const queuedBridgeResponses = new Map<number, QueuedBridgeResponse>();
  const determinism: RunDeterminismState =
    continuationState === undefined
      ? {
          dateNowMs: Date.now(),
          randomSeed: randomBytes(16).toString('hex'),
        }
      : structuredClone(continuationState.determinism);
  const logicalRunId =
    continuationState?.logicalRunId ?? randomBytes(16).toString('hex');
  const nextHostEnvelope = () => {
    const frameSeq = nextHostFrameSeq;
    nextHostFrameSeq += 1;
    return { frameSeq, invocationId, sentinel: wireSentinel };
  };
  const {
    promise: result,
    reject: rejectResult,
    resolve: resolveResult,
  } = createPromiseWithResolvers<RunResult>();

  const abortInvocation = (reason: unknown) => {
    if (!invocationAbortController.signal.aborted) {
      invocationAbortController.abort(reason);
    }
  };

  const cleanupWorker = (): Promise<void> => {
    if (workerCleanup !== undefined) {
      return workerCleanup;
    }
    clearTimeout(timeoutHandle);
    outerAbortSignal?.removeEventListener('abort', onAbort);
    worker.off('message', onMessage);
    worker.off('error', onError);
    worker.off('exit', onExit);
    invocationContext.emitDestroy();
    // A job owns its slot until the child has actually closed, even on success.
    workerCleanup = terminateWorker(worker);
    return workerCleanup;
  };

  const settleCaller = (settle: () => void) => {
    if (callerSettled) {
      return;
    }
    callerSettled = true;
    try {
      settle();
    } catch (error) {
      rejectResult(error);
    }
  };

  const settleAfterWorkerCleanup = async (
    settle: () => void,
  ): Promise<void> => {
    try {
      await cleanupWorker();
      settleCaller(settle);
    } catch (error) {
      settleCaller(() => rejectResult(error));
    }
  };

  const failTerminal = (error: unknown) => {
    if (terminalReached) {
      return;
    }
    terminalReached = true;
    abortInvocation(error);
    runInBackground(settleAfterWorkerCleanup(() => rejectResult(error)));
  };

  // Both request kinds now share a single ordered stream. Never buffer a
  // gap or allow a second request while the guest is synchronously blocked.
  const admitBridgeRequest = (requestIndex: number): boolean => {
    if (terminalReached) {
      return false;
    }
    if (
      requestIndex !== totalBridgeRequests + 1 ||
      syncBridgeOperationInFlight ||
      suspensionSettling ||
      interruptedResultPending !== undefined
    ) {
      failTerminal(new RunProtocolError('Out-of-order bridge request.'));
      return false;
    }
    if (
      totalBridgeRequests >= normalizedOptions.maxBridgeRequests ||
      inFlightBridgeRequests >= normalizedOptions.maxInFlightBridgeRequests
    ) {
      const limit =
        totalBridgeRequests >= normalizedOptions.maxBridgeRequests
          ? `${normalizedOptions.maxBridgeRequests} bridge request`
          : `${normalizedOptions.maxInFlightBridgeRequests} in-flight bridge request`;
      failTerminal(
        new RunBridgeLimitError(
          `JavaScript runtime exceeded the ${limit} limit.`,
          {
            invocationId,
            maxBridgeRequests: normalizedOptions.maxBridgeRequests,
            maxInFlightBridgeRequests:
              normalizedOptions.maxInFlightBridgeRequests,
          },
        ),
      );
      return false;
    }
    totalBridgeRequests += 1;
    return true;
  };

  const onAbort = bindInvocationContext(() => {
    failTerminal(new RunAbortedError());
  });

  const timeoutHandle = setTimeout(
    bindInvocationContext(() => {
      failTerminal(new RunTimeoutError(timeoutErrorMs));
    }),
    normalizedOptions.timeoutMs,
  );

  function handleResult(message: WorkerResultMessage): void {
    if (syncBridgeOperationInFlight && !isTerminalBudgetFailure(message)) {
      failTerminal(new RunProtocolError('Result during synchronous request.'));
      return;
    }
    if (!message.success && message.error?.code === 'RUN_USER_SOURCE_ERROR') {
      message.error.stack = normalizeUserSourceStack({
        ...message.error,
        source,
        stack: message.error.stack,
      });
    }
    try {
      if (message.success) {
        if (message.valueJson === undefined) {
          throw new RunProtocolError(
            'JavaScript runtime worker result is missing its value.',
          );
        }
        assertJsonPayloadSize(
          message.valueJson,
          normalizedOptions.maxResultBytes,
          'JavaScript runtime result',
        );
      } else if (
        Buffer.byteLength(JSON.stringify(message.error)) >
        MAX_SERIALIZED_ERROR_BYTES
      ) {
        throw new RunProtocolError(
          'JavaScript runtime worker error exceeds the result size limit.',
        );
      }
    } catch (error) {
      failTerminal(
        error instanceof RunProtocolError
          ? error
          : new RunProtocolError(
              'JavaScript runtime worker result is invalid.',
            ),
      );
      return;
    }
    if (resultMessage !== undefined) {
      failTerminal(
        new RunProtocolError(
          `Worker sent duplicate result for invocation ${invocationId}.`,
          { invocationId },
        ),
      );
      return;
    }
    resultMessage = message;
    // An interruption cancels guest execution, but must never hide a terminal
    // budget or protocol failure reported by the worker while suspension was settling.
    if (
      isTerminalBudgetFailure(message) ||
      (!message.success && message.error?.code === 'RUN_PROTOCOL_ERROR')
    ) {
      failTerminal(deserializeResultError(message));
    }
  }

  function validateInboundEnvelope(message: WorkerToMainMessage): boolean {
    if (message.invocationId !== invocationId) {
      failTerminal(
        new RunProtocolError(
          `Worker message invocationId mismatch: expected ${invocationId}, received ${message.invocationId}.`,
          {
            expectedInvocationId: invocationId,
            messageType: message.type,
            receivedInvocationId: message.invocationId,
          },
        ),
      );
      return false;
    }
    if (message.sentinel !== wireSentinel) {
      failTerminal(
        new RunProtocolError('Worker message sentinel mismatch.', {
          invocationId,
          messageType: message.type,
        }),
      );
      return false;
    }
    if (message.frameSeq !== expectedWorkerFrameSeq) {
      failTerminal(
        new RunProtocolError(
          `Worker message frameSeq mismatch: expected ${expectedWorkerFrameSeq}, received ${message.frameSeq}.`,
          {
            expectedFrameSeq: expectedWorkerFrameSeq,
            invocationId,
            messageType: message.type,
            receivedFrameSeq: message.frameSeq,
          },
        ),
      );
      return false;
    }
    expectedWorkerFrameSeq += 1;
    if (workerReady) {
      failTerminal(
        new RunProtocolError(
          `Worker sent ${message.type} after ready for invocation ${invocationId}.`,
          { invocationId, messageType: message.type },
        ),
      );
      return false;
    }
    return true;
  }

  function handleBridgeIdle(
    message: Extract<WorkerToMainMessage, { type: 'bridge-idle' }>,
  ): void {
    if (
      message.requestCount > totalBridgeRequests ||
      message.responseCount > bridgeResponsesSent ||
      message.requestCount < workerIdleRequestCount ||
      message.responseCount < workerIdleResponseCount
    ) {
      failTerminal(
        new RunProtocolError(
          `Worker bridge-idle count mismatch: expected ${totalBridgeRequests} requests and ${bridgeResponsesSent} responses, received ${message.requestCount} requests and ${message.responseCount} responses.`,
          {
            expectedRequestCount: totalBridgeRequests,
            expectedResponseCount: bridgeResponsesSent,
            receivedRequestCount: message.requestCount,
            receivedResponseCount: message.responseCount,
          },
        ),
      );
      return;
    }
    workerIdleRequestCount = message.requestCount;
    workerIdleResponseCount = message.responseCount;
    settleInterruptionsIfQuiescent();
  }

  const onMessage = bindInvocationContext((value: unknown) => {
    try {
      assertWorkerToMainMessage(value, normalizedOptions);
    } catch (error) {
      failTerminal(error);
      return;
    }
    if (terminalReached) {
      return;
    }
    const message = value;
    if (!validateInboundEnvelope(message)) {
      return;
    }

    if (message.type === 'result') {
      if (message.success && !workerStarted) {
        failTerminal(
          new RunProtocolError(
            `Worker sent successful result before started for invocation ${invocationId}.`,
            { invocationId },
          ),
        );
        return;
      }
      handleResult(message);
      return;
    }

    if (message.type === 'ready') {
      workerReady = true;
      handleReadyMessage(message);
      return;
    }

    if (resultMessage !== undefined) {
      failTerminal(
        new RunProtocolError(
          `Worker sent ${message.type} after its terminal result for ${invocationId}.`,
          { invocationId, messageType: message.type },
        ),
      );
      return;
    }

    if (message.type === 'started') {
      if (workerStarted) {
        failTerminal(
          new RunProtocolError(
            `Worker sent duplicate started message for invocation ${invocationId}.`,
          ),
        );
        return;
      }
      workerStarted = true;
      markWorkerMemoryStarted(memoryReservation);
      return;
    }

    if (!workerStarted) {
      const label =
        message.type === 'console' ? 'console output' : message.type;
      failTerminal(
        new RunProtocolError(
          `Worker sent ${label} before started for invocation ${invocationId}.`,
          { invocationId, messageType: message.type },
        ),
      );
      return;
    }

    if (message.type === 'bridge-idle') {
      handleBridgeIdle(message);
      return;
    }

    if (message.type === 'console') {
      consoleBytes += Buffer.byteLength(message.line);
      if (consoleBytes > normalizedOptions.maxConsoleOutputBytes) {
        failTerminal(
          new RunProtocolError(
            'Console output exceeded the configured budget.',
          ),
        );
        return;
      }
      process[message.stream].write(message.line);
      return;
    }
    if (message.type === 'sync-request') {
      runInBackground(handleSyncRequest(message));
      return;
    }
    if (markWorkerRequest(message)) {
      runInBackground(handleHostFunctionRequest(message));
    }
  });

  const handleWorkerError = (error: Error) => {
    if (
      !(error instanceof RunProtocolError) &&
      interruptedResultPending !== undefined &&
      resultMessage !== undefined
    ) {
      terminalReached = true;
      const interruptedResult = interruptedResultPending;
      runInBackground(
        settleAfterWorkerCleanup(() => resolveResult(interruptedResult)),
      );
      return;
    }
    failTerminal(error);
  };
  const onError = bindInvocationContext(handleWorkerError);

  const onExit = bindInvocationContext((code: number) => {
    if (!terminalReached) {
      failTerminal(
        new Error(
          `JavaScript runtime worker exited before completion with code ${code}.`,
        ),
      );
    }
  });

  worker.on('message', onMessage);
  worker.on('error', onError);
  worker.on('exit', onExit);
  outerAbortSignal?.addEventListener('abort', onAbort, { once: true });
  if (outerAbortSignal?.aborted) {
    onAbort();
  }

  const runMessage: MainToWorkerMessage = {
    ...nextHostEnvelope(),
    bridgeRequestAccounting,
    determinism,
    hostFunctionNamespaces: [...hostFunctionManifest.keys()],
    moduleLoader: moduleLoader !== undefined,
    options: {
      cpuTimeoutMs: normalizedOptions.cpuTimeoutMs,
      executionTimeoutMs: getWorkerExecutionTimeoutMs(
        normalizedOptions.timeoutMs,
      ),
      maxBridgeRequests: normalizedOptions.maxBridgeRequests,
      maxConsoleOutputBytes: normalizedOptions.maxConsoleOutputBytes,
      maxHostFunctionInputBytes: normalizedOptions.maxHostFunctionInputBytes,
      maxResultBytes: normalizedOptions.maxResultBytes,
      maxStackSizeBytes: normalizedOptions.maxStackSizeBytes,
      memoryLimitBytes: normalizedOptions.memoryLimitBytes,
      timeoutMs: timeoutErrorMs,
    },
    source,
    sourceType,
    syncHostFunctionNamespaces: [...syncHostFunctionManifest.keys()],
    type: 'run',
  };

  if (!terminalReached) {
    try {
      // eslint-disable-next-line unicorn/require-post-message-target-origin -- Local IPC, not a browser window.
      worker.postMessage(runMessage);
    } catch (error) {
      failTerminal(error);
    }
  }

  return { result };

  function markWorkerRequest(message: WorkerHostFunctionRequest): boolean {
    if (terminalReached) {
      return false;
    }
    const expectedRequestId = `${invocationId}:bridge-${asyncBridgeRequests + 1}`;
    if (message.requestId !== expectedRequestId) {
      failTerminal(
        new RunProtocolError(
          `Worker sent out-of-sequence requestId ${message.requestId}; expected ${expectedRequestId}.`,
          { expectedRequestId, invocationId, requestId: message.requestId },
        ),
      );
      return false;
    }
    if (seenWorkerRequestIds.has(message.requestId)) {
      failTerminal(
        new RunProtocolError(
          `Worker sent duplicate requestId ${message.requestId}.`,
          { invocationId, requestId: message.requestId },
        ),
      );
      return false;
    }
    seenWorkerRequestIds.add(message.requestId);
    pendingAsyncRequests.add(message.requestId);

    asyncBridgeRequests += 1;
    return true;
  }

  async function handleHostFunctionRequest(
    message: WorkerHostFunctionRequest,
  ): Promise<void> {
    const { requestIndex } = message;
    const entryIndex = requestIndex - 1;
    const replayEntry = ledger[entryIndex];
    if (!admitBridgeRequest(requestIndex)) {
      return;
    }
    inFlightBridgeRequests += 1;
    try {
      if (replayEntry !== undefined) {
        if (replayedLedgerIndexes.has(entryIndex)) {
          throw new RunProtocolError('Duplicate continuation ledger replay.', {
            entryIndex,
            invocationId,
          });
        }
        replayedLedgerIndexes.add(entryIndex);
        assertReplayMatches(replayEntry, message);
        if (replayEntry.status === 'fulfilled') {
          queueBridgeResponse(replayEntry.settledOrder, {
            dateNowMs: replayEntry.dateNowMs,
            invocationId,
            requestId: message.requestId,
            success: true,
            type: 'bridge-response',
            valueJson: replayEntry.valueJson,
          });
          return;
        }
        if (replayEntry.status === 'rejected') {
          queueBridgeResponse(replayEntry.settledOrder, {
            dateNowMs: replayEntry.dateNowMs,
            error: replayEntry.error,
            invocationId,
            requestId: message.requestId,
            success: false,
            type: 'bridge-response',
          });
          return;
        }
        if (!resolutionMap.has(replayEntry.interruptionId)) {
          pendingInterruptionIndexes.add(entryIndex);
          return;
        }
        if (appliedResolutionIds.has(replayEntry.interruptionId)) {
          throw new RunProtocolError(
            'Duplicate continuation resolution application.',
            {
              interruptionId: replayEntry.interruptionId,
              invocationId,
            },
          );
        }
        appliedResolutionIds.add(replayEntry.interruptionId);
      }

      const hostFunctionContext: HostFunctionContext = {
        abortSignal: invocationAbortController.signal,
        hostFunctionName: message.hostFunctionName,
        interrupt: createScopedInterrupt(
          capability.token,
          invocationId,
          message.requestId,
        ),
        invocationId,
        logicalRunId,
        requestId: message.requestId,
        requestIndex,
      };
      if (replayEntry?.status === 'interrupted') {
        hostFunctionContext.resume = {
          interruptionId: replayEntry.interruptionId,
          payload: parseJsonPayload(
            replayEntry.payloadJson,
            `Interruption "${replayEntry.interruptionId}" payload`,
          ),
          resolution: parseJsonPayload(
            resolutionMap.get(replayEntry.interruptionId) as string,
            `Resolution "${replayEntry.interruptionId}"`,
          ),
        };
      }
      const outcome = await invokeHostFunction({
        capabilityToken: capability.token,
        context: hostFunctionContext,
        hostFunctionManifest,
        hostFunctionName: message.hostFunctionName,
        hostFunctionSnapshot: capability.hostFunctions,
        hostFunctions,
        inputJson: message.inputJson,
        maxHostFunctionInputBytes: normalizedOptions.maxHostFunctionInputBytes,
        maxHostFunctionOutputBytes:
          normalizedOptions.maxHostFunctionOutputBytes,
        runnerToken: capability.runnerToken,
      });
      if (terminalReached || suspensionSettling) {
        return;
      }
      if (outcome.status === 'interrupted') {
        const interruptionId =
          replayEntry?.status === 'interrupted'
            ? replayEntry.interruptionId
            : `interrupt-${requestIndex}`;
        setLedgerEntry(entryIndex, {
          bindingName: message.hostFunctionName,
          inputJson: message.inputJson,
          interruptionId,
          payloadJson: outcome.payloadJson,
          status: 'interrupted',
        });
        pendingInterruptionIndexes.add(entryIndex);
        return;
      }
      nextSettlementOrder += 1;
      const dateNowMs = Date.now();
      if (continuationEnabled || continuationState !== undefined) {
        setLedgerEntry(entryIndex, {
          bindingName: message.hostFunctionName,
          dateNowMs,
          inputJson: message.inputJson,
          settledOrder: nextSettlementOrder,
          status: 'fulfilled',
          valueJson: outcome.valueJson,
        });
      }
      queueBridgeResponse(nextSettlementOrder, {
        dateNowMs,
        invocationId,
        requestId: message.requestId,
        success: true,
        type: 'bridge-response',
        valueJson: outcome.valueJson,
      });
    } catch (error) {
      handleHostFunctionFailure(error, entryIndex, message);
    } finally {
      inFlightBridgeRequests -= 1;
      if (pendingInterruptionIndexes.size > 0 && inFlightBridgeRequests === 0) {
        settleInterruptionsIfQuiescent();
      }
    }
  }

  function handleHostFunctionFailure(
    error: unknown,
    entryIndex: number,
    message: WorkerHostFunctionRequest,
  ): void {
    if (terminalReached) {
      return;
    }
    if (error instanceof RunProtocolError && !isUserThrownError(error)) {
      failTerminal(error);
      return;
    }
    if (suspensionSettling) {
      return;
    }
    const serialized = serializeBridgeErrorForGuest(error, 'hostFunction');
    nextSettlementOrder += 1;
    const dateNowMs = Date.now();
    try {
      if (continuationEnabled || continuationState !== undefined) {
        setLedgerEntry(entryIndex, {
          bindingName: message.hostFunctionName,
          dateNowMs,
          error: serialized,
          inputJson: message.inputJson,
          settledOrder: nextSettlementOrder,
          status: 'rejected',
        });
      }
    } catch (recordError) {
      failTerminal(recordError);
      return;
    }
    queueBridgeResponse(nextSettlementOrder, {
      dateNowMs,
      error: serialized,
      invocationId,
      requestId: message.requestId,
      success: false,
      type: 'bridge-response',
    });
  }

  function assertCanCreateContinuation(): void {
    if (syncBridgeOperationInFlight) {
      throw new RunProtocolError(
        'A run cannot create a continuation while a synchronous bridge operation is in flight.',
      );
    }
    if (
      moduleLoader !== undefined &&
      (moduleLoader.identity === undefined ||
        moduleLoader.identity.length === 0)
    ) {
      throw new RunProtocolError(
        'A module loader must have a non-empty identity to create a continuation.',
      );
    }
    if (
      continuationState !== undefined &&
      (replayedLedgerIndexes.size < initialLedgerLength ||
        appliedResolutionIds.size !== resolutionMap.size)
    ) {
      throw new RunProtocolError(
        'Continuation suspended before replaying the full host function ledger.',
      );
    }
  }

  async function handleSyncRequest(request: SyncBridgeRequest): Promise<void> {
    try {
      if (moduleLoader === undefined && syncHostFunctionManifest.size === 0) {
        throw new RunProtocolError('Synchronous bridge is unavailable.');
      }
      if (request.sequence !== syncBridgeRequests + 1) {
        throw new RunProtocolError(
          `Synchronous bridge request sequence mismatch: expected ${syncBridgeRequests + 1}, received ${request.sequence}.`,
        );
      }
      if (activeSyncRequest !== undefined) {
        throw new RunProtocolError(
          'Overlapping synchronous bridge request is not permitted.',
        );
      }
      if (Buffer.byteLength(request.name) > 1024) {
        throw new RunProtocolError(
          'Synchronous bridge request name exceeds 1024 bytes.',
        );
      }
      assertJsonPayloadSize(
        request.payload,
        normalizedOptions.maxHostFunctionInputBytes,
        'Synchronous bridge request arguments',
      );
      if (!admitBridgeRequest(request.requestIndex)) {
        return;
      }
      const entryIndex = request.requestIndex - 1;
      const replayEntry = ledger[entryIndex];
      syncBridgeRequests += 1;
      syncBridgeOperationInFlight = true;
      activeSyncRequest = {
        requestIndex: request.requestIndex,
        sequence: request.sequence,
      };
      let response;
      try {
        if (replayEntry === undefined) {
          response = await dispatchSyncBridgeRequest(
            request.kind,
            request.name,
            request.payload,
            request.sequence,
            request.requestIndex,
          );
          assertSyncBridgeResponseSize(response);
          if (continuationEnabled || continuationState !== undefined) {
            recordSyncBridgeResponse(entryIndex, request, response);
          }
        } else {
          if (replayedLedgerIndexes.has(entryIndex)) {
            throw new RunProtocolError(
              'Duplicate synchronous continuation ledger replay.',
              { entryIndex, invocationId },
            );
          }
          replayedLedgerIndexes.add(entryIndex);
          response = replaySyncBridgeResponse(request, replayEntry);
        }
      } finally {
        syncBridgeOperationInFlight = false;
      }
      if (terminalReached || suspensionSettling) {
        activeSyncRequest = undefined;
        return;
      }
      if (
        activeSyncRequest === undefined ||
        activeSyncRequest.sequence !== request.sequence ||
        activeSyncRequest.requestIndex !== request.requestIndex
      ) {
        throw new RunProtocolError(
          'Synchronous bridge response correlation mismatch.',
        );
      }
      activeSyncRequest = undefined;
      bridgeResponsesSent += 1;
      const syncResponseMessage: MainToWorkerMessage = {
        ...nextHostEnvelope(),
        type: 'sync-response',
        ...response,
      };
      // eslint-disable-next-line unicorn/require-post-message-target-origin -- Local IPC, not a browser window.
      worker.postMessage(syncResponseMessage);
    } catch (error) {
      activeSyncRequest = undefined;
      failTerminal(
        error instanceof RunError
          ? error
          : new RunProtocolError('Synchronous bridge protocol failed.', {
              cause: error instanceof Error ? error.message : String(error),
            }),
      );
    }
  }

  function replaySyncBridgeResponse(
    request: SyncBridgeRequest,
    entry: RunLedgerEntry,
  ): SyncBridgeResponse {
    const bridgeKind = getSyncBridgeLedgerKind(request.kind);
    const bindingName = getSyncBridgeHostFunctionName(
      request.kind,
      request.name,
    );
    if (
      !('bridgeKind' in entry) ||
      entry.bridgeKind !== bridgeKind ||
      entry.bindingName !== bindingName ||
      entry.inputJson !== request.payload
    ) {
      throw new RunProtocolError(
        'Continuation replay diverged from the recorded synchronous bridge ledger.',
        { requestIndex: request.requestIndex },
      );
    }
    const timing =
      entry.dateNowMs === undefined
        ? undefined
        : { dateNowMs: entry.dateNowMs };
    return entry.status === 'fulfilled'
      ? {
          ...timing,
          payload: entry.valueJson,
          sequence: request.sequence,
          success: true,
        }
      : {
          ...timing,
          error: entry.error,
          sequence: request.sequence,
          success: false,
        };
  }

  function recordSyncBridgeResponse(
    entryIndex: number,
    request: SyncBridgeRequest,
    response: SyncBridgeResponse,
  ): void {
    const common = {
      bindingName: getSyncBridgeHostFunctionName(request.kind, request.name),
      bridgeKind: getSyncBridgeLedgerKind(request.kind),
      inputJson: request.payload,
      ...(response.dateNowMs === undefined
        ? undefined
        : { dateNowMs: response.dateNowMs }),
    } as const;
    setLedgerEntry(
      entryIndex,
      response.success
        ? {
            ...common,
            status: 'fulfilled',
            valueJson: response.payload,
          }
        : { ...common, error: response.error, status: 'rejected' },
    );
  }

  function assertSyncBridgeResponseSize(response: SyncBridgeResponse): void {
    if (!response.success) {
      assertJsonPayloadSize(
        JSON.stringify(response.error),
        normalizedOptions.maxHostFunctionOutputBytes,
        'Synchronous host bridge error',
      );
    }
  }

  async function dispatchSyncBridgeRequest(
    kind: SyncBridgeRequestKind,
    name: string,
    payload: string,
    sequence: number,
    requestIndex: number,
  ) {
    const requestId = `${invocationId}:sync-${sequence}`;
    const context: HostFunctionContext = {
      abortSignal: invocationAbortController.signal,
      hostFunctionName: getSyncBridgeHostFunctionName(kind, name),
      interrupt: createScopedInterrupt(
        capability.token,
        invocationId,
        requestId,
      ),
      invocationId,
      logicalRunId,
      requestId,
      requestIndex,
    };
    const syncScope = {
      capabilityToken: capability.token,
      invocationId,
      requestId,
      runnerToken: capability.runnerToken,
    };
    try {
      if (kind === SyncBridgeRequestKind.HostFunction) {
        const outcome = await invokeHostFunction({
          capabilityToken: capability.token,
          context,
          hostFunctionManifest: syncHostFunctionManifest,
          hostFunctionName: name,
          hostFunctionSnapshot: capability.syncHostFunctions,
          hostFunctions: syncHostFunctions,
          inputJson: payload,
          maxHostFunctionInputBytes:
            normalizedOptions.maxHostFunctionInputBytes,
          maxHostFunctionOutputBytes:
            normalizedOptions.maxHostFunctionOutputBytes,
          runnerToken: capability.runnerToken,
        });
        if (outcome.status === 'interrupted') {
          throw new RunProtocolError(
            'Synchronous host functions cannot interrupt a run.',
          );
        }
        return {
          dateNowMs: Date.now(),
          payload: outcome.valueJson,
          sequence,
          success: true as const,
        };
      }

      if (moduleLoader === undefined) {
        throw new RunProtocolError(
          'Worker requested module loading without a configured module loader.',
        );
      }
      let args: unknown;
      try {
        args = JSON.parse(payload) as unknown;
      } catch {
        throw new RunProtocolError('Module loader arguments are malformed.');
      }
      if (
        !Array.isArray(args) ||
        args.some(value => typeof value !== 'string')
      ) {
        throw new RunProtocolError('Module loader arguments are malformed.');
      }
      const assertSyncContext = (phase: 'entry' | 'post-await'): void => {
        const store = getActiveHostFunctionContextStore();
        if (
          store === undefined ||
          store.capabilityToken !== syncScope.capabilityToken ||
          store.runnerToken !== syncScope.runnerToken ||
          store.invocationId !== syncScope.invocationId ||
          store.requestId !== syncScope.requestId ||
          store.context !== context
        ) {
          throw new RunProtocolError(
            `Module loader context isolation mismatch at ${phase}.`,
          );
        }
      };
      const output = await raceAgainstAbort(
        runWithHostFunctionContext(
          context,
          async () => {
            assertSyncContext('entry');
            let value: string;
            if (kind === SyncBridgeRequestKind.ModuleNormalize) {
              if (args.length !== 2) {
                throw new RunProtocolError(
                  'Module normalize arguments are malformed.',
                );
              }
              const { normalize } = moduleLoader;
              try {
                value =
                  normalize === undefined
                    ? (args[0] as string)
                    : await normalize(args[0] as string, args[1] as string);
              } catch (userError) {
                if (!isHostFunctionInterruptSignal(userError)) {
                  markUserThrownError(userError);
                }
                throw userError;
              }
            } else {
              if (args.length !== 1) {
                throw new RunProtocolError(
                  'Module load arguments are malformed.',
                );
              }
              try {
                value = await moduleLoader.load(args[0] as string);
              } catch (userError) {
                if (!isHostFunctionInterruptSignal(userError)) {
                  markUserThrownError(userError);
                }
                throw userError;
              }
            }
            if (!context.abortSignal.aborted) {
              assertSyncContext('post-await');
            }
            return value;
          },
          syncScope,
        ),
        context.abortSignal,
      );
      if (typeof output !== 'string') {
        throw new TypeError(
          `${context.hostFunctionName} must return a string.`,
        );
      }
      let bridgeOutput = output;
      if (kind === SyncBridgeRequestKind.ModuleLoad) {
        assertSourceSize(output, normalizedOptions.maxSourceBytes);
        bridgeOutput = transformSource(output, true);
        assertSourceSize(bridgeOutput, normalizedOptions.maxSourceBytes);
      }
      // Module source is itself a JSON string nested in the response frame.
      measureJsonBytes(bridgeOutput);
      const encodedOutput = JSON.stringify(bridgeOutput);
      assertJsonPayloadSize(
        encodedOutput,
        normalizedOptions.maxHostFunctionOutputBytes,
        `${context.hostFunctionName} output`,
      );
      return {
        payload: encodedOutput,
        sequence,
        success: true as const,
      };
    } catch (error) {
      if (isHostFunctionInterruptSignal(error)) {
        const owner = getHostFunctionInterruptOwner(error);
        if (
          owner !== undefined &&
          owner.capabilityToken === capability.token &&
          owner.invocationId === invocationId
        ) {
          throw new RunProtocolError(
            kind === SyncBridgeRequestKind.HostFunction
              ? 'Synchronous host functions cannot interrupt a run.'
              : 'Module loaders cannot interrupt a run.',
          );
        }
        throw new RunProtocolError(
          'Cross-invocation interrupt attribution mismatch.',
        );
      }
      if (error instanceof RunProtocolError && !isUserThrownError(error)) {
        throw error;
      }
      return {
        ...(kind === SyncBridgeRequestKind.HostFunction
          ? { dateNowMs: Date.now() }
          : undefined),
        error:
          kind === SyncBridgeRequestKind.HostFunction
            ? serializeBridgeErrorForGuest(error, 'hostFunction')
            : serializeBridgeErrorForGuest(error, 'bridge'),
        sequence,
        success: false as const,
      };
    }
  }

  function queueBridgeResponse(
    settledOrder: number,
    message: QueuedBridgeResponse,
  ): void {
    if (
      queuedBridgeResponses.has(settledOrder) ||
      settledOrder < nextResponseOrder
    ) {
      failTerminal(
        new RunProtocolError('Duplicate bridge settlement order.', {
          settledOrder,
        }),
      );
      return;
    }
    queuedBridgeResponses.set(settledOrder, message);
    for (;;) {
      const next = queuedBridgeResponses.get(nextResponseOrder);
      if (next === undefined) {
        break;
      }
      queuedBridgeResponses.delete(nextResponseOrder);
      nextResponseOrder += 1;
      postBridgeResponse(next);
    }
  }

  function setLedgerEntry(index: number, entry: RunLedgerEntry): void {
    const previous = ledger[index];
    const nextBytes =
      ledgerBytes -
      (previous === undefined ? 0 : ledgerEntryBytes(previous)) +
      ledgerEntryBytes(entry);
    if (nextBytes > normalizedOptions.maxContinuationBytes) {
      throw new RunProtocolError(
        `Continuation state exceeds the ${normalizedOptions.maxContinuationBytes} byte size limit.`,
        { bytes: nextBytes, maxBytes: normalizedOptions.maxContinuationBytes },
      );
    }
    ledger[index] = entry;
    ledgerBytes = nextBytes;
  }

  function settleInterruptionsIfQuiescent(): void {
    if (
      pendingInterruptionIndexes.size > 0 &&
      inFlightBridgeRequests === 0 &&
      !syncBridgeOperationInFlight &&
      workerIdleRequestCount === totalBridgeRequests &&
      workerIdleResponseCount === bridgeResponsesSent
    ) {
      runInBackground(settleInterruptions());
    }
  }

  function assertReplayMatches(
    entry: RunLedgerEntry,
    message: WorkerHostFunctionRequest,
  ): asserts entry is AsyncLedgerEntry {
    if (
      'bridgeKind' in entry ||
      entry.bindingName !== message.hostFunctionName ||
      entry.inputJson !== message.inputJson
    ) {
      throw new RunProtocolError(
        'Continuation replay diverged from the recorded host function ledger.',
        {
          bridgeIndex: message.requestId,
          expectedHostFunctionName: entry.bindingName,
          receivedHostFunctionName: message.hostFunctionName,
        },
      );
    }
  }

  async function settleInterruptions(): Promise<void> {
    if (suspensionSettling || terminalReached) {
      return;
    }
    suspensionSettling = true;
    try {
      assertCanCreateContinuation();
      const interruptions = [...pendingInterruptionIndexes]
        .toSorted((left, right) => left - right)
        .map(index => {
          const entry = ledger[index];
          if (entry?.status !== 'interrupted') {
            throw new RunProtocolError(
              'Pending interruption has no matching ledger entry.',
              { index },
            );
          }
          return {
            arguments: parseJsonPayload(
              entry.inputJson,
              `Interruption "${entry.interruptionId}" arguments`,
            ) as unknown[],
            hostFunctionName: entry.bindingName,
            id: entry.interruptionId,
            payload: parseJsonPayload(
              entry.payloadJson,
              `Interruption "${entry.interruptionId}" payload`,
            ),
          };
        });
      const continuation = await raceContinuationOperation(
        context =>
          exitHostFunctionContext(() =>
            continuationCodec.encode(
              {
                ...(bridgeRequestAccounting === 'attempts'
                  ? {
                      bridgeRequestLimits: {
                        maxBridgeRequests: normalizedOptions.maxBridgeRequests,
                        maxHostFunctionArgumentsBytes:
                          normalizedOptions.maxHostFunctionInputBytes,
                      },
                    }
                  : undefined),
                determinism: structuredClone(determinism),
                ledger: structuredClone(ledger),
                logicalRunId,
                runtime: 'run-replay-v2',
                scopeHash,
                serde: 'run-js-v1',
                source: originalSource,
                version: 2,
              },
              context,
            ),
          ),
        outerAbortSignal,
        deadlineMs,
        timeoutErrorMs,
      );
      assertContinuationTokenSize(
        continuation,
        normalizedOptions.maxContinuationBytes,
      );
      if (terminalReached) {
        return;
      }
      assertCanCreateContinuation();
      const interruptedResult: RunInterruptedResult = {
        continuation,
        interruptions,
        status: 'interrupted',
      };
      interruptedResultPending = interruptedResult;
      abortInvocation(interruptedResult);
      if (workerReady) {
        finalizeInterruptedResult(interruptedResult);
        return;
      }
      if (resultMessage === undefined) {
        // eslint-disable-next-line unicorn/require-post-message-target-origin -- Local IPC, not a browser window.
        worker.postMessage({ ...nextHostEnvelope(), type: 'cancel' });
      }
    } catch (error) {
      failTerminal(error);
    }
  }

  function postBridgeResponse(message: QueuedBridgeResponse): void {
    if (terminalReached || suspensionSettling) {
      return;
    }
    if (!pendingAsyncRequests.delete(message.requestId)) {
      failTerminal(
        new RunProtocolError(
          `Attempted duplicate or unknown bridge response for ${message.requestId}.`,
          { invocationId, requestId: message.requestId },
        ),
      );
      return;
    }
    try {
      bridgeResponsesSent += 1;
      // eslint-disable-next-line unicorn/require-post-message-target-origin -- Local IPC, not a browser window.
      worker.postMessage({ ...message, ...nextHostEnvelope() });
    } catch (error) {
      failTerminal(error);
    }
  }

  function handleReadyMessage(message: WorkerReadyMessage): void {
    if (terminalReached) {
      return;
    }
    if (interruptedResultPending !== undefined) {
      finalizeInterruptedResult(interruptedResultPending);
      return;
    }
    if (resultMessage === undefined) {
      failTerminal(
        new RunProtocolError(
          `JavaScript runtime worker became ready without a result for ${message.invocationId}.`,
          { invocationId: message.invocationId },
        ),
      );
      return;
    }

    if (suspensionSettling) {
      return;
    }
    if (
      pendingInterruptionIndexes.size > 0 &&
      inFlightBridgeRequests === 0 &&
      !syncBridgeOperationInFlight &&
      (resultMessage.success ||
        resultMessage.error?.code === 'RUN_ABORTED' ||
        resultMessage.error?.code === 'RUN_DETACHED_BRIDGE_REQUEST')
    ) {
      runInBackground(settleInterruptions());
      return;
    }
    if (
      continuationState !== undefined &&
      (totalBridgeRequests < initialLedgerLength ||
        replayedLedgerIndexes.size < initialLedgerLength ||
        appliedResolutionIds.size !== resolutionMap.size)
    ) {
      failTerminal(
        new RunProtocolError(
          'Continuation completed before replaying the full host function ledger.',
        ),
      );
      return;
    }

    terminalReached = true;
    const finalResultMessage = resultMessage;
    if (inFlightBridgeRequests > 0) {
      const error = finalResultMessage.success
        ? new RunDetachedBridgeRequestError(
            `JavaScript runtime returned while ${inFlightBridgeRequests} bridge request(s) were still in flight.`,
            {
              inFlightBridgeRequests,
              invocationId,
              totalBridgeRequests,
            },
          )
        : deserializeResultError(finalResultMessage);
      abortInvocation(error);
      runInBackground(settleAfterWorkerCleanup(() => rejectResult(error)));
      return;
    }

    runInBackground(
      settleAfterWorkerCleanup(() =>
        settleWithResultMessage(
          finalResultMessage,
          resolveResult,
          rejectResult,
        ),
      ),
    );
  }

  function finalizeInterruptedResult(
    interruptedResult: RunInterruptedResult,
  ): void {
    if (terminalReached) {
      return;
    }
    try {
      assertCanCreateContinuation();
    } catch (error) {
      failTerminal(error);
      return;
    }
    if (resultMessage === undefined) {
      failTerminal(
        new RunProtocolError(
          `Worker became ready without a terminal result for ${invocationId}.`,
        ),
      );
      return;
    }
    terminalReached = true;
    runInBackground(
      settleAfterWorkerCleanup(() => resolveResult(interruptedResult)),
    );
  }
}

function createContinuationScopeHash(
  input: InternalRunInput,
  options: NormalizedRunOptions,
): string {
  const continuationContext = normalizeJsonPayload(
    input.continuationContext,
    options.maxContinuationBytes,
    'Continuation context',
  );
  // Validate the normalized snapshot that is actually included in the digest,
  // not a mutable context object before serialization or after interruption.
  if (
    input.requireContinuationContext &&
    !isValidStrictContinuationContext(continuationContext)
  ) {
    throw new TypeError(
      'Runner requireContinuationContext is enabled; every run() call must provide a non-empty continuationContext without undefined values.',
    );
  }
  const hostFunctionManifest = [...input.hostFunctionManifest.keys()]
    .toSorted()
    .flatMap(namespace =>
      [...(input.hostFunctionManifest.get(namespace) ?? [])]
        .toSorted()
        .map(name => `${namespace}.${name}`),
    );
  const syncHostFunctionManifest = [...input.syncHostFunctionManifest.keys()]
    .toSorted()
    .flatMap(namespace =>
      [...(input.syncHostFunctionManifest.get(namespace) ?? [])]
        .toSorted()
        .map(name => `${namespace}.${name}`),
    );
  return createHash('sha256')
    .update(
      toJsonPayload(
        {
          audience: input.continuationAudience,
          bindingManifest: hostFunctionManifest,
          continuationContext,
          ...(syncHostFunctionManifest.length === 0
            ? {}
            : { syncBindingManifest: syncHostFunctionManifest }),
          ...(input.moduleLoader === undefined
            ? {}
            : { moduleLoaderIdentity: input.moduleLoader.identity }),
          ...(input.sourceType === undefined ||
          input.sourceType ===
            (input.moduleLoader === undefined ? 'function-body' : 'module')
            ? {}
            : { sourceType: input.sourceType }),
          // Keep the existing key so continuations whose transform was an
          // identity remain valid across this change. The original source is
          // stable across hosts and is also exact-matched during validation.
          transformedSourceHash: createHash('sha256')
            .update(input.source)
            .digest('hex'),
        },
        Number.MAX_SAFE_INTEGER,
        'Continuation scope',
      ),
    )
    .digest('hex');
}

function getWorkerExecutionTimeoutMs(hostTimeoutMs: number): number {
  const cleanupHeadroomMs = Math.min(
    50,
    Math.max(5, Math.floor(hostTimeoutMs / 4)),
  );
  return Math.max(1, hostTimeoutMs - cleanupHeadroomMs);
}

async function terminateWorker(worker: Worker): Promise<void> {
  terminatingWorkers += 1;
  try {
    await worker.terminate();
  } finally {
    terminatingWorkers -= 1;
  }
}

function settleWithResultMessage(
  message: WorkerResultMessage,
  resolve: (value: RunResult) => void,
  reject: (reason?: unknown) => void,
): void {
  if (!message.success) {
    reject(deserializeResultError(message));
    return;
  }
  resolve({
    status: 'completed',
    value:
      message.valueJson === undefined
        ? undefined
        : parseJsonPayload(message.valueJson, 'JavaScript runtime result'),
  });
}

function deserializeResultError(message: WorkerResultMessage): Error {
  if (message.error === undefined) {
    return new RunProtocolError(
      `JavaScript runtime worker failed without an error for ${message.invocationId}.`,
      { invocationId: message.invocationId },
    );
  }
  return deserializeError(message.error);
}

function ledgerEntryBytes(entry: RunLedgerEntry): number {
  return measureJsonBytes(entry, Number.MAX_SAFE_INTEGER);
}
