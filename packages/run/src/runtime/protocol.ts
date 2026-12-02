import type {
  NormalizedRunOptions,
  RunDeterminismState,
  SerializableError,
} from '../types.js';

export interface WorkerRunMessage {
  bridgeRequestAccounting: 'attempts' | 'admitted';
  type: 'run';
  invocationId: string;
  source: string;
  hostFunctionNamespaces: string[];
  syncHostFunctionNamespaces: string[];
  moduleLoader: boolean;
  sourceType: 'function-body' | 'module';
  syncBridge: SharedArrayBuffer | undefined;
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
}

export interface WorkerHostFunctionRequest {
  type: 'host-function-request';
  invocationId: string;
  requestId: string;
  requestIndex: number;
  hostFunctionName: string;
  inputJson: string;
}

export interface WorkerBridgeResponse {
  type: 'bridge-response';
  invocationId: string;
  requestId: string;
  success: boolean;
  dateNowMs: number;
  valueJson?: string;
  error?: SerializableError;
}

export interface WorkerResultMessage {
  type: 'result';
  invocationId: string;
  success: boolean;
  valueJson?: string;
  error?: SerializableError;
}

export interface WorkerReadyMessage {
  type: 'ready';
  invocationId: string;
}

export interface WorkerStartedMessage {
  type: 'started';
  invocationId: string;
}

export interface WorkerBridgeIdleMessage {
  type: 'bridge-idle';
  invocationId: string;
  requestCount: number;
  responseCount: number;
}

export type WorkerToMainMessage =
  | WorkerHostFunctionRequest
  | WorkerBridgeIdleMessage
  | WorkerResultMessage
  | WorkerStartedMessage
  | WorkerReadyMessage;

export type MainToWorkerMessage =
  | WorkerRunMessage
  | WorkerCancelMessage
  | WorkerBridgeResponse;
