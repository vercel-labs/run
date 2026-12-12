import { randomBytes } from 'node:crypto';

const invocationCapabilityBrand = Symbol('run.invocation-capability');
const internalProtocolErrorOwners = new WeakMap<object, symbol>();

export const WIRE_SENTINEL_PATTERN = /^[0-9a-f]{32}$/u;

export const markInternalProtocolError = <T extends object>(
  error: T,
  capabilityToken: symbol,
): T => {
  internalProtocolErrorOwners.set(error, capabilityToken);
  return error;
};

export const isInternalProtocolErrorForInvocation = (
  error: unknown,
  capabilityToken: symbol,
): boolean =>
  typeof error === 'object' &&
  error !== null &&
  internalProtocolErrorOwners.get(error) === capabilityToken;

const inspectStrictContinuationContext = (
  value: unknown,
  seen: Set<unknown>,
): { hasMeaningfulLeaf: boolean; valid: boolean } => {
  if (value === undefined) {
    return { hasMeaningfulLeaf: false, valid: false };
  }
  if (value === null) {
    return { hasMeaningfulLeaf: false, valid: true };
  }
  if (typeof value === 'string') {
    return { hasMeaningfulLeaf: value.length > 0, valid: true };
  }
  if (typeof value === 'number') {
    return {
      hasMeaningfulLeaf: Number.isFinite(value),
      valid: Number.isFinite(value),
    };
  }
  if (typeof value === 'boolean') {
    return { hasMeaningfulLeaf: true, valid: true };
  }
  if (typeof value !== 'object') {
    return { hasMeaningfulLeaf: false, valid: false };
  }
  if (seen.has(value)) {
    return { hasMeaningfulLeaf: false, valid: false };
  }
  seen.add(value);
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return { hasMeaningfulLeaf: false, valid: false };
    }
    let hasMeaningfulLeaf = false;
    for (const item of value) {
      const child = inspectStrictContinuationContext(item, seen);
      if (!child.valid) {
        return { hasMeaningfulLeaf: false, valid: false };
      }
      hasMeaningfulLeaf = hasMeaningfulLeaf || child.hasMeaningfulLeaf;
    }
    return { hasMeaningfulLeaf, valid: hasMeaningfulLeaf };
  }
  const entries = Object.entries(value);
  if (entries.length === 0) {
    return { hasMeaningfulLeaf: false, valid: false };
  }
  let hasMeaningfulLeaf = false;
  for (const [, entryValue] of entries) {
    const child = inspectStrictContinuationContext(entryValue, seen);
    if (!child.valid) {
      return { hasMeaningfulLeaf: false, valid: false };
    }
    hasMeaningfulLeaf = hasMeaningfulLeaf || child.hasMeaningfulLeaf;
  }
  return { hasMeaningfulLeaf, valid: hasMeaningfulLeaf };
};

export const isValidStrictContinuationContext = (value: unknown): boolean => {
  if (value === undefined || value === null || value === '') {
    return false;
  }
  const result = inspectStrictContinuationContext(value, new Set());
  return result.valid && result.hasMeaningfulLeaf;
};

export const canonicalizeJsonValue = (value: unknown): unknown => {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(item => canonicalizeJsonValue(item));
  }
  const sortedEntries = Object.entries(value)
    .toSorted(([a], [b]) => {
      if (a < b) {
        return -1;
      }
      return a > b ? 1 : 0;
    })
    .map(([key, entryValue]) => [key, canonicalizeJsonValue(entryValue)]);
  return Object.assign(Object.create(null), Object.fromEntries(sortedEntries));
};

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
