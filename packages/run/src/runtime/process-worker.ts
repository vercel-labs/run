import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { RunProtocolError } from '../errors.js';
import { createPromiseWithResolvers } from '../utils/promise-with-resolvers.js';
import { parseJson } from '../utils/parse-json.js';
import {
  buildGuestRuntimeSetupSource,
  SERIALIZE_ERROR_SOURCE,
  wrapUserCode,
} from './guest-sources.js';
import { assertMainToWorkerMessage } from './protocol-validation.js';
import type { MainToWorkerMessage } from './protocol.js';

export interface RuntimeWorker {
  on(event: 'error', fn: (error: Error) => void): unknown;
  on(event: 'exit', fn: (code: number) => void): unknown;
  on(event: 'message', fn: (value: unknown) => void): unknown;
  off(event: 'error', fn: (error: Error) => void): unknown;
  off(event: 'exit', fn: (code: number) => void): unknown;
  off(event: 'message', fn: (value: unknown) => void): unknown;
  postMessage(message: MainToWorkerMessage): void;
  terminate(): Promise<number>;
}

const MAX_FRAME = 64 * 1024 * 1024;
const invalidFrame = () =>
  new RunProtocolError('Invalid standalone runner frame.');

// Frames are length-prefixed, not line-delimited. Hold at most one partial
// frame. Reject oversized announcements before allocating or parsing a body.
export class FrameReader {
  private readonly header = Buffer.alloc(4);
  private headerBytes = 0;
  private body: Buffer | undefined;
  private offset = 0;
  private readonly decoder = new TextDecoder('utf-8', { fatal: true });

  *read(chunk: Buffer): Generator<unknown> {
    let pos = 0;
    while (pos < chunk.length) {
      if (!this.body) {
        const n = chunk.copy(
          this.header,
          this.headerBytes,
          pos,
          pos + 4 - this.headerBytes,
        );
        this.headerBytes += n;
        pos += n;
        if (this.headerBytes !== 4) {
          return;
        }
        const size = this.header.readUInt32BE();
        if (!size || size > MAX_FRAME) {
          throw invalidFrame();
        }
        this.body = Buffer.alloc(size);
        this.headerBytes = 0;
      }
      const n = chunk.copy(
        this.body,
        this.offset,
        pos,
        pos + this.body.length - this.offset,
      );
      this.offset += n;
      pos += n;
      if (this.offset === this.body.length) {
        const bytes = this.body;
        this.body = undefined;
        this.offset = 0;
        yield parseJson(this.decoder.decode(bytes));
      }
    }
  }

  finish(): void {
    if (this.headerBytes || this.body) {
      throw invalidFrame();
    }
  }
}

export function encodeFrame(value: unknown): Buffer {
  const json = JSON.stringify(value);
  const bytes = Buffer.byteLength(json);
  if (!bytes || bytes > MAX_FRAME) {
    throw invalidFrame();
  }
  const frame = Buffer.alloc(bytes + 4);
  frame.writeUInt32BE(bytes);
  frame.write(json, 4);
  return frame;
}

export function launchCommand(platform: string, executable: string) {
  if (platform === 'linux') {
    // No PATH lookup, shell, writable scratch, /proc, /dev, network relay,
    // home, or fallback to running outside the jail.
    return {
      args: [
        '--unshare-user',
        '--unshare-all',
        '--disable-userns',
        '--cap-drop',
        'ALL',
        '--die-with-parent',
        '--new-session',
        '--clearenv',
        '--ro-bind',
        executable,
        '/runner',
        '--remount-ro',
        '/',
        '--',
        '/runner',
      ],
      command: '/usr/bin/bwrap',
    };
  }
  if (platform === 'win32' || platform === 'darwin') {
    return { args: [], command: executable };
  }
  throw new Error('Unsupported standalone runner platform.');
}

