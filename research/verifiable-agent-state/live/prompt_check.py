"""Complete and verify a finite response matrix using one deterministic service.

One stateless policy per lexical form. The service is the original 0.5B
response ledger extended *only* for previously absent request digests.
Probe costs include all cells. The six example-collection calls are also
billed at setup, even when repeated in the probe matrix. See prompt_plan.md.
"""
import argparse
from collections import Counter
from pathlib import Path
from itertools import product
import hashlib
import json

from analyze import observation, SPEC
from run_live import BASE, MODELS, Service, digest, utterance

ROOT = Path(__file__).resolve().parent / 'results'


def log(path):
    return [json.loads(s) for s in path.read_text().splitlines()]


def tokens(rec):
    return rec['inp'] + rec['out']


def namespace(name):
    return name[:name.rfind('.')+1]


def correct(rec, name):
    return rec['answer'].strip().strip('`').strip() == name.split('.')[-1].lower()


def evaluate(service, saved):
    tapes = {r['project']: r for r in log(ROOT/'extra-0.5B.jsonl')}
    projects = {p['name']: [observation(s, None) for s in p['sites']]
                for p in json.loads(SPEC.read_text())['projects']}
    counts = Counter(form for group in projects.values() for form in group)
    seeds, bank, collection = {}, {}, 0
    for p, names in projects.items():
        ns = namespace(names[0])
        if ns in seeds or ns != namespace(names[1]) or names[0] == names[1]:
            continue
        prefix = ['']
        for i in (0, 1):
            rank, key, grade, _, _ = tapes[p]['steps'][i]
            name = names[i]
            turn = utterance(name, [])
            assert key == digest((BASE + prefix[-1] + turn).encode())
            rec = saved[key]
            assert grade == 'write' and rank == i and correct(rec, name)
            collection += tokens(rec)
            prefix.append(prefix[-1] + turn + rec['answer'] + '<|im_end|>\n')
        bank[ns], seeds[ns] = prefix, p
    assert list(seeds.values()) == ['pydantic', 'starlette', 'click']
    probes = missing = 0
    matrix = {}
    for name in sorted(counts):
        row = []
        for pre in bank[namespace(name)]:
            prompt = BASE + pre + utterance(name, [])
            key = digest(prompt.encode())
            if key in saved:
                rec = saved[key]
            else:
                rec = service.call(prompt)
                missing += 1
            probes += tokens(rec)
            row.append([key, correct(rec, name), tokens(rec)])
        matrix[name] = row
    assert len(service.records) == missing
    chosen = {}
    for name, row in matrix.items():
        valid = [(cost, i) for i, (_, ok, cost) in enumerate(row) if ok]
        chosen[name] = min(valid)[1] if valid else None

    def score(mapping):
        if None in mapping.values():
            return None
        correct_forms = {n for n, i in mapping.items() if matrix[n][i][1]}
        run_cost = sum(counts[n]*matrix[n][i][2] for n, i in mapping.items())
        return dict(forms=len(correct_forms), correct=sum(counts[n] for n in correct_forms),
                    complete=sum(set(names) <= correct_forms for names in projects.values()),
                    nominal=run_cost, with_setup=run_cost+probes+collection)

    uniform = [score(dict.fromkeys(counts, i)) for i in range(3)]
    safe = []
    for sizes in product(range(3), repeat=len(bank)):
        policy = dict(zip(bank, sizes))
        res = score({n: policy[namespace(n)] for n in counts})
        if res['forms'] == len(counts):
            safe.append((res['nominal'], sizes))
    return dict(seeds=seeds, counts=counts, matrix=matrix, chosen=chosen, uniform=uniform,
                routed=score(chosen), safe_namespace_policies=sorted(safe),
                probe_calls=3*len(matrix), novel_calls=missing, probe_tokens=probes,
                example_tokens=collection, setup=probes+collection,
                new_tokens=sum(map(tokens, service.records.values())))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--weights', type=Path)
    ap.add_argument('--out', type=Path, default=ROOT)
    args = ap.parse_args()
    if args.weights:
        with args.weights.open('rb') as f:
            assert hashlib.file_digest(f, 'sha256').hexdigest() == MODELS['0.5B']
    ledger = {r['key']: r for r in log(ROOT/'calls-0.5B.jsonl')}
    service = Service(args.weights, args.out/'prompt-calls.jsonl', not args.weights)
    print(json.dumps(evaluate(service, ledger), indent=2))


if __name__ == '__main__':
    main()
