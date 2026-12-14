import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';
import { buildGuestSerdeSource } from './scripts/build-runtime-sources.mjs';

const guestSerdeSourcePath = fileURLToPath(
  new URL('src/runtime/guest-serde-source.ts', import.meta.url),
).replaceAll('\\', '/');

const runtimeSources = {
  async load(id) {
    if (id !== guestSerdeSourcePath) {
      return;
    }

    const { source, watchFiles } = await buildGuestSerdeSource();

    // These dependencies are embedded strings, so Vite cannot discover them
    // through imports. Register every input to invalidate and rerun on edits.
    for (const file of watchFiles) {
      this.addWatchFile(file);
    }

    return `export const GUEST_SERDE_SOURCE = ${JSON.stringify(source)};`;
  },
  name: 'run-runtime-sources',
};

export default defineConfig(({ mode }) => {
  const testPackage = mode === 'package';
  if (!testPackage) {
    execFileSync(
      'node',
      [
        fileURLToPath(new URL('scripts/build-native.mjs', import.meta.url)),
        '--host',
      ],
      { stdio: 'inherit' },
    );
  }
  return {
    plugins: testPackage ? [] : [runtimeSources],
    resolve: {
      alias: testPackage
        ? [
            {
              // Runtime modules and tests one directory above must use the
              // same generated serde when exercising the package.
              find: /^\.\/(?:runtime\/)?guest-serde-source\.js$/u,
              replacement: fileURLToPath(
                new URL('dist/runtime/guest-serde-source.js', import.meta.url),
              ),
            },
          ]
        : [],
    },
    test: {
      env: {
        RUN_CONTINUATION_SECRET: 'run-test-continuation-secret-32-bytes',
      },
      environment: 'node',
      exclude: testPackage
        ? configDefaults.exclude
        : [...configDefaults.exclude, 'src/runtime/bundled-runtime.test.ts'],
      // Hardening tests can starve Bun's worker scheduler when run concurrently.
      fileParallelism: globalThis.Bun === undefined,
      hookTimeout: 15_000,
      include: ['src/**/*.test.ts'],
      testTimeout: 15_000,
    },
  };
});
