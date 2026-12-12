import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import {
  buildLinuxOuterSeccompFilter,
  encodeFrame,
  FrameReader,
  launchCommand,
} from './process-worker.js';
import { assertWorkerToMainMessage } from './protocol-validation.js';

const request = {
  invocationId: 'run-1',
  kind: 1,
  name: 'tools.echo',
  payload: '["é🌑"]',
  requestIndex: 2,
  sequence: 1,
  type: 'sync-request',
};

describe('standalone process transport', () => {
  it('handles every split of two coalesced messages including multibyte text', () => {
    const response = {
      dateNowMs: Number.MAX_SAFE_INTEGER,
      invocationId: 'run-1',
      payload: '[42]',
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
