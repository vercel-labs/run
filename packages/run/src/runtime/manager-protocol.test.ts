import { afterEach, describe, expect, it, vi } from 'vitest';
import { getHostFunctionContext } from '../host-function-context.js';
import { createRunner, run } from '../run.js';
import { createPromiseWithResolvers } from '../utils/promise-with-resolvers.js';
import {
  getRuntimeDiagnostics,
  setRuntimeWorkerFactoryForTest,
} from './manager.js';

type RuntimeTransport = ReturnType<
  NonNullable<Parameters<typeof setRuntimeWorkerFactoryForTest>[0]>
>;
type WorkerListener = (value: unknown) => void;
type WorkerEmit = (event: string, value: unknown) => void;

const createWorkerDouble = ({
  postMessage,
  terminate,
}: {
  postMessage: (value: unknown, emit: WorkerEmit) => void;
  terminate?: (emit: WorkerEmit) => void;
}): RuntimeTransport => {
  const listeners = new Map<string, Set<WorkerListener>>();
  const emit: WorkerEmit = (event, value) => {
    for (const listener of listeners.get(event) ?? []) {
      listener(value);
    }
  };
  const worker = {
    off(event: string, listener: WorkerListener) {
      listeners.get(event)?.delete(listener);
      return this;
    },
    on(event: string, listener: WorkerListener) {
      const eventListeners = listeners.get(event) ?? new Set<WorkerListener>();
      eventListeners.add(listener);
      listeners.set(event, eventListeners);
      return this;
    },
    once(event: string, listener: WorkerListener) {
      const wrapped: WorkerListener = value => {
        listeners.get(event)?.delete(wrapped);
        listener(value);
      };
      return this.on(event, wrapped);
    },
    postMessage(value: unknown) {
      postMessage(value, emit);
    },
    ref() {
      return this;
    },
    removeAllListeners(event?: string) {
      if (event === undefined) {
        listeners.clear();
      } else {
        listeners.delete(event);
      }
      return this;
    },
    terminate() {
      terminate?.(emit);
      return Promise.resolve(0);
    },
    unref() {
      return this;
    },
  };
  return worker as unknown as RuntimeTransport;
};

const createProtocolWorker = (
  messages: (
    invocationId: string,
    sentinel: string,
  ) => Record<string, unknown>[],
): RuntimeTransport =>
  createWorkerDouble({
    postMessage: (value, emit) => {
      const message = value as {
        type?: string;
        invocationId?: string;
        sentinel?: string;
      };
      const { invocationId, sentinel } = message;
      if (
        message.type !== 'run' ||
        invocationId === undefined ||
        sentinel === undefined
      ) {
        return;
      }
      queueMicrotask(() => {
        let seq = 1;
        for (const response of messages(invocationId, sentinel)) {
          emit('message', {
            frameSeq: seq,
            sentinel,
            ...response,
          });
          seq += 1;
        }
      });
    },
    terminate: emit => emit('exit', 0),
  });

const createTerminalWorker = (
  event: 'error' | 'exit',
  argument: Error | number,
): RuntimeTransport =>
  createWorkerDouble({
    postMessage: (_value, emit) => {
      queueMicrotask(() => emit(event, argument));
    },
  });

const expectCleanRun = async (): Promise<void> => {
  setRuntimeWorkerFactoryForTest(() =>
    createProtocolWorker(invocationId => [
      { invocationId, type: 'started' },
      { invocationId, success: true, type: 'result', valueJson: '[1]' },
      { invocationId, type: 'ready' },
    ]),
  );
  await expect(run({ source: 'return 1;' })).resolves.toEqual({
    status: 'completed',
    value: 1,
  });
};

