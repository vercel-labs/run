import { randomBytes } from 'node:crypto';

const invocationCapabilityBrand = Symbol('run.invocation-capability');

export const WIRE_SENTINEL_PATTERN = /^[0-9a-f]{32}$/u;

export type InvokableHostFunction = (
  ...args: unknown[]
) => unknown | Promise<unknown>;

export type HostFunctionSnapshot = ReadonlyMap<string, InvokableHostFunction>;

export interface InvocationCapability {
  readonly [invocationCapabilityBrand]: true;
  readonly token: symbol;
  readonly runnerToken: symbol;
  readonly invocationId: string;
  readonly wireSentinel: string;
  readonly hostFunctions: HostFunctionSnapshot;
  readonly syncHostFunctions: HostFunctionSnapshot;
}

let invocationCounter = 0;

export const createRunnerToken = (): symbol => Symbol('run.runner');

export const isWireSentinel = (value: unknown): value is string =>
  typeof value === 'string' && WIRE_SENTINEL_PATTERN.test(value);

export const isInvocationCapability = (
  value: unknown,
): value is InvocationCapability =>
  typeof value === 'object' &&
  value !== null &&
  (value as Partial<InvocationCapability>)[invocationCapabilityBrand] === true;

export const createInvocationCapability = ({
  runnerToken,
  hostFunctions,
  syncHostFunctions,
}: {
  runnerToken: symbol;
  hostFunctions: HostFunctionSnapshot;
  syncHostFunctions: HostFunctionSnapshot;
}): InvocationCapability => {
  invocationCounter += 1;
  const invocationId = `run-${invocationCounter}-${randomBytes(8).toString('hex')}`;
  const wireSentinel = randomBytes(16).toString('hex');
  return Object.freeze({
    [invocationCapabilityBrand]: true as const,
    hostFunctions: new Map(hostFunctions),
    invocationId,
    runnerToken,
    syncHostFunctions: new Map(syncHostFunctions),
    token: Symbol('run.invocation'),
    wireSentinel,
  });
};
