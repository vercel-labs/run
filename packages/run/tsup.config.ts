import { defineConfig } from 'tsup';

export default defineConfig([
  {
    bundle: false,
    dts: false,
    // The TS guest clock remains a reference model for tests, not runtime code.
    entry: [
      'src/**/*.ts',
      '!src/**/*.test.ts',
      '!src/runtime/guest-clock.ts',
      '!src/utils/serde.ts',
    ],
    format: ['esm'],
    platform: 'node',
    sourcemap: true,
    target: 'es2023',
  },
  {
    bundle: true,
    dts: false,
    entry: { 'utils/serde': 'src/utils/serde.ts' },
    format: ['esm'],
    noExternal: ['devalue'],
    platform: 'node',
    sourcemap: true,
    target: 'es2023',
  },
  {
    dts: {
      only: true,
    },
    entry: {
      index: 'src/index.ts',
    },
    format: ['esm'],
    platform: 'node',
    target: 'es2023',
  },
]);
