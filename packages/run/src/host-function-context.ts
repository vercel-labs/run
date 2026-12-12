import { AsyncLocalStorage } from 'node:async_hooks';
import type { HostFunctionContext } from './types.js';

export interface HostFunctionExecutionScope {
  readonly capabilityToken: symbol;
  readonly runnerToken: symbol;
  readonly invocationId: string;
  readonly requestId: string;
}

export interface HostFunctionContextStore extends HostFunctionExecutionScope {
  active: boolean;
  readonly context: HostFunctionContext;
}

const hostFunctionContextStorage =
  new AsyncLocalStorage<HostFunctionContextStore>();

/** @internal */
export const getActiveHostFunctionContextStore = ():
  | HostFunctionContextStore
  | undefined => {
  const store = hostFunctionContextStorage.getStore();
  if (store === undefined || !store.active) {
    return undefined;
  }
  return store;
};

/** @internal */
export const exitHostFunctionContext = <T>(fn: () => T): T =>
  hostFunctionContextStorage.exit(fn);

/** Returns the context for the currently executing host function. */
export const getHostFunctionContext = (): HostFunctionContext => {
  const store = getActiveHostFunctionContextStore();
  if (store === undefined) {
    throw new Error(
      'getHostFunctionContext() can only be called while executing a host function.',
    );
  }
  return store.context;
};

export const runWithHostFunctionContext = async <OUTPUT>(
  context: HostFunctionContext,
  execute: () => OUTPUT | Promise<OUTPUT>,
  scope?: HostFunctionExecutionScope,
): Promise<OUTPUT> => {
  const store: HostFunctionContextStore = {
    active: !context.abortSignal.aborted,
    capabilityToken: scope?.capabilityToken ?? Symbol('run.invocation'),
    context,
    invocationId: scope?.invocationId ?? context.invocationId,
    requestId: scope?.requestId ?? context.requestId,
    runnerToken: scope?.runnerToken ?? Symbol('run.runner'),
  };
  const deactivateOnAbort = () => {
    store.active = false;
  };
  context.abortSignal.addEventListener('abort', deactivateOnAbort, {
    once: true,
  });
  try {
    return await hostFunctionContextStorage.run(store, execute);
  } finally {
    store.active = false;
    context.abortSignal.removeEventListener('abort', deactivateOnAbort);
  }
};
