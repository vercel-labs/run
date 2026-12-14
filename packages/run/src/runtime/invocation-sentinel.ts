import { randomBytes } from 'node:crypto';

const invocationCapabilityBrand = Symbol('run.invocation-capability');
const userThrownErrors = new WeakSet<object>();

export const WIRE_SENTINEL_PATTERN = /^[0-9a-f]{32}$/u;

export const markUserThrownError = (error: unknown): void => {
  if (typeof error === 'object' && error !== null) {
    userThrownErrors.add(error);
  }
};

export const isUserThrownError = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && userThrownErrors.has(error);

const isPlainContextObject = (value: object): boolean => {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

const inspectSpecialContextObject = (
  value: object,
): ContextInspection | undefined => {
  if (value instanceof Date) {
    const valid = Number.isFinite(value.getTime());
    return { hasMeaningfulLeaf: valid, valid };
  }
  if (value instanceof RegExp) {
    return { hasMeaningfulLeaf: true, valid: true };
  }
  if (ArrayBuffer.isView(value)) {
    const valid = value.byteLength > 0;
    return { hasMeaningfulLeaf: valid, valid };
  }
  if (value instanceof Error) {
    const valid = value.message.length > 0;
    return { hasMeaningfulLeaf: valid, valid };
  }
  return undefined;
};

interface ContextInspection {
  hasMeaningfulLeaf: boolean;
  valid: boolean;
}

type ContextVisits = WeakMap<object, ContextInspection>;

const inspectCollection = (
  items: Iterable<unknown>,
  seen: ContextVisits,
  inspect: (item: unknown, visited: ContextVisits) => ContextInspection,
): ContextInspection => {
  let count = 0;
  let hasMeaningfulLeaf = false;
  for (const item of items) {
    count += 1;
    const child = inspect(item, seen);
    if (!child.valid) {
      return { hasMeaningfulLeaf: false, valid: false };
    }
    hasMeaningfulLeaf = hasMeaningfulLeaf || child.hasMeaningfulLeaf;
  }
  return count > 0 && hasMeaningfulLeaf
    ? { hasMeaningfulLeaf: true, valid: true }
    : { hasMeaningfulLeaf: false, valid: false };
};

const inspectStrictContinuationContext = (
  value: unknown,
  seen: ContextVisits,
): ContextInspection => {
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
    const finite = Number.isFinite(value);
    return { hasMeaningfulLeaf: finite, valid: finite };
  }
  if (typeof value === 'boolean' || typeof value === 'bigint') {
    return { hasMeaningfulLeaf: true, valid: true };
  }
  if (typeof value !== 'object') {
    return { hasMeaningfulLeaf: false, valid: false };
  }
  const special = inspectSpecialContextObject(value);
  if (special !== undefined) {
    return special;
  }
  const previous = seen.get(value);
  if (previous) {
    return previous;
  }
  // A back-edge is not itself a meaningful leaf. Once the traversal finishes,
  // other parents of the same object inherit its complete result.
  seen.set(value, { hasMeaningfulLeaf: false, valid: true });
  let items: Iterable<unknown>;
  if (Array.isArray(value) || value instanceof Set) {
    items = value;
  } else if (value instanceof Map) {
    items = [...value.entries()].flatMap(([k, v]) => [k, v]);
  } else if (isPlainContextObject(value)) {
    items = Object.values(value);
  } else {
    return { hasMeaningfulLeaf: false, valid: false };
  }
  const result = inspectCollection(
    items,
    seen,
    inspectStrictContinuationContext,
  );
  seen.set(value, result);
  return result;
};

export const isValidStrictContinuationContext = (value: unknown): boolean => {
  if (value === undefined || value === null || value === '') {
    return false;
  }
  const result = inspectStrictContinuationContext(value, new WeakMap());
  return result.valid && result.hasMeaningfulLeaf;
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
