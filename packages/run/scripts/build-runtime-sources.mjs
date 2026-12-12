import { Buffer } from 'node:buffer';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

export const buildGuestSerdeSource = async () => {
  const entryPoint = fileURLToPath(
    new URL('guest-serde-entry.mjs', import.meta.url),
  );
  const result = await build({
    bundle: true,
    entryPoints: [entryPoint],
    format: 'iife',
    globalName: '__runSerdeBundle',
    legalComments: 'none',
    metafile: true,
    minify: true,
    platform: 'browser',
    sourcemap: false,
    target: 'es2022',
    write: false,
  });
  if (result.outputFiles.length !== 1) {
    throw new Error(
      `Expected one guest serde output, received ${result.outputFiles.length}.`,
    );
  }
  return {
    source: result.outputFiles[0].text.trim(),
    watchFiles: Object.keys(result.metafile.inputs).map(path => resolve(path)),
  };
};

export const buildGuestSnapshotSetupSource = async () => {
  const { source: serdeSource } = await buildGuestSerdeSource();
  const entryPoint = fileURLToPath(
    new URL('../src/runtime/guest-sources.ts', import.meta.url),
  );
  const result = await build({
    bundle: true,
    entryPoints: [entryPoint],
    format: 'esm',
    platform: 'node',
    plugins: [
      {
        name: 'virtual-guest-serde',
        setup(pluginBuild) {
          // eslint-disable-next-line require-unicode-regexp -- esbuild plugin filters use Go RE2 syntax without /u.
          pluginBuild.onResolve(
            { filter: /^\.\/guest-serde-source\.js$/ },
            () => ({
              namespace: 'virtual-guest-serde',
              path: 'guest-serde-source.js',
            }),
          );
          pluginBuild.onLoad(
            // eslint-disable-next-line require-unicode-regexp -- esbuild plugin filters use Go RE2 syntax without /u.
            { filter: /.*/, namespace: 'virtual-guest-serde' },
            () => ({
              contents: `export const GUEST_SERDE_SOURCE = ${JSON.stringify(serdeSource)};`,
              loader: 'js',
            }),
          );
        },
      },
    ],
    sourcemap: false,
    target: 'node20',
    write: false,
  });
  if (result.outputFiles.length !== 1) {
    throw new Error(
      `Expected one guest sources bundle, received ${result.outputFiles.length}.`,
    );
  }
  const encoded = Buffer.from(result.outputFiles[0].text, 'utf8').toString(
    'base64',
  );
  const mod = await import(`data:text/javascript;base64,${encoded}`);
  return mod.buildGuestSnapshotSetupSource();
};
