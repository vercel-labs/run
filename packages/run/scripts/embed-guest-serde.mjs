import { rm, writeFile } from 'node:fs/promises';
import { buildGuestSerdeSource } from './build-runtime-sources.mjs';

const { source } = await buildGuestSerdeSource();
const output = new URL(
  '../dist/runtime/guest-serde-source.js',
  import.meta.url,
);
await writeFile(
  output,
  `export const GUEST_SERDE_SOURCE = ${JSON.stringify(source)};\n`,
);
await rm(new URL(`${output.href}.map`), { force: true });
