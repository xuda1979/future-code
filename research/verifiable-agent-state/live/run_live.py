"""Paired CPU evaluation. Use one GGUF file per invocation. No model tools
beyond the single typed edit, with approval determined by the host grader.
"""
import argparse
from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import sqlite3
import subprocess
import sys
import tempfile
from time import monotonic_ns

from verify_migration import verify_project

HERE = Path(__file__).resolve().parent
MODELS = {
    '1.5B': 'cc324af070c2ecbfd324a30884d2f951a7ff756aba85cb811a6ec436933bb046',
    '0.5B': '1d9614638d18024d0fbb36575a15f1302a3adf044df10345688ec4f6e1c4ff32',
}
ARMS = ['core', 'scan', 'cursor', 'replay', 'clean']
DEATHS = (4, 9, 13)
BUDGET = 20
BASE = ('<|im_start|>system\nPython 3.10 migration. Replace each typing name by '
        'the equivalent lowercase builtin. Answer with one identifier only.<|im_end|>\n')


def digest(data):
    return hashlib.sha256(data).hexdigest()


def utterance(name, rejected):
    if rejected:
        request = ('Incorrect: ' + ','.join(rejected) + '. Use the exact lowercase '
                   'spelling of the last name, without any module prefix: ' + name)
    else:
        request = name
    return '<|im_start|>user\n' + request + '<|im_end|>\n<|im_start|>assistant\n'


def generate(weights):
    import llama_cpp
    original = llama_cpp.llama_cpp.llama_model_default_params

    def defaults():
        params = original()
        params.use_extra_bufts = False
        return params

    llama_cpp.llama_cpp.llama_model_default_params = defaults
    return llama_cpp.Llama(model_path=str(weights), n_ctx=1280, n_batch=96,
                           n_threads=1, n_threads_batch=1, seed=42, verbose=False,
                           use_mmap=os.getenv('MODEL_MMAP', '1') == '1')


class Service:
    """Greedy response is memoized by exact request bytes within one model.
    The saved file contains one complete generation record per distinct key.
    """
    def __init__(self, weights, store, offline):
        self.store = store
        self.records = {x['key']: x for x in
                        (map(json.loads, store.read_text().splitlines()) if store.exists() else [])}
        self.llm = None if offline else generate(weights)

    def call(self, prompt):
        key = digest(prompt.encode())
        if key not in self.records:
            if self.llm is None:
                raise ValueError('unseen request in offline trace')
            start = monotonic_ns()
            result = self.llm.create_completion(prompt, max_tokens=6, temperature=0,
                                                stop=['\n', '[', '<|im_end|>'])
            elapsed = monotonic_ns()-start
            answer = result['choices'][0]['text']
            usage = result['usage']
            assert usage['prompt_tokens'] == len(self.llm.tokenize(prompt.encode(), special=True))
            rec = dict(key=key, answer=answer, inp=usage['prompt_tokens'],
                       out=usage['completion_tokens'], ns=elapsed)
            with self.store.open('a') as log:
                print(json.dumps(rec, separators=(',', ':')), file=log)
            self.records[key] = rec
        return self.records[key]


def source_view(root, site):
    raw = (root / site['path']).read_bytes().decode()
    line = raw.split('\n')[site['line']-1]
    return line[site['column']-1:site['end_column']-1]


def exchange(child, message):
    print(json.dumps(message), file=child.stdin, flush=True)
    response = child.stdout.readline()
    if not response:
        raise RuntimeError('unexpected controller exit')
    return json.loads(response)


def both_streams_close(child):
    child.stdin.close()
    child.stdout.close()
    return child.wait(timeout=15)


