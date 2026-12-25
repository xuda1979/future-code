"""A distribution-free bound on the two-example intervention's order sensitivity.

The measured request table identifies deterministic failures at the first
site, before a demonstration exists. Each requires at least five retries,
so a 16-site job then cannot finish by 20. Unknown responses receive the
benefit of the doubt. Count first-site permutations exactly without new
inference or any independence assumption across sites.
"""
from collections import Counter
import json
from math import factorial
from pathlib import Path
import re
import sys

from analyze import observation, SPEC
from run_live import digest, BASE, utterance


def run(folder):
    projects = json.loads(SPEC.read_text())['projects']
    table = {r['key']:r for r in map(json.loads, (folder/'calls-0.5B.jsonl').read_text().splitlines())}
    families = Counter()
    by_project = {}
    blocking = {}
    forms = Counter(observation(s,None) for p in projects for s in p['sites'])
    for name in sorted(forms):
        failures = []
        for _ in range(5):
            key = digest((BASE + utterance(name, failures)).encode())
            if key not in table:
                break
            answer = table[key]['answer'].strip().strip('`').strip()
            if re.fullmatch('[a-z]+',answer) and answer == name.split('.')[-1].lower():
                break
            failures.append(answer[:24])
        if len(failures) == 5:
            blocking[name] = dict(sites=forms[name], failed=failures)
    for p in projects:
        sequence = tuple(observation(s,None) for s in p['sites'])
        families[sequence] += 1
        count = sum(s in blocking for s in sequence)
        by_project[p['name']] = dict(blocking_sites=count, first_blocked=sequence[0] in blocking)
    n = sum(x['blocking_sites'] for x in by_project.values())
    runs = list(map(json.loads,(folder/'extra-0.5B.jsonl').read_text().splitlines()))
    assert {r['project'] for r in runs} == set(by_project)
    assert not any(r['success'] and by_project[r['project']]['first_blocked'] for r in runs)
    return dict(site_count=sum(forms.values()), forms=len(forms), unique_orders=len(families),
                blocking=blocking, blocking_sites=n, affected=sum(x['blocking_sites']>0 for x in by_project.values()),
                first_blocked=sum(x['first_blocked'] for x in by_project.values()),
                equally_weighted_orders=32*factorial(16), ruled_out=n*factorial(15),
                completion_upper_bound=1-n/(16*32), per_project=by_project)


if __name__ == '__main__':
    print(json.dumps(run(Path(sys.argv[1])),indent=2))
