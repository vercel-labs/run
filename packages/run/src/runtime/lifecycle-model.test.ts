import { EventEmitter } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getHostFunctionContext } from '../host-function-context.js';
import { createRunner, run } from '../run.js';
import { createPromiseWithResolvers } from '../utils/promise-with-resolvers.js';
import {
  getRuntimeDiagnostics,
  setRuntimeWorkerFactoryForTest,
} from './manager.js';
import { setMaxWorkers } from './max-workers.js';
import type { MainToWorkerMessage } from './protocol.js';

const events = [
  'started',
  'result',
  'ready',
  'abort',
  'error',
  'exit',
  'budget',
] as const;
type Action = (typeof events)[number];
type Phase = 'new' | 'started' | 'result';
type Outcome =
  | 'completed'
  | 'interrupted'
  | 'protocol'
  | 'abort'
  | 'error'
  | 'exit'
  | 'budget';

// Only started and result can advance a live run. Neither can recur, so
// exploring to the first terminal transition takes at most three events.
function transition(
  phase: Phase,
  action: Action,
  cancelled: boolean,
): Exclude<Phase, 'new'> | Outcome {
  switch (action) {
    case 'started': {
      return phase === 'new' ? 'started' : 'protocol';
    }
    case 'result': {
      return phase === 'started' ? 'result' : 'protocol';
    }
    case 'budget': {
      return phase === 'result' ? 'protocol' : 'budget';
    }
    case 'ready': {
      if (phase !== 'result') {
        return 'protocol';
      }
      return cancelled ? 'interrupted' : 'completed';
    }
    case 'error': {
      return cancelled && phase === 'result' ? 'interrupted' : 'error';
    }
    default: {
      return action;
    }
  }
}

interface Trace {
  actions: Action[];
  outcome: Outcome;
}

function traces(
  cancelled: boolean,
  phase: Phase = 'new',
  prefix: Action[] = [],
): Trace[] {
  return events.flatMap(action => {
    const actions = [...prefix, action];
    const next = transition(phase, action, cancelled);
    if (next === 'started' || next === 'result') {
      return traces(cancelled, next, actions);
    }
    return [{ actions, outcome: next }];
  });
}

// eslint-disable-next-line unicorn/prefer-event-target -- The transport exposes on/off.
class ControlledWorker extends EventEmitter {
  readonly termination = createPromiseWithResolvers<number>();
  readonly terminate = vi.fn(() => this.termination.promise);
  readonly posted: MainToWorkerMessage[] = [];
  private nextWorkerSeq = 1;

  postMessage(message: MainToWorkerMessage) {
    this.posted.push(message);
  }

  emitEnvelope(
    invocationId: string,
    sentinel: string,
    payload: Record<string, unknown>,
  ) {
    const frameSeq = this.nextWorkerSeq;
    this.nextWorkerSeq += 1;
    this.emit('message', { frameSeq, invocationId, sentinel, ...payload });
  }

  send(
    action: Action,
    invocationId: string,
    sentinel: string,
    controller: AbortController,
  ) {
    switch (action) {
      case 'abort': {
        controller.abort();
        break;
      }
      case 'error': {
        // A transport with no remaining subscribers drops late errors.
        if (this.listenerCount('error') > 0) {
          this.emit('error', new Error('transport failed'));
        }
        break;
      }
      case 'exit': {
        this.emit('exit', 17);
        break;
      }
      case 'budget': {
        this.emitEnvelope(invocationId, sentinel, {
          error: {
            code: 'RUN_TIMEOUT',
            message: 'deadline',
            name: 'RunTimeoutError',
          },
          success: false,
          type: 'result',
        });
        break;
      }
      case 'result': {
        this.emitEnvelope(invocationId, sentinel, {
          success: true,
          type: 'result',
          valueJson: '[1]',
        });
        break;
      }
      default: {
        this.emitEnvelope(invocationId, sentinel, { type: action });
      }
    }
  }
}

const expected = {
  abort: { error: { code: 'RUN_ABORTED' } },
  budget: { error: { code: 'RUN_TIMEOUT' } },
  completed: { result: { status: 'completed', value: 1 } },
  error: { error: { message: 'transport failed' } },
  exit: { error: { message: expect.stringContaining('code 17') } },
  interrupted: { result: { continuation: 'token', status: 'interrupted' } },
  protocol: { error: { code: 'RUN_PROTOCOL_ERROR' } },
} satisfies Record<Outcome, unknown>;

