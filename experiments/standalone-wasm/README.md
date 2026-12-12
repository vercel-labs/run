# Standalone Wasm startup experiment

Can a fresh OS sandbox start the same QuickJS reactor faster than the first
invocation through the current Node worker? This Linux-only experiment does not
change the `run` package or its default backend.

The Go executable embeds the locked `quickjs-wasi` reactor and interprets it with
wazero. It reads at most 256 KiB of source on stdin and returns a single finite
number. It has no host callbacks, module loader, WASI filesystem preopens, or
WASI stdio attached to the process. It caps Wasm memory at 32 MiB, QuickJS memory
at 16 MiB, and evaluation at one second (including reactor setup, excluding
stdin). This does not implement the full guest semantics or hardening of `run`.

The benchmark launches a fresh Bubblewrap jail for each sample. It exposes only
the static executable on a read-only root, isolates networking and PIDs, clears
the process environment, drops capabilities, and passes only stdio. Launch fails
rather than falling back if the jail cannot be created. The parent imposes a
three-second timeout. The harness uses fixed fixtures; it is **not a production
supervisor**. Before serving untrusted requests, add bounded supervisor outputs,
per-job process-tree quotas, per-tenant admission, and deployment-specific
isolation checks. There is no custom syscall filter in this experiment.

## Reproduce

Requires Linux with user namespaces enabled, Bubblewrap, Python 3, and Go 1.24
or newer. Node and pnpm are only used at build time and for the optional worker
comparison.

```sh
# From the repository root:
pnpm --filter 'run...' install --frozen-lockfile
pnpm --filter run build
cd experiments/standalone-wasm
sh build.sh
python3 benchmark.py --samples 100 --trusted-unjail-baseline --worker-baseline
```

The optional unjailed baseline only evaluates the fixed arithmetic fixture.
If Bubblewrap rejects a developer sandbox's inherited/ambient capabilities,
clear them before launching the benchmark (e.g. with
`setpriv --inh-caps=-all --ambient-caps=-all`); do not drop the jail options.

## One sandbox run

Linux 6.18.56 x86_64, Xeon 2.90 GHz, Bubblewrap 0.11.1, Go 1.25.5,
Node 26.13.1; 100 sequential samples per row with warm filesystem caches:

| Path | p50 | p95 | p99 |
| --- | ---: | ---: | ---: |
| Fresh jailed runner | 61.76 ms | 72.11 ms | 76.33 ms |
| Fresh unjailed runner (trusted fixture) | 60.07 ms | 72.10 ms | 77.79 ms |
| Existing cold worker (after Node startup and import) | 121.47 ms | 142.38 ms | 157.80 ms |

The standalone measurement includes launch, reactor decoding/instantiation,
evaluation, and exit. The existing worker measurement starts after the parent
has imported `run` and ends when its first call returns. This compares cold
invocation paths for trivial arithmetic, not warm-worker performance or
feature-equivalent backends. The similar jailed and unjailed timings suggest
profiling runtime initialization before removing jail controls for speed.
