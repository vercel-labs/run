import { Buffer } from 'node:buffer';
import { RunProtocolError } from '../errors.js';
import type { NormalizedRunOptions, SerializableError } from '../types.js';
import { isWireSentinel } from './invocation-sentinel.js';
import type { MainToWorkerMessage, WorkerToMainMessage } from './protocol.js';
import {
  MAX_SYNC_BRIDGE_BUFFER_BYTES,
  SyncBridgeRequestKind,
} from './sync-bridge-protocol.js';

type WorkerMessageLimits = Pick<
  NormalizedRunOptions,
  'maxConsoleOutputBytes' | 'maxHostFunctionInputBytes'
>;

const isBoundedText = (
  value: unknown,
  maxBytes = MAX_SYNC_BRIDGE_BUFFER_BYTES,
): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  Buffer.byteLength(value) <= Math.min(maxBytes, MAX_SYNC_BRIDGE_BUFFER_BYTES);

const invalidMessage = (kind: string): RunProtocolError =>
  new RunProtocolError(`Invalid ${kind} worker protocol message.`);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isTimestamp = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

const isFrameSeq = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 1;

const isIdentifier = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 512;

const hasValidEnvelope = (value: Record<string, unknown>): boolean =>
  isIdentifier(value.invocationId) &&
  isWireSentinel(value.sentinel) &&
  isFrameSeq(value.frameSeq);

const assertExactKeys = (
  value: Record<string, unknown>,
  expected: string[],
): void => {
  const actual = Object.keys(value).toSorted();
  const sortedExpected = expected.toSorted();
  if (
    actual.length !== sortedExpected.length ||
    actual.some((key, index) => key !== sortedExpected[index])
  ) {
    throw invalidMessage('object shape');
  }
};

const isSerializableError = (value: unknown): value is SerializableError => {
  if (!isRecord(value)) {
    return false;
  }
  const allowed = new Set(['code', 'details', 'message', 'name', 'stack']);
  if (Object.keys(value).some(key => !allowed.has(key))) {
    return false;
  }
  return (
    typeof value.name === 'string' &&
    typeof value.message === 'string' &&
    (value.stack === undefined || typeof value.stack === 'string') &&
    (value.code === undefined || typeof value.code === 'string')
  );
};

const isRunOptions = (value: unknown): boolean => {
  if (!isRecord(value)) {
    return false;
  }
  try {
    assertExactKeys(value, [
      'cpuTimeoutMs',
      'executionTimeoutMs',
      'maxBridgeRequests',
      'maxConsoleOutputBytes',
      'maxHostFunctionInputBytes',
      'maxResultBytes',
      'maxStackSizeBytes',
      'memoryLimitBytes',
      'timeoutMs',
    ]);
  } catch {
    return false;
  }
  return Object.values(value).every(
    item => Number.isSafeInteger(item) && (item as number) > 0,
  );
};

const isDeterminism = (value: unknown): boolean => {
  if (!isRecord(value)) {
    return false;
  }
  try {
    assertExactKeys(value, ['dateNowMs', 'randomSeed']);
  } catch {
    return false;
  }
  return (
    isTimestamp(value.dateNowMs) &&
    typeof value.randomSeed === 'string' &&
    /^[0-9a-f]{32}$/u.test(value.randomSeed)
  );
};

const assertWorkerLifecycle = (value: Record<string, unknown>): void => {
  assertExactKeys(value, ['frameSeq', 'invocationId', 'sentinel', 'type']);
  if (!hasValidEnvelope(value)) {
    throw invalidMessage(String(value.type));
  }
};

const assertResult = (value: Record<string, unknown>): void => {
  if (value.success === true) {
    assertExactKeys(value, [
      'frameSeq',
      'invocationId',
      'sentinel',
      'success',
      'type',
      'valueJson',
    ]);
    if (
      !hasValidEnvelope(value) ||
      typeof value.valueJson !== 'string' ||
      value.valueJson.length === 0
    ) {
      throw invalidMessage('result');
    }
    return;
  }
  assertExactKeys(value, [
    'error',
    'frameSeq',
    'invocationId',
    'sentinel',
    'success',
    'type',
  ]);
  if (
    value.success !== false ||
    !hasValidEnvelope(value) ||
    !isSerializableError(value.error)
  ) {
    throw invalidMessage('result');
  }
};

