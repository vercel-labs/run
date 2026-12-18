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
arm64. On Linux, workers run inside `/usr/bin/bwrap` (Bubblewrap with
`--disable-userns`, unprivileged user/network/PID namespaces) with stacked
outer + inner `seccomp(TSYNC)` filters and W^X enforcement when available; on
environments without `/usr/bin/bwrap` or user namespaces (such as AWS Lambda
and restricted containers), workers automatically use the built-in `--jail`
mode (`PR_SET_PDEATHSIG`, `PR_SET_DUMPABLE=0`, `setsid`, `chdir("/")`,
rlimits, opportunistic Landlock LSM on kernel >= 5.13, and stacked outer +
inner `seccomp(TSYNC)` with W^X enforcement) unless `RUN_REQUIRE_BWRAP=1` is
set. If jail setup fails, execution fails closed. macOS confines workers via
`/usr/bin/sandbox-exec` (Seatbelt) and in-process rlimits (`PT_DENY_ATTACH`),
automatically inheriting an outer Seatbelt sandbox when nested unless
`RUN_REQUIRE_SANDBOX=1` is set. Windows confines workers via a 0-capability
AppContainer, Job Object, Process Mitigation Policies, and post-AOT ACG W^X
enforcement. Call `await warmup()` during serverless init (e.g., AWS Lambda
Init) to precompile the AOT cache ahead of the first request. Set
`RUN_STANDBY_WORKERS=0` to disable pre-warmed one-shot standby processes
(default `4` on servers, `1` on Lambda > 512 MB, `0` on Lambda <= 512 MB, max
`8`). Do not treat process-level containment as equivalent to VM-level
isolation for hostile multi-tenancy.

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
machine, since the Linux runner requires `/usr/bin/bwrap` and user namespaces.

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
