import os from 'node:os';

const DEFAULT_MAX_WORKERS_CAP = 32;
const DEFAULT_WORKER_OVERHEAD_BYTES = 48 * 1024 * 1024;

let configuredMaxWorkers: number | undefined;
let memoryBudgetBytes: number | undefined;
let reservedMemoryBytes = 0;
let pendingMemoryBytes = 0;
const activeReservations = new Set<WorkerMemoryReservation>();
let trimBackgroundWorkers: (() => void) | undefined;

/** @internal */
export interface WorkerMemoryReservation {
  readonly bytes: number;
  readonly reserveWorkers: number;
  state: 'pending' | 'started' | 'released';
}

/** @internal */
export const onWorkerLimitChange = (trim: () => void): void => {
  trimBackgroundWorkers = trim;
};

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
  if (
    maxWorkers !== undefined &&
    (!Number.isInteger(maxWorkers) || maxWorkers <= 0)
  ) {
    throw new TypeError('maxWorkers must be a positive integer.');
  }
  configuredMaxWorkers = maxWorkers;
  trimBackgroundWorkers?.();
};

/** Could freeing live memory turn a refusal into an admission? @internal */
export const canReclaimWorkerMemory = (
  maxWorkers: number,
  reserveWorkers: number,
): boolean => {
  const required = activeReservations.size + reserveWorkers + 1;
  return (
    configuredMaxWorkers === undefined &&
    required > maxWorkers &&
    required <= DEFAULT_MAX_WORKERS_CAP
  );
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
 * Total budget shared by all standby pools and precompilers. Warming has no
 * minimum guarantee, even with an explicit worker cap. Protect the largest
 * requested headroom (not the sum: foreground callers can share it).
 *
 * @internal
 */
export const getStandbyWorkerBudget = (): number => {
  const workerBytes = estimatedWorkerBytes(64 * 1024 * 1024);
  let headroom = activeReservations.size === 0 ? 1 : 0;
  let headroomBytes = headroom * workerBytes;
  for (const reservation of activeReservations) {
    headroom = Math.max(headroom, reservation.reserveWorkers);
    headroomBytes = Math.max(
      headroomBytes,
      reservation.reserveWorkers * reservation.bytes,
    );
  }
  const slots =
    (configuredMaxWorkers ?? DEFAULT_MAX_WORKERS_CAP) -
    activeReservations.size -
    headroom;
  if (slots <= 0) {
    return 0;
  }
  const { freeBytes } = getWorkerMemoryBudget(0);
  return Math.max(
    0,
    Math.min(slots, Math.floor((freeBytes - headroomBytes) / workerBytes)),
  );
};

/**
 * Reserves the estimated memory for an invocation before it can allocate.
 * Checks optional worker headroom at the same estimated size, but reserves
 * only the admitted invocation so other callers can use that headroom.
 *
 * Explicit caps bypass foreground memory checks but still account for the
 * invocation when budgeting background work. Returns `undefined` when the
 * invocation does not fit, or `'reserve'` when only its headroom does not.
 *
 * @internal
 */
export const reserveWorkerMemory = (
  memoryLimitBytes: number,
  additionalMemoryBytes = 0,
  reserveWorkers = 0,
): WorkerMemoryReservation | 'reserve' | undefined => {
  const bytes = estimatedWorkerBytes(memoryLimitBytes, additionalMemoryBytes);
  const { budgetBytes, freeBytes } = getWorkerMemoryBudget(bytes);
  if (configuredMaxWorkers === undefined) {
    if (bytes > freeBytes) {
      return undefined;
    }
    if (bytes * (reserveWorkers + 1) > freeBytes) {
      return 'reserve';
    }
  }
  const reservation: WorkerMemoryReservation = {
    bytes,
    reserveWorkers,
    state: 'pending',
  };
  activeReservations.add(reservation);
  memoryBudgetBytes = budgetBytes;
  reservedMemoryBytes += bytes;
  pendingMemoryBytes += bytes;
  return reservation;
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

/** Returns the number of currently active worker memory reservations. @internal */
export const getActiveWorkerReservations = (): number =>
  activeReservations.size;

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
  activeReservations.delete(reservation);
  reservedMemoryBytes -= reservation.bytes;
  if (reservedMemoryBytes === 0) {
    memoryBudgetBytes = undefined;
  }
};