function runnerPath(): string {
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const name = `run-${process.platform}-${process.arch}${suffix}`;
  let root: string;
  try {
    root = import.meta.resolve('run/package.json');
  } catch {
    // A copied dist directory has no installed package manifest.
    return fileURLToPath(new URL(`../bin/${name}`, import.meta.url));
  }
  return fileURLToPath(new URL(`dist/bin/${name}`, root));
}

function launch() {
  const { command, args } = launchCommand(process.platform, runnerPath());
  return spawn(command, args, {
    env: Object.create(null),
    shell: false,
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
}

export function createRuntimeWorker(): RuntimeWorker {
  // Defer spawn until all listeners, cancellation and the deadline are armed.
  // eslint-disable-next-line unicorn/prefer-event-target -- The transport implements the on/off contract used by the manager.
  const events = new EventEmitter();
  const reader = new FrameReader();
  let child: ReturnType<typeof launch> | undefined;
  let closed = Promise.resolve(0);
  let stopping = false;
  let ready = false;
  let receivedFrame = false;
  const launchFailure = () => {
    if (!stopping) {
      const hint =
        process.platform === 'linux'
          ? ' Check /usr/bin/bwrap, user namespaces and the installed Linux binary.'
          : ' Check the installed native binary for this platform.';
      events.emit(
        'error',
        new Error(`Standalone runner failed before its first message.${hint}`),
      );
    }
  };
  const fail = () => {
    if (!stopping) {
      events.emit('error', invalidFrame());
    }
  };
  function start() {
    const proc = launch();
    child = proc;
    const { promise, resolve } = createPromiseWithResolvers<number>();
    closed = promise;
    proc.once('close', code => {
      resolve(code ?? -1);
      if (!receivedFrame) {
        launchFailure();
      } else if (!stopping && !ready) {
        events.emit('exit', code ?? -1);
      }
    });
    const transportFailure = () => {
      if (receivedFrame) {
        fail();
      } else {
        launchFailure();
      }
    };
    proc.on('error', transportFailure);
    proc.stdin.on('error', transportFailure);
    proc.stdout.on('error', fail);
    proc.stdout.on('data', (chunk: Buffer) => {
      try {
        for (const message of reader.read(chunk)) {
          if (stopping) {
            return;
          }
          if (ready) {
            throw invalidFrame();
          }
          receivedFrame = true;
          ready = (message as { type?: unknown } | null)?.type === 'ready';
          events.emit('message', message);
        }
      } catch {
        fail();
      }
    });
    proc.stdout.on('end', () => {
      try {
        reader.finish();
      } catch {
        fail();
      }
    });
    return proc;
  }
  return Object.assign(events, {
    postMessage(message: MainToWorkerMessage) {
      assertMainToWorkerMessage(message);
      if (stopping) {
        throw invalidFrame();
      }
      if (message.type === 'run') {
        if (child) {
          throw invalidFrame();
        }
        const {
          source,
          hostFunctionNamespaces,
          syncHostFunctionNamespaces,
          ...run
        } = message;
        const frame = encodeFrame({
          ...run,
          errorSource: SERIALIZE_ERROR_SOURCE,
          setupSource: buildGuestRuntimeSetupSource(
            hostFunctionNamespaces,
            syncHostFunctionNamespaces,
          ),
          wrappedSource:
            message.sourceType === 'module' ? source : wrapUserCode(source),
        });
        start().stdin.write(frame);
        return;
      }
      if (!child || ready) {
        throw invalidFrame();
      }
      const frame = encodeFrame(message);
      if (child.stdin.writableLength + frame.length > MAX_FRAME) {
        throw invalidFrame();
      }
      child.stdin.write(frame);
    },
    terminate() {
      stopping = true;
      if (child && child.exitCode === null && child.signalCode === null) {
        // Parent EOF independently cancels the reactor. A false kill result can
        // mean the child already exited; only 'close' releases the reservation.
        child.stdin.destroy();
        try {
          if (!child.kill('SIGKILL')) {
            child.stdout.destroy();
          }
        } catch {
          child.stdout.destroy();
        }
      }
      return closed;
    },
  });
}
