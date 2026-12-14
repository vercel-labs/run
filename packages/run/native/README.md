# One-shot runner contract

The parent owns admission, source transformation, host manifests, replay,
authorization, and signed continuations. The child owns a single QuickJS
reactor and never receives callbacks, continuation tokens or signing keys.
Source transformation still runs in the host. Keep credentials out of module
source and arguments. Host callbacks remain trusted and must authorize the
operation independently of any child-supplied identifiers.

## Transport and lifecycle

Each pipe carries a four-byte unsigned big-endian length followed by one UTF-8
JSON object. The maximum body size is 64 MiB. Stderr is not a protocol channel.
The parent adds the guest setup, error serializer, and wrapped source to one
`run` frame. The child can emit `started`, console lines, bridge messages, one
`result`, and finally `ready`. A setup failure can skip `started`. `ready`
means the invocation finished, not that the child can accept another job.

- The parent accepts only the current invocation ID, contiguous aggregate
  request indexes, and separate contiguous sync and async sequences. One pipe
  imposes a total order. There is no shared memory between processes.
- The reactor goroutine is the only owner of guest handles. An independent
  reader monitors parent EOF and cancellation. While QuickJS is blocked in a
  synchronous callback, async replies queue in order; the matching sync reply
  has a separate slot. The async queue has a 64 MiB aggregate wire limit.
- An interruption is eligible for encoding only after all admitted effects
  settle and the reported idle counts match, or a terminal result arrives.
  A guest budget error takes precedence over an interruption being encoded.
- Terminal settlement is single-shot. The parent removes listeners, closes
  stdin and requests termination, then waits for process closure before
  releasing capacity. If OS termination and EOF both fail, closure can stall;
  an external supervisor must enforce process-tree budgets and cleanup.

`src/runtime/lifecycle-model.test.ts` enumerates all terminal paths of a small
abstract lifecycle with and without pending cancellation and compares them
against the manager. It does not model arbitrary host callbacks, the kernel,
or Wasm execution. Native tests exercise the actual reactor and pipe framing.

## Validation

From `packages/run`, install the locked dependencies and run `pnpm build`,
`pnpm verify:native`, `pnpm test:ci` and `node scripts/verify-package.mjs`.
The build copies the pinned reactor to this directory before Go compilation.
Run `go test -race ./...` and `go vet ./...` here on a supported race-detector
host. Use `node scripts/benchmark.mjs` from the package directory to compare
against the previous worker budgets. Every invocation still runs in a one-shot
process that exits after one job; a warm parent may hand the job to a pristine
pre-warmed standby process backed by a read-only AOT compilation cache.
