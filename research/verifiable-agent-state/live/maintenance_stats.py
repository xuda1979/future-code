"""Independent conservation and proposal checks for the recorded 100-site runs."""
import json
from collections import Counter
from maintenance_oracle import verify
from pathlib import Path
import sys
from statistics import fmean


def labels():
    return ('core', 'scan', 'eager', 'local', 'cursor', 'store')


def analyze(log, responses):
    calls, seen, committed, births = Counter(), set(), set(), set()
    expected_ranks = {}
    write_after_death, previous = [], None
    for step, (rank, i, key, outcome, new, reads, death) in enumerate(log, 1):
        assert step <= 209
        active = {str(x) for x in (0, 14, 28, 42) if len(committed) >= x}
        assert set(new) == active - births and len(new) == len(set(new))
        births = active
        assert len(reads) == len(set(reads)) and set(reads) <= births-set(new)
        assert 0 <= i < 25*len(births) and 0 <= rank < 200
        assert expected_ranks.setdefault(rank//2, i) == i
        if outcome == 'duplicate':
            assert previous and previous[-1] and previous[:3] == [rank, i, key]
            assert i in committed
        else:
            assert i not in committed
            assert (rank % 2 == 1) == (i in seen)
            if outcome == 'write':
                committed.add(i)
            elif outcome == 'reject':
                assert rank % 2 == 0
                seen.add(i)
            else:
                assert outcome == 'stop' and rank % 2 == 1 and step == len(log)
        assert death == (outcome == 'write' and len(committed) in range(10, 100, 10))
        if previous and previous[-1]:
            write_after_death.append(int(outcome == 'write'))
        previous = log[step-1]
        calls.update(calls=1, inp=responses[key]['inp'], out=responses[key]['out'],
                     reads=len(reads), initial=len(new), deaths=int(death),
                     writes=int(outcome == 'write'), reject=int(outcome == 'reject'),
                     duplicate=int(outcome == 'duplicate'))
        if step == min(110, len(log)):
            calls.update(at110=len(committed), tokens110=calls['inp']+calls['out'])
        if step == min(100, len(log)):
            calls.update(at100=len(committed))
    calls.update(next=sum(write_after_death), tokens=calls['inp']+calls['out'])
    assert len(set(expected_ranks.values())) == len(expected_ranks)
    if calls['writes'] == 100:
        assert len(expected_ranks) == 100 and calls['deaths'] == 9
    return calls


def report(path):
    raw = json.loads((path/'source-runs.json').read_text())
    entries = [json.loads(line) for line in (path/'source-calls.jsonl').read_text().splitlines()]
    responses = {r['key']: r for r in entries}
    used = set()
    assert set(raw) == {'click', 'jinja2', 'werkzeug'} and len(entries) == len(responses)
    totals = {m: Counter() for m in labels()}
    projects = {}
    for name, obj in raw.items():
        projects[name] = {}
        logs = obj['modes']
        assert set(logs) == set(labels())
        canonical = [row[:4] for row in logs['core']]
        for m, log in logs.items():
            assert [row[:4] for row in log if row[3] != 'duplicate'] == canonical
            used.update(row[2] for row in log)
            values = analyze(log, responses)
            projects[name][m] = dict(values)
            totals[m].update(values)
        # Disagreement with reusing the fixed-queue contiguous prefix rule.
        # Use the ordinal in the full priority order, counting untried retries.
        # A row at a not-yet-arrived batch cannot be returned.
        ranked = {step[1]: step[0]//2 for step in logs['core']}
        done, rejected = set(), set()
        disagreements = changes = 0
        previous = None
        for rank, i, _, status, births, _, _ in logs['core']:
            target = len(done)
            guess = 2*target + int(target in rejected)
            disagreements += int(rank != guess)
            if previous is not None and births and rank < previous:
                changes += 1
            if status == 'write':
                done.add(i)
            if status == 'reject':
                rejected.add(ranked[i])
            previous = rank
        projects[name]['ordinal_disagreements'] = disagreements
        projects[name]['priority_reversals'] = changes
        projects[name]['independent'] = verify(logs['core'])
        for receipt, scan, local, eager in zip(logs['core'], logs['scan'],
                                                logs['local'], logs['eager'], strict=True):
            assert all(r[4] == receipt[4] for r in (scan, local, eager))
        assert projects[name]['store']['reads'] == projects[name]['cursor']['reads'] == 0
        assert projects[name]['cursor']['duplicate'] == projects[name]['cursor']['deaths']
    assert set(responses) == used
    efficiencies = {m: fmean(1000*p[m]['writes']/p[m]['tokens']
                            for p in projects.values()) for m in labels()}
    return dict(projects=projects, totals=totals, mean_rate=efficiencies, unique=len(entries),
                elapsed_ns=sum(r['ns'] for r in entries),
                unique_input=sum(r['inp'] for r in entries),
                unique_output=sum(r['out'] for r in entries))


if __name__ == '__main__':
    print(json.dumps(report(Path(sys.argv[1])), indent=2, sort_keys=True))
