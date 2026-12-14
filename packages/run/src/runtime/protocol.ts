import type {
  SyncBridgeRequest,
  SyncBridgeResponse,
} from './sync-bridge-protocol.js';
import type {
  NormalizedRunOptions,
  RunDeterminismState,
  SerializableError,
} from '../types.js';

export interface WorkerRunMessage {
  bridgeRequestAccounting: 'attempts' | 'admitted';
  type: 'run';
  invocationId: string;
  sentinel: string;
  frameSeq: number;
  source: string;
  hostFunctionNamespaces: string[];
  syncHostFunctionNamespaces: string[];
  moduleLoader: boolean;
  sourceType: 'function-body' | 'module';
  determinism: RunDeterminismState;
  options: Pick<
    NormalizedRunOptions,
    | 'timeoutMs'
    | 'cpuTimeoutMs'
    | 'maxBridgeRequests'
    | 'memoryLimitBytes'
    | 'maxStackSizeBytes'
    | 'maxResultBytes'
    | 'maxConsoleOutputBytes'
    | 'maxHostFunctionInputBytes'
  > & {
    executionTimeoutMs: number;
  };
}

export interface WorkerCancelMessage {
  type: 'cancel';
  invocationId: string;
  sentinel: string;
  frameSeq: number;
}

export interface WorkerHostFunctionRequest {
  type: 'host-function-request';
  invocationId: string;
  sentinel: string;
  frameSeq: number;
  requestId: string;
  requestIndex: number;
  hostFunctionName: string;
  inputJson: string;
}

export interface WorkerBridgeResponse {
  type: 'bridge-response';
  invocationId: string;
  sentinel: string;
  frameSeq: number;
  requestId: string;
  success: boolean;
  dateNowMs: number;
  valueJson?: string;
  error?: SerializableError;
}

export interface WorkerResultMessage {
  type: 'result';
  invocationId: string;
  sentinel: string;
  frameSeq: number;
  success: boolean;
  valueJson?: string;
  error?: SerializableError;
}

export interface WorkerReadyMessage {
  type: 'ready';
  invocationId: string;
  sentinel: string;
  frameSeq: number;
}

export interface WorkerStartedMessage {
  type: 'started';
  invocationId: string;
  sentinel: string;
  frameSeq: number;
}

export interface WorkerBridgeIdleMessage {
  type: 'bridge-idle';
  invocationId: string;
  sentinel: string;
  frameSeq: number;
  requestCount: number;
  responseCount: number;
}

export type WorkerToMainMessage =
  | (SyncBridgeRequest & {
      type: 'sync-request';
      invocationId: string;
      sentinel: string;
      frameSeq: number;
    })
  | {
      type: 'console';
      invocationId: string;
      sentinel: string;
      frameSeq: number;
      stream: 'stdout' | 'stderr';
      line: string;
    }
  | WorkerHostFunctionRequest
  | WorkerBridgeIdleMessage
  | WorkerResultMessage
  | WorkerStartedMessage
  | WorkerReadyMessage;

export type MainToWorkerMessage =
  | (SyncBridgeResponse & {
      type: 'sync-response';
      invocationId: string;
      sentinel: string;
      frameSeq: number;
    })
  | WorkerRunMessage
  | WorkerCancelMessage
  | WorkerBridgeResponse;
