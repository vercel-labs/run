# run

`run` is an alternative to `eval` for coding agents, with support for
TypeScript. Use it for code-mode, code interpreters, and other patterns that
execute untrusted JS or TS.

`run` executes JavaScript in a hardened QuickJS sandbox. Guest code starts with
no access to Node.js, the filesystem, environment variables, modules, or the
network; it can call only the host functions you explicitly provide.

Host functions can be any normal JavaScript or TypeScript functions. They can
also interrupt execution for approval or authentication and resume later without
repeating already invoked host functions.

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

## Install

```sh
pnpm add run
```

`run` supports Node.js 20.19 or newer and Bun.

## Run JavaScript

```ts
import { run } from 'run';

const result = await run({
  source: `
    const total = await tools.sum(1, 2, 3, 4);
    return { total };
  `,
  hostFunctions: {
    tools: {
      sum: (...values: number[]) =>
        values.reduce((total, value) => total + value, 0),
    },
  },
});

if (result.status === 'completed') {
  console.log(result.value); // { total: 10 }
}
```

Each run uses a fresh QuickJS context inside a one-shot native process. Top-level `await`
and `return` are supported in `source`.

## Host functions

A host function group becomes a global with the same name inside the sandbox.
Guest arguments map one-for-one to the host function:

```text
guest                                 host
tools.sum(1, 2, 3, 4)        ─────▶   sum(1, 2, 3, 4)
users.find({ id: 'user-1' }) ─────▶   find({ id: 'user-1' })
clock.now()                  ─────▶   now()
```

Host functions may be synchronous or asynchronous:

```ts
const hostFunctions = {
  users: {
    find: async (input: { id: string }) => database.users.find(input.id),
  },
  tools: {
    add: (left: number, right: number) => left + right,
    join: (separator: string, ...values: string[]) => values.join(separator),
  },
};
```

Arguments cross the QuickJS boundary as one serialized array. Their count and
positions are preserved, including explicit `undefined` arguments.

### Values across the sandbox boundary

`run` uses the versioned `run-js-v1` format in both directions. It supports:

- primitives, including `undefined`, `BigInt`, `NaN`, infinities, and `-0`;
- plain objects, arrays, sparse arrays, cycles, and repeated references;
- `Date`, `RegExp`, `Map`, and `Set`;
- `ArrayBuffer`, `DataView`, and typed arrays; and
- `Error` values, including `name`, `message`, `cause`, and
  `AggregateError.errors`.

References are preserved within one transferred value graph. Separate host
function calls are separate transfers and do not share object identity. Plain
objects are reconstructed as plain objects rather than retaining custom
prototypes. Error stacks are regenerated in the receiving realm and are not
transferred.

Functions, symbols, promises, weak collections, and arbitrary class instances
cannot cross the boundary. Returning one fails with a serialization error that
includes its path when available. Keep capabilities in host functions and send
data through their arguments and results.

### Synchronous host functions

Use `syncHostFunctions` when guest APIs must return before the next guest
statement runs, such as filesystem compatibility methods. The host handler may
still be asynchronous; `run` blocks only the invocation's worker while it
settles and returns the serialized value directly to guest code.

```ts
const runner = createRunner({
  syncHostFunctions: {
    fs: {
      readFile: async (path: string) => storage.read(path),
      writeFile: async (path: string, value: string) =>
        storage.write(path, value),
    },
  },
});

await runner.run({
  source: `
    fs.writeFile('/state', 'ready');
    return fs.readFile('/state');
  `,
});
```

Synchronous host functions must settle to a serializable value and cannot
interrupt a run. Their calls share `maxBridgeRequests` with ordinary host
functions. Forward `getHostFunctionContext().abortSignal` to cancellable work;
the signal is aborted on timeout or caller cancellation. The synchronous bridge
is allocated only for runs that configure synchronous bindings or a module
loader, is included in invocation memory admission, and is capped at 64 MiB.

### Native ES modules

Passing `moduleLoader` enables native module resolution. For compatibility,
its presence evaluates `source` as an ES module unless `sourceType` is set
explicitly. Module source supports static, cyclic, and dynamic imports:

```ts
await runner.run({
  source: `import { value } from './value.js'; console.log(value);`,
  moduleLoader: {
    identity: 'workspace-v1',
    normalize(specifier, importer) {
      return resolveModuleSpecifier(specifier, importer);
    },
    load(specifier) {
      return readModuleSource(specifier);
    },
  },
});
```

Set `sourceType: 'function-body'` to retain top-level `await`, `return`, and a
serialized run value while enabling native dynamic imports:

```ts
const result = await runner.run({
  source: `
    const { value } = await import('./value.js');
    return value;
  `,
  sourceType: 'function-body',
  moduleLoader,
});
```