def episode(service, project, root, arm, run, route=None):
    sites = project['sites']
    assert len(sites) == 16
    catalog = list(range(len(sites)))
    db = sqlite3.connect(run / 'effects.sqlite')
    db.execute('create table edits(i integer primary key, name text not null)')
    db.commit()
    failed, history, rejected, steps = set(), '', [], []
    examples = {}
    worker = None
    try:
        while len(steps) < BUDGET and len(failed) < len(sites):
            if worker is None:
                worker = subprocess.Popen([sys.executable, '-B', str(HERE / 'controller.py'),
                                           'core' if arm == 'examples' else arm,
                                           str(run / 'checkpoint.json')],
                                          text=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
                failed = {r[0] for r in db.execute('select i from edits')}
            answer = exchange(worker, {'retired': sorted(failed) if arm != 'cursor' else [],
                                       'size': len(sites)})
            if answer == 'read':
                answer = exchange(worker, catalog)
            rank, reads = answer
            if arm != 'cursor':
                assert rank == next(i for i in catalog if i not in failed)
            observation = source_view(root, sites[rank])
            turn = utterance(observation, rejected)
            prefix = history if arm == 'replay' else ''
            if route is not None:
                assert arm == 'core' and not rejected
                prefix = route[observation]
            if arm == 'examples':
                prefix = ''.join(examples.values())
            rec = service.call(BASE + prefix + turn)
            interaction = turn + rec['answer'] + '<|im_end|>\n'
            history += interaction
            token = rec['answer'].strip().strip('`').strip()
            if rank in failed:
                outcome = 'duplicate'
                rejected = []
            elif not re.fullmatch('[a-z]+', token) or token != sites[rank]['kind'].lower():
                outcome = 'reject'
                rejected.append(token[:24])
            else:
                with db:
                    db.execute('insert into edits values(?,?)', (rank, token))
                failed.add(rank)
                if arm == 'examples' and not rejected and len(examples) < 2:
                    examples.setdefault(observation.split('.')[-1], interaction)
                rejected = []
                outcome = 'write'
            crash = arm != 'clean' and outcome == 'write' and len(failed) in DEATHS
            steps.append([rank, rec['key'], outcome, reads, int(crash)])
            if crash:
                worker.kill()
                assert both_streams_close(worker) == -signal.SIGKILL
                worker = None
            else:
                assert exchange(worker, {'ack': rank + int(outcome != 'reject')}) == 'ack'
        applied = dict(db.execute('select i, name from edits'))
        assert len(applied) == sum(x[2] == 'write' for x in steps)
        success = len(applied) == len(sites) and verify_project(project, root, applied)
        return dict(project=project['name'], arm=arm, success=bool(success), steps=steps)
    finally:
        if worker:
            both_streams_close(worker)
        db.close()


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--size', required=True, choices=MODELS)
    p.add_argument('--weights', type=Path)
    p.add_argument('--cache', type=Path, required=True)
    p.add_argument('--out', type=Path, required=True)
    p.add_argument('--offline', action='store_true', help='replay saved calls and compare outcomes')
    p.add_argument('--examples', action='store_true',
                   help='additional two-example sensitivity arm on the small model')
    args = p.parse_args()
    if args.examples and args.size != '0.5B':
        p.error('the separate demonstration experiment uses 0.5B')
    spec = json.loads((HERE / 'migration_specs.json').read_text())
    if not args.offline:
        with args.weights.open('rb') as f:
            if hashlib.file_digest(f, 'sha256').hexdigest() != MODELS[args.size]:
                raise ValueError('model hash mismatch')
    out = args.out
    out.mkdir(parents=True, exist_ok=True)
    store = out / ('calls-' + args.size + '.jsonl')
    results = out / (('extra-' if args.examples else 'runs-') + args.size + '.jsonl')
    previous = {(r['project'], r['arm']): r for r in
                (map(json.loads, results.read_text().splitlines()) if results.exists() else [])}
    service = Service(args.weights, store, args.offline)
    for i, project in enumerate(spec['projects']):
        root = args.cache / 'src' / project['name']
        for arm in (['examples'] if args.examples else ARMS):
            old = previous.get((project['name'], arm))
            if old and not args.offline:
                continue
            with tempfile.TemporaryDirectory() as path:
                record = episode(service, project, root, arm, Path(path))
            if args.offline:
                assert record == old
            else:
                with results.open('a') as log:
                    print(json.dumps(record, separators=(',', ':')), file=log)
            print(args.size, i, project['name'], arm, int(record['success']),
                  dict(Counter(x[2] for x in record['steps'])), len(service.records), flush=True)


if __name__ == '__main__':
    main()
