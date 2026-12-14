import { getActiveHostFunctionContextStore } from './host-function-context.js';
import { normalizeJsonPayload } from './utils/serialization.js';

const interruptMarker = Symbol('run.host-function-interrupt');
const interruptOwner = Symbol('run.host-function-interrupt-owner');

export interface HostFunctionInterruptOwner {
  readonly capabilityToken: symbol;
  readonly invocationId: string;
  readonly requestId: string;
}

export interface HostFunctionInterruptSignal extends Error {
  readonly payload: unknown;
  readonly [interruptMarker]: true;
  readonly [interruptOwner]: HostFunctionInterruptOwner;
}

const throwScopedInterrupt = (
  payload: unknown,
  owner: HostFunctionInterruptOwner,
): never => {
  const normalizedPayload = normalizeJsonPayload(
    payload,
    Number.MAX_SAFE_INTEGER,
    'Interruption payload',
  );
  const error = new Error('Host function interruption requested.');
  error.name = 'HostFunctionInterruptSignal';
  Object.defineProperties(error, {
    [interruptMarker]: { value: true },
    [interruptOwner]: { value: Object.freeze({ ...owner }) },
    payload: { value: normalizedPayload },
  });
  throw error;
};

export const createScopedInterrupt = (
  capabilityToken: symbol,
  invocationId: string,
  requestId: string,
): ((payload: unknown) => never) => {
  const owner: HostFunctionInterruptOwner = Object.freeze({
    capabilityToken,
    invocationId,
    requestId,
  });
  return (payload: unknown): never => throwScopedInterrupt(payload, owner);
};

export const interrupt = (payload: unknown): never => {
  const store = getActiveHostFunctionContextStore();
  if (store === undefined) {
    throw new Error(
      'interrupt() can only be called while executing a host function.',
    );
  }
  return throwScopedInterrupt(payload, {
    capabilityToken: store.capabilityToken,
    invocationId: store.invocationId,
    requestId: store.requestId,
  });
};

export const isHostFunctionInterruptSignal = (
  value: unknown,
): value is HostFunctionInterruptSignal =>
  typeof value === 'object' &&
  value !== null &&
  (value as Partial<HostFunctionInterruptSignal>)[interruptMarker] === true;

export const getHostFunctionInterruptOwner = (
  signal: HostFunctionInterruptSignal,
): HostFunctionInterruptOwner | undefined => signal[interruptOwner];
