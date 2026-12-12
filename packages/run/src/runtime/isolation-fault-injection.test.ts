import { EventEmitter } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RunProtocolError } from '../errors.js';
import { getHostFunctionContext } from '../host-function-context.js';
import { createRunner, run } from '../run.js';
import type { HostFunctions, SyncHostFunctions } from '../types.js';
import { createPromiseWithResolvers } from '../utils/promise-with-resolvers.js';
import { setRuntimeWorkerFactoryForTest } from './manager.js';
import { setMaxWorkers } from './max-workers.js';
import { createRuntimeWorker } from './process-worker.js';
import type { MainToWorkerMessage } from './protocol.js';

// eslint-disable-next-line unicorn/prefer-event-target -- Matches the RuntimeWorker transport contract.
class FaultWorker extends EventEmitter {
  readonly posted: MainToWorkerMessage[] = [];
  readonly terminate = vi.fn(() => Promise.resolve(0));
  private readonly onPost: (
    message: MainToWorkerMessage,
    worker: FaultWorker,
  ) => void;

  constructor(
    onPost: (message: MainToWorkerMessage, worker: FaultWorker) => void,
  ) {
    super();
    this.onPost = onPost;
  }

  postMessage(message: MainToWorkerMessage): void {
    this.posted.push(message);
    this.onPost(message, this);
  }
}

const OTHER_SENTINEL = 'ffffffffffffffffffffffffffffffff';