describe('manager protocol state machine', () => {
  afterEach(() => {
    setRuntimeWorkerFactoryForTest(undefined);
  });

  it('sends ordinary and synchronous invocations without a shared buffer', async () => {
    const messages: unknown[] = [];
    setRuntimeWorkerFactoryForTest(() =>
      createWorkerDouble({
        postMessage: (value, emit) => {
          const { invocationId, sentinel, type } = value as {
            invocationId: string;
            sentinel: string;
            type: string;
          };
          if (type !== 'run') {
            return;
          }
          messages.push(value);
          queueMicrotask(() => {
            emit('message', {
              frameSeq: 1,
              invocationId,
              sentinel,
              type: 'started',
            });
            emit('message', {
              frameSeq: 2,
              invocationId,
              sentinel,
              success: true,
              type: 'result',
              valueJson: '[1]',
            });
            emit('message', {
              frameSeq: 3,
              invocationId,
              sentinel,
              type: 'ready',
            });
          });
        },
      }),
    );
    await run({ source: 'return 1;' });
    await createRunner({
      syncHostFunctions: { values: { read: () => 1 } },
    }).run({ source: 'return values.read();' });
    expect(messages).toMatchObject([
      { syncHostFunctionNamespaces: [] },
      { syncHostFunctionNamespaces: ['values'] },
    ]);
    for (const message of messages) {
      expect(message).not.toHaveProperty('syncBridge');
    }
  });

  it.each([
    {
      message: /duplicate started/u,
      messages: (invocationId: string) => [
        { invocationId, type: 'started' },
        { invocationId, type: 'started' },
      ],
      name: 'duplicate start',
    },
    {
      message: /invocationId mismatch/u,
      messages: () => [{ invocationId: 'stale-run', type: 'started' }],
      name: 'start for another invocation',
    },
    {
      message: /started after its terminal result/u,
      messages: (invocationId: string) => [
        { invocationId, type: 'started' },
        { invocationId, success: true, type: 'result', valueJson: '[1]' },
        { invocationId, type: 'started' },
      ],
      name: 'start after result',
    },
    {
      message: /ready without a result/u,
      messages: (invocationId: string) => [{ invocationId, type: 'ready' }],
      name: 'ready before result',
    },
    {
      message: /duplicate result/u,
      messages: (invocationId: string) => [
        { invocationId, type: 'started' },
        { invocationId, success: true, type: 'result', valueJson: '[1]' },
        { invocationId, success: true, type: 'result', valueJson: '[2]' },
      ],
      name: 'duplicate result',
    },
    {
      message: /invocationId mismatch/u,
      messages: () => [
        {
          invocationId: 'stale-run',
          success: true,
          type: 'result',
          valueJson: '[1]',
        },
      ],
      name: 'wrong invocation',
    },
    {
      message: /bridge-idle count mismatch/u,
      messages: (invocationId: string) => [
        { invocationId, type: 'started' },
        {
          invocationId,
          requestCount: 1,
          responseCount: 0,
          type: 'bridge-idle',
        },
      ],
      name: 'wrong idle count',
    },
    {
      message: /console output before started/u,
      messages: (invocationId: string) => [
        {
          invocationId,
          line: 'early\n',
          stream: 'stdout',
          type: 'console',
        },
      ],
      name: 'console before started',
    },
  ])('rejects $name', async ({ messages, message }) => {
    setRuntimeWorkerFactoryForTest(() => createProtocolWorker(messages));
    await expect(run({ source: 'return 1;' })).rejects.toMatchObject({
      code: 'RUN_PROTOCOL_ERROR',
      message: expect.stringMatching(message),
    });
    await expectCleanRun();
  });

  it.each([
    { line: 'é\n', stream: 'stdout', type: 'console' },
    {
      kind: 1,
      name: 'tools.echo',
      payload: '[[]]',
      requestIndex: 1,
      sequence: 1,
      type: 'sync-request',
    },
  ])('checks configured $type limits before dispatch', async message => {
    setRuntimeWorkerFactoryForTest(() =>
      createProtocolWorker(invocationId => [{ ...message, invocationId }]),
    );
    await expect(
      run({
        limits: { maxConsoleOutputBytes: 2, maxHostFunctionArgumentsBytes: 3 },
        source: 'return 1;',
      }),
    ).rejects.toMatchObject({
      code: 'RUN_PROTOCOL_ERROR',
      message: `Invalid ${message.type} worker protocol message.`,
    });
    await expectCleanRun();
  });

  it('rejects host function traffic after a terminal result without dispatch', async () => {
    const hostFunction = vi.fn(() => 'effect');
    setRuntimeWorkerFactoryForTest(() =>
      createProtocolWorker(invocationId => [
        { invocationId, type: 'started' },
        { invocationId, success: true, type: 'result', valueJson: '[1]' },
        {
          hostFunctionName: 'tools.effect',
          inputJson: '[[]]',
          invocationId,
          requestId: `${invocationId}:bridge-1`,
          requestIndex: 1,
          type: 'host-function-request',
        },
      ]),
    );
    await expect(
      run({
        hostFunctions: { tools: { effect: hostFunction } },
        source: 'return 1;',
      }),
    ).rejects.toMatchObject({ code: 'RUN_PROTOCOL_ERROR' });
    expect(hostFunction).not.toHaveBeenCalled();
    await expectCleanRun();
  });

  it.each([
    {
      argument: new Error('injected worker failure'),
      event: 'error' as const,
      message: 'injected worker failure',
      name: 'worker error',
    },
    {
      argument: 17,
      event: 'exit' as const,
      message:
        'JavaScript runtime worker exited before completion with code 17.',
      name: 'worker exit',
    },
  ])(
    'settles once and recovers after $name',
    async ({ event, argument, message }) => {
      setRuntimeWorkerFactoryForTest(() =>
        createTerminalWorker(event, argument),
      );
      await expect(run({ source: 'return 1;' })).rejects.toThrow(message);
      await expectCleanRun();
    },
  );

  it.each([
    ['RUN_BRIDGE_LIMIT', 'encoding', 'RunBridgeLimitError'],
    ['RUN_BRIDGE_LIMIT', 'cancelled', 'RunBridgeLimitError'],
    ['RUN_CPU_TIMEOUT', 'encoding', 'RunCpuTimeoutError'],
    ['RUN_CPU_TIMEOUT', 'cancelled', 'RunCpuTimeoutError'],
    ['RUN_TIMEOUT', 'encoding', 'RunTimeoutError'],
    ['RUN_TIMEOUT', 'cancelled', 'RunTimeoutError'],
  ])(
    'does not mask a worker %s failure while suspension is %s',
    async (code, phase, name) => {
      const encodeStarted = createPromiseWithResolvers<null>();
      const finishEncode = createPromiseWithResolvers<null>();
      const cancelled = createPromiseWithResolvers<null>();
      let emitWorker: WorkerEmit | undefined;
      let invocationId: string | undefined;
      let sentinel: string | undefined;
      setRuntimeWorkerFactoryForTest(() =>
        createWorkerDouble({
          postMessage(value, emit) {
            const message = value as {
              type?: string;
              invocationId?: string;
              sentinel?: string;
            };
            if (message.type === 'cancel') {
              cancelled.resolve(null);
              return;
            }
            if (
              message.type !== 'run' ||
              message.invocationId === undefined ||
              message.sentinel === undefined
            ) {
              return;
            }
            ({ invocationId, sentinel } = message);
            emitWorker = emit;
            queueMicrotask(() => {
              emit('message', {
                frameSeq: 1,
                invocationId,
                sentinel,
                type: 'started',
              });
              emit('message', {
                frameSeq: 2,
                hostFunctionName: 'tools.pause',
                inputJson: '[[]]',
                invocationId,
                requestId: `${invocationId}:bridge-1`,
                requestIndex: 1,
                sentinel,
                type: 'host-function-request',
              });
              emit('message', {
                frameSeq: 3,
                invocationId,
                requestCount: 1,
                responseCount: 0,
                sentinel,
                type: 'bridge-idle',
              });
            });
          },
        }),
      );
      const runner = createRunner({
        continuationCodec: {
          decode() {
            throw new Error('not used');
          },
          async encode() {
            encodeStarted.resolve(null);
            await finishEncode.promise;
            return 'encoded-interruption';
          },
        },
      });
      const result = runner.run({
        hostFunctions: {
          tools: {
            pause: () => getHostFunctionContext().interrupt('approval'),
          },
        },
        source: 'return await tools.pause();',
      });
      const rejected = expect(result).rejects.toMatchObject({ code });
      await encodeStarted.promise;
      if (phase === 'cancelled') {
        finishEncode.resolve(null);
        await cancelled.promise;
      }
      emitWorker?.('message', {
        error: {
          code,
          message: `JavaScript runtime failed with ${code}.`,
          name,
        },
        frameSeq: 4,
        invocationId,
        sentinel,
        success: false,
        type: 'result',
      });
      emitWorker?.('message', {
        frameSeq: 5,
        invocationId,
        sentinel,
        type: 'ready',
      });
      finishEncode.resolve(null);
      await rejected;
    },
  );

  it('preserves an encoded interruption when the worker fails after its result', async () => {
    const encodeStarted = createPromiseWithResolvers<null>();
    const finishEncode = createPromiseWithResolvers<null>();
    let emitWorker: WorkerEmit | undefined;
    const postedMessages: unknown[] = [];
    setRuntimeWorkerFactoryForTest(() =>
      createWorkerDouble({
        postMessage: (value, emit) => {
          emitWorker = emit;
          postedMessages.push(value);
          const message = value as {
            invocationId?: string;
            sentinel?: string;
            type?: string;
          };
          if (
            message.type !== 'run' ||
            message.invocationId === undefined ||
            message.sentinel === undefined
          ) {
            return;
          }
          queueMicrotask(() => {
            emit('message', {
              frameSeq: 1,
              invocationId: message.invocationId,
              sentinel: message.sentinel,
              type: 'started',
            });
            emit('message', {
              frameSeq: 2,
              hostFunctionName: 'tools.pause',
              inputJson: '[[]]',
              invocationId: message.invocationId,
              requestId: `${message.invocationId}:bridge-1`,
              requestIndex: 1,
              sentinel: message.sentinel,
              type: 'host-function-request',
            });
            emit('message', {
              frameSeq: 3,
              invocationId: message.invocationId,
              requestCount: 1,
              responseCount: 0,
              sentinel: message.sentinel,
              type: 'bridge-idle',
            });
          });
        },
      }),
    );
    const runner = createRunner({
      continuationCodec: {
        decode: () => {
          throw new Error('not used');
        },
        async encode() {
          encodeStarted.resolve(null);
          await finishEncode.promise;
          return 'encoded-interruption';
        },
      },
    });

    const result = runner.run({
      hostFunctions: {
        tools: {
          pause: () => getHostFunctionContext().interrupt({ kind: 'pause' }),
        },
      },
      source: 'return await tools.pause();',
    });
    await encodeStarted.promise;
    const { invocationId, sentinel } = postedMessages.find(
      value => (value as { type?: string }).type === 'run',
    ) as { invocationId: string; sentinel: string };
    emitWorker?.('message', {
      frameSeq: 4,
      invocationId,
      sentinel,
      success: true,
      type: 'result',
      valueJson: '[null]',
    });
    finishEncode.resolve(null);
    const settlementTurn = createPromiseWithResolvers<null>();
    setImmediate(() => settlementTurn.resolve(null));
    await settlementTurn.promise;
    expect(postedMessages).not.toContainEqual(
      expect.objectContaining({
        invocationId,
        type: 'cancel',
      }),
    );
    emitWorker?.('error', new Error('late worker failure'));

    await expect(result).resolves.toMatchObject({
      continuation: 'encoded-interruption',
      status: 'interrupted',
    });
  });

  it('terminates each transport and ignores errors after settlement', async () => {
    let emitWorker: WorkerEmit | undefined;
    const terminate = vi.fn((emit: WorkerEmit) => emit('exit', 0));
    const factory = vi.fn(() =>
      createWorkerDouble({
        postMessage: (value, emit) => {
          emitWorker = emit;
          const message = value as {
            invocationId?: string;
            sentinel?: string;
            type?: string;
          };
          const { invocationId, sentinel } = message;
          if (
            message.type !== 'run' ||
            invocationId === undefined ||
            sentinel === undefined
          ) {
            return;
          }
          queueMicrotask(() => {
            emit('message', {
              frameSeq: 1,
              invocationId,
              sentinel,
              type: 'started',
            });
            emit('message', {
              frameSeq: 2,
              invocationId,
              sentinel,
              success: true,
              type: 'result',
              valueJson: '[1]',
            });
            emit('message', {
              frameSeq: 3,
              invocationId,
              sentinel,
              type: 'ready',
            });
          });
        },
        terminate,
      }),
    );
    setRuntimeWorkerFactoryForTest(factory);
    for (const count of [1, 2]) {
      await expect(run({ source: 'return 1;' })).resolves.toEqual({
        status: 'completed',
        value: 1,
      });
      emitWorker?.('error', new Error('late transport failure'));
      expect(factory).toHaveBeenCalledTimes(count);
      expect(terminate).toHaveBeenCalledTimes(count);
      expect(getRuntimeDiagnostics()).toMatchObject({
        activeInvocations: 0,
        idleWorkers: 0,
        terminatingWorkers: 0,
      });
    }
  });
});
