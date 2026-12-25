"""Replay the independently verified per-form prompt table in two orders.

Use the same receipt controller and fault points as Core, including the
source and Ruff checks. Only recorded answers from the approved table
can be used. The two orders are sanity checks on the same response map.
"""
import argparse
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from statistics import fmean

from analyze import SPEC, observation
from prompt_check import evaluate, log, ROOT, tokens, namespace
from run_live import Service, episode, utterance


def execute(cache, table_root):
    service = Service(None, table_root/'prompt-calls.jsonl', True)
    saved = {r['key']:r for r in log(ROOT/'calls-0.5B.jsonl')}
    matrix = evaluate(service, saved)
    if not matrix['routed']:
        raise ValueError('unknown signature or uncovered action')
    assert not service.records.keys() & saved.keys()
    service.records.update(saved)
    projects = json.loads(SPEC.read_text())['projects']
    by_name = {p['name']: p for p in projects}
    examples = {r['project']: r['steps'] for r in log(ROOT/'extra-0.5B.jsonl')}
    prefix, allowed = {}, set()
    for name, n in matrix['chosen'].items():
        demo = matrix['seeds'][namespace(name)]
        history = ''
        for idx, key, grade, _, _ in examples[demo][:n]:
            form = observation(by_name[demo]['sites'][idx], None)
            assert grade == 'write'
            history += utterance(form, []) + saved[key]['answer'] + '<|im_end|>\n'
        prefix[name] = history
        allowed.add(matrix['matrix'][name][n][0])
    service.records = {key:service.records[key] for key in allowed}
    results = {}
    for order in ['original','reverse']:
        totals = []
        for p in projects:
            sites = p['sites'] if order == 'original' else p['sites'][::-1]
            with TemporaryDirectory() as td:
                res = episode(service, dict(p, sites=sites), cache/'src'/p['name'],
                              'core', Path(td), route=prefix)
            rows = res['steps']
            assert res['success'] and len(rows) == 16 and all(r[2]=='write' for r in rows)
            assert [r[0]+1 for r in rows if r[-1]] == [4,9,13]
            totals.append(sum(tokens(service.records[r[1]]) for r in rows))
        assert sum(totals) == matrix['routed']['nominal']
        results[order] = dict(tokens=totals, completed=len(totals),
                              rate=fmean(16000/n for n in totals))
    assert results['original'] == results['reverse']
    return results


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--cache', required=True, type=Path)
    parser.add_argument('--out', default=ROOT, type=Path)
    opts = parser.parse_args()
    print(json.dumps(execute(opts.cache.resolve(), opts.out.resolve()), indent=2))
