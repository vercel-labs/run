import { Buffer } from 'node:buffer';
import { once } from 'node:events';
import { RunHostFunctionError, RunProtocolError } from './errors.js';
import {
  getActiveHostFunctionContextStore,
  runWithHostFunctionContext,
} from './host-function-context.js';
import type { HostFunctionExecutionScope } from './host-function-context.js';
import {
  getHostFunctionInterruptOwner,
  isHostFunctionInterruptSignal,
} from './interrupt.js';
import { markUserThrownError } from './runtime/invocation-sentinel.js';
import type {
  HostFunctionSnapshot,
  InvokableHostFunction,
} from './runtime/invocation-sentinel.js';
import type {
  HostFunctionContext,
  HostFunctionManifest,
  HostFunctions,
} from './types.js';
import { parseJsonPayload, toJsonPayload } from './utils/serialization.js';

export type HostFunctionInvocationOutcome =
  | { status: 'fulfilled'; valueJson: string }
  | { status: 'interrupted'; payloadJson: string };

const abortReason = (abortSignal: AbortSignal): unknown =>
  abortSignal.reason ??
  new DOMException('The operation was aborted.', 'AbortError');

const throwIfAborted = (abortSignal: AbortSignal): void => {
  if (abortSignal.aborted) {
    throw abortReason(abortSignal);
  }
};

export const raceAgainstAbort = async <T>(
  operation: Promise<T>,
  abortSignal: AbortSignal,
): Promise<T> => {
  throwIfAborted(abortSignal);
  const listenerController = new AbortController();
  const aborted = (async (): Promise<never> => {
    await once(abortSignal, 'abort', {
      signal: listenerController.signal,
    });
    throw abortReason(abortSignal);
  })();
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    listenerController.abort();
  }
};

const assertPayloadSize = (
  value: string,
  maxBytes: number,
  label: string,
): void => {
  const bytes = Buffer.byteLength(value);
  if (bytes > maxBytes) {
    throw new RunHostFunctionError(
      `${label} exceeds the ${maxBytes} byte size limit.`,
      {
        bytes,
        maxBytes,
      },
    );
  }
};

const unknownHostFunctionError = (
  hostFunctionManifest: HostFunctionManifest,
  hostFunctionName: string,
): RunHostFunctionError =>
  new RunHostFunctionError(`Unknown host function: ${hostFunctionName}`, {
    availableHostFunctions: [...hostFunctionManifest.entries()].flatMap(
      ([group, names]) => [...names].map(name => `${group}.${name}`),
    ),
    hostFunctionName,
  });

const resolveHostFunction = (
  hostFunctions: HostFunctions,
  hostFunctionManifest: HostFunctionManifest,
  hostFunctionName: string,
  hostFunctionSnapshot?: HostFunctionSnapshot,
): InvokableHostFunction => {
  const separator = hostFunctionName.indexOf('.');
  if (separator <= 0 || separator === hostFunctionName.length - 1) {
    throw unknownHostFunctionError(hostFunctionManifest, hostFunctionName);
  }

  const groupName = hostFunctionName.slice(0, separator);
  const functionName = hostFunctionName.slice(separator + 1);
  if (hostFunctionManifest.get(groupName)?.has(functionName) !== true) {
    throw unknownHostFunctionError(hostFunctionManifest, hostFunctionName);
  }

  if (hostFunctionSnapshot !== undefined) {
    const snapped = hostFunctionSnapshot.get(hostFunctionName);
    if (snapped === undefined) {
      throw unknownHostFunctionError(hostFunctionManifest, hostFunctionName);
    }
    return snapped;
  }

  const groupDescriptor = Object.getOwnPropertyDescriptor(
    hostFunctions,
    groupName,
  );
  if (
    groupDescriptor?.enumerable !== true ||
    !Object.hasOwn(groupDescriptor, 'value')
  ) {
    throw unknownHostFunctionError(hostFunctionManifest, hostFunctionName);
  }

  const group = groupDescriptor.value as unknown;
  if (typeof group !== 'object' || group === null) {
    throw unknownHostFunctionError(hostFunctionManifest, hostFunctionName);
  }

  const functionDescriptor = Object.getOwnPropertyDescriptor(
    group,
    functionName,
  );
  if (
    functionDescriptor?.enumerable !== true ||
    !Object.hasOwn(functionDescriptor, 'value')
  ) {
    throw unknownHostFunctionError(hostFunctionManifest, hostFunctionName);
  }

  const hostFunction = functionDescriptor.value;
  if (typeof hostFunction !== 'function') {
    throw unknownHostFunctionError(hostFunctionManifest, hostFunctionName);
  }

  return hostFunction as InvokableHostFunction;
};

