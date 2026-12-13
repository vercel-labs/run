import { describe, expect, it, vi } from 'vitest';
import {
  createRunner,
  createSignedContinuationCodec,
  getHostFunctionContext,
} from '../index.js';
import type { RunContinuationState } from '../types.js';
import { isValidStrictContinuationContext } from './invocation-sentinel.js';

const secret = 'continuation-isolation-test-secret-32-bytes';
const pause = () => {
  const context = getHostFunctionContext();
  return context.resume?.resolution ?? context.interrupt('approval');
};
const input = {
  hostFunctions: { tools: { pause } },
  source: 'return await tools.pause();',
};
const codec = {
  decode: (state: RunContinuationState) => state,
  encode: (state: RunContinuationState) => state,
};

describe('continuation snapshots', () => {
  it('checks and applies each resolution ID once, before reading its value', async () => {
    const runner = createRunner({ continuationCodec: codec });
    const batch = {
      ...input,
      source: 'return await Promise.all([tools.pause(), tools.pause()]);',
    };
    const first = await runner.run(batch);
    if (first.status !== 'interrupted') {
      throw new Error('Expected an interruption');
    }
    const [a, b] = first.interruptions;
    if (!a || !b) {
      throw new Error('Expected two interruptions');
    }
    let selected = a.id;
    const readId = vi.fn(() => selected);
    const next = await runner.run({
      ...batch,
      continuation: first.continuation,
      resolutions: [
        {
          get interruptionId() {
            return readId();
          },
          get value() {
            selected = b.id;
            return 'approved';
          },
        },
      ],
    });
    expect(readId).toHaveBeenCalledOnce();
    expect(next).toMatchObject({ interruptions: [b], status: 'interrupted' });
  });

  it('validates exactly the snapshot used for replay and ignores changes during commit', async () => {
    const first = await createRunner({ continuationCodec: codec }).run(input);
    if (first.status !== 'interrupted' || !first.interruptions[0]) {
      throw new Error('Expected interruption');
    }
    const original = first.continuation;
    const readLedger = vi.fn(() => original.ledger);
    const commit = vi.fn(() => {
      original.ledger.length = 0;
    });
    const rollback = vi.fn();
    const runner = createRunner({
      continuationCodec: {
        ...codec,
        decodeTransaction: () => ({
          commit,
          rollback,
          state: {
            ...original,
            get ledger() {
              return readLedger();
            },
          },
        }),
      },
    });
    const resume = {
      ...input,
      continuation: original,
      resolutions: [{ interruptionId: first.interruptions[0].id, value: 'ok' }],
    };
    readLedger.mockReturnValueOnce([]);
    await expect(runner.run(resume)).rejects.toMatchObject({
      code: 'RUN_PROTOCOL_ERROR',
    });
    expect(rollback).toHaveBeenCalledOnce();
    expect(commit).not.toHaveBeenCalled();
    readLedger
      .mockClear()
      .mockReturnValueOnce(original.ledger)
      .mockReturnValue([]);
    await expect(runner.run(resume)).resolves.toEqual({
      status: 'completed',
      value: 'ok',
    });
    expect(readLedger).toHaveBeenCalledOnce();
    expect(commit).toHaveBeenCalledOnce();
  });

  it('accepts shared leaves under distinct parents, without treating cycles as identity', async () => {
    const shared = { id: 't1' };
    const a = { s: shared };
    const b = { s: shared };
    const runner = createRunner({
      continuationSecret: secret,
      requireContinuationContext: true,
    });
    const context = { a, b };
    for (const continuationContext of [
      context,
      Object.fromEntries(Object.entries(context).toReversed()),
    ]) {
      const first = await runner.run({ ...input, continuationContext });
      if (first.status !== 'interrupted' || !first.interruptions[0]) {
        throw new Error('Expected interruption');
      }
      await expect(
        runner.run({
          ...input,
          continuation: first.continuation,
          continuationContext,
          resolutions: [
            { interruptionId: first.interruptions[0].id, value: true },
          ],
        }),
      ).resolves.toEqual({ status: 'completed', value: true });
    }
    const cycle: unknown[] = [];
    cycle.push(cycle);
    expect(isValidStrictContinuationContext(cycle)).toBe(false);
  });
});

describe('single-use signed approvals', () => {
  it('consumes only after validation, once across concurrent runners sharing storage', async () => {
    const used = new Set<string>();
    const consumeNonce = vi.fn((nonce: string, expiresAtMs: number) => {
      expect(nonce).toMatch(/^[0-9a-f]{32}$/u);
      expect(expiresAtMs).toBeGreaterThan(Date.now());
      if (used.has(nonce)) {
        return false;
      }
      used.add(nonce);
      return true;
    });
    const create = () =>
      createRunner({
        continuationCodec: createSignedContinuationCodec({
          consumeNonce,
          secret,
        }),
        requireContinuationContext: false,
      });
    const effect = vi.fn(() => 'done');
    const approval = {
      continuationContext: { tenantId: 'a' },
      hostFunctions: { tools: { effect, pause } },
      source: 'await tools.pause(); return await tools.effect();',
    };
    await expect(create().run(input)).rejects.toThrow(
      /requireContinuationContext/u,
    );
    const first = await create().run(approval);
    if (first.status !== 'interrupted' || !first.interruptions[0]) {
      throw new Error('Expected interruption');
    }
    const resume = {
      ...approval,
      continuation: first.continuation,
      resolutions: [{ interruptionId: first.interruptions[0].id, value: true }],
    };
    await expect(
      create().run({ ...resume, continuationContext: { tenantId: 'b' } }),
    ).rejects.toMatchObject({ code: 'RUN_PROTOCOL_ERROR' });
    await expect(
      create().run({ ...resume, resolutions: [] }),
    ).rejects.toMatchObject({ code: 'RUN_PROTOCOL_ERROR' });
    await expect(
      createRunner({ continuationSecret: secret }).run(resume),
    ).rejects.toThrow(/signature/u);
    expect(consumeNonce).not.toHaveBeenCalled();
    const results = await Promise.allSettled([
      create().run(resume),
      create().run(resume),
    ]);
    expect(results).toContainEqual({
      status: 'fulfilled',
      value: { status: 'completed', value: 'done' },
    });
    expect(results).toContainEqual({
      reason: expect.objectContaining({ code: 'RUN_PROTOCOL_ERROR' }),
      status: 'rejected',
    });
    await expect(create().run(resume)).rejects.toThrow(
      /already been consumed/u,
    );
    expect(effect).toHaveBeenCalledOnce();
    expect(used.size).toBe(1);
  });

  it('rejects a failed nonce store and never dispatches the approval', async () => {
    const consumeNonce = vi.fn(() =>
      Promise.reject(new Error('store unavailable')),
    );
    const runner = createRunner({
      continuationCodec: createSignedContinuationCodec({
        consumeNonce,
        secret,
      }),
    });
    const called = vi.fn(pause);
    const scoped = {
      ...input,
      continuationContext: 'tenant',
      hostFunctions: { tools: { pause: called } },
    };
    const first = await runner.run(scoped);
    if (first.status !== 'interrupted' || !first.interruptions[0]) {
      throw new Error('Expected interruption');
    }
    await expect(
      runner.run({
        ...scoped,
        continuation: first.continuation,
        resolutions: [
          { interruptionId: first.interruptions[0].id, value: true },
        ],
      }),
    ).rejects.toThrow('store unavailable');
    expect(called).toHaveBeenCalledOnce();
  });
});
