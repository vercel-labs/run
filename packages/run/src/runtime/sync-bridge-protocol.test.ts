import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import {
  buildLinuxOuterSeccompFilter,
  encodeFrame,
  FrameReader,
  launchCommand,
  measureJsonBytes,
} from './process-worker.js';
import { assertWorkerToMainMessage } from './protocol-validation.js';

const TEST_SENTINEL = '0123456789abcdef0123456789abcdef';

const request = {
  frameSeq: 2,
  invocationId: 'run-1',
  kind: 1,
  name: 'tools.echo',
  payload: '["é🌑"]',
  requestIndex: 2,
  sentinel: TEST_SENTINEL,
  sequence: 1,
  type: 'sync-request',
};

describe('standalone process transport', () => {
  it('handles every split of two coalesced messages including multibyte text', () => {
    const response = {
      dateNowMs: Number.MAX_SAFE_INTEGER,
      frameSeq: 2,
      invocationId: 'run-1',
      payload: '[42]',
      sentinel: TEST_SENTINEL,
      sequence: 1,
      success: true,
      type: 'sync-response',
    };
    const data = Buffer.concat([encodeFrame(request), encodeFrame(response)]);
    for (let split = 0; split <= data.length; split += 1) {
      const reader = new FrameReader();
      expect([
        ...reader.read(data.subarray(0, split)),
        ...reader.read(data.subarray(split)),
      ]).toEqual([request, response]);
      reader.finish();
    }
  });
  it('preflights the exact escaped UTF-8 size, including keys and nested fields', () => {
    for (const value of [
      request,
      { payload: '\uD800\uD800\uDFFF\uDFFF', sequence: 1 },
      {
        hostFunctionNamespaces: ['é', '🌑', '\\', '"'],
        wrappedSource: '\b\f\n\r\t',
      },
      {
        error: {
          details: { 'a"b': [true, false, null, 0] },
          message: '\u0000\u001F',
        },
      },
      { valueJson: JSON.stringify(['\\', 'é', '\uDFFF']) },
    ]) {
      const bytes = Buffer.byteLength(JSON.stringify(value));
      expect(measureJsonBytes(value, bytes)).toBe(bytes);
      expect(() => measureJsonBytes(value, bytes - 1)).toThrowError(
        expect.objectContaining({ code: 'RUN_PROTOCOL_ERROR' }),
      );
    }
  });

  it('rejects oversized escaped frames before serializing the envelope', () => {
    // A raw 11 MiB string expands past the 64 MiB wire cap.
    const wrappedSource = '\u0000'.repeat(11 * 1024 * 1024);
    const frame = { wrappedSource };
    Object.defineProperty(frame, 'toJSON', {
      value() {
        throw new Error('Unexpected serialization');
      },
    });
    expect(() => encodeFrame(frame)).toThrowError(
      expect.objectContaining({ code: 'RUN_PROTOCOL_ERROR' }),
    );
  });

  it('rejects an impossible body length from the header alone for small limits', () => {
    const reader = new FrameReader({
      maxConsoleOutputBytes: 128,
      maxHostFunctionInputBytes: 1024,
      maxResultBytes: 1024,
    });
    const header = Buffer.alloc(4);
    header.writeUInt32BE(64 * 1024 * 1024);
    expect(() => [...reader.read(header)]).toThrowError(
      expect.objectContaining({ code: 'RUN_PROTOCOL_ERROR' }),
    );
  });

  it('rejects every incomplete frame at EOF', () => {
    const data = encodeFrame(request);
    for (let i = 1; i < data.length; i += 1) {
      const reader = new FrameReader();
      expect([...reader.read(data.subarray(0, i))]).toEqual([]);
      expect(() => reader.finish()).toThrow();
    }
  });
  it.each(['00000000', '04000001', 'ffffffff', '00000001ff', '000000017b'])(
    'rejects invalid frame %s',
    hex => {
      expect(() => [
        ...new FrameReader().read(Buffer.from(hex, 'hex')),
      ]).toThrow();
    },
  );
  it('accepts only exact synchronous request shapes', () => {
    expect(() => assertWorkerToMainMessage(request)).not.toThrow();
    for (const mutation of [
      { kind: 4 },
      { sequence: 0 },
      { sequence: 1.5 },
      { requestIndex: -1 },
      { payload: null },
      { name: 'é'.repeat(513) },
      { sentinel: 'short' },
      { frameSeq: 0 },
      { extra: true },
    ]) {
      expect(() =>
        assertWorkerToMainMessage({ ...request, ...mutation }),
      ).toThrow();
    }
  });
  it('selects the Linux jail without a direct-exec fallback', () => {
    expect(launchCommand('linux', '/path/runner')).toMatchObject({
      args: expect.arrayContaining([
        '--unshare-all',
        '--uid',
        '65534',
        '--gid',
        '65534',
        '--hostname',
        'sandbox',
        '--chdir',
        '/',
        '--clearenv',
        '--remount-ro',
        '--disable-userns',
        '--cap-drop',
      ]),
      command: '/usr/bin/bwrap',
    });
    expect(
      launchCommand('win32', String.raw`C:\Program Files\run.exe`),
    ).toEqual({
      args: ['--jail'],
      command: String.raw`C:\Program Files\run.exe`,
    });
    expect(
      launchCommand('linux', '/path/runner', {
        cacheDir: '/tmp/aot',
        mode: 'run',
        seccompFd: 3,
      }),
    ).toMatchObject({
      args: expect.arrayContaining([
        '--ro-bind',
        '/tmp/aot',
        '/cache',
        '--seccomp',
        '3',
        '--cache',
      ]),
      command: '/usr/bin/bwrap',
    });
    const precompile = launchCommand('linux', '/path/runner', {
      cacheDir: '/tmp/aot',
      mode: 'precompile',
    });
    expect(precompile.args.indexOf('--bind')).toBeGreaterThan(-1);
    expect(precompile.args.indexOf('--bind')).toBeLessThan(
      precompile.args.indexOf('--remount-ro'),
    );
    expect(precompile.args).toContain('--precompile');
    expect(
      launchCommand('linux', '/path/runner', { mode: 'interpret' }).args,
    ).toContain('--interpret');
    const darwinCached = launchCommand('darwin', '/path/runner', {
      cacheDir: '/tmp/aot',
      mode: 'run',
    });
    expect(darwinCached.command).toBe('/usr/bin/sandbox-exec');
    expect(darwinCached.args).toEqual(
      expect.arrayContaining(['-D', 'EXE=/path/runner', '-p', '--cache']),
    );
    const darwinInterpret = launchCommand('darwin', '/path/runner', {
      mode: 'interpret',
    });
    expect(darwinInterpret.command).toBe('/usr/bin/sandbox-exec');
    expect(darwinInterpret.args).toContain('--interpret');
    expect(
      launchCommand('darwin', '/path/runner', {
        cacheDir: '/tmp/aot',
        darwinNestedSeatbelt: true,
        mode: 'run',
      }),
    ).toEqual({ args: ['--cache', '/tmp/aot'], command: '/path/runner' });
    expect(buildLinuxOuterSeccompFilter('x64')?.length).toBeGreaterThan(32);
    expect(buildLinuxOuterSeccompFilter('arm64')?.length).toBeGreaterThan(32);
    expect(buildLinuxOuterSeccompFilter('unknown')).toBeUndefined();
    expect(() => launchCommand('unknown', 'runner')).toThrow();
  });
});
