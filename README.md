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

- Every invocation gets a fresh QuickJS context in a worker thread, with no
  ambient Node.js, filesystem, module, or network access.
- A host function can interrupt a run for approval or authentication. The run
  resumes without repeating host calls that already completed.
- Time, memory, result size, and concurrency are capped, per run or per runner.

`run` is for sandboxed JavaScript computation inside an application. Workloads
that need an operating system, package installation, or process-level isolation
should use Vercel Sandbox.

## Documentation

Start with the [introduction](content/docs/introduction/index.mdx), then the
[foundations](content/docs/foundations/overview.mdx) and the
[API reference](content/docs/reference/index.mdx).

## Development

`pnpm test:watch` runs tests directly against TypeScript source, including the
embedded worker and guest serialization code. Source edits rerun affected tests
without a package build or a `dist` directory. Use `pnpm --filter run test:node`
for a single source test run.

`pnpm test` runs the source suite, then builds and runs the full suite against
the shipped worker bundle, including hardening and package distribution tests.
`pnpm --filter run test:package` (also `test:hardening`) runs this build-backed
suite directly. Bare `vitest` commands use the source setup; `--mode package`
selects the built worker and requires a package build first.

`pnpm check` runs formatting, static analysis, and the fail-closed banned-pattern
security scan. A local `@banned-pattern-ignore` is accepted only when it states
a concrete safety reason and suppresses an actual finding; stale suppressions
fail the scan.

CI tasks are defined in `turbo.json`. Vercel CI runs the tasks tagged `ci`:
lint and formatting, package type-checking, and source and packaged-runtime tests
on Node.js 20.19, 22, 24 and Bun. The private packages in `tools/test-*` pin their
runtimes through `devEngines.runtime`; `pnpm install` downloads them and records
their checksums in the lockfile. Change a runtime version there and run
`pnpm install` to update it. Each runtime's tests depend on the shared package
build and have separate cache entries. Release and website installs exclude the
matrix packages so they do not download the test runtimes. GitHub Actions
handles releases.

Run the matrix locally with `pnpm test:matrix`, which runs one runtime at a time
to bound CPU and memory use. Vercel CI runs each task on its own machine, so the
runtime tasks can run in parallel there.
Fork pull requests require approval of the Vercel CI run separately from any
deployment approval.

## License

[Apache 2.0](LICENSE)
