import { setImmediate } from 'node:timers/promises';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import {
  getHostFunctionContext,
  runWithHostFunctionContext,
} from '../host-function-context.js';
import { interrupt } from '../interrupt.js';
import { createRunner } from '../run.js';
import type {
  ContinuationDecodeTransaction,
  RunContinuationState,
} from '../types.js';
import { createPromiseWithResolvers } from '../utils/promise-with-resolvers.js';
import { getRuntimeDiagnostics } from './manager.js';
import { setMaxWorkers } from './max-workers.js';

const input = {
  hostFunctions: { tools: { pause: () => interrupt('approval') } },
  source: 'return await tools.pause();',
};
const codec = {
  decode: (state: RunContinuationState) => state,
  encode: (state: RunContinuationState) => state,
};
let state: RunContinuationState;
let interruptionId: string;

beforeAll(async () => {
  const runner = createRunner({ continuationCodec: codec });
  const first = await runner.run(input);
  if (first.status !== 'interrupted' || !first.interruptions[0]) {
    throw new Error('Expected an interrupted run.');
  }
  state = first.continuation;
  interruptionId = first.interruptions[0].id;
});

beforeEach(() => {
  setMaxWorkers(1);
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  vi.useRealTimers();
  setMaxWorkers();
});

function resume(
  transaction: ContinuationDecodeTransaction,
  abortSignal: AbortSignal,
  valid = true,
) {
  const runner = createRunner({
    continuationCodec: { ...codec, decodeTransaction: () => transaction },
  });
  return runWithHostFunctionContext(
    {
      abortSignal: new AbortController().signal,
      hostFunctionName: 'outer.call',
      interrupt,
      invocationId: 'outer',
      logicalRunId: 'outer',
      requestId: 'outer:1',
      requestIndex: 1,
    },
    () =>
      runner.run({
        ...input,
        abortSignal,
        continuation: state,
        limits: { timeoutMs: 1000 },
        resolutions: valid ? [{ interruptionId, value: true }] : [],
      }),
  );
}

it.each([
  ['commit', 'RUN_TIMEOUT'],
  ['commit', 'RUN_ABORTED'],
  ['rollback', 'RUN_TIMEOUT'],
  ['rollback', 'RUN_ABORTED'],
] as const)(
  'bounds a pending %s on %s and releases admission',
  async (kind, code) => {
    const controller = new AbortController();
    const started = createPromiseWithResolvers<null>();
    const finalization = createPromiseWithResolvers<never>();
    const finalize = () => {
      started.resolve(null);
      expect(getHostFunctionContext).toThrow('only be called');
      return finalization.promise;
    };
    const transaction = {
      commit: vi.fn(finalize),
      rollback: vi.fn(finalize),
      get state() {
        // Decoding and validation consumed all but 200 ms of the run deadline.
        vi.setSystemTime(Date.now() + 800);
        return state;
      },
    };
    const result = resume(transaction, controller.signal, kind === 'commit');
    const rejected = expect(result).rejects.toMatchObject({ code });
    await started.promise;
    expect(getRuntimeDiagnostics().activeInvocations).toBe(1);
    if (code === 'RUN_ABORTED') {
      controller.abort();
    } else {
      await vi.advanceTimersByTimeAsync(200);
    }
    await rejected;
    expect(getRuntimeDiagnostics().activeInvocations).toBe(0);
    finalization.reject(new Error('late finalization failure'));
    await setImmediate();
    expect(transaction.commit).toHaveBeenCalledTimes(kind === 'commit' ? 1 : 0);
    expect(transaction.rollback).toHaveBeenCalledTimes(
      kind === 'rollback' ? 1 : 0,
    );
  },
);

it('observes a commit that aborts and throws before the race starts', async () => {
  const controller = new AbortController();
  const rollback = vi.fn();
  const transaction = {
    commit() {
      controller.abort();
      throw new Error('commit failed after abort');
    },
    rollback,
    state,
  };
  await expect(resume(transaction, controller.signal)).rejects.toMatchObject({
    code: 'RUN_ABORTED',
  });
  await setImmediate();
  expect(rollback).not.toHaveBeenCalled();
  expect(getRuntimeDiagnostics().activeInvocations).toBe(0);
});

it.each(['RUN_ABORTED', 'RUN_TIMEOUT'])(
  'starts rollback even when validation finishes after %s',
  async code => {
    const controller = new AbortController();
    const cleanup = createPromiseWithResolvers<never>();
    const transaction = {
      commit: vi.fn(),
      rollback: vi.fn(() => cleanup.promise),
      get state() {
        if (code === 'RUN_ABORTED') {
          controller.abort();
        } else {
          vi.setSystemTime(Date.now() + 1000);
        }
        return state;
      },
    };
    await expect(resume(transaction, controller.signal)).rejects.toMatchObject({
      code,
    });
    expect(transaction.commit).not.toHaveBeenCalled();
    expect(transaction.rollback).toHaveBeenCalledOnce();
    expect(getRuntimeDiagnostics().activeInvocations).toBe(0);
    cleanup.reject(new Error('late rollback failure'));
    await setImmediate();
  },
);