const assertBridgeIdle = (value: Record<string, unknown>): void => {
  assertExactKeys(value, [
    'frameSeq',
    'invocationId',
    'requestCount',
    'responseCount',
    'sentinel',
    'type',
  ]);
  if (
    !hasValidEnvelope(value) ||
    !Number.isSafeInteger(value.requestCount) ||
    (value.requestCount as number) < 0 ||
    !Number.isSafeInteger(value.responseCount) ||
    (value.responseCount as number) < 0 ||
    (value.responseCount as number) > (value.requestCount as number)
  ) {
    throw invalidMessage('bridge-idle');
  }
};

const assertHostFunctionRequest = (
  value: Record<string, unknown>,
  maxInputBytes?: number,
): void => {
  assertExactKeys(value, [
    'frameSeq',
    'hostFunctionName',
    'inputJson',
    'invocationId',
    'requestId',
    'requestIndex',
    'sentinel',
    'type',
  ]);
  if (
    !hasValidEnvelope(value) ||
    !isIdentifier(value.requestId) ||
    !Number.isSafeInteger(value.requestIndex) ||
    (value.requestIndex as number) <= 0 ||
    !isBoundedText(value.hostFunctionName, 1024) ||
    !isBoundedText(value.inputJson, maxInputBytes)
  ) {
    throw invalidMessage('host-function-request');
  }
};

const assertBridgeResponse = (value: Record<string, unknown>): void => {
  const common =
    hasValidEnvelope(value) &&
    isIdentifier(value.requestId) &&
    typeof value.success === 'boolean' &&
    isTimestamp(value.dateNowMs);
  if (value.success === true) {
    assertExactKeys(value, [
      'dateNowMs',
      'frameSeq',
      'invocationId',
      'requestId',
      'sentinel',
      'success',
      'type',
      'valueJson',
    ]);
    if (
      !common ||
      typeof value.valueJson !== 'string' ||
      value.valueJson.length === 0
    ) {
      throw invalidMessage('bridge-response');
    }
    return;
  }
  assertExactKeys(value, [
    'dateNowMs',
    'error',
    'frameSeq',
    'invocationId',
    'requestId',
    'sentinel',
    'success',
    'type',
  ]);
  if (!common || !isSerializableError(value.error)) {
    throw invalidMessage('bridge-response');
  }
};

type AssertMainToWorkerMessage = (
  value: unknown,
) => asserts value is MainToWorkerMessage;

function assertSyncResponse(value: Record<string, unknown>): void {
  assertExactKeys(value, [
    'frameSeq',
    'type',
    'invocationId',
    'sentinel',
    'sequence',
    'success',
    value.success === true ? 'payload' : 'error',
    ...(value.dateNowMs === undefined ? [] : ['dateNowMs']),
  ]);
  if (
    !hasValidEnvelope(value) ||
    !isTimestamp(value.sequence) ||
    !value.sequence ||
    (value.dateNowMs !== undefined && !isTimestamp(value.dateNowMs)) ||
    typeof value.success !== 'boolean' ||
    (value.success
      ? typeof value.payload !== 'string' || !value.payload
      : !isSerializableError(value.error))
  ) {
    throw invalidMessage('sync-response');
  }
}

function validNamespaces(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every(isIdentifier) &&
    new Set(value).size === value.length
  );
}

const hasValidSourceType = (value: unknown): boolean =>
  value === 'function-body' || value === 'module';

