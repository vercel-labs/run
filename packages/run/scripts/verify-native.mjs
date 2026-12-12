import { execFileSync } from 'node:child_process';
import { accessSync, constants, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildGuestSerdeSource } from './build-runtime-sources.mjs';
import { goToolchain } from './go-toolchain.mjs';
import { root, targets, wasm } from './native-targets.mjs';

if (
  readdirSync(join(root, 'dist/runtime')).some(file =>
    /^worker(?:-source)?\./u.test(file),
  )
) {
  throw new Error('Obsolete worker files in dist/runtime. Run a clean build.');
}
const { source } = await buildGuestSerdeSource();
if (
  readFileSync(join(root, 'dist/runtime/guest-serde-source.js'), 'utf8') !==
  `export const GUEST_SERDE_SOURCE = ${JSON.stringify(source)};\n`
) {
  throw new Error('Missing or stale guest serde bundle.');
}
const go = goToolchain();
for (const { goos, goarch, output } of targets) {
  accessSync(output, constants.X_OK);
  if (!readFileSync(output).includes(wasm)) {
    throw new Error(`Missing embedded QuickJS WASM in ${output}.`);
  }
  const metadata = execFileSync(go, ['version', '-m', output], {
    encoding: 'utf8',
  });
  if (!metadata.includes('dep\tgithub.com/tetratelabs/wazero\tv1.10.1\t')) {
    throw new Error(`Unexpected wazero dependency in ${output}.`);
  }
  for (const flag of [`GOOS=${goos}`, `GOARCH=${goarch}`, 'CGO_ENABLED=0']) {
    if (!metadata.includes(`build\t${flag}\n`)) {
      throw new Error(`Expected ${flag} in ${output}.`);
    }
  }
}
