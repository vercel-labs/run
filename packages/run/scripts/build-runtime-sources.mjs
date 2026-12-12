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
