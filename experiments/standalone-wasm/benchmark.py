"""Fixed local fixtures only; not a production request supervisor."""

import argparse
import math
from pathlib import Path
import shutil
import subprocess
import time

HERE = Path(__file__).resolve().parent
RUNNER = HERE / 'runner'
SOURCE = b'6 * 7'


def jail_command():
    bwrap = shutil.which('bwrap')
    if bwrap is None:
        raise SystemExit('bubblewrap is required; refusing to run without a jail')
    return [
        bwrap, '--unshare-user', '--unshare-all', '--disable-userns',
        '--cap-drop', 'ALL', '--die-with-parent', '--new-session',
        '--clearenv', '--ro-bind', str(RUNNER), '/runner', '--remount-ro',
        '/', '--', '/runner',
    ]


def invoke(command, source):
    return subprocess.run(
        command, input=source, capture_output=True, close_fds=True, timeout=3,
    )


def measure(command, samples):
    timings = []
    for _ in range(samples):
        start = time.perf_counter_ns()
        result = invoke(command, SOURCE)
        timings.append((time.perf_counter_ns() - start) / 1e6)
        check_result(result, b'42\n')
    return timings


def check_result(result, expected):
    if result.returncode != 0 or result.stdout != expected:
        raise SystemExit(f'fixture failed: {result.stderr!r}')


def smoke(command):
    check_result(invoke(command, SOURCE), b'42\n')
    check_result(invoke(command, b"Number(typeof fetch === 'undefined' && "
                                 b"typeof process === 'undefined' && "
                                 b"typeof require === 'undefined')"), b'1\n')
    for source in (
        b'throw new Error()', b'({ value: 42 })', b' ' * (256 * 1024 + 1),
        b'let total = 0; for (let i = 0; i < 1e9; i++) total += i; total',
    ):
        result = invoke(command, source)
        if result.returncode != 1 or result.stdout or result.stderr != b'standalone evaluation rejected\n':
            raise SystemExit(f'expected runner rejection: {result.stderr!r}')


def describe(name, timings):
    timings.sort()
    values = [timings[math.ceil(len(timings) * q) - 1] for q in (0.5, 0.95, 0.99)]
    print(f'{name}: n={len(timings)}, p50={values[0]:.2f} ms, '
          f'p95={values[1]:.2f} ms, p99={values[2]:.2f} ms')


def measure_worker(samples):
    code = """
import { run } from './packages/run/dist/index.js';
const start = performance.now();
const result = await run({ source: 'return 6 * 7;' });
const elapsed = performance.now() - start;
if (result.status !== 'completed' || result.value !== 42) process.exit(1);
console.log(elapsed);
"""
    times = []
    for _ in range(samples):
        result = subprocess.run(
            ['node', '--input-type=module', '--eval', code], cwd=HERE.parent.parent,
            capture_output=True, check=True, timeout=10,
        )
        times.append(float(result.stdout))
    return times


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--samples', type=int, default=100)
    parser.add_argument('--trusted-unjail-baseline', action='store_true',
                        help='also time the fixed arithmetic fixture without the jail')
    parser.add_argument('--worker-baseline', action='store_true',
                        help='also time first invocation in a fresh Node parent (build run first)')
    args = parser.parse_args()
    if args.samples < 1:
        parser.error('--samples must be positive')
    command = jail_command()
    smoke(command)
    describe('fresh jailed process', measure(command, args.samples))
    if args.trusted_unjail_baseline:
        describe('fresh unjailed process (trusted fixture)', measure([str(RUNNER)], args.samples))
    if args.worker_baseline:
        describe('existing cold worker (after Node startup and import)', measure_worker(args.samples))


if __name__ == '__main__':
    main()
