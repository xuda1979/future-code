"""Live validation of candidates with archived SWE-bench grades as a tool.

The immutable pending catalog has two rows per issue. Rank 2i (model choice)
depends on atoms 2i (issue open) and 2i+1 (not yet rejected). Rank 2i+1
(the other candidate) depends on atom 2i. Each verification uses one slot.
The trusted host retains selection receipts, including the rejected choice.
No third-party code is executed. Run from live/choice.
"""
import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import signal
import sqlite3
import subprocess
import sys
import tempfile
from time import monotonic_ns

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
from run_live import MODELS, exchange, both_streams_close, generate

ARMS = ('core', 'scan', 'cursor')
F = (4, 9, 13)


def read(path):
    return [json.loads(line) for line in path.read_text().splitlines()]


def difference(diff):
    return '\n'.join(line for line in diff.splitlines()
                     if line.startswith(('+', '-')) and not line.startswith(('+++ ', '--- ')))


def prompt(llm, source):
    def text(s, special=False):
        return llm.tokenize(s.encode(), add_bos=False, special=special)
    # No special tokens in third-party input. Cut on the tokenizer boundary.
    return (text('<|im_start|>system\nReview two proposed Python fixes. Which patch is more '
                 'likely to pass the issue tests? Answer A or B.<|im_end|>\n<|im_start|>user\nIssue: ', True)
            + text(source['problem_statement'].strip())[:64]
            + text('\nPatch A:\n') + text(difference(source['a']))[:64]
            + text('\nPatch B:\n') + text(difference(source['b']))[:64]
            + text('<|im_end|>\n<|im_start|>assistant\n', True))


class Judge:
    def __init__(self, output, weights):
        self.path = output / 'decisions.jsonl'
        self.cache = {x['instance_id']: x for x in read(self.path)} if self.path.exists() else {}
        self.model = None
        if weights:
            with weights.open('rb') as f:
                if hashlib.file_digest(f, 'sha256').hexdigest() != MODELS['0.5B']:
                    raise ValueError('wrong model')
            self.model = generate(weights)
            labels = [self.model.tokenize(c, add_bos=False) for c in (b'A', b'B')]
            assert all(len(item) == 1 for item in labels)
            self.ab = [item[0] for item in labels]

    def score(self, item):
        identity = item['instance_id']
        if identity not in self.cache:
            if self.model is None:
                raise ValueError('missing recorded decision')
            tokens = prompt(self.model, item)
            start = monotonic_ns()
            self.model.reset()
            self.model.eval(tokens)
            scores = [float(self.model._ctx.get_logits()[i]) for i in self.ab]
            elapsed = monotonic_ns() - start
            rec = dict(instance_id=identity, winner=item['winner'], repo=item['repo'],
                       answer='ab'[int(scores[1] > scores[0])], logits=scores,
                       observed=len(tokens), ns=elapsed,
                       digest=hashlib.sha256(json.dumps(tokens).encode()).hexdigest())
            self.cache[identity] = rec
            with self.path.open('a') as out:
                print(json.dumps(rec), file=out, flush=True)
            print(identity, len(self.cache), flush=True)
        rec = self.cache[identity]
        assert rec['winner'] == item['winner'] and rec['winner'] in ('a','b')
        assert rec['answer'] == 'ab'[int(rec['logits'][1] > rec['logits'][0])]
        if self.model and 'problem_statement' in item:
            assert rec['digest'] == hashlib.sha256(json.dumps(prompt(self.model, item)).encode()).hexdigest()
        return rec


