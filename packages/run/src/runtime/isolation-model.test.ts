import { EventEmitter } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getHostFunctionContext } from '../host-function-context.js';
import { createRunner, run } from '../run.js';
import { createPromiseWithResolvers } from '../utils/promise-with-resolvers.js';
import { toJsonPayload } from '../utils/serialization.js';
import {
  getRuntimeDiagnostics,
  setRuntimeWorkerFactoryForTest,
} from './manager.js';
import { setMaxWorkers } from './max-workers.js';
import type { MainToWorkerMessage } from './protocol.js';

interface StandbySlot {
  readonly id: number;
  state: 'warming' | 'claimed' | 'terminated';
  claimedByInvocation: string | undefined;
  claimedBySentinel: string | undefined;
}

// eslint-disable-next-line unicorn/prefer-event-target -- Matches the RuntimeWorker transport contract.
class ModeledProcessWorker extends EventEmitter {
  readonly slot: StandbySlot;
  readonly posted: MainToWorkerMessage[] = [];
  readonly terminate = vi.fn(() => {
    this.slot.state = 'terminated';
    return Promise.resolve(0);
  });
  invocationId: string | undefined;
  sentinel: string | undefined;
  private nextWorkerSeq = 1;
  private expectedHostSeq = 1;
  private readonly onMessagePosted:
    | ((message: MainToWorkerMessage, worker: ModeledProcessWorker) => void)
    | undefined;

  constructor(
    slot: StandbySlot,
    onMessagePosted?: (
      message: MainToWorkerMessage,
      worker: ModeledProcessWorker,
    ) => void,
  ) {
    super();
    this.slot = slot;
    this.onMessagePosted = onMessagePosted;
  }

  postMessage(message: MainToWorkerMessage): void {
    if (message.type === 'run') {
      expect(this.slot.state).toBe('warming');
      expect(this.slot.claimedByInvocation).toBeUndefined();
      expect(this.slot.claimedBySentinel).toBeUndefined();
      expect(message.frameSeq).toBe(1);
      this.slot.state = 'claimed';
      this.slot.claimedByInvocation = message.invocationId;
      this.slot.claimedBySentinel = message.sentinel;
      this.invocationId = message.invocationId;
      this.sentinel = message.sentinel;
      this.expectedHostSeq = 2;
    } else {
      expect(message.invocationId).toBe(this.invocationId);
      expect(message.sentinel).toBe(this.sentinel);
      expect(message.frameSeq).toBe(this.expectedHostSeq);
      this.expectedHostSeq += 1;
    }
    this.posted.push(message);
    this.onMessagePosted?.(message, this);
  }

  sendFromWorker(payload: Record<string, unknown>): void {
    const frameSeq = this.nextWorkerSeq;
    this.nextWorkerSeq += 1;
    this.emit('message', {
      frameSeq,
      invocationId: this.invocationId,
      sentinel: this.sentinel,
      ...payload,
    });
  }
}