export const assertMainToWorkerMessage: AssertMainToWorkerMessage = value => {
  if (!isRecord(value) || typeof value.type !== 'string') {
    throw invalidMessage('main-to-worker');
  }
  if (value.type === 'run') {
    assertExactKeys(value, [
      'bridgeRequestAccounting',
      'determinism',
      'frameSeq',
      'hostFunctionNamespaces',
      'invocationId',
      'moduleLoader',
      'options',
      'sentinel',
      'source',
      'sourceType',
      'syncHostFunctionNamespaces',
      'type',
    ]);
    if (
      !hasValidEnvelope(value) ||
      value.frameSeq !== 1 ||
      typeof value.source !== 'string' ||
      !validNamespaces(value.hostFunctionNamespaces) ||
      !validNamespaces(value.syncHostFunctionNamespaces) ||
      typeof value.moduleLoader !== 'boolean' ||
      !hasValidSourceType(value.sourceType) ||
      (value.bridgeRequestAccounting !== 'attempts' &&
        value.bridgeRequestAccounting !== 'admitted') ||
      !isDeterminism(value.determinism) ||
      !isRunOptions(value.options)
    ) {
      throw invalidMessage('run');
    }
    return;
  }
  if (value.type === 'sync-response') {
    assertSyncResponse(value);
    return;
  }
  if (value.type === 'bridge-response') {
    assertBridgeResponse(value);
    return;
  }
  if (value.type === 'cancel') {
    assertExactKeys(value, ['frameSeq', 'invocationId', 'sentinel', 'type']);
    if (!hasValidEnvelope(value)) {
      throw invalidMessage('cancel');
    }
    return;
  }
  throw invalidMessage('main-to-worker');
};

function assertSyncRequest(
  value: Record<string, unknown>,
  maxInputBytes?: number,
): void {
  assertExactKeys(value, [
    'frameSeq',
    'type',
    'invocationId',
    'sentinel',
    'sequence',
    'requestIndex',
    'kind',
    'name',
    'payload',
  ]);
  if (
    !hasValidEnvelope(value) ||
    !isTimestamp(value.sequence) ||
    !value.sequence ||
    !isTimestamp(value.requestIndex) ||
    !value.requestIndex ||
    (value.kind !== SyncBridgeRequestKind.HostFunction &&
      value.kind !== SyncBridgeRequestKind.ModuleNormalize &&
      value.kind !== SyncBridgeRequestKind.ModuleLoad) ||
    !isBoundedText(value.payload, maxInputBytes) ||
    !isBoundedText(value.name, 1024)
  ) {
    throw invalidMessage('sync-request');
  }
}

type AssertWorkerToMainMessage = (
  value: unknown,
  limits?: WorkerMessageLimits,
) => asserts value is WorkerToMainMessage;

export const assertWorkerToMainMessage: AssertWorkerToMainMessage = (
  value,
  limits,
) => {
  if (!isRecord(value) || typeof value.type !== 'string') {
    throw invalidMessage('worker-to-main');
  }
  if (value.type === 'sync-request') {
    assertSyncRequest(value, limits?.maxHostFunctionInputBytes);
    return;
  }
  if (value.type === 'console') {
    assertExactKeys(value, [
      'frameSeq',
      'type',
      'invocationId',
      'sentinel',
      'line',
      'stream',
    ]);
    if (
      !hasValidEnvelope(value) ||
      (value.stream !== 'stdout' && value.stream !== 'stderr') ||
      !isBoundedText(value.line, limits?.maxConsoleOutputBytes) ||
      !value.line.endsWith('\n') ||
      /\p{Cc}/u.test(value.line.slice(0, -1).replaceAll('\t', ''))
    ) {
      throw invalidMessage('console');
    }
    return;
  }
  if (value.type === 'host-function-request') {
    assertHostFunctionRequest(value, limits?.maxHostFunctionInputBytes);
    return;
  }
  if (value.type === 'bridge-idle') {
    assertBridgeIdle(value);
    return;
  }
  if (value.type === 'result') {
    assertResult(value);
    return;
  }
  if (value.type === 'ready' || value.type === 'started') {
    assertWorkerLifecycle(value);
    return;
  }
  throw invalidMessage('worker-to-main');
};