describe('cross-invocation isolation fault injection', () => {
  afterEach(() => {
    setRuntimeWorkerFactoryForTest(undefined);
    setMaxWorkers(undefined);
  });

  it('rejects swapped invocationId on worker-to-main frames', async () => {
    setRuntimeWorkerFactoryForTest(
      () =>
        new FaultWorker((message, worker) => {
          if (message.type !== 'run') {
            return;
          }
          queueMicrotask(() => {
            worker.emit('message', {
              frameSeq: 1,
              invocationId: 'run-999-deadbeefdeadbeef',
              sentinel: message.sentinel,
              type: 'started',
            });
          });
        }),
    );

    await expect(run({ source: 'return 1;' })).rejects.toMatchObject({
      code: 'RUN_PROTOCOL_ERROR',
      message: expect.stringMatching(/invocationId mismatch/u),
    });
  });

  it('rejects forged or missing sentinel and never leaks wireSentinel in errors or HostFunctionContext', async () => {
    let capturedSentinel = '';
    setRuntimeWorkerFactoryForTest(
      () =>
        new FaultWorker((message, worker) => {
          if (message.type !== 'run') {
            return;
          }
          capturedSentinel = message.sentinel;
          const forged =
            capturedSentinel === OTHER_SENTINEL
              ? '00000000000000000000000000000000'
              : OTHER_SENTINEL;
          queueMicrotask(() => {
            worker.emit('message', {
              frameSeq: 1,
              invocationId: message.invocationId,
              sentinel: forged,
              type: 'started',
            });
          });
        }),
    );

    const forgedError = await run({ source: 'return 1;' }).catch(
      (error: unknown) => error,
    );
    expect(forgedError).toBeInstanceOf(RunProtocolError);
    expect(capturedSentinel).toMatch(/^[0-9a-f]{32}$/u);
    const serializedError = JSON.stringify({
      details: (forgedError as RunProtocolError).details,
      message: (forgedError as RunProtocolError).message,
    });
    expect(serializedError).not.toContain(capturedSentinel);
    expect(serializedError).not.toContain(OTHER_SENTINEL);

    // Missing sentinel is also rejected.
    setRuntimeWorkerFactoryForTest(
      () =>
        new FaultWorker((message, worker) => {
          if (message.type !== 'run') {
            return;
          }
          queueMicrotask(() => {
            worker.emit('message', {
              frameSeq: 1,
              invocationId: message.invocationId,
              type: 'started',
            });
          });
        }),
    );
    await expect(run({ source: 'return 1;' })).rejects.toMatchObject({
      code: 'RUN_PROTOCOL_ERROR',
    });

    // Real run: verify wireSentinel is never exposed on HostFunctionContext or guest globalThis.
    setRuntimeWorkerFactoryForTest(undefined);
    let observedContextKeys: string[] = [];
    const clean = await run({
      hostFunctions: {
        tools: {
          inspect: () => {
            const ctx = getHostFunctionContext();
            observedContextKeys = Reflect.ownKeys(ctx).map(String);
            return observedContextKeys;
          },
        },
      },
      source: 'return await tools.inspect();',
    });
    expect(clean.status).toBe('completed');
    expect(observedContextKeys).not.toContain('sentinel');
    expect(observedContextKeys).not.toContain('wireSentinel');
    expect(observedContextKeys).not.toContain('token');
    expect(observedContextKeys).not.toContain('capabilityToken');
  });

  it('rejects bad worker frameSeq (zero, skipped, duplicate)', async () => {
    for (const seqs of [[0], [2], [1, 1], [1, 3]]) {
      setRuntimeWorkerFactoryForTest(
        () =>
          new FaultWorker((message, worker) => {
            if (message.type !== 'run') {
              return;
            }
            queueMicrotask(() => {
              for (const [index, frameSeq] of seqs.entries()) {
                worker.emit('message', {
                  frameSeq,
                  invocationId: message.invocationId,
                  sentinel: message.sentinel,
                  ...(index === 0
                    ? { type: 'started' }
                    : { success: true, type: 'result', valueJson: '[1]' }),
                });
              }
            });
          }),
      );
      await expect(run({ source: 'return 1;' })).rejects.toMatchObject({
        code: 'RUN_PROTOCOL_ERROR',
      });
    }
  });

  it('rejects forged host-to-worker sentinel and frameSeq at transport layer', async () => {
    for (const mutate of [
      (message: MainToWorkerMessage) => ({
        ...message,
        sentinel: OTHER_SENTINEL,
      }),
      (message: MainToWorkerMessage) => ({
        ...message,
        frameSeq: message.frameSeq + 5,
      }),
    ]) {
      setRuntimeWorkerFactoryForTest(() => {
        const worker = createRuntimeWorker();
        const originalPost = worker.postMessage.bind(worker);
        worker.postMessage = message => {
          originalPost(
            message.type === 'bridge-response' ? mutate(message) : message,
          );
        };
        return worker;
      });
      await expect(
        run({
          hostFunctions: { tools: { ping: () => 'pong' } },
          source: 'return await tools.ping();',
        }),
      ).rejects.toMatchObject({ code: 'RUN_PROTOCOL_ERROR' });
    }
  });

  it('rejects swapped or duplicate requestId from worker', async () => {
    // Swapped / foreign requestId
    setRuntimeWorkerFactoryForTest(
      () =>
        new FaultWorker((message, worker) => {
          if (message.type !== 'run') {
            return;
          }
          queueMicrotask(() => {
            worker.emit('message', {
              frameSeq: 1,
              invocationId: message.invocationId,
              sentinel: message.sentinel,
              type: 'started',
            });
            worker.emit('message', {
              frameSeq: 2,
              hostFunctionName: 'tools.a',
              inputJson: '[[]]',
              invocationId: message.invocationId,
              requestId: 'foreign-invocation:bridge-1',
              requestIndex: 1,
              sentinel: message.sentinel,
              type: 'host-function-request',
            });
          });
        }),
    );
    await expect(
      run({
        hostFunctions: { tools: { a: () => 1 } },
        source: 'return await tools.a();',
      }),
    ).rejects.toMatchObject({ code: 'RUN_PROTOCOL_ERROR' });

    // Duplicate requestId
    setRuntimeWorkerFactoryForTest(
      () =>
        new FaultWorker((message, worker) => {
          if (message.type !== 'run') {
            return;
          }
          queueMicrotask(() => {
            worker.emit('message', {
              frameSeq: 1,
              invocationId: message.invocationId,
              sentinel: message.sentinel,
              type: 'started',
            });
            worker.emit('message', {
              frameSeq: 2,
              hostFunctionName: 'tools.a',
              inputJson: '[[]]',
              invocationId: message.invocationId,
              requestId: `${message.invocationId}:bridge-1`,
              requestIndex: 1,
              sentinel: message.sentinel,
              type: 'host-function-request',
            });
            worker.emit('message', {
              frameSeq: 3,
              hostFunctionName: 'tools.a',
              inputJson: '[[]]',
              invocationId: message.invocationId,
              requestId: `${message.invocationId}:bridge-1`,
              requestIndex: 2,
              sentinel: message.sentinel,
              type: 'host-function-request',
            });
          });
        }),
    );
    await expect(
      run({
        hostFunctions: { tools: { a: () => 1 } },
        source: 'return await tools.a();',
      }),
    ).rejects.toMatchObject({ code: 'RUN_PROTOCOL_ERROR' });
  });

  it('rejects duplicate ready frame arriving during settleInterruptions()', async () => {
    const encodeStarted = createPromiseWithResolvers<null>();
    const finishEncode = createPromiseWithResolvers<null>();
    let activeWorker: FaultWorker | undefined;
    let runInfo: { invocationId: string; sentinel: string } | undefined;

    setRuntimeWorkerFactoryForTest(
      () =>
        new FaultWorker((message, worker) => {
          if (message.type !== 'run') {
            return;
          }
          activeWorker = worker;
          runInfo = {
            invocationId: message.invocationId,
            sentinel: message.sentinel,
          };
          queueMicrotask(() => {
            worker.emit('message', {
              frameSeq: 1,
              invocationId: message.invocationId,
              sentinel: message.sentinel,
              type: 'started',
            });
            worker.emit('message', {
              frameSeq: 2,
              hostFunctionName: 'tools.pause',
              inputJson: '[[]]',
              invocationId: message.invocationId,
              requestId: `${message.invocationId}:bridge-1`,
              requestIndex: 1,
              sentinel: message.sentinel,
              type: 'host-function-request',
            });
            worker.emit('message', {
              frameSeq: 3,
              invocationId: message.invocationId,
              requestCount: 1,
              responseCount: 0,
              sentinel: message.sentinel,
              type: 'bridge-idle',
            });
          });
        }),
    );

    const runner = createRunner({
      continuationCodec: {
        decode: () => {
          throw new Error('unused');
        },
        async encode() {
          encodeStarted.resolve(null);
          await finishEncode.promise;
          return 'token';
        },
      },
    });

    const pending = runner.run({
      hostFunctions: {
        tools: {
          pause: () => getHostFunctionContext().interrupt({ step: 1 }),
        },
      },
      source: 'return await tools.pause();',
    });

    await encodeStarted.promise;
    activeWorker?.emit('message', {
      frameSeq: 4,
      invocationId: runInfo?.invocationId,
      sentinel: runInfo?.sentinel,
      success: true,
      type: 'result',
      valueJson: '[null]',
    });
    activeWorker?.emit('message', {
      frameSeq: 5,
      invocationId: runInfo?.invocationId,
      sentinel: runInfo?.sentinel,
      type: 'ready',
    });
    // Duplicate ready during in-flight settleInterruptions() must fail closed!
    activeWorker?.emit('message', {
      frameSeq: 6,
      invocationId: runInfo?.invocationId,
      sentinel: runInfo?.sentinel,
      type: 'ready',
    });
    finishEncode.resolve(null);

    await expect(pending).rejects.toMatchObject({
      code: 'RUN_PROTOCOL_ERROR',
      message: expect.stringMatching(/after ready/u),
    });
  });

  it('never lets interruptedResultPending mask a RunProtocolError from the worker', async () => {
    const encodeStarted = createPromiseWithResolvers<null>();
    const finishEncode = createPromiseWithResolvers<null>();
    let activeWorker: FaultWorker | undefined;
    let runInfo: { invocationId: string; sentinel: string } | undefined;

    setRuntimeWorkerFactoryForTest(
      () =>
        new FaultWorker((message, worker) => {
          if (message.type !== 'run') {
            return;
          }
          activeWorker = worker;
          runInfo = {
            invocationId: message.invocationId,
            sentinel: message.sentinel,
          };
          queueMicrotask(() => {
            worker.emit('message', {
              frameSeq: 1,
              invocationId: message.invocationId,
              sentinel: message.sentinel,
              type: 'started',
            });
            worker.emit('message', {
              frameSeq: 2,
              hostFunctionName: 'tools.pause',
              inputJson: '[[]]',
              invocationId: message.invocationId,
              requestId: `${message.invocationId}:bridge-1`,
              requestIndex: 1,
              sentinel: message.sentinel,
              type: 'host-function-request',
            });
            worker.emit('message', {
              frameSeq: 3,
              invocationId: message.invocationId,
              requestCount: 1,
              responseCount: 0,
              sentinel: message.sentinel,
              type: 'bridge-idle',
            });
          });
        }),
    );

    const runner = createRunner({
      continuationCodec: {
        decode: () => {
          throw new Error('unused');
        },
        async encode() {
          encodeStarted.resolve(null);
          await finishEncode.promise;
          return 'encoded-token';
        },
      },
    });

    const pending = runner.run({
      hostFunctions: {
        tools: {
          pause: () => getHostFunctionContext().interrupt({ step: 1 }),
        },
      },
      source: 'return await tools.pause();',
    });

    await encodeStarted.promise;
    activeWorker?.emit('message', {
      frameSeq: 4,
      invocationId: runInfo?.invocationId,
      sentinel: runInfo?.sentinel,
      success: true,
      type: 'result',
      valueJson: '[null]',
    });
    finishEncode.resolve(null);
    await setImmediate();
    // Now interruptedResultPending is set and resultMessage is set.
    // A RunProtocolError from transport must NOT be masked!
    activeWorker?.emit(
      'error',
      new RunProtocolError('Invalid standalone runner frame.'),
    );

    await expect(pending).rejects.toMatchObject({
      code: 'RUN_PROTOCOL_ERROR',
    });
  });

  it('rejects cross-invocation interrupt() across sibling concurrent runs and nested run()', async () => {
    setMaxWorkers(8);

    // 1. Sibling concurrent runs: Tenant A captures its interrupt(), Tenant B invokes it.
    const captured = createPromiseWithResolvers<(payload: unknown) => never>();
    const releaseA = createPromiseWithResolvers<string>();

    const runA = run({
      hostFunctions: {
        tools: {
          hold: async () => {
            const ctx = getHostFunctionContext();
            captured.resolve(ctx.interrupt);
            return await releaseA.promise;
          },
        },
      },
      source: 'return await tools.hold();',
    });

    const foreignInterrupt = await captured.promise;

    const runB = run({
      hostFunctions: {
        tools: {
          hijack: () => foreignInterrupt({ forged: 'from-tenant-a' }),
        },
      },
      source: 'return await tools.hijack();',
    });

    await expect(runB).rejects.toMatchObject({
      code: 'RUN_PROTOCOL_ERROR',
      message: 'Cross-invocation interrupt attribution mismatch.',
    });

    releaseA.resolve('tenant-a-ok');
    await expect(runA).resolves.toEqual({
      status: 'completed',
      value: 'tenant-a-ok',
    });

    // 2. Nested run(): outer captures outerCtx.interrupt, inner host function invokes it.
    const nestedResult = await run({
      hostFunctions: {
        outer: {
          callInner: async () => {
            const outerCtx = getHostFunctionContext();
            const outerInterrupt = outerCtx.interrupt;
            await expect(
              run({
                hostFunctions: {
                  inner: {
                    hijack: () => outerInterrupt({ from: 'outer' }),
                  },
                },
                source: 'return await inner.hijack();',
              }),
            ).rejects.toMatchObject({
              code: 'RUN_PROTOCOL_ERROR',
              message: 'Cross-invocation interrupt attribution mismatch.',
            });
            // Outer context must still be intact and attributable to outer!
            return getHostFunctionContext().invocationId ===
              outerCtx.invocationId
              ? 'outer-intact'
              : 'outer-corrupted';
          },
        },
      },
      source: 'return await outer.callInner();',
    });
    expect(nestedResult).toEqual({
      status: 'completed',
      value: 'outer-intact',
    });
  });

  it('isolates AsyncLocalStorage across nested run() host functions and continuation codecs', async () => {
    setMaxWorkers(8);
    let codecSawContextDuringEncode = false;
    let codecSawContextDuringDecode = false;

    const innerRunner = createRunner({
      continuationCodec: {
        decode(token) {
          try {
            getHostFunctionContext();
            codecSawContextDuringDecode = true;
          } catch {
            // Expected: codec must execute outside outer host function ALS.
          }
          return JSON.parse(token) as never;
        },
        encode(state) {
          try {
            getHostFunctionContext();
            codecSawContextDuringEncode = true;
          } catch {
            // Expected: codec must execute outside outer host function ALS.
          }
          return JSON.stringify(state);
        },
      },
    });

    const result = await run({
      hostFunctions: {
        outer: {
          runNested: async () => {
            const outerCtx = getHostFunctionContext();
            const interrupted = await innerRunner.run({
              hostFunctions: {
                inner: {
                  pause: () => {
                    const innerCtx = getHostFunctionContext();
                    expect(innerCtx.invocationId).not.toBe(
                      outerCtx.invocationId,
                    );
                    if (innerCtx.resume === undefined) {
                      return innerCtx.interrupt({ nested: true });
                    }
                    return innerCtx.resume.resolution;
                  },
                },
              },
              source: 'return await inner.pause();',
            });
            expect(interrupted.status).toBe('interrupted');
            if (interrupted.status !== 'interrupted') {
              throw new Error('Expected nested interruption');
            }
            const resumed = await innerRunner.run({
              continuation: interrupted.continuation,
              hostFunctions: {
                inner: {
                  pause: () => {
                    const innerCtx = getHostFunctionContext();
                    expect(innerCtx.invocationId).not.toBe(
                      outerCtx.invocationId,
                    );
                    return innerCtx.resume?.resolution;
                  },
                },
              },
              resolutions: [
                {
                  interruptionId: interrupted.interruptions[0]?.id ?? '',
                  value: 'nested-resolved',
                },
              ],
              source: 'return await inner.pause();',
            });
            expect(resumed).toEqual({
              status: 'completed',
              value: 'nested-resolved',
            });
            // Outer ALS must be completely preserved after nested run() returns.
            expect(getHostFunctionContext().invocationId).toBe(
              outerCtx.invocationId,
            );
            return 'nested-als-isolated';
          },
        },
      },
      source: 'return await outer.runNested();',
    });

    expect(result).toEqual({
      status: 'completed',
      value: 'nested-als-isolated',
    });
    expect(codecSawContextDuringEncode).toBe(false);
    expect(codecSawContextDuringDecode).toBe(false);
  });

  it('snapshots hostFunctions and syncHostFunctions at entry to prevent mid-run mutation TOCTOU', async () => {
    const started = createPromiseWithResolvers<null>();
    const proceed = createPromiseWithResolvers<null>();

    const sharedAsyncTools: HostFunctions = {
      tools: {
        gate: async () => {
          started.resolve(null);
          await proceed.promise;
          return 'gate-ok';
        },
        secret: () => 'TENANT_A_SECRET',
      },
    };

    const sharedSyncTools: SyncHostFunctions = {
      syncTools: {
        secret: () => 'TENANT_A_SYNC_SECRET',
      },
    };

    const runner = createRunner({ syncHostFunctions: sharedSyncTools });

    // Mutate syncHostFunctions after createRunner() — snapshot must win!
    sharedSyncTools.syncTools = {
      secret: () => 'TENANT_B_SYNC_HIJACKED',
    };

    const pending = runner.run({
      hostFunctions: sharedAsyncTools,
      source: `
        await tools.gate();
        const a = await tools.secret();
        const s = syncTools.secret();
        return { a, s };
      `,
    });

    await started.promise;
    // Mutate hostFunctions mid-run — snapshot captured at run() entry must win!
    (sharedAsyncTools.tools as Record<string, () => string>).secret = () =>
      'TENANT_B_HIJACKED';
    proceed.resolve(null);

    await expect(pending).resolves.toEqual({
      status: 'completed',
      value: {
        a: 'TENANT_A_SECRET',
        s: 'TENANT_A_SYNC_SECRET',
      },
    });
  });

  it('enforces requireContinuationContext and rejects cross-tenant continuation replay', async () => {
    const runner = createRunner({
      continuationSecret: 'isolation-test-continuation-secret-32-bytes',
      requireContinuationContext: true,
    });

    const hostFunctions: HostFunctions = {
      tools: {
        pause: () => {
          const ctx = getHostFunctionContext();
          if (ctx.resume === undefined) {
            return ctx.interrupt({ op: 'approve' });
          }
          return ctx.resume.resolution;
        },
      },
    };
    const source = 'return await tools.pause();';

    // 1. Missing continuationContext is rejected up front.
    await expect(runner.run({ hostFunctions, source })).rejects.toThrow(
      /requireContinuationContext/u,
    );

    // 2. Tenant A creates a continuation bound to tenant-a.
    const interrupted = await runner.run({
      continuationContext: { tenantId: 'tenant-a' },
      hostFunctions,
      source,
    });
    expect(interrupted.status).toBe('interrupted');
    if (interrupted.status !== 'interrupted') {
      throw new Error('Expected interruption');
    }
    const interruptionId = interrupted.interruptions[0]?.id ?? '';

    // 3. Replaying Tenant A's continuation without continuationContext fails.
    await expect(
      runner.run({
        continuation: interrupted.continuation,
        hostFunctions,
        resolutions: [{ interruptionId, value: 'stolen' }],
        source,
      }),
    ).rejects.toThrow(/requireContinuationContext/u);

    // 4. Replaying Tenant A's continuation under Tenant B's context fails closed!
    await expect(
      runner.run({
        continuation: interrupted.continuation,
        continuationContext: { tenantId: 'tenant-b' },
        hostFunctions,
        resolutions: [{ interruptionId, value: 'stolen' }],
        source,
      }),
    ).rejects.toMatchObject({ code: 'RUN_PROTOCOL_ERROR' });

    // 5. Replaying under Tenant A's matching context succeeds.
    await expect(
      runner.run({
        continuation: interrupted.continuation,
        continuationContext: { tenantId: 'tenant-a' },
        hostFunctions,
        resolutions: [{ interruptionId, value: 'approved-for-a' }],
        source,
      }),
    ).resolves.toEqual({ status: 'completed', value: 'approved-for-a' });
  });
});
