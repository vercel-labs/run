import os from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getMaxWorkers,
  getStandbyWorkerBudget,
  markWorkerMemoryStarted,
  releaseWorkerMemory,
  reserveWorkerMemory,
  setMaxWorkers,
} from './max-workers.js';

describe('max workers', () => {
  afterEach(() => {
    setMaxWorkers(undefined);
    vi.restoreAllMocks();
  });

  it('honors an explicit process-wide cap', () => {
    setMaxWorkers(7);
    expect(getMaxWorkers({ memoryLimitBytes: 1 })).toBe(7);
  });

  it('keeps active slots and invocation headroom out of the warming budget', () => {
    vi.spyOn(process, 'availableMemory').mockReturnValue(1024 ** 3);
    setMaxWorkers(1);
    expect(getStandbyWorkerBudget()).toBe(0);
    setMaxWorkers(3);
    const holder = reserveWorkerMemory(64 * 1024 * 1024, 0, 1);
    if (typeof holder !== 'object') {
      throw new TypeError('Expected holder admission.');
    }
    try {
      expect(getStandbyWorkerBudget()).toBe(1);
      markWorkerMemoryStarted(holder);
      const foreground = reserveWorkerMemory(64 * 1024 * 1024);
      if (typeof foreground !== 'object') {
        throw new TypeError('Expected foreground admission.');
      }
      try {
        expect(getStandbyWorkerBudget()).toBe(0);
      } finally {
        releaseWorkerMemory(foreground);
      }
      expect(getStandbyWorkerBudget()).toBe(1);
    } finally {
      releaseWorkerMemory(holder);
    }
    expect(getStandbyWorkerBudget()).toBe(2);
  });

  it.each([undefined, 8])(
    'never grants warming a memory floor with cap %s',
    cap => {
      const mib = 1024 * 1024;
      const available = vi.spyOn(process, 'availableMemory').mockReturnValue(0);
      setMaxWorkers(cap);
      expect(getStandbyWorkerBudget()).toBe(0);
      // Two 80 MiB reservations (one headroom) plus one 112 MiB warmer.
      available.mockReturnValue(272 * mib);
      const holder = reserveWorkerMemory(16 * mib, 16 * mib, 1);
      if (typeof holder !== 'object') {
        throw new TypeError('Expected holder admission.');
      }
      try {
        expect(getStandbyWorkerBudget()).toBe(1);
        available.mockReturnValue(272 * mib - 1);
        expect(getStandbyWorkerBudget()).toBe(0);
        markWorkerMemoryStarted(holder);
        available.mockReturnValue(192 * mib);
        expect(getStandbyWorkerBudget()).toBe(1);
        available.mockReturnValue(0);
        expect(getStandbyWorkerBudget()).toBe(0);
      } finally {
        releaseWorkerMemory(holder);
      }
    },
  );

  it('admits at least one worker and caps the memory heuristic at 32', () => {
    const workerBytes = 64 * 1024 * 1024;
    vi.spyOn(process, 'availableMemory').mockReturnValue(workerBytes - 1);
    expect(
      getMaxWorkers({
        memoryLimitBytes: 16 * 1024 * 1024,
      }),
    ).toBe(1);

    vi.mocked(process.availableMemory).mockReturnValue(workerBytes * 100);
    expect(
      getMaxWorkers({
        memoryLimitBytes: 16 * 1024 * 1024,
      }),
    ).toBe(32);
  });

  it('falls back to os.freemem when process.availableMemory is unavailable', () => {
    const descriptor = Object.getOwnPropertyDescriptor(
      process,
      'availableMemory',
    );
    if (descriptor === undefined) {
      throw new Error('Expected process.availableMemory to be defined.');
    }
    const workerBytes = 64 * 1024 * 1024;
    vi.spyOn(os, 'freemem').mockReturnValue(workerBytes * 2);
    try {
      Object.defineProperty(process, 'availableMemory', {
        configurable: true,
        value: undefined,
      });
      expect(
        getMaxWorkers({
          memoryLimitBytes: 16 * 1024 * 1024,
        }),
      ).toBe(2);
    } finally {
      Object.defineProperty(process, 'availableMemory', descriptor);
    }
  });

  it('reserves mixed worker sizes against one memory snapshot', () => {
    const mib = 1024 * 1024;
    vi.spyOn(process, 'availableMemory').mockReturnValue(200 * mib);
    const largeReservation = reserveWorkerMemory(128 * mib);
    if (typeof largeReservation !== 'object') {
      throw new TypeError('Expected the first worker reservation to succeed.');
    }

    try {
      expect(largeReservation.bytes).toBe(176 * mib);
      expect(reserveWorkerMemory(16 * mib)).toBeUndefined();
    } finally {
      releaseWorkerMemory(largeReservation);
    }

    const smallReservation = reserveWorkerMemory(16 * mib);
    if (typeof smallReservation !== 'object') {
      throw new TypeError('Expected released capacity to be reusable.');
    }
    try {
      expect(smallReservation.bytes).toBe(64 * mib);
    } finally {
      releaseWorkerMemory(smallReservation);
    }
  });

  it('includes additional invocation memory in worker admission', () => {
    const mib = 1024 * 1024;
    vi.spyOn(process, 'availableMemory').mockReturnValue(160 * mib);

    expect(
      getMaxWorkers({
        additionalMemoryBytes: 16 * mib,
        memoryLimitBytes: 16 * mib,
      }),
    ).toBe(2);
    const reservation = reserveWorkerMemory(16 * mib, 16 * mib);
    expect(reservation).toMatchObject({ bytes: 80 * mib });
    if (typeof reservation === 'object') {
      releaseWorkerMemory(reservation);
    }
  });

  it('checks headroom without reserving memory on behalf of future workers', () => {
    const mib = 1024 * 1024;
    vi.spyOn(process, 'availableMemory').mockReturnValue(160 * mib);
    const reservation = reserveWorkerMemory(16 * mib, 16 * mib, 1);
    expect(reservation).toMatchObject({ bytes: 80 * mib });
    if (typeof reservation !== 'object') {
      throw new TypeError('Expected headroom admission to succeed.');
    }
    try {
      const remaining = reserveWorkerMemory(16 * mib, 16 * mib);
      expect(remaining).toMatchObject({ bytes: 80 * mib });
      if (typeof remaining === 'object') {
        releaseWorkerMemory(remaining);
      }
    } finally {
      releaseWorkerMemory(reservation);
    }
  });

  it('does not retain a memory snapshot after refusing headroom', () => {
    const mib = 1024 * 1024;
    const availableMemorySpy = vi
      .spyOn(process, 'availableMemory')
      .mockReturnValue(160 * mib);
    expect(reserveWorkerMemory(16 * mib, 16 * mib, 2)).toBe('reserve');

    availableMemorySpy.mockReturnValue(240 * mib);
    const reservation = reserveWorkerMemory(16 * mib, 16 * mib, 2);
    expect(reservation).toMatchObject({ bytes: 80 * mib });
    if (typeof reservation === 'object') {
      releaseWorkerMemory(reservation);
    }
  });

  it('counts initialized workers once as live available memory drops', () => {
    const mib = 1024 * 1024;
    const workerBytes = 64 * mib;
    const availableMemorySpy = vi
      .spyOn(process, 'availableMemory')
      .mockReturnValue(3 * workerBytes);
    const reservations = [];
    try {
      for (let index = 0; index < 3; index += 1) {
        const reservation = reserveWorkerMemory(
          16 * mib,
          0,
          index === 0 ? 1 : 0,
        );
        if (typeof reservation !== 'object') {
          throw new TypeError('Expected remaining capacity to be usable.');
        }
        reservations.push(reservation);
        markWorkerMemoryStarted(reservation);
        availableMemorySpy.mockReturnValue((2 - index) * workerBytes);
      }
      expect(reserveWorkerMemory(16 * mib)).toBeUndefined();
    } finally {
      for (const reservation of reservations) {
        releaseWorkerMemory(reservation);
      }
    }
  });

  it('does not spend the same live memory on simultaneous pending workers', () => {
    const mib = 1024 * 1024;
    const availableMemorySpy = vi
      .spyOn(process, 'availableMemory')
      .mockReturnValue(256 * mib);
    const holder = reserveWorkerMemory(16 * mib, 0, 1);
    if (typeof holder !== 'object') {
      throw new TypeError('Expected holder admission.');
    }
    markWorkerMemoryStarted(holder);
    availableMemorySpy.mockReturnValue(64 * mib);
    const pending = reserveWorkerMemory(16 * mib);
    try {
      expect(pending).toMatchObject({ bytes: 64 * mib });
      expect(reserveWorkerMemory(16 * mib)).toBeUndefined();
    } finally {
      if (typeof pending === 'object') {
        releaseWorkerMemory(pending);
      }
      releaseWorkerMemory(holder);
    }
  });

  it('does not let late start or repeated release erase another reservation', () => {
    const mib = 1024 * 1024;
    vi.spyOn(process, 'availableMemory').mockReturnValue(128 * mib);
    const first = reserveWorkerMemory(16 * mib);
    const second = reserveWorkerMemory(16 * mib);
    if (typeof first !== 'object' || typeof second !== 'object') {
      throw new TypeError('Expected both reservations.');
    }
    releaseWorkerMemory(first);
    releaseWorkerMemory(first);
    markWorkerMemoryStarted(first);
    const replacement = reserveWorkerMemory(16 * mib);
    try {
      expect(replacement).toMatchObject({ bytes: 64 * mib });
      expect(reserveWorkerMemory(16 * mib)).toBeUndefined();
    } finally {
      releaseWorkerMemory(second);
      if (typeof replacement === 'object') {
        releaseWorkerMemory(replacement);
      }
    }
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects invalid configured cap %s',
    value => {
      expect(() => setMaxWorkers(value)).toThrow(
        'maxWorkers must be a positive integer',
      );
    },
  );
});
