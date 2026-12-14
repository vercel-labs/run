import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import {
  accessSync,
  constants,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateSnapshot } from './build-native.mjs';
import { buildGuestSerdeSource } from './build-runtime-sources.mjs';
import { goToolchain } from './go-toolchain.mjs';
import { nativeSourceDigest, root, targets } from './native-targets.mjs';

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
const tempDir = mkdtempSync(join(tmpdir(), 'run-verify-snapshot-'));
let expectedSnapshot;
try {
  const snapshotPath = join(tempDir, 'quickjs-snapshot.wasm');
  await generateSnapshot(go, snapshotPath);
  expectedSnapshot = readFileSync(snapshotPath);
} finally {
  rmSync(tempDir, { force: true, recursive: true });
}
const expectedDigest = Buffer.from(
  `run-native-source-digest:${nativeSourceDigest()}`,
);
for (const { goos, goarch, output } of targets) {
  accessSync(output, constants.X_OK);
  const binary = readFileSync(output);
  if (!binary.includes(expectedSnapshot)) {
    throw new Error(`Missing or stale QuickJS snapshot WASM in ${output}.`);
  }
  if (!binary.includes(expectedDigest)) {
    throw new Error(`Stale Go source digest in ${output}. Run a clean build.`);
  }
  const metadata = execFileSync(go, ['version', '-m', output], {
    encoding: 'utf8',
  });
  const metadataLines = metadata.split(/\r?\n/u).map(line => line.trimStart());
  const depLines = metadataLines.filter(line => line.startsWith('dep\t'));
  const expectedDepPrefix = 'dep\tgithub.com/tetratelabs/wazero\tv1.10.1\t';
  if (
    depLines.length !== 1 ||
    !depLines[0]?.startsWith(expectedDepPrefix) ||
    metadataLines.some(line => line.startsWith('=>\t'))
  ) {
    throw new Error(
      `Unexpected Go dependencies in ${output}:\n${depLines.join('\n') || '(none)'}`,
    );
  }
  for (const flag of [`GOOS=${goos}`, `GOARCH=${goarch}`, 'CGO_ENABLED=0']) {
    if (!metadataLines.includes(`build\t${flag}`)) {
      throw new Error(`Expected ${flag} in ${output}.`);
    }
  }
}
