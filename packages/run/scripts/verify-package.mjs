import { execFile } from 'node:child_process';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { targets } from './native-targets.mjs';

const execFileAsync = promisify(execFile);
const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const directory = await mkdtemp(join(tmpdir(), 'run-package-verification-'));
const commandEnvironment = {
  ...process.env,
  npm_config_cache: join(directory, 'npm-cache'),
};

const runVerification = (entry, cwd) =>
  execFileAsync(process.execPath, [entry], {
    cwd,
    env: {
      ...commandEnvironment,
      NODE_NO_WARNINGS: '1',
      RUN_CONTINUATION_SECRET: 'run-package-verification-secret-key',
    },
    timeout: 30_000,
  });

try {
  const { stdout } = await execFileAsync(
    'npm',
    [
      'pack',
      packageRoot,
      '--json',
      '--silent',
      '--ignore-scripts',
      '--pack-destination',
      directory,
    ],
    { env: commandEnvironment, maxBuffer: 10 * 1024 * 1024 },
  );
  const jsonStart = stdout.indexOf('[\n');
  if (jsonStart === -1) {
    throw new Error(`npm pack did not return a JSON manifest:\n${stdout}`);
  }
  const [packed] = JSON.parse(stdout.slice(jsonStart));
  if (packed.size > 20_000_000 || packed.unpackedSize > 45_000_000) {
    throw new Error(
      `Package size budget exceeded: ${packed.size} packed, ${packed.unpackedSize} unpacked.`,
    );
  }
  const paths = packed.files.map(file => file.path);
  const expectedPaths = JSON.parse(
    await readFile(join(packageRoot, 'scripts/package-files.json'), 'utf8'),
  );
  if (JSON.stringify([...paths].toSorted()) !== JSON.stringify(expectedPaths)) {
    throw new Error(
      `Tarball file manifest differs from the reviewed allowlist:\n${JSON.stringify([...paths].toSorted(), null, 2)}`,
    );
  }
  for (const required of [
    'LICENSE',
    'README.md',
    'THIRD_PARTY_NOTICES.md',
    'dist/index.d.ts',
    'dist/index.js',
    'dist/runtime/guest-serde-source.js',
    'package.json',
  ]) {
    if (!paths.includes(required)) {
      throw new Error(`Tarball misses ${required}.`);
    }
  }
  for (const path of paths) {
    if (
      path.includes('.test.') ||
      path.includes('.plans/') ||
      path.startsWith('scripts/') ||
      path.includes('node_modules') ||
      path.endsWith('.tsbuildinfo')
    ) {
      throw new Error(`Unexpected tarball entry: ${path}.`);
    }
  }

  for (const entry of packed.files) {
    if (entry.path.startsWith('dist/bin/') && entry.mode !== 0o755) {
      throw new Error(`Missing executable permissions on ${entry.path}.`);
    }
  }

  const tarball = join(directory, packed.filename);
  const npmProject = join(directory, 'npm-project');
  await mkdir(npmProject, { recursive: true });
  await execFileAsync(
    'npm',
    [
      'install',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--no-package-lock',
      '--prefix',
      npmProject,
      tarball,
    ],
    { env: commandEnvironment, maxBuffer: 10 * 1024 * 1024 },
  );
  const verificationSource = `
    import { getHostFunctionContext, run, runWasm } from 'run';
    const completed = await run({ source: 'return 42;' });
    if (completed.status !== 'completed' || completed.value !== 42) throw new Error('completion failed');
    const addWasm = new Uint8Array([
      0, 97, 115, 109, 1, 0, 0, 0,
      1, 7, 1, 96, 2, 127, 127, 1, 127,
      3, 2, 1, 0,
      7, 7, 1, 3, 97, 100, 100, 0, 0,
      10, 9, 1, 7, 0, 32, 0, 32, 1, 106, 11,
    ]);
    const wasmRes = await runWasm({ wasm: addWasm, exportName: 'add', functionArgs: [20, 22] });
    if (wasmRes.exitCode !== 0 || wasmRes.values[0] !== 42) throw new Error('runWasm failed');
    const hostCall = await run({
      source: 'return await tools.echo({ ok: true });',
      hostFunctions: { tools: { echo: input => input } },
    });
    if (hostCall.status !== 'completed' || hostCall.value.ok !== true) throw new Error('host function failed');
    const source = 'return await tools.pause();';
    const hostFunctions = { tools: { pause: () => {
      const context = getHostFunctionContext();
      if (!context.resume) context.interrupt({ kind: 'pause' });
      return context.resume.resolution;
    } } };
    const interrupted = await run({ source, hostFunctions });
    if (interrupted.status !== 'interrupted') throw new Error('interruption failed');
    const resumed = await run({
      source,
      hostFunctions,
      continuation: interrupted.continuation,
      resolutions: [{ interruptionId: interrupted.interruptions[0].id, value: 'ok' }],
    });
    if (resumed.status !== 'completed' || resumed.value !== 'ok') throw new Error('resume failed');
  `;
  const npmEntry = join(npmProject, 'verify.mjs');
  await writeFile(npmEntry, verificationSource);
  await runVerification(npmEntry, npmProject);

  const bundlePath = join(npmProject, 'verify-bundled.mjs');
  await build({
    bundle: true,
    entryPoints: [npmEntry],
    format: 'esm',
    outfile: bundlePath,
    platform: 'node',
    sourcemap: false,
    target: 'node22',
  });
  await runVerification(bundlePath, npmProject);

  // A deployment can ship just the bundled entry and its platform binary,
  // without an npm installation or a separate Wasm file.
  const standalone = join(directory, 'standalone');
  const standaloneEntry = join(standalone, 'app/verify.mjs');
  const target = targets.find(
    ({ platform, arch }) =>
      platform === process.platform && arch === process.arch,
  );
  if (!target) {
    throw new Error(`No native build for ${process.platform}-${process.arch}.`);
  }
  await mkdir(join(standalone, 'app'), { recursive: true });
  await mkdir(join(standalone, 'bin'));
  await copyFile(bundlePath, standaloneEntry);
  await copyFile(
    join(npmProject, 'node_modules/run/dist/bin', basename(target.output)),
    join(standalone, 'bin', basename(target.output)),
  );
  await runVerification(standaloneEntry, standalone);

  const pnpmProject = join(directory, 'pnpm-project');
  await mkdir(pnpmProject, { recursive: true });
  await writeFile(
    join(pnpmProject, 'package.json'),
    JSON.stringify({ private: true, type: 'module' }),
  );
  await execFileAsync('pnpm', ['add', '--offline', tarball], {
    cwd: pnpmProject,
    env: commandEnvironment,
    maxBuffer: 10 * 1024 * 1024,
  });
  const pnpmEntry = join(pnpmProject, 'verify.mjs');
  await writeFile(pnpmEntry, verificationSource);
  await runVerification(pnpmEntry, pnpmProject);

  for (const project of [npmProject, pnpmProject]) {
    const manifest = JSON.parse(
      await readFile(join(project, 'node_modules/run/package.json'), 'utf8'),
    );
    const publishedDependencyGraph = JSON.stringify({
      dependencies: manifest.dependencies,
      optionalDependencies: manifest.optionalDependencies,
      peerDependencies: manifest.peerDependencies,
    });
    if (
      manifest.name !== 'run' ||
      publishedDependencyGraph.includes('workspace:')
    ) {
      throw new Error('Installed manifest is invalid.');
    }
    await assertPortableSourceMaps(join(project, 'node_modules/run'));
  }

  process.stdout.write(
    `${JSON.stringify(
      {
        bundled: 'passed',
        entries: packed.entryCount,
        name: packed.name,
        npm: 'passed',
        packageBytes: packed.size,
        pnpm: 'passed',
        standalone: 'passed',
        unpackedBytes: packed.unpackedSize,
        version: packed.version,
      },
      null,
      2,
    )}\n`,
  );
} finally {
  // Windows can keep the installed executable locked briefly after the host exits.
  await rm(directory, { force: true, maxRetries: 8, recursive: true });
}

async function assertPortableSourceMaps(root) {
  for (const path of await walk(root)) {
    if (!path.endsWith('.map')) {
      continue;
    }
    const map = JSON.parse(await readFile(path, 'utf8'));
    for (const source of map.sources ?? []) {
      if (source.startsWith('/') || source.startsWith('file:')) {
        throw new Error(`Absolute source path in ${path}: ${source}.`);
      }
    }
  }
}

async function walk(root) {
  const result = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      result.push(...(await walk(path)));
    } else {
      result.push(path);
    }
  }
  return result;
}
