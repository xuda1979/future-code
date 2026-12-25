"""Descriptive microbenchmark. All arrays in memory. No simulated I/O delay."""
import gc
import json
import platform
from statistics import median
from time import perf_counter_ns

from gitpaths import TRACE, checked_changes
from replay import clustered
from state import Row, audit, build_proofs, check, compact, decode, first


def bench(cases, rounds):
    records = []
    for rows, failed, k, d in cases:
        c = compact(rows, k)
        cert = decode(c, failed, k, d)
        assert check(c, failed, k, d, cert)
        records.append((rows, failed, k, d, c, cert))
    tools = {
        'resident_full': lambda h, f, k, d, c, p: first(h, f),
        'decode': lambda h, f, k, d, c, p: decode(c, f, k, d),
        'verify': lambda h, f, k, d, c, p: check(c, f, k, d, p),
        'decode_verify': lambda h, f, k, d, c, p: check(c, f, k, d, decode(c, f, k, d)),
    }
    result = {'n': len(records), 'rounds': rounds}
    sizes = sorted(len(json.dumps(x[-1], separators=(',', ':'))) for x in records)
    result['median_bytes'] = median(sizes)
    result['max_bytes'] = max(sizes)
    for name, fn in tools.items():
        samples = []
        for _ in range(rounds+1):
            gc.collect()
            start = perf_counter_ns()
            for rec in records:
                fn(*rec)
            samples.append((perf_counter_ns() - start) / len(records))
        result[name+'_ns'] = round(median(samples[1:]))
    return result


def main():
    changes = checked_changes(json.loads(TRACE.read_text()))
    cases = []
    builds = []
    for i in range(30, 81):
        rows = tuple(Row(2*j, changes[i-j]) for j in range(1, 31) if 1 <= len(changes[i-j]) <= 3)
        builds.append(rows)
        f = frozenset()
        for e in changes[i:i+20]:
            f = f | e
            cases.append((rows, f, 2, 3))
    out = {'python': platform.python_version(), 'git': bench(cases, 11)}
    times = []
    for _ in range(12):
        gc.collect()
        start = perf_counter_ns()
        for rows in builds:
            audit(rows, 2, 3, build_proofs(rows, 2, 3))
        times.append((perf_counter_ns()-start) / len(builds))
    out['git']['build_audit_ns'] = round(median(times[1:]))
    for k in [2, 5, 8]:
        rows = clustered(500)[:-1]
        # All prefix lengths through first complete loss of the core.
        c = compact(rows, k)
        out[f'paired_{k}'] = bench([(rows, set(range(i)), k, 2)
                                    for i in range(len(c)+1)], 11)
    print(json.dumps(out, indent=2))


if __name__ == '__main__':
    main()
