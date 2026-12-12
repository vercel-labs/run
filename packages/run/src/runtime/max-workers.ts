import os from 'node:os';

const DEFAULT_MAX_WORKERS_CAP = 32;
const DEFAULT_WORKER_OVERHEAD_BYTES = 48 * 1024 * 1024;

let configuredMaxWorkers: number | undefined;
let memoryBudgetBytes: number | undefined;
let reservedMemoryBytes = 0;
let pendingMemoryBytes = 0;

/** @internal */
export interface WorkerMemoryReservation {
  readonly bytes: number;
  state: 'pending' | 'started' | 'released';
}

const availableMemory = (): number => {
  const processWithAvailableMemory = process as typeof process & {
    availableMemory?: () => number;
  };
  const bytes =
    typeof processWithAvailableMemory.availableMemory === 'function'
      ? processWithAvailableMemory.availableMemory()
      : os.freemem();
  return Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
};

const estimatedWorkerBytes = (
  memoryLimitBytes: number,
  additionalMemoryBytes = 0,
): number =>
  memoryLimitBytes + DEFAULT_WORKER_OVERHEAD_BYTES + additionalMemoryBytes;

// The snapshot bounds the estimated cost of every admitted invocation. Live
// availability already reflects initialized workers, so subtract only workers
// whose sandbox has not started yet from that separate bound.
const getWorkerMemoryBudget = (
  workerBytes: number,
): { budgetBytes: number; freeBytes: number } => {
  const liveBytes = availableMemory();
  const budgetBytes = memoryBudgetBytes ?? Math.max(workerBytes, liveBytes);
  return {
    budgetBytes,
    freeBytes: Math.min(
      budgetBytes - reservedMemoryBytes,
      reservedMemoryBytes === 0
        ? Math.max(workerBytes, liveBytes)
        : Math.max(0, liveBytes - pendingMemoryBytes),
    ),
  };
};

/**
 * Sets the process-global maximum number of active run workers.
 *
 * Pass `undefined` or call without an argument to restore the dynamic
 * memory-based default. The default admits at least one invocation and admits
 * additional workers only when available memory can cover another worker.
 *
 * @param maxWorkers - Positive integer worker cap, or `undefined` to reset.
 */
export const setMaxWorkers = (maxWorkers?: number): void => {
  if (maxWorkers === undefined) {
    configuredMaxWorkers = undefined;
    return;
  }
  if (!Number.isInteger(maxWorkers) || maxWorkers <= 0) {
    throw new TypeError('maxWorkers must be a positive integer.');
  }
  configuredMaxWorkers = maxWorkers;
};

/**
 * Returns the currently effective worker cap.
 *
 * @internal
 */
export const getMaxWorkers = ({
  activeInvocations = 0,
  additionalMemoryBytes = 0,
  memoryLimitBytes,
}: {
  activeInvocations?: number;
  additionalMemoryBytes?: number;
  memoryLimitBytes: number;
}): number => {
  if (configuredMaxWorkers !== undefined) {
    return configuredMaxWorkers;
  }

  const workerBytes = estimatedWorkerBytes(
    memoryLimitBytes,
    additionalMemoryBytes,
  );
  const { freeBytes } = getWorkerMemoryBudget(workerBytes);
  return Math.max(
    1,
    Math.min(
      DEFAULT_MAX_WORKERS_CAP,
      activeInvocations + Math.floor(freeBytes / workerBytes),
    ),
  );
};

/**
 * Returns the maximum number of standby workers permitted under the current
 * concurrency and memory admission limits.
 *
 * @internal
 */
export const getStandbyWorkerBudget = (
  memoryLimitBytes = 64 * 1024 * 1024,
): number => {
  if (configuredMaxWorkers !== undefined) {
    return configuredMaxWorkers;
  }
  const workerBytes = estimatedWorkerBytes(memoryLimitBytes);
  const { freeBytes } = getWorkerMemoryBudget(workerBytes);
  return Math.max(
    1,
    Math.min(DEFAULT_MAX_WORKERS_CAP, Math.floor(freeBytes / workerBytes)),
  );
};

/**
 * Reserves the estimated memory for an invocation before it can allocate.
 * Checks optional worker headroom at the same estimated size, but reserves
 * only the admitted invocation so other callers can use that headroom.
 *
 * Returns a reservation (unmetered with an explicit cap), `undefined` when
 * the invocation does not fit, or `'reserve'` when only its headroom does not.
 *
 * @internal
 */
export const reserveWorkerMemory = (
  memoryLimitBytes: number,
  additionalMemoryBytes = 0,
  reserveWorkers = 0,
): WorkerMemoryReservation | 'reserve' | undefined => {
  if (configuredMaxWorkers !== undefined) {
    return { bytes: 0, state: 'started' };
  }

  const reservationBytes = estimatedWorkerBytes(
    memoryLimitBytes,
    additionalMemoryBytes,
  );
  const { budgetBytes, freeBytes } = getWorkerMemoryBudget(reservationBytes);
  if (reservationBytes > freeBytes) {
    return undefined;
  }
  if (reservationBytes * (reserveWorkers + 1) > freeBytes) {
    return 'reserve';
  }
  memoryBudgetBytes = budgetBytes;
  reservedMemoryBytes += reservationBytes;
  pendingMemoryBytes += reservationBytes;
  return { bytes: reservationBytes, state: 'pending' };
};

/** Stops charging initialized workers against live free memory. @internal */
export const markWorkerMemoryStarted = (
  reservation: WorkerMemoryReservation,
): void => {
  if (reservation.state !== 'pending') {
    return;
  }
  pendingMemoryBytes -= reservation.bytes;
  reservation.state = 'started';
};

/**
 * Releases a reservation returned by `reserveWorkerMemory`.
 *
 * @internal
 */
export const releaseWorkerMemory = (
  reservation: WorkerMemoryReservation,
): void => {
  if (reservation.state === 'released') {
    return;
  }
  markWorkerMemoryStarted(reservation);
  reservation.state = 'released';
  reservedMemoryBytes -= reservation.bytes;
  if (reservedMemoryBytes === 0) {
    memoryBudgetBytes = undefined;
  }
};
