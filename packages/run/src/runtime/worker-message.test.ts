import { expect, it, vi } from 'vitest';
import { run } from '../run.js';
import { createPromiseWithResolvers } from '../utils/promise-with-resolvers.js';
import {
  getRuntimeDiagnostics,
  setRuntimeWorkerFactoryForTest,
} from './manager.js';
import { setMaxWorkers } from './max-workers.js';
import { createRuntimeWorker } from './process-worker.js';

it.each([String.raw`'\u0001'.repeat(70_000)`, "'é'.repeat(513)"])(
  'rejects %s before dispatch and gives each process a fresh request budget',
  async specifier => {
    const load = vi.fn(() => 'export default 42;');
    const limits = { maxBridgeRequests: 1 };
    const moduleLoader = { load };
    await expect(
      run({
        limits,
        moduleLoader,
        source: `
          try { await import(${specifier}); } catch (error) { return error.message; }
          throw new Error('Expected import rejection');
        `,
        sourceType: 'function-body',
      }),
    ).resolves.toEqual({
      status: 'completed',
      value: expect.stringContaining(
        'Synchronous bridge request name exceeds 1024 bytes.',
      ),
    });
    expect(load).not.toHaveBeenCalled();
    await expect(
      run({
        hostFunctions: { tools: { value: () => 42 } },
        limits,
        source: 'return await tools.value();',
      }),
    ).resolves.toEqual({ status: 'completed', value: 42 });
  },
);

it('rejects a bridge response for another invocation and recovers', async () => {
  const echo = vi.fn(() => 42);
  const input = {
    hostFunctions: { tools: { echo } },
    source: 'return await tools.echo();',
  };
  setRuntimeWorkerFactoryForTest(() => {
    const worker = createRuntimeWorker();
    const send = worker.postMessage.bind(worker);
    worker.postMessage = message => {
      send(
        message.type === 'bridge-response'
          ? { ...message, invocationId: 'wrong-invocation' }
          : message,
      );
    };
    return worker;
  });
  try {
    await expect(run(input)).rejects.toMatchObject({
      code: 'RUN_PROTOCOL_ERROR',
    });
    expect(echo).toHaveBeenCalledTimes(1);
  } finally {
    setRuntimeWorkerFactoryForTest(undefined);
  }
  await expect(run(input)).resolves.toEqual({ status: 'completed', value: 42 });
});

it('routes out-of-order responses to the correct invocation and request', async () => {
  setMaxWorkers(2);
  try {
    const first = createPromiseWithResolvers<string>();
    const second = createPromiseWithResolvers<string>();
    const started = createPromiseWithResolvers<null>();
    const echo = vi.fn((name: string) => {
      if (name === 'first') {
        return first.promise;
      }
      started.resolve(null);
      return second.promise;
    });
    const source = `return await Promise.all([tools.echo('first'), tools.echo('second')]);`;
    const pending = run({ hostFunctions: { tools: { echo } }, source });
    try {
      await started.promise;
      second.resolve('B');
      await expect(
        run({
          hostFunctions: { tools: { echo: (name: string) => name } },
          source,
        }),
      ).resolves.toEqual({ status: 'completed', value: ['first', 'second'] });
    } finally {
      first.resolve('A');
      second.resolve('B');
    }
    await expect(pending).resolves.toEqual({
      status: 'completed',
      value: ['A', 'B'],
    });
    expect(echo).toHaveBeenCalledTimes(2);
  } finally {
    setMaxWorkers(undefined);
  }
});

it('discards cancelled guest work and isolates late responses from the next process', async () => {
  const controller = new AbortController();
  const started = createPromiseWithResolvers<null>();
  const late = createPromiseWithResolvers<number>();
  const cleanup = vi.fn();
  const pause = vi.fn(() => {
    started.resolve(null);
    return late.promise;
  });
  const pending = run({
    abortSignal: controller.signal,
    hostFunctions: { tools: { cleanup, pause } },
    source: `
      try { await tools.pause(); }
      finally {
        for (let i = 0; i < 100000; i++) {}
        await tools.cleanup();
      }
    `,
  });
  await started.promise;
  controller.abort();
  await expect(pending).rejects.toMatchObject({ code: 'RUN_ABORTED' });
  expect(getRuntimeDiagnostics()).toMatchObject({
    activeInvocations: 0,
    idleWorkers: 0,
    terminatingWorkers: 0,
  });
  await expect(
    run({
      hostFunctions: {
        tools: {
          pause: () => {
            late.resolve(17);
            return 42;
          },
        },
      },
      source: 'return await tools.pause();',
    }),
  ).resolves.toEqual({ status: 'completed', value: 42 });
  expect(pause).toHaveBeenCalledTimes(1);
  expect(cleanup).not.toHaveBeenCalled();
});
