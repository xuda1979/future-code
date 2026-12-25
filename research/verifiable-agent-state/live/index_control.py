"""Check specialized grammar-aware rank recovery and sensitivity to repeated inputs.

Uses only public ledger positions and receipt status. No model calls. A complete
contiguous catalog and known grammar make a full read unnecessary in these two
tasks. This oracle is inapplicable to arbitrary ranked support sets.
"""
from collections import defaultdict
import json
from pathlib import Path
from statistics import fmean

from analyze import observation, SPEC


def log(path):
    return [json.loads(s) for s in path.read_text().splitlines()]


def migration(folder,size):
    rows = log(folder/f'runs-{size}.jsonl')
    if size == '0.5B':
        rows.extend(log(folder/'extra-0.5B.jsonl'))
    responses = {r['key']:r for r in log(folder/f'calls-{size}.jsonl')}
    order = {p['name']:tuple(observation(s,None) for s in p['sites'])
             for p in json.loads(SPEC.read_text())['projects']}
    groups = defaultdict(dict)
    checked = reads = writes = faults = recovered = eventual = 0
    for run in rows:
        if run['arm']=='cursor':
            continue
        retired = set()
        sequence = []
        tokens = 0
        for j,(rank,key,out,load,death) in enumerate(run['steps']):
            assert rank == len(retired)
            sequence.append(key)
            tokens += responses[key]['inp'] + responses[key]['out']
            if out=='write':
                retired.add(rank)
            if run['arm']=='core':
                checked += 1
                reads += load
                writes += out=='write'
                faults += death
                if death:
                    recovered += int(any(step[2]=='write' for step in run['steps'][j+1:]))
                    eventual += int(run['success'])
        record = [int(run['success']),len(retired)*1000/tokens,sequence]
        family = groups[run['arm']]
        assert record == family.setdefault(order[run['project']], record)
    novel = set(list(order.values())[16:]) - set(list(order.values())[:16])
    return dict(new_sequences_late=len(novel), new_completed={
                k:sum(g[t][0] for t in novel) for k,g in groups.items()},
                core_steps=checked, index_reads=0, core_all_loads=reads, core_births=32,
                paid_core_reads=reads-32, writes=writes, deaths=faults, later=recovered,
                eventual=eventual, unique_span_sequences=len(set(order.values())),
                sequence_weighted={k:dict(completed=sum(t[0] for t in g.values()),
                                    mean_rate=round(fmean(t[1] for t in g.values()),6))
                                   for k,g in groups.items()})


def patch(folder):
    totals = {}
    rows = log(folder/'episodes.jsonl')
    for source in ['core','scan']:
        for label in ('batches','continuous'):
            selected = [r for r in rows if r['arm']==source and
                        (r['batch']=='all')==(label=='continuous')]
            steps = reads = initial = 0
            for run in selected:
                retired = set()
                for j,(slot,status,_,_,n,_) in enumerate(run['events']):
                    closed = sum(x%2==0 for x in retired)
                    assert slot == 2*closed + int(2*closed+1 in retired)
                    assert status in ('pass','fail')
                    retired.add(slot//2*2 if status=='pass' else slot+1)
                    steps += 1
                    reads += n
                    if j==0:
                        initial += n
            assert initial == 8
            totals[source+'_'+label] = dict(steps=steps, all_batch_loads=reads,
                    initial=initial, subsequent_batch_loads=reads-initial, index_reads=0)
    return totals


if __name__ == '__main__':
    root = Path(__file__).resolve().parent
    print(json.dumps(dict(migrations={s:migration(root/'results',s) for s in ['0.5B','1.5B']},
                          queue=patch(root/'choice'/'results')),indent=2))