const assertActiveContextMatches = (
  context: HostFunctionContext,
  scope: HostFunctionExecutionScope,
  phase: 'entry' | 'post-await',
): void => {
  const store = getActiveHostFunctionContextStore();
  if (
    store === undefined ||
    store.capabilityToken !== scope.capabilityToken ||
    store.runnerToken !== scope.runnerToken ||
    store.invocationId !== scope.invocationId ||
    store.requestId !== scope.requestId ||
    store.context !== context
  ) {
    throw new RunProtocolError(
      `Host function context isolation mismatch at ${phase}.`,
    );
  }
};

export const invokeHostFunction = async ({
  hostFunctionName,
  inputJson,
  hostFunctionManifest,
  hostFunctions,
  hostFunctionSnapshot,
  context,
  capabilityToken,
  runnerToken,
  maxHostFunctionInputBytes,
  maxHostFunctionOutputBytes,
}: {
  hostFunctionName: string;
  inputJson: string;
  hostFunctionManifest: HostFunctionManifest;
  hostFunctions: HostFunctions;
  hostFunctionSnapshot?: HostFunctionSnapshot;
  context: HostFunctionContext;
  capabilityToken?: symbol;
  runnerToken?: symbol;
  maxHostFunctionInputBytes: number;
  maxHostFunctionOutputBytes: number;
}): Promise<HostFunctionInvocationOutcome> => {
  throwIfAborted(context.abortSignal);

  const hostFunction = resolveHostFunction(
    hostFunctions,
    hostFunctionManifest,
    hostFunctionName,
    hostFunctionSnapshot,
  );
  assertPayloadSize(
    inputJson,
    maxHostFunctionInputBytes,
    'Host function arguments',
  );
  const args = parseJsonPayload(
    inputJson,
    `Host function "${hostFunctionName}" arguments`,
  );
  if (!Array.isArray(args)) {
    throw new RunHostFunctionError(
      `Host function "${hostFunctionName}" arguments must be encoded as an array.`,
      { hostFunctionName },
    );
  }

  const scope: HostFunctionExecutionScope = {
    capabilityToken: capabilityToken ?? Symbol('run.invocation'),
    invocationId: context.invocationId,
    requestId: context.requestId,
    runnerToken: runnerToken ?? Symbol('run.runner'),
  };

  try {
    const operation = runWithHostFunctionContext(
      context,
      async () => {
        throwIfAborted(context.abortSignal);
        assertActiveContextMatches(context, scope, 'entry');
        let value: unknown;
        try {
          value = await hostFunction(...args);
        } catch (userError) {
          if (!isHostFunctionInterruptSignal(userError)) {
            markUserThrownError(userError);
          }
          throw userError;
        }
        throwIfAborted(context.abortSignal);
        assertActiveContextMatches(context, scope, 'post-await');
        return value;
      },
      scope,
    );
    const output = await raceAgainstAbort(operation, context.abortSignal);
    return {
      status: 'fulfilled',
      valueJson: toJsonPayload(
        output,
        maxHostFunctionOutputBytes,
        `Host function "${hostFunctionName}" output`,
      ),
    };
  } catch (error) {
    if (isHostFunctionInterruptSignal(error)) {
      const owner = getHostFunctionInterruptOwner(error);
      if (
        owner === undefined ||
        owner.capabilityToken !== scope.capabilityToken ||
        owner.invocationId !== scope.invocationId
      ) {
        throw new RunProtocolError(
          'Cross-invocation interrupt attribution mismatch.',
        );
      }
      if (owner.requestId !== scope.requestId) {
        throw new RunHostFunctionError(
          'Interrupt signal belongs to a different host function request within this invocation.',
        );
      }
      const payloadJson = toJsonPayload(
        error.payload,
        maxHostFunctionOutputBytes,
        `Host function "${hostFunctionName}" interruption payload`,
      );
      return {
        payloadJson,
        status: 'interrupted',
      };
    }
    throw error;
  }
};
