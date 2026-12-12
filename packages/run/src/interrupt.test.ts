import { describe, expect, it } from 'vitest';
import { runWithHostFunctionContext } from './host-function-context.js';
import {
  createScopedInterrupt,
  getHostFunctionInterruptOwner,
  interrupt,
  isHostFunctionInterruptSignal,
} from './interrupt.js';
import type { HostFunctionContext } from './types.js';

const createTestContext = (
  capabilityToken: symbol,
  invocationId = 'run-1',
  requestId = 'run-1:bridge-1',
): HostFunctionContext => ({
  abortSignal: new AbortController().signal,
  hostFunctionName: 'tools.pause',
  interrupt: createScopedInterrupt(capabilityToken, invocationId, requestId),
  invocationId,
  logicalRunId: 'logical-1',
  requestId,
  requestIndex: 1,
});

describe('interrupt', () => {
  it('throws when standalone interrupt() is called outside a host function', () => {
    expect(() => interrupt({ kind: 'pause' })).toThrow(
      'interrupt() can only be called while executing a host function.',
    );
  });

  it.each([Symbol('value'), () => {}])(
    'rejects non-serializable payload %#',
    async payload => {
      const capabilityToken = Symbol('run.test');
      const context = createTestContext(capabilityToken);
      await expect(
        runWithHostFunctionContext(context, () => interrupt(payload), {
          capabilityToken,
          invocationId: context.invocationId,
          requestId: context.requestId,
          runnerToken: Symbol('run.runner'),
        }),
      ).rejects.toThrow('is not serializable');
    },
  );

  it('preserves cyclic and special payload values and stamps owner attribution', async () => {
    const capabilityToken = Symbol('run.test');
    const context = createTestContext(
      capabilityToken,
      'run-42',
      'run-42:bridge-7',
    );
    const payload: Record<string, unknown> = {
      exact: 1n,
      omitted: undefined,
    };
    payload.self = payload;
    try {
      await runWithHostFunctionContext(context, () => interrupt(payload), {
        capabilityToken,
        invocationId: context.invocationId,
        requestId: context.requestId,
        runnerToken: Symbol('run.runner'),
      });
    } catch (error) {
      expect(isHostFunctionInterruptSignal(error)).toBe(true);
      if (isHostFunctionInterruptSignal(error)) {
        const revived = error.payload as Record<string, unknown>;
        expect(revived.exact).toBe(1n);
        expect(Object.hasOwn(revived, 'omitted')).toBe(true);
        expect(revived.omitted).toBeUndefined();
        expect(revived.self).toBe(revived);
        expect(getHostFunctionInterruptOwner(error)).toEqual({
          capabilityToken,
          invocationId: 'run-42',
          requestId: 'run-42:bridge-7',
        });
      }
      return;
    }
    throw new Error('Expected interrupt to throw.');
  });
});
