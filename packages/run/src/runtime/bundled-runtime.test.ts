import { execFile } from 'node:child_process';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);

describe('bundled runtime', () => {
  it('runs from a copied dist directory without node_modules', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'run-package-'));
    try {
      await cp(
        new URL('../../dist', import.meta.url),
        join(directory, 'dist'),
        {
          recursive: true,
        },
      );
      await writeFile(
        join(directory, 'package.json'),
        JSON.stringify({ type: 'module' }),
      );
      const script = join(directory, 'run.mjs');
      await writeFile(
        script,
        `
        import { run } from './dist/index.js';
        const result = await run({ source: 'return 42;' });
        process.stdout.write(JSON.stringify(result));
      `,
      );

      const { stdout } = await execFileAsync(process.execPath, [script]);
      expect(stdout).toBe('{"status":"completed","value":42}');
    } finally {
      // Windows can keep the copied executable locked briefly after the host exits.
      await rm(directory, { force: true, maxRetries: 8, recursive: true });
    }
  });

  it('does not export internal runtime asset subpaths', async () => {
    await expect(
      execFileAsync(process.execPath, [
        '--input-type=module',
        '-e',
        `
        import.meta.resolve('run');
        for (const specifier of ['run/worker', 'run/quickjs-wasm', 'run/runtime/worker-source', 'run/dist/bin/run-linux-x64']) {
          let resolved = false;
          try {
            import.meta.resolve(specifier);
            resolved = true;
          } catch {}
          if (resolved) throw new Error('Expected resolution to fail: ' + specifier);
        }
        `,
      ]),
    ).resolves.toBeDefined();
  });

  it('runs the native executable without a separate WASM file', async () => {
    await expect(
      execFileAsync(process.execPath, [
        '-e',
        `import('run').then(async ({ run }) => {
          const result = await run({ source: 'return { ok: true };' });
          if (JSON.stringify(result) !== '{"status":"completed","value":{"ok":true}}') process.exit(1);
        })`,
      ]),
    ).resolves.toBeDefined();
  });

  it('runs with Node.js watch dependency reporting enabled', async () => {
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
          import assert from 'node:assert/strict';
          import { createRunner } from 'run';

          const runner = createRunner();
          for (let attempt = 0; attempt < 2; attempt += 1) {
            const result = await runner.run({
              source: 'return 1;',
              sourceType: 'function-body',
            });
            assert.deepEqual(result, { status: 'completed', value: 1 });
            assert.equal(process.env.WATCH_REPORT_DEPENDENCIES, '1');
          }
          process.stdout.write('ok');
        `,
      ],
      {
        env: { ...process.env, WATCH_REPORT_DEPENDENCIES: '1' },
        timeout: 10_000,
      },
    );
    expect(stdout).toBe('ok');
  });
});
