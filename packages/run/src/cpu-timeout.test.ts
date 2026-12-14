import { describe, expect, it, vi } from 'vitest';
import {
  RunCpuTimeoutError,
  RunTimeoutError,
  createRunner,
  getHostFunctionContext,
  run,
} from './index.js';
import type { RunInput } from './index.js';
import { normalizeOptions } from './utils/options.js';
import { createPromiseWithResolvers } from './utils/promise-with-resolvers.js';

const sleep = async (ms: number): Promise<number> => {
  const deferred = createPromiseWithResolvers<number>();
  setTimeout(() => deferred.resolve(ms), ms);
  return await deferred.promise;
};

const spin = (iterations: number): string =>
  `{ let total = 0; for (let i = 0; i < ${iterations}; i++) total += i; }`;

// Continue executing guest bytecode after each wait so the next interrupt
// check can detect a wait incorrectly charged to the guest.
const GUEST_WORK_AFTER_WAIT = spin(10_000);

async function elapsed(
  operation: () => Promise<unknown>,
): Promise<{ ms: number; error: unknown }> {
  const start = performance.now();
  const failure = await operation().then(
    () => {},
    (error: unknown) => error,
  );
  return { error: failure, ms: performance.now() - start };
}

describe('cpuTimeoutMs', () => {
  it('defaults to 10 seconds, below the wall-clock timeout', () => {
    const options = normalizeOptions({});
    expect(options.cpuTimeoutMs).toBe(10_000);
    expect(options.cpuTimeoutMs).toBeLessThan(options.timeoutMs);
  });

  it(
    'stops a busy loop with RUN_CPU_TIMEOUT under the default limits',
    { timeout: 35_000 },
    async () => {
      const { error } = await elapsed(() => run({ source: 'while (true) {}' }));
      expect(error).toBeInstanceOf(RunCpuTimeoutError);
      expect(error).toMatchObject({
        code: 'RUN_CPU_TIMEOUT',
        details: { cpuTimeoutMs: 10_000 },
      });
    },
  );

  it('does not let a pending interruption hide RUN_CPU_TIMEOUT', async () => {
    const runner = createRunner({ continuationSecret: 'x'.repeat(48) });
    const pause = vi.fn(() => getHostFunctionContext().interrupt('approval'));
    // One call interrupts while a concurrent call resolves and resumes the
    // guest, which never goes idle again, so the interruption is still
    // pending when the CPU limit trips.
    await expect(
      runner.run({
        hostFunctions: { tools: { pause, tick: () => 1 } },
        limits: { cpuTimeoutMs: 200, timeoutMs: 10_000 },
        source:
          'await Promise.race([tools.pause(), tools.tick()]); while (true) {}',
      }),
    ).rejects.toMatchObject({ code: 'RUN_CPU_TIMEOUT' });
    expect(pause).toHaveBeenCalledTimes(1);
  });

  it('stops a busy loop with RUN_CPU_TIMEOUT near the CPU limit', async () => {
    const { error, ms } = await elapsed(() =>
      run({
        limits: { cpuTimeoutMs: 200, timeoutMs: 10_000 },
        source: 'while (true) {}',
      }),
    );
    expect(error).toBeInstanceOf(RunCpuTimeoutError);
    expect(error).toMatchObject({
      code: 'RUN_CPU_TIMEOUT',
      details: { cpuTimeoutMs: 200 },
      message: 'JavaScript runtime exceeded its CPU time limit of 200ms.',
    });
    expect(ms).toBeGreaterThanOrEqual(200);
    // Allow ample process startup/scheduling headroom, but reject enforcement
    // delayed until near the 10-second wall deadline.
    expect(ms).toBeLessThan(5000);
  });

  it.each([
    ['a microtask storm', 'while (true) await Promise.resolve();'],
    [
      'guest code resumed by a host function response',
      'await tools.echo(1); while (true) {}',
    ],
    [
      'a pending job after a host function response',
      'await tools.echo(1); Promise.resolve().then(() => { while (true) {} }); await tools.echo(2);',
    ],
  ])('reports RUN_CPU_TIMEOUT for %s', async (_name, source) => {
    await expect(
      run({
        hostFunctions: { tools: { echo: (value: unknown) => value } },
        limits: { cpuTimeoutMs: 200, timeoutMs: 10_000 },
        source,
      }),
    ).rejects.toMatchObject({
      code: 'RUN_CPU_TIMEOUT',
      message: 'JavaScript runtime exceeded its CPU time limit of 200ms.',
    });
  });

  it('allows more than 10,000 job checks within the CPU budget', async () => {
    // The runtime checks the budget before each pending QuickJS job.
    await expect(
      run({
        source:
          'let i = 0; while (i < 10_001) { await Promise.resolve(); i++; } return i;',
      }),
    ).resolves.toEqual({ status: 'completed', value: 10_001 });
  });

  it('does not count time awaiting asynchronous host functions', async () => {
    await expect(
      run({
        hostFunctions: {
          tools: { sleep },
        },
        limits: { cpuTimeoutMs: 150, timeoutMs: 5000 },
        source: `
          const first = await tools.sleep(300);
          const rest = await Promise.all([tools.sleep(200), tools.sleep(200)]);
          ${GUEST_WORK_AFTER_WAIT}
          return first + rest[0] + rest[1];
        `,
      }),
    ).resolves.toEqual({ status: 'completed', value: 700 });
  });

  it('does not count time blocked in synchronous host functions', async () => {
    const runner = createRunner({
      limits: { cpuTimeoutMs: 150, timeoutMs: 5000 },
      syncHostFunctions: {
        tools: { sleep },
      },
    });
    await expect(
      runner.run({
        source: `
          const total = tools.sleep(300) + tools.sleep(300);
          ${GUEST_WORK_AFTER_WAIT}
          return total;
        `,
      }),
    ).resolves.toEqual({ status: 'completed', value: 600 });
  });

  it('does not count time blocked in module loaders', async () => {
    const load = vi.fn(async (specifier: string) => {
      await sleep(300);
      return specifier === './entry.js'
        ? "import { value } from './value.js'; export default value;"
        : 'export const value = 1;';
    });
    await expect(
      run({
        limits: { cpuTimeoutMs: 150, timeoutMs: 5000 },
        moduleLoader: { load },
        source: `
          const { default: value } = await import('./entry.js');
          ${GUEST_WORK_AFTER_WAIT}
          return value;
        `,
        sourceType: 'function-body',
      }),
    ).resolves.toEqual({ status: 'completed', value: 1 });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('keeps timeoutMs as the wall-clock ceiling for slow host functions', async () => {
    const wait = vi.fn(sleep);
    await expect(
      run({
        hostFunctions: { tools: { sleep: wait } },
        limits: { cpuTimeoutMs: 10_000, timeoutMs: 2000 },
        source: 'return await tools.sleep(3000);',
      }),
    ).rejects.toBeInstanceOf(RunTimeoutError);
    expect(wait).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['asynchronous host functions', 'await tools.wait();'],
    ['synchronous host functions', 'sync.wait();'],
    ['module loaders', "await import('./value.js');"],
  ])('counts guest work after waiting on %s', async (_name, waitSource) => {
    const runner = createRunner({
      syncHostFunctions: {
        sync: { wait: () => sleep(300) },
      },
    });
    await expect(
      runner.run({
        hostFunctions: { tools: { wait: () => sleep(300) } },
        limits: { cpuTimeoutMs: 150, timeoutMs: 5000 },
        moduleLoader: {
          load: async () => {
            await sleep(300);
            return 'export const value = 1;';
          },
        },
        source: `${waitSource} while (true) {}`,
      }),
    ).rejects.toMatchObject({
      code: 'RUN_CPU_TIMEOUT',
      details: { cpuTimeoutMs: 150 },
    });
  });

  it(
    'completes many host calls with large arguments (#76)',
    { timeout: 100_000 },
    async () => {
      let calls = 0;
      // 250 x 30 KB exceeds the ~6.6 MB of arguments that stopped runs at
      // ~220 calls under the former interrupt-check cap.
      const input: RunInput<string> = {
        hostFunctions: {
          host: {
            send: () => {
              calls += 1;
              return true;
            },
          },
        },
        limits: {
          cpuTimeoutMs: 60_000,
          maxBridgeRequests: 1000,
          timeoutMs: 90_000,
        },
        source: `
          const text = 'x'.repeat(30_000);
          for (let i = 0; i < 250; i++) await host.send({ i, text });
          return 'done';
        `,
      };
      await expect(run(input)).resolves.toEqual({
        status: 'completed',
        value: 'done',
      });
      expect(calls).toBe(250);
      // The same workload must exhaust a smaller budget: this catches a frozen
      // clock or disabled CPU enforcement without completing another 250 calls.
      await expect(
        run({ ...input, limits: { ...input.limits, cpuTimeoutMs: 1 } }),
      ).rejects.toMatchObject({
        code: 'RUN_CPU_TIMEOUT',
        details: { cpuTimeoutMs: 1 },
      });
    },
  );

  it(
    'gives each continuation resume a fresh CPU budget',
    { timeout: 60_000 },
    async () => {
      const cpuTimeoutMs = 200;
      const steps = 16;
      // Invocation k replays k - 1 steps and runs one new step; the last resume
      // replays all of them. Calibrate the aggregate workload on this machine
      // rather than assuming a fixed number of instructions per millisecond.
      const executedSteps = (steps * (steps + 1)) / 2 + steps;
      let iterationsPerStep = 100;
      for (;;) {
        const source = `${spin(iterationsPerStep * executedSteps)} return 'done';`;
        const { error } = await elapsed(() =>
          run({
            limits: { cpuTimeoutMs, timeoutMs: 5000 },
            source,
          }),
        );
        if (error !== undefined) {
          expect(error).toBeInstanceOf(RunCpuTimeoutError);
          break;
        }
        iterationsPerStep *= 2;
      }

      const checkpoint = vi.fn(() => {
        const context = getHostFunctionContext();
        if (context.resume === undefined) {
          return context.interrupt(null);
        }
        return context.resume.resolution;
      });
      const input: RunInput<string> = {
        hostFunctions: { tools: { checkpoint } },
        limits: { cpuTimeoutMs, timeoutMs: 30_000 },
        source: `
        for (let step = 0; step < ${steps}; step++) {
          ${spin(iterationsPerStep)}
          await tools.checkpoint(step);
        }
        return 'done';
      `,
      };
      const runner = createRunner({ continuationSecret: 'x'.repeat(48) });
      let result = await runner.run(input);
      let invocations = 1;
      while (result.status === 'interrupted') {
        result = await runner.run({
          ...input,
          continuation: result.continuation,
          resolutions: result.interruptions.map(interruption => ({
            interruptionId: interruption.id,
            value: true,
          })),
        });
        invocations += 1;
      }
      expect(result).toEqual({ status: 'completed', value: 'done' });
      expect(invocations).toBe(steps + 1);
    },
  );

  it('still enforces the CPU budget after a continuation resume', async () => {
    const runner = createRunner({ continuationSecret: 'x'.repeat(48) });
    const input: RunInput<string> = {
      hostFunctions: {
        tools: {
          pause: () => {
            const context = getHostFunctionContext();
            return context.resume === undefined
              ? context.interrupt(null)
              : context.resume.resolution;
          },
        },
      },
      limits: { cpuTimeoutMs: 150, timeoutMs: 5000 },
      source: 'await tools.pause(); while (true) {}',
    };
    const result = await runner.run(input);
    expect(result.status).toBe('interrupted');
    if (result.status !== 'interrupted') {
      throw new Error('Expected a continuation before the busy loop.');
    }
    await expect(
      runner.run({
        ...input,
        continuation: result.continuation,
        resolutions: result.interruptions.map(interruption => ({
          interruptionId: interruption.id,
          value: true,
        })),
      }),
    ).rejects.toMatchObject({
      code: 'RUN_CPU_TIMEOUT',
      details: { cpuTimeoutMs: 150 },
    });
  });
});
