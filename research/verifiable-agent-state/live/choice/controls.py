"""Position controls and exact sensitivity to the patch validation budget.

The logit offsets are fit without looking at the first block's labels.
The archived grades never enter either model input or candidate tie-breaks.
Run with --issues to rebuild full-diff lengths from the pinned public data.
Only lengths and existing ID/decision records need to be shared for replay.
"""
import argparse
from collections import Counter
import hashlib
import json
from math import comb
from pathlib import Path
from statistics import median
from tempfile import TemporaryDirectory

from queue_study import ARMS, HERE, F, episode, read, summary


class Reuse:
    def __init__(self, offset):
        self.offset = offset

    def score(self, item):
        a,b = item['logits']
        return dict(item, answer='a' if a-b >= self.offset else 'b')


def evaluate(data, offset):
    scorer = Reuse(offset)
    blocks = [data[i:i+16] for i in range(0,len(data),16)]
    results = []
    for group in [[x] for x in blocks]+[blocks]:
        for arm in ARMS:
            with TemporaryDirectory() as work:
                steps = episode(scorer,group,arm,Path(work))
                results.append(dict(events=steps,arm=arm))
            # Independent count based on one preference, one fallback if
            # wrong and exactly three cursor duplicates for each batch.
            extra = sum(scorer.score(r)['answer'] != r['winner'] for block in group for r in block)
            duplicates = 3*len(group) if arm=='cursor' else 0
            assert len(steps) == len(group)*16+extra+duplicates
    def short(sub,n):
        return {a:{k:s[k] for k in ('at_limit','full')} for a,s in summary(sub,n).items()}
    return dict(batches=short(results[:-3],1),continuous=short(results[-3:],len(blocks)))


def controls(data, lengths, offset):
    answers = [r['winner'] for r in data]
    model = [r['answer'] for r in data]
    adjusted = [Reuse(offset).score(r)['answer'] for r in data]
    short = ['a' if lengths[r['instance_id']][0] <= lengths[r['instance_id']][1] else 'b'
             for r in data]
    def score(xs):
        return dict(chose_A=xs.count('a'),correct=sum(x==y for x,y in zip(xs,answers)))
    return dict(n=len(data), raw=score(model), median_centered=score(adjusted),
                always_A=score(['a']*len(data)), always_B=score(['b']*len(data)),
                shorter_full_patch=score(short), random_expected=len(data)/2)


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--out',type=Path, required=True)
    p.add_argument('--issues',type=Path)
    args = p.parse_args()
    original = read(args.out/'decisions.jsonl')
    assert len(original) == 128
    dst = args.out/'lengths.json'
    if args.issues:
        pins = json.loads((HERE/'pins.json').read_text())
        assert hashlib.sha256(args.issues.read_bytes()).hexdigest() == pins['output_sha256']
        rows = read(args.issues)
        assert [(r['instance_id'],r['winner']) for r in rows] == [(r['instance_id'],r['winner']) for r in original]
        lengths = {r['instance_id']:[len(r['a']),len(r['b'])] for r in rows}
        dst.write_text(json.dumps(lengths, indent=1)+'\n')
    lengths = json.loads(dst.read_text())
    offset = median(r['logits'][0]-r['logits'][1] for r in original[:32])
    test = original[32:]
    out = dict(offset=offset, frozen_prefix=32, controls=controls(test,lengths,offset),
               full_shorter=controls(original,lengths,offset)['shorter_full_patch'],
               raw=evaluate(test,0), median_centered=evaluate(test,offset))
    # Random first choice wrong X~Binomial(n,1/2). Completion at budget
    # 1.5n needs X <= n/2 (-3n/16 if repeatedly losing acknowledgments).
    out['random_completion_probability'] = {
        n: {arm:sum(comb(n,j) for j in range(n//2+1-(len(F)*n//16 if arm=='cursor' else 0)))/2**n
            for arm in ('core','cursor')} for n in (16,96,128)}
    print(json.dumps(out,indent=2))


if __name__ == '__main__':
    main()
