import type { SerializableError } from '../types.js';

export const MAX_SYNC_BRIDGE_BUFFER_BYTES = 64 * 1024 * 1024;

export enum SyncBridgeRequestKind {
  HostFunction = 1,
  ModuleNormalize = 2,
  ModuleLoad = 3,
}

export interface SyncBridgeRequest {
  sequence: number;
  requestIndex: number;
  kind: SyncBridgeRequestKind;
  name: string;
  payload: string;
}

export type SyncBridgeResponse =
  | { sequence: number; success: true; payload: string; dateNowMs?: number }
  | {
      sequence: number;
      success: false;
      error: SerializableError;
      dateNowMs?: number;
    };

// Preserve the original admission budget, including 32 bytes of overhead.
export const getSyncBridgeBufferBytes = (
  maxInputBytes: number,
  maxOutputBytes: number,
): number => 32 + Math.max(1024 + maxInputBytes, maxOutputBytes, 64 * 1024);