describe('2-tenant bounded exhaustive isolation model', () => {
  afterEach(() => {
    setRuntimeWorkerFactoryForTest(undefined);
    setMaxWorkers(undefined);
  });

  // Exhaustively enumerate all 6 orderings of resolving 3 interleaved
  // async/sync bridge calls across 2 concurrent tenants sharing a 3-process
  // standby pool.
  const resolutionOrders: readonly (readonly [
    'A1' | 'A2' | 'B1',
    'A1' | 'A2' | 'B1',
    'A1' | 'A2' | 'B1',
  ])[] = [
    ['A1', 'A2', 'B1'],
    ['A1', 'B1', 'A2'],
    ['A2', 'A1', 'B1'],
    ['A2', 'B1', 'A1'],
    ['B1', 'A1', 'A2'],
    ['B1', 'A2', 'A1'],
  ];

  it.each(resolutionOrders)(
    'maintains exclusive standby ownership and non-interference for resolution order %s/%s/%s',
    async (first, second, third) => {
      setMaxWorkers(4);
      const standbyPool: StandbySlot[] = [
        {
          claimedByInvocation: undefined,
          claimedBySentinel: undefined,
          id: 1,
          state: 'warming',
        },
        {
          claimedByInvocation: undefined,
          claimedBySentinel: undefined,
          id: 2,
          state: 'warming',
        },
        {
          claimedByInvocation: undefined,
          claimedBySentinel: undefined,
          id: 3,
          state: 'warming',
        },
      ];
      const workers: ModeledProcessWorker[] = [];

      const a1 = createPromiseWithResolvers<string>();
      const a2 = createPromiseWithResolvers<string>();
      const b1 = createPromiseWithResolvers<string>();
      const syncSeenByTenant = new Map<string, string[]>();

      setRuntimeWorkerFactoryForTest(() => {
        const slot = standbyPool.find(entry => entry.state === 'warming');
        if (slot === undefined) {
          throw new Error('Standby pool exhausted unexpectedly');
        }
        const worker = new ModeledProcessWorker(slot, (message, self) => {
          if (message.type === 'run') {
            queueMicrotask(() => {
              self.sendFromWorker({ type: 'started' });
              if (message.source.includes('TENANT_A')) {
                self.sendFromWorker({
                  hostFunctionName: 'tools.a1',
                  inputJson: toJsonPayload(['TENANT_A_ARG1'], 1024, 'args'),
                  requestId: `${message.invocationId}:bridge-1`,
                  requestIndex: 1,
                  type: 'host-function-request',
                });
                self.sendFromWorker({
                  hostFunctionName: 'tools.a2',
                  inputJson: toJsonPayload(['TENANT_A_ARG2'], 1024, 'args'),
                  requestId: `${message.invocationId}:bridge-2`,
                  requestIndex: 2,
                  type: 'host-function-request',
                });
              } else {
                self.sendFromWorker({
                  kind: 1,
                  name: 'syncTools.check',
                  payload: toJsonPayload(['TENANT_B_SYNC'], 1024, 'args'),
                  requestIndex: 1,
                  sequence: 1,
                  type: 'sync-request',
                });
              }
            });
            return;
          }
          if (message.type === 'sync-response') {
            expect(message.success).toBe(true);
            queueMicrotask(() => {
              self.sendFromWorker({
                hostFunctionName: 'tools.b1',
                inputJson: toJsonPayload(['TENANT_B_ARG1'], 1024, 'args'),
                requestId: `${message.invocationId}:bridge-1`,
                requestIndex: 2,
                type: 'host-function-request',
              });
            });
            return;
          }
          if (message.type === 'bridge-response') {
            const bridgeResponses = self.posted.filter(
              item => item.type === 'bridge-response',
            );
            const expectedCount =
              self.posted[0]?.type === 'run' &&
              self.posted[0].source.includes('TENANT_A')
                ? 2
                : 1;
            if (bridgeResponses.length === expectedCount) {
              const values = bridgeResponses.map(item =>
                item.type === 'bridge-response' && item.success
                  ? item.valueJson
                  : 'ERR',
              );
              queueMicrotask(() => {
                self.sendFromWorker({
                  success: true,
                  type: 'result',
                  valueJson: toJsonPayload(values, 4096, 'result'),
                });
                self.sendFromWorker({ type: 'ready' });
              });
            }
          }
        });
        workers.push(worker);
        return worker;
      });

      const runnerA = createRunner({
        syncHostFunctions: {
          syncTools: {
            check: (arg: string) => {
              syncSeenByTenant.set('A', [
                ...(syncSeenByTenant.get('A') ?? []),
                arg,
              ]);
              return 'SYNC_A';
            },
          },
        },
      });
      const runnerB = createRunner({
        syncHostFunctions: {
          syncTools: {
            check: (arg: string) => {
              syncSeenByTenant.set('B', [
                ...(syncSeenByTenant.get('B') ?? []),
                arg,
              ]);
              return 'SYNC_B';
            },
          },
        },
      });

      const runA = runnerA.run({
        hostFunctions: {
          tools: {
            a1: async () => await a1.promise,
            a2: async () => await a2.promise,
          },
        },
        // The modeled worker sees transformed source; Bun strips comments.
        source: 'return "TENANT_A";',
      });

      const runB = runnerB.run({
        hostFunctions: {
          tools: {
            b1: async () => await b1.promise,
          },
        },
        source: 'return "TENANT_B";',
      });

      await setImmediate();
      await setImmediate();

      const resolvers = {
        A1: () => a1.resolve('SECRET_A1'),
        A2: () => a2.resolve('SECRET_A2'),
        B1: () => b1.resolve('SECRET_B1'),
      };
      for (const step of [first, second, third]) {
        resolvers[step]();
        await setImmediate();
      }

      const [resA, resB] = await Promise.all([runA, runB]);
      expect(resA.status).toBe('completed');
      expect(resB.status).toBe('completed');

      // Non-interference: A never sees B's secret, B never sees A's secrets.
      expect(JSON.stringify(resA)).toContain('SECRET_A1');
      expect(JSON.stringify(resA)).toContain('SECRET_A2');
      expect(JSON.stringify(resA)).not.toContain('SECRET_B1');
      expect(JSON.stringify(resB)).toContain('SECRET_B1');
      expect(JSON.stringify(resB)).not.toContain('SECRET_A1');
      expect(JSON.stringify(resB)).not.toContain('SECRET_A2');

      // Exclusive ownership: distinct standby slots, distinct sentinels, untouched 3rd slot.
      expect(workers).toHaveLength(2);
      const [wA, wB] = workers;
      expect(wA?.slot.id).not.toBe(wB?.slot.id);
      expect(wA?.sentinel).not.toBe(wB?.sentinel);
      expect(wA?.invocationId).not.toBe(wB?.invocationId);
      expect(standbyPool[0]?.state).toBe('terminated');
      expect(standbyPool[1]?.state).toBe('terminated');
      expect(standbyPool[2]?.state).toBe('warming');
      expect(syncSeenByTenant.get('A')).toBeUndefined();
      expect(syncSeenByTenant.get('B')).toEqual(['TENANT_B_SYNC']);
      expect(getRuntimeDiagnostics().activeInvocations).toBe(0);
    },
  );

  it.each([
    'late-response-after-abort',
    'cross-wire-sentinel-swap',
    'cross-wire-frame-swap',
    'cross-invocation-nested-interrupt',
  ] as const)(
    'enforces all safety invariants under fault scenario: %s',
    async scenario => {
      setMaxWorkers(4);

      if (scenario === 'late-response-after-abort') {
        const abortA = new AbortController();
        const aStarted = createPromiseWithResolvers<null>();
        const lateResolveA = createPromiseWithResolvers<string>();
        const postAbortObserved = createPromiseWithResolvers<boolean>();
        const hostA = createRunner();
        const runA = hostA.run({
          abortSignal: abortA.signal,
          hostFunctions: {
            tools: {
              wait: async () => {
                const ctx = getHostFunctionContext();
                aStarted.resolve(null);
                const value = await lateResolveA.promise;
                // After abort, ALS must be deactivated immediately.
                let threw = false;
                try {
                  getHostFunctionContext();
                } catch {
                  threw = true;
                }
                postAbortObserved.resolve(threw);
                return `${ctx.invocationId}:${value}`;
              },
            },
          },
          source: 'return await tools.wait();',
        });

        await aStarted.promise;
        abortA.abort();
        await expect(runA).rejects.toMatchObject({ code: 'RUN_ABORTED' });

        // Tenant B runs immediately after A aborts, while A's stale promise resolves.
        const runB = run({
          hostFunctions: {
            tools: {
              echo: () => {
                lateResolveA.resolve('STALE_TENANT_A_PAYLOAD');
                return 'TENANT_B_CLEAN';
              },
            },
          },
          source: 'return await tools.echo();',
        });
        await expect(runB).resolves.toEqual({
          status: 'completed',
          value: 'TENANT_B_CLEAN',
        });
        await expect(postAbortObserved.promise).resolves.toBe(true);
        return;
      }

      if (scenario === 'cross-invocation-nested-interrupt') {
        const res = await run({
          hostFunctions: {
            outer: {
              spawn: async () => {
                const outerCtx = getHostFunctionContext();
                await expect(
                  run({
                    hostFunctions: {
                      inner: {
                        steal: () => outerCtx.interrupt('STOLEN'),
                      },
                    },
                    source: 'return await inner.steal();',
                  }),
                ).rejects.toMatchObject({ code: 'RUN_PROTOCOL_ERROR' });
                return `outer:${getHostFunctionContext().invocationId === outerCtx.invocationId}`;
              },
            },
          },
          source: 'return await outer.spawn();',
        });
        expect(res).toEqual({ status: 'completed', value: 'outer:true' });
        return;
      }

      // Cross-wire sentinel/frame swap between concurrent Tenant A and Tenant B.
      const standbyPool: StandbySlot[] = [
        {
          claimedByInvocation: undefined,
          claimedBySentinel: undefined,
          id: 1,
          state: 'warming',
        },
        {
          claimedByInvocation: undefined,
          claimedBySentinel: undefined,
          id: 2,
          state: 'warming',
        },
      ];
      const activeWorkers: ModeledProcessWorker[] = [];
      setRuntimeWorkerFactoryForTest(() => {
        const slot = standbyPool.find(entry => entry.state === 'warming');
        if (slot === undefined) {
          throw new Error('No standby slot');
        }
        const worker = new ModeledProcessWorker(slot, message => {
          if (message.type !== 'run') {
            return;
          }
          if (activeWorkers.length === 2) {
            const [workerA, workerB] = activeWorkers;
            if (workerA === undefined || workerB === undefined) {
              return;
            }
            queueMicrotask(() => {
              if (scenario === 'cross-wire-sentinel-swap') {
                // Deliver B's sentinel on A's channel -> A must fail closed!
                workerA.emit('message', {
                  frameSeq: 1,
                  invocationId: workerA.invocationId,
                  sentinel: workerB.sentinel,
                  type: 'started',
                });
              } else {
                // Deliver B's entire result frame onto A's channel -> A must fail closed!
                workerA.emit('message', {
                  frameSeq: 1,
                  invocationId: workerB.invocationId,
                  sentinel: workerB.sentinel,
                  success: true,
                  type: 'result',
                  valueJson: '["LEAKED_FROM_B"]',
                });
              }
              // Meanwhile Tenant B completes cleanly without interference!
              workerB.sendFromWorker({ type: 'started' });
              workerB.sendFromWorker({
                success: true,
                type: 'result',
                valueJson: '["TENANT_B_OK"]',
              });
              workerB.sendFromWorker({ type: 'ready' });
            });
          }
        });
        activeWorkers.push(worker);
        return worker;
      });

      const runA = run({ source: 'return "A";' });
      const runB = run({ source: 'return "B";' });
      const [resA, resB] = await Promise.allSettled([runA, runB]);

      expect(resA.status).toBe('rejected');
      if (resA.status === 'rejected') {
        expect(resA.reason).toMatchObject({ code: 'RUN_PROTOCOL_ERROR' });
      }
      expect(resB).toEqual({
        status: 'fulfilled',
        value: { status: 'completed', value: 'TENANT_B_OK' },
      });
    },
  );
});
