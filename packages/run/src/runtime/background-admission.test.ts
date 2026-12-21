import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { run } from '../run.js';
import { getRuntimeDiagnostics } from './manager.js';
import { setMaxWorkers } from './max-workers.js';
import { getStandbyWorkerCount } from './process-worker.js';

// Hold the precompiler open across SIGKILL so tests can distinguish sending a
// signal from the OS actually freeing a process slot.
// eslint-disable-next-line unicorn/prefer-event-target -- Mimic ChildProcess.
class Child extends EventEmitter {
  readonly pid = 123;
  readonly exitCode = null;
  readonly signalCode = null;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly ref = vi.fn();
  readonly unref = vi.fn();
  readonly kill = vi.fn(() => {
    if (!this.precompile) {
      queueMicrotask(() => this.emit('close', null, 'SIGKILL'));
    }
    return true;
  });

  readonly precompile: boolean;

  constructor(precompile: boolean) {
    super();
    this.precompile = precompile;
  }
}

const children: Child[] = [];
vi.mock('node:child_process', () => ({
  spawn(_command: string, args: string[]) {
    const child = new Child(args.includes('--precompile'));
    children.push(child);
    return child;
  },
}));

let cacheRoot: string;
let controller: AbortController;
const runs: Promise<unknown>[] = [];

beforeEach(async () => {
  cacheRoot = await mkdtemp(join(tmpdir(), 'run-worker-budget-'));
  vi.stubEnv('XDG_CACHE_HOME', cacheRoot);
  vi.stubEnv('LOCALAPPDATA', cacheRoot);
  vi.stubEnv('RUN_STANDBY_WORKERS', '4');
  vi.spyOn(process, 'availableMemory').mockReturnValue(1024 ** 3);
  controller = new AbortController();
});

afterEach(async () => {
  controller.abort();
  setMaxWorkers(1);
  for (const child of children) {
    if (child.precompile) {
      child.emit('close', null, 'SIGKILL');
    }
  }
  await Promise.all(runs);
  runs.length = 0;
  children.length = 0;
  setMaxWorkers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(cacheRoot, { force: true, recursive: true });
});

async function start(reserveWorkers = 0) {
  const pending = run({
    abortSignal: controller.signal,
    reserveWorkers,
    source: 'return 42;',
  });
  runs.push(Promise.allSettled([pending]));
  await setImmediate();
  await setImmediate();
}

it.each([
  [1, 0],
  [2, 1],
])('skips precompile at cap %i with %i reserved', async (cap, reserved) => {
  setMaxWorkers(cap);
  await start(reserved);
  expect(children.map(child => child.precompile)).toEqual([false]);
});

it('releases an aborted worker slot even if the child never closes', async () => {
  setMaxWorkers(1);
  await start();
  const [child] = children;
  if (!child) {
    throw new Error('Expected a foreground child');
  }
  child.kill.mockReturnValue(true);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    controller.abort();
    expect(getRuntimeDiagnostics().terminatingWorkers).toBe(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(getRuntimeDiagnostics()).toMatchObject({
      activeInvocations: 0,
      terminatingWorkers: 0,
    });
  } finally {
    vi.useRealTimers();
    child.emit('close', null, 'SIGKILL');
  }
});

it('reclaims a precompile slot before spawning the next invocation', async () => {
  setMaxWorkers(2);
  await start();
  expect(children.map(child => child.precompile)).toEqual([false, true]);
  await start();
  expect(children[1]?.kill).toHaveBeenCalledWith('SIGKILL');
  expect(children).toHaveLength(2);
  children[1]?.emit('close', null, 'SIGKILL');
  await setImmediate();
  expect(children.map(child => child.precompile)).toEqual([false, true, false]);
});

it('rechecks live memory after evicting speculative work', async () => {
  const bytes = (64 + 48) * 1024 * 1024;
  const available = vi.mocked(process.availableMemory);
  available.mockReturnValue(2 * bytes);
  await start();
  expect(children.map(child => child.precompile)).toEqual([false, true]);
  available.mockReturnValue(bytes);
  await start();
  expect(children[1]?.kill).toHaveBeenCalledWith('SIGKILL');
  available.mockReturnValue(2 * bytes);
  children[1]?.emit('close', null, 'SIGKILL');
  await setImmediate();
  expect(children.map(child => child.precompile)).toEqual([false, true, false]);
});

it.each([
  ['AWS_Lambda_nodejs22.x', 1],
  ['AWS_ECS_FARGATE', 4],
] as const)(
  'selects standby defaults for %s without a function name',
  async (env, expected) => {
    vi.stubEnv('AWS_LAMBDA_FUNCTION_NAME', '');
    vi.stubEnv('AWS_EXECUTION_ENV', env);
    vi.stubEnv('AWS_LAMBDA_FUNCTION_MEMORY_SIZE', '1024');
    delete process.env.RUN_STANDBY_WORKERS;
    await start();
    children[1]?.emit('close', 0);
    expect(getStandbyWorkerCount()).toBe(expected);
  },
);

it.each([
  ['512', 'invalid', 0],
  ['256', '-1', 0],
  ['512', '0x4', 0],
  ['513', '1.5', 1],
  ['1024', ' ', 1],
  ['1024', '0', 0],
  ['512', '2', 2],
] as const)(
  'applies Lambda standby limits at %s MB with override "%s"',
  async (memory, override, expected) => {
    vi.stubEnv('AWS_LAMBDA_FUNCTION_NAME', 'test');
    vi.stubEnv('AWS_LAMBDA_FUNCTION_MEMORY_SIZE', memory);
    vi.stubEnv('RUN_STANDBY_WORKERS', override);
    await start();
    children[1]?.emit('close', 0);
    expect(getStandbyWorkerCount()).toBe(expected);
  },
);

it('transfers a standby without spawning and trims on a cap decrease', async () => {
  setMaxWorkers(3);
  await start();
  children[1]?.emit('close', 0);
  expect(getStandbyWorkerCount()).toBe(2);
  await start();
  expect(children).toHaveLength(4);
  expect(children[2]?.stdin.readableLength).toBeGreaterThan(0);
  expect(getStandbyWorkerCount()).toBe(1);
  setMaxWorkers(1);
  expect(getStandbyWorkerCount()).toBe(0);
  expect(children[3]?.kill).toHaveBeenCalledWith('SIGKILL');
  expect(children[2]?.kill).not.toHaveBeenCalled();
});