Set `sourceType: 'module'` to evaluate an entry module even when it has no
imports and no module loader. Entry modules execute for their side effects and
a completed module run has `value: undefined`; the module namespace is not
serialized as the run result.

`normalize` and `load` may be synchronous or asynchronous. Their results are
bounded by the host-function bridge limits, and `SharedArrayBuffer` and
`Atomics` remain unavailable to guest JavaScript. Module-backed runs can create
and resume continuations when the loader has a non-empty stable `identity`.
Loader failures are redacted before entering the sandbox.

This allows modules to export functions and cyclic namespaces without turning
those exports into result-serialization failures.

Native Node type stripping is used when the runtime provides it, and Bun uses
its native TypeScript transpiler. On Node 20, install the optional `typescript`
peer dependency to enable runtime type stripping. Without that peer, JavaScript
and already type-stripped input remain supported and QuickJS reports unsupported
TypeScript syntax without exposing a host module-resolution error.

### Host function context

Call `getHostFunctionContext()` when a host function needs runtime metadata,
cancellation, or interruption. Context is not a guest argument, so the host
function signature continues to match the call made in sandboxed JavaScript.

```ts
import { getHostFunctionContext } from 'run';

const hostFunctions = {
  documents: {
    save: async (document: Document) => {
      const { abortSignal, logicalRunId } = getHostFunctionContext();
      return database.save(document, { abortSignal, logicalRunId });
    },
  },
};
```

The context is isolated for each concurrent host function call and follows
awaited asynchronous work. `getHostFunctionContext()` throws outside an active
host function and from detached work after the host function settles or is
aborted.

`HostFunctionContext` contains:

| Property             | Meaning                                                           |
| -------------------- | ----------------------------------------------------------------- |
| `abortSignal`        | Aborted when the run is cancelled, times out, or fails            |
| `hostFunctionName`   | Fully qualified name such as `tools.sum`                          |
| `logicalRunId`       | Stable across every continuation replay                           |
| `invocationId`       | Identifies the current execution attempt                          |
| `requestId`          | Identifies this host function request in the current attempt      |
| `requestIndex`       | One-based host function request order                             |
| `interrupt(payload)` | Suspends the run; its return type is `never`                      |
| `resume`             | Resolution metadata when an interrupted host function is replayed |

## Interrupt and resume

Host functions can pause a run before a protected operation. Configure one
shared secret for every process that can create or resume continuations:

```sh
export RUN_CONTINUATION_SECRET="$(openssl rand -base64 32)"
```

`run()` reads `RUN_CONTINUATION_SECRET` automatically.

```ts
import { getHostFunctionContext, run } from 'run';

const source = `return await documents.publish('draft-1');`;
const hostFunctions = {
  documents: {
    publish: async (draftId: string) => {
      const { interrupt, resume } = getHostFunctionContext();

      if (resume === undefined) {
        interrupt({
          kind: 'approval',
          message: `Publish ${draftId}?`,
        });
      }

      if (resume.resolution !== true) {
        throw new Error('Publishing was not approved.');
      }

      return publishDraft(draftId);
    },
  },
};

const first = await run({ source, hostFunctions });

if (first.status === 'interrupted') {
  const completed = await run({
    source,
    hostFunctions,
    continuation: first.continuation,
    resolutions: first.interruptions.map(interruption => ({
      interruptionId: interruption.id,
      value: true,
    })),
  });
}
```

Ordinary runs need no continuation configuration. If a host function interrupts
without `RUN_CONTINUATION_SECRET`, `continuationSecret`, or a
`continuationCodec`, the run fails with a configuration error.

