# run

<p>
  <a href="https://vercel.com/labs#active-experiments"><img alt="Vercel Labs Experiment" src="https://img.shields.io/badge/LABS-EXPERIMENT-0a0a0a.svg?style=for-the-badge&amp;logo=Vercel&amp;labelColor=000000" height="28"></a>
  <a href="https://www.npmjs.com/package/run"><img alt="npm version: run" src="https://img.shields.io/npm/v/run.svg?style=for-the-badge&amp;labelColor=000000" height="28"></a>
  <a href="https://github.com/vercel-labs/run/blob/main/LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/npm/l/run.svg?style=for-the-badge&amp;labelColor=000000" height="28"></a>
  <a href="https://www.npmjs.com/package/run"><img alt="npm downloads per month: run" src="https://img.shields.io/npm/dm/run.svg?style=for-the-badge&amp;labelColor=000000&amp;label=npm%20downloads" height="28"></a>
</p>

`run` executes untrusted JavaScript and type-stripped TypeScript in a hardened
QuickJS sandbox. Guest code can access only the host functions you provide.

## Quick start

```sh
pnpm add run
```

Supports Node.js 22.13 or newer and Bun.

```ts
import { run } from 'run';

const result = await run({
  source: `
    const orders = await store.listOrders('customer_123');
    return orders.reduce((total, order) => total + order.amount, 0);
  `,
  hostFunctions: {
    store: {
      listOrders: (customerId: string) =>
        database.orders.findMany({ customerId }),
    },
  },
});

if (result.status === 'completed') {
  console.log(result.value);
}
```

The generated program can call `store.listOrders()`, while the database client
and its credentials stay in your application.

## Features

- Every invocation gets a fresh QuickJS context in a separate process, with no
  ambient Node.js, filesystem, module, or network access.
- A host function can interrupt a run for approval or authentication. The run
  resumes without repeating host calls that already completed.
- Time, memory, result size, and concurrency are capped, per run or per runner.

`run` is for sandboxed JavaScript computation inside an application. Workloads
that need an operating system, package installation, or VM-level isolation
should use Vercel Sandbox.

## Runtime requirements

The package ships native executables for Linux, Windows and macOS on x64 and
arm64. Linux uses two layers of seccomp filtering and enforces W^X before
guest execution. Choose the Linux isolation policy at process startup.

- By default, `run` uses Bubblewrap at `/usr/bin/bwrap` with user, mount, PID
  and network namespaces. On AWS Lambda or when Bubblewrap is absent, it
  selects the built-in `--jail` launcher. A recognized namespace permission
  or support error during startup also switches the process to this launcher.
  Outside Lambda, the first built-in launch emits a `RUN_BWRAP_FALLBACK` warning.
- Set `RUN_REQUIRE_BWRAP=1` to require Bubblewrap for every Linux worker.
  Execution fails if Bubblewrap cannot start.

The built-in jail shares the host namespaces and user identity. It requires
access to `/proc/self/fd` at startup to close inherited descriptors. It applies
resource limits and uses Landlock for filesystem restrictions when available.
Both launchers require successful seccomp setup for guest execution. Use
VM-level isolation for hostile multi-tenancy.

macOS uses Seatbelt and process limits. Nested workers may inherit an outer
Seatbelt sandbox unless `RUN_REQUIRE_SANDBOX=1` is set. Windows uses a
zero-capability AppContainer, a Job Object, process mitigation policies and
post-AOT ACG enforcement.

Optionally call `await warmup({ timeoutMs: 5000 })` during initialization.
It reports whether the AOT cache is ready or compilation was skipped for
lack of capacity. The default timeout is five seconds. Handle rejections at
module scope if the application should still start after a warmup failure.

Standby startup is best effort. Set `RUN_STANDBY_WORKERS=0` to disable
one-shot standbys. The default limit is 4 on servers, 1 on Lambda above
512 MB and 0 on Lambda at or below 512 MB, with a maximum of 8.

Keep the installed package alongside bundled server code, or copy the matching
`dist/bin/run-<platform>-<arch>` executable (`.exe` on Windows) into `../bin`
relative to the ESM bundle. Preserve executable permissions. The host must allow
child processes. No Go toolchain is needed at runtime.

## Documentation

Start with the [introduction](content/docs/introduction/index.mdx), then the
[foundations](content/docs/foundations/overview.mdx) and the
[API reference](content/docs/reference/index.mdx).

## Development

Install Go 1.24 or later before building or testing. `pnpm --filter run test:node`
builds the host executable from `packages/run/native` and embeds the pinned
QuickJS Wasm. Restart `pnpm test:watch` after changing Go code. The release
build cross-compiles all six executables with CGO disabled.

`pnpm test` runs the source suite, then builds and runs the full suite against
the packaged native runner, including hardening and package distribution tests.
`pnpm --filter run test:package` (also `test:hardening`) runs this build-backed
suite directly. Bare `vitest` commands use the source setup; `--mode package`
selects the built runner and requires a package build first.

`pnpm check` runs formatting, static analysis, and the fail-closed banned-pattern
security scan. A local `@banned-pattern-ignore` is accepted only when it states
a concrete safety reason and suppresses an actual finding; stale suppressions
fail the scan.

Vercel CI runs the tasks tagged `ci` in `turbo.json`: lint and formatting,
package type-checking, and native artifact verification after the shared build.
The Native runtime workflow in GitHub Actions runs the source and package suites
on macOS and Windows, and the full Node.js 20.19, 22, 24 and Bun matrix on
Ubuntu. The Ubuntu job installs Bubblewrap and runs the tests on the same
machine to exercise the namespace-based launcher.

Run the matrix locally with `pnpm test:matrix`. It shares one package build
and runs one runtime at a time to bound CPU and memory use. The private
packages in `tools/test-*` pin their runtimes through `devEngines.runtime`;
`pnpm install` downloads them and records their checksums in the lockfile.
Change a runtime version there and run `pnpm install` to update it. Release
and website installs exclude the matrix packages.

Fork pull requests require approval of the Vercel CI run separately from any
deployment approval.

## License

[Apache 2.0](LICENSE)