def episode(judge, blocks, arm, work):
    # Round robin priorities. A row pair belongs to one batch.
    stream = [(b, records[i]) for i in range(16) for b, records in enumerate(blocks)]
    source = {str(b): [] for b in range(len(blocks))}
    for i, (b, _) in enumerate(stream):
        source[str(b)].extend([[2*i,[2*i,2*i+1]], [2*i+1,[2*i]]])
    db = sqlite3.connect(work / 'receipts.db')
    db.execute('create table receipt(slot integer primary key, choice text, closed integer)')
    closed, events = Counter(), []
    worker = None
    try:
        while sum(closed.values()) < len(stream):
            if worker is None:
                worker = subprocess.Popen([sys.executable, '-B', str(HERE / 'worker.py'),
                                           str(work / 'checkpoint.json'), arm],
                                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
            records = dict((s,(v,c)) for s,v,c in db.execute('select * from receipt'))
            failed = [slot//2*2 if accepted else slot+1
                      for slot, (_, accepted) in records.items()]
            msg = exchange(worker, {'blocks': list(source), 'retired': failed if arm!='cursor' else []})
            while msg[0] == 'read':
                msg = exchange(worker, source[msg[1]])
            _, slot, reads = msg
            b, item = stream[slot//2]
            if arm != 'cursor':
                assert slot == next(n for n in range(2*len(stream))
                                    if n//2*2 not in failed and (n%2 or n+1 not in failed))
            if slot%2:
                old, accepted = records[slot-1]
                assert not accepted
                candidate = 'a' if old == 'b' else 'b'
                inp = out = 0
            else:
                call = judge.score(item)
                inp, out, candidate = call['observed'], 1, call['answer']
            accepted = candidate == item['winner']
            if slot in records:
                assert records[slot] == (candidate, accepted)
                status = 'duplicate'
            else:
                with db:
                    db.execute('insert into receipt values(?,?,?)', (slot,candidate,accepted))
                status = 'pass' if accepted else 'fail'
                closed[b] += int(accepted)
            crash = status == 'pass' and closed[b] in F
            events.append([slot,status,inp,out,len(reads),int(crash)])
            if crash:
                worker.kill()
                assert both_streams_close(worker) == -signal.SIGKILL
                worker = None
            else:
                assert exchange(worker, {'ack': (slot//2+1)*2 if accepted else slot+1}) == 'ok'
            assert len(events) <= 35*len(blocks)
        assert db.execute('select sum(closed) from receipt').fetchone()[0] == len(stream)
    finally:
        if worker:
            both_streams_close(worker)
        db.close()
    return events


def summary(runs, n):
    result = {}
    for arm in ARMS:
        cases = [r['events'] for r in runs if r['arm'] == arm]
        def stats(budget):
            total = Counter()
            for case in cases:
                part = case[:budget]
                total.update(attempts=len(part), complete=int(len(part)==len(case)))
                for i, (_,status,x,y,reads,crash) in enumerate(part):
                    total.update([status])
                    total.update(inp=x, out=y, reads=reads, crashes=crash)
                    if crash and i+1 < len(part):
                        total.update(next_distinct=int(part[i+1][1]!='duplicate'),
                                     next_pass=int(part[i+1][1]=='pass'))
            return dict(total)
        result[arm] = dict(at_limit=stats(24*n), full=stats(35*n),
              completed_by={i*n:stats(i*n)['complete'] for i in range(16,36)},
              closures_by={i*n:stats(i*n)['pass'] for i in range(16,36)})
    return result


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--issues', type=Path)
    p.add_argument('--weights', type=Path)
    p.add_argument('--out', type=Path, required=True)
    args = p.parse_args()
    if bool(args.weights) != bool(args.issues):
        p.error('supply both issues and weights for live generation, neither for offline verification')
    args.out.mkdir(exist_ok=True, parents=True)
    judge = Judge(args.out, args.weights)
    pool = read(args.issues) if args.issues else list(judge.cache.values())
    n = min(8, len(pool)//16)
    rows = pool[:16*n]
    assert n >= 1 and len(set(i['instance_id'] for i in rows)) == len(rows)
    blocks = [rows[16*i:16*i+16] for i in range(n)]
    result = []
    for b, parts in enumerate([[x] for x in blocks] + [blocks]):
        for arm in ARMS:
            with tempfile.TemporaryDirectory() as path:
                events = episode(judge, parts, arm, Path(path))
            result.append(dict(batch=b if b<n else 'all', arm=arm, events=events))
        assert [x[:4]+x[5:] for x in result[-3]['events']] == [x[:4]+x[5:] for x in result[-2]['events']]
    records = list(judge.cache.values())
    assert [r['instance_id'] for r in records] == [r['instance_id'] for r in rows]
    assert len(records) == len({r['digest'] for r in records})
    report = dict(issues=len(rows), repos=len(set(r['repo'] for r in rows)),
                  correct=sum(r['answer']==r['winner'] for r in records),
                  always_A=sum(r['winner']=='a' for r in records),
                  chose_A=sum(r['answer']=='a' for r in records),
                  actual_input=sum(r['observed'] for r in records),
                  seconds=round(sum(r['ns'] for r in records)/1e9, 6),
                  batches=summary(result[:-3], 1), continuous=summary(result[-3:], n))
    for name, body in [('episodes.jsonl', ''.join(json.dumps(r,separators=(',',':'))+'\n' for r in result)),
                       ('stats.json', json.dumps(report, indent=2)+'\n')]:
        dst = args.out/name
        if args.weights:
            dst.write_text(body)
        else:
            assert body == dst.read_text(), name
    print('verified', report['issues'], report['correct'])


if __name__ == '__main__':
    main()