async function requestInterruption(
  worker: ControlledWorker,
  invocationId: string,
  sentinel: string,
) {
  worker.emitEnvelope(invocationId, sentinel, {
    type: 'started',
  });
  worker.emitEnvelope(invocationId, sentinel, {
    hostFunctionName: 'tools.pause',
    inputJson: '[[]]',
    requestId: `${invocationId}:bridge-1`,
    requestIndex: 1,
    type: 'host-function-request',
  });
  worker.emitEnvelope(invocationId, sentinel, {
    requestCount: 1,
    responseCount: 0,
    type: 'bridge-idle',
  });
  await setImmediate();
  expect(worker.posted[1]).toEqual({
    frameSeq: 2,
    invocationId,
    sentinel,
    type: 'cancel',
  });
}

describe('one-shot worker lifecycle', () => {
  afterEach(() => {
    setRuntimeWorkerFactoryForTest(undefined);
    setMaxWorkers(undefined);
  });

  it('releases admission without spawning when aborted before dispatch', async () => {
    const factory = vi.fn(() => new ControlledWorker());
    setRuntimeWorkerFactoryForTest(factory);
    const controller = new AbortController();
    const pending = run({
      abortSignal: controller.signal,
      source: 'return 1;',
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'RUN_ABORTED' });
    expect(factory).not.toHaveBeenCalled();
    expect(getRuntimeDiagnostics().activeInvocations).toBe(0);
  });

  for (const cancelled of [false, true]) {
    const mode = cancelled ? 'after cancellation' : 'ordinary';
    it.each(traces(cancelled, cancelled ? 'started' : 'new'))(
      `${mode}: $actions -> $outcome`,
      async ({ actions, outcome }) => {
        setMaxWorkers(1);
        const worker = new ControlledWorker();
        const factory = vi.fn(() => worker);
        setRuntimeWorkerFactoryForTest(factory);
        const controller = new AbortController();
        const runner = createRunner({
          continuationCodec: {
            decode: () => {
              throw new Error('unused');
            },
            encode: () => 'token',
          },
        });
        const observed = vi.fn();
        const pending = runner.run({
          abortSignal: controller.signal,
          hostFunctions: {
            tools: {
              pause: () => getHostFunctionContext().interrupt('pause'),
            },
          },
          source: cancelled ? 'return await tools.pause();' : 'return 1;',
        });
        const observe = async () => {
          try {
            observed({ result: await pending });
          } catch (error) {
            observed({ error });
          }
        };
        const settlement = observe();
        try {
          await setImmediate();
          const [first] = worker.posted;
          if (first?.type !== 'run') {
            throw new Error('missing run message');
          }
          const { invocationId, sentinel } = first;
          if (cancelled) {
            await requestInterruption(worker, invocationId, sentinel);
          }
          for (const action of actions) {
            expect(worker.terminate).not.toHaveBeenCalled();
            expect(observed).not.toHaveBeenCalled();
            worker.send(action, invocationId, sentinel, controller);
            await setImmediate();
          }
          expect(worker.terminate).toHaveBeenCalledTimes(1);
          // Race all late traffic, including caller abort, against blocked teardown.
          for (const action of events) {
            worker.send(action, invocationId, sentinel, controller);
          }
          await setImmediate();
          expect(getRuntimeDiagnostics()).toMatchObject({
            activeInvocations: 1,
            idleWorkers: 0,
            terminatingWorkers: 1,
          });
          await expect(run({ source: 'return 2;' })).rejects.toMatchObject({
            code: 'RUN_CONCURRENCY_LIMIT',
          });
          expect(observed).not.toHaveBeenCalled();
        } finally {
          controller.abort();
          worker.termination.resolve(0);
          await settlement;
        }
        expect(observed).toHaveBeenCalledTimes(1);
        expect(observed.mock.calls[0]?.[0]).toMatchObject(expected[outcome]);
        expect(worker.eventNames()).toEqual([]);
        expect(worker.posted).toHaveLength(cancelled ? 2 : 1);
        expect(worker.terminate).toHaveBeenCalledTimes(1);
        expect(factory).toHaveBeenCalledTimes(1);
        expect(getRuntimeDiagnostics()).toMatchObject({
          activeInvocations: 0,
          idleWorkers: 0,
          terminatingWorkers: 0,
        });
      },
    );
  }
});