See [Continuations](#continuations) for replay behavior, multi-process
deployment, multiple interruptions, storage-backed tokens, and key rotation.

## Configure a runner

Use `createRunner()` to share limits and continuation configuration:

```ts
import { createRunner } from 'run';

const runner = createRunner({
  limits: {
    timeoutMs: 10_000,
    memoryLimitBytes: 32 * 1024 * 1024,
  },
  continuationSecret: process.env.RUN_CONTINUATION_SECRET!,
  continuationAudience: 'publish-endpoint-v1',
});

const result = await runner.run({
  source: 'return await api.lookup("item-1");',
  hostFunctions: {
    api: {
      lookup: (id: string) => database.get(id),
    },
  },
});
```

`continuationSecret` must contain at least 32 bytes. It takes precedence over
the environment variable. Supplying both `continuationSecret` and
`continuationCodec` is an error.

Per-run limits override runner defaults. An `abortSignal` cancels an active
invocation and is available through `getHostFunctionContext()`.

| Limit                                        |    Default |
| -------------------------------------------- | ---------: |
| Timeout (`timeoutMs`)                        | 30 seconds |
| CPU timeout (`cpuTimeoutMs`)                 | 10 seconds |
| QuickJS memory                               |     64 MiB |
| QuickJS stack                                |      2 MiB |
| Source                                       |    256 KiB |
| Result                                       |      1 MiB |
| Console output                               |     64 KiB |
| Host function arguments                      |      1 MiB |
| Host function output or interruption payload |      4 MiB |
| Bridge requests                              |        256 |
| Concurrent bridge requests                   |         32 |
| Continuation                                 |     32 MiB |

`timeoutMs` is the wall-clock ceiling for one invocation, including time spent
waiting on host functions, module loaders, and continuation codecs. It fails
with `RUN_TIMEOUT`. `cpuTimeoutMs` bounds the time the worker spends running
guest JavaScript in one invocation and fails with `RUN_CPU_TIMEOUT`. Time spent
awaiting asynchronous host functions or blocked in synchronous host functions
and module loaders does not count toward it. To allow slow host functions,
raise `timeoutMs` and rely on `cpuTimeoutMs` to stop runaway guest code. Guest
time never exceeds wall time, so `cpuTimeoutMs` only takes effect when it is
lower than `timeoutMs`; the defaults leave 20 seconds of wall time for host
waits. Each invocation, including each continuation resume, starts with a fresh
CPU budget. A pending interruption never hides an exceeded budget: the
invocation fails instead of returning a continuation.

All limits must be positive integers no greater than `2_147_483_647`. Values
above this ceiling are rejected instead of being passed to platform APIs that
cannot represent them safely. The process-wide worker cap rejects excess
invocations with `RunConcurrencyError`; `run` does not retain an unbounded
queue. The cap is shared by every runner and by packages such
as `@ai-sdk/code-mode` in the same process.

## Continuations

### Multi-process signing

Set the same `RUN_CONTINUATION_SECRET` on every server instance, worker, and
resume endpoint. The convenience `run()` function and runners without explicit
continuation options use it automatically. This lets any process verify and
resume a continuation produced by another process or by an earlier deployment
instance.

For application-managed configuration, pass the same `continuationSecret` to
each runner. For custom expiry or signing-key rotation, construct the codec
directly:

```ts
import { createRunner, createSignedContinuationCodec } from 'run';

const runner = createRunner({
  continuationCodec: createSignedContinuationCodec({
    secret: process.env.RUN_CONTINUATION_SECRET_CURRENT!,
    verificationSecrets: [process.env.RUN_CONTINUATION_SECRET_PREVIOUS!],
  }),
});
```

New tokens use only `secret`; `verificationSecrets` are accepted only while
verifying old tokens.

### Replay behavior

A continuation contains a replay ledger. On resume, completed and rejected
asynchronous host functions, synchronous host functions, and module-loader
operations are read from that ledger instead of being invoked again. The
runtime reinvokes only interrupted host functions that now have a resolution;
operations first reached after the recorded frontier dispatch normally.

Replay verifies the source, asynchronous and synchronous host-function-name
manifests, module-loader identity, and complete serialized argument list for
every bridge call. Guest `Date`, `Date.now()`, and `Math.random()` remain
deterministic across replay. Divergence is rejected before a mismatched
integration executes.

Replay runs the guest source again from the start. That guest work counts
toward the resumed invocation's `cpuTimeoutMs`, which starts from zero on every
resume.

An interrupted host function itself is reinvoked. Call `interrupt()` before
doing non-idempotent work. For writes that may be retried, use
`getHostFunctionContext().resume.interruptionId` as a stable idempotency key.

`interrupt()` uses an internal throw. Do not catch it inside the host function.
The runtime catches it at the host boundary and returns an interrupted result.

### Multiple interruptions

Concurrent host function calls may interrupt together. The result contains the
full batch and one continuation:

```ts
const result = await run({
  source: `
    return await Promise.all([
      actions.deleteAccount('account-1'),
      actions.sendPayment('payment-1'),
    ]);
  `,
  hostFunctions,
});

if (result.status === 'interrupted') {
  // This example resolves the full batch after collecting every approval.
  await run({
    source,
    hostFunctions,
    continuation: result.continuation,
    resolutions: result.interruptions.map(interruption => ({
      interruptionId: interruption.id,
      value: approvals[interruption.id],
    })),
  });
}
```

You can instead resume with resolutions for any non-empty subset of the batch.
Calls without a resolution remain pending with the same IDs and payloads,
without invoking their host functions again. Resolved branches can advance and
reach new interruptions. If the run remains interrupted, use its returned
continuation and pending interruptions for the next resume so completed work
is preserved. Each interruption also exposes the complete guest call as its
`arguments` array.

### Scope and authorization

Signed continuations are bound to the runner audience, source, asynchronous and
synchronous host-function-name manifests, module-loader identity, and
`continuationContext`. For tenant-, user-, or policy-scoped execution, provide
authenticated context on both the initial run and every resume:

```ts
await runner.run({
  source,
  hostFunctions,
  continuationContext: { tenantId, userId, policyVersion },
});
```

A mismatch is rejected before replayed results are returned or an interrupted
host function is reinvoked. The resume endpoint must still authorize the actor
who submits each resolution. A valid continuation proves integrity and scope;
it does not grant approval by itself.

### Token security and storage

By default, signed continuations are self-contained, replayable bearer tokens.
They provide integrity, not confidentiality: source, arguments, results,
errors, and interruption payloads are base64-encoded but not encrypted.

For shared-tenant approvals, use `createSignedContinuationCodec({ secret,
consumeNonce })`. This mode requires a non-empty `continuationContext` on every
run. Derive it from the authenticated principal. `consumeNonce(nonce, expiresAtMs)`
must atomically record the nonce across all servers through expiry and return
`true` only on first use. The runner consumes it after validation and before
execution. Regular and single-use tokens are not interchangeable, even with the
same key. For context checks alone, set `requireContinuationContext: true` on
`createRunner()`.

For sensitive or at-most-once flows, use `createStoredContinuationCodec()`.
Its storage contract temporarily claims a token during decode and enforces
expiry. Cancellation and replay-validation failures release the claim; valid
continuations are consumed before worker execution. Claims must expire after a
bounded interval so process failure cannot permanently strand a token.

> A custom continuation codec used across a trust boundary must authenticate
> its state and reject tampering. An unauthenticated codec lets an attacker
> forge completed effects and resume payloads. Prefer the signed or
> storage-backed codecs unless a custom implementation provides equivalent
> integrity and scope validation.

Custom codecs receive versioned replay state plus an operation context with an
`abortSignal` and `deadlineMs`. Treat continuation tokens as opaque; the replay
state is an advanced API that may evolve between releases.

Replay state identifies its value codec as `run-js-v1`. Serialized host
function arguments, results, interruption payloads, and resolutions remain
opaque strings inside the JSON continuation envelope, so rich and cyclic values
do not weaken canonical signing. Ledger entries use the wire property name
`bindingName` as the persisted host function path key.

## Security model

Sandboxed code has no ambient access to Node.js, the filesystem, environment
variables, modules, network APIs, timers, `crypto`, or high-resolution clocks.
Dynamic evaluation is disabled and built-in prototypes are frozen. Host access
is limited to declared host functions and serialized values crossing the worker
boundary.

Host function groups and functions must be own properties. Inherited prototype
members are never capabilities. Guest namespaces cannot replace JavaScript
builtins or runtime internals.

Resource limits reduce denial-of-service risk, but host functions remain
security-sensitive capabilities. Validate authentication, authorization, and
application input in the host environment.

## Errors and retries

Runtime failures extend `RunError` and expose a stable `code`:

- `RUN_ABORTED`, `RUN_TIMEOUT`, and `RUN_CONCURRENCY_LIMIT` may be retried when
  host effects are safe to retry.
- `RUN_CPU_TIMEOUT` means guest JavaScript exceeded `cpuTimeoutMs`. Retrying
  unchanged source usually fails again.
- `RUN_PROTOCOL_ERROR` indicates malformed, tampered, expired, or divergent
  continuation state. Do not retry unchanged input.
- `RUN_USER_SOURCE_ERROR` identifies uncaught guest evaluation failures, including
  syntax errors and thrown values. Guest-authored `code` properties are replaced;
  trusted host and runtime codes are preserved.
- `RUN_HOST_FUNCTION_ERROR` comes from capability lookup or host function
  execution.
- `RUN_BRIDGE_LIMIT`, `RUN_SOURCE_TOO_LARGE`, and serialization failures require
  changing the source, values, or limits.
- `RUN_DETACHED_BRIDGE_REQUEST` means guest code returned without correctly
  awaiting bridge work.

Syntax and runtime error stacks use `run.js` and line numbers from the exact
`source` string passed to `run`. Generated wrapper and sandbox-runtime frames
are omitted. The same coordinates are retained after supported TypeScript
syntax is stripped and when an awaited host function rejects:

```text
Error: calculation failed
    at calculate (run.js:4:9)
    at <anonymous> (run.js:7:16)
```

Columns are reported by QuickJS. Stacks belonging to `Error` objects returned
as ordinary data are not transferred; this stack behavior applies to errors
that escape execution.

Every invocation and continuation resume owns a new process. Its startup counts
toward the wall deadline. The host waits for process closure before releasing
capacity. Guest memory limits do not cap total process memory. Enforce deployment
CPU, process count and memory quotas separately.

The transport limits each encoded JSON frame (including escaping and runtime
setup) to 64 MiB even when a higher per-field limit is configured. Console
arguments are rendered in the guest and joined with spaces, not formatted with
Node's substitution rules. The guest timezone is UTC.
