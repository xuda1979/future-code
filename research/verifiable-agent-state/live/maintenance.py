"""Paired longer runs. Requires Ruff and the three pinned sdists, see README."""
import argparse
import hashlib
import json
from pathlib import Path
import signal
import sqlite3
import subprocess
import sys
import tarfile
import tempfile

from collect_migrations import archive, discover, sources, SPEC
from run_live import (BASE, MODELS, Service, both_streams_close, digest,
                      exchange, utterance)
from verify_migration import ruff_binary, verify_project

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
from live.cohorts import Snapshot, frontier, select
from state import Row

NAMES = ['click', 'jinja2', 'werkzeug']
MODES = ['core', 'scan', 'eager', 'local', 'cursor', 'store']
BIRTH = (0, 14, 28, 42)


def output(data):
    print(json.dumps(data, separators=(',', ':')), flush=True)


def decode_rows(data):
    return tuple(Row(i, frozenset(s)) for i, s in data)


def encode_rows(rows):
    return [[r.rank, sorted(r.support)] for r in rows]


def worker(path, mode):
    def load(name):
        output(['read', name])
        return decode_rows(json.loads(input()))

    def compact(rows):
        return Snapshot.capture(rows, failed, 2, 2)

    saved = json.loads(path.read_text()) if path.exists() else {}
    views = {b: Snapshot(decode_rows(c), frozenset(a), 2, 2)
             for b, (c, a) in saved.get('views', {}).items()}
    store = {b: decode_rows(c) for b, c in saved.get('store', {}).items()}
    pending = saved.get('pending')
    for line in sys.stdin:
        obs = json.loads(line)
        failed = frozenset(obs['retired'])
        born = {b: decode_rows(c) for b, c in obs['born'].items()}
        if mode in ('cursor', 'store'):
            store.update(born)
            pools = store.values()
        elif mode == 'scan':
            pools = [born[b] if b in born else load(b) for b in obs['available']]
        else:
            views.update({b: compact(c) for b, c in born.items()})
            if mode == 'core':
                decision = select(views, failed, load)
                views = decision.snapshots
            else:
                cutoff = min((r.rank for v in views.values() for r in v.core
                              if not r.support & failed), default=float('inf'))
                if mode == 'local':
                    cutoff = float('inf')
                for b, v in views.items():
                    if frontier(v, failed) < cutoff:
                        views[b] = compact(load(b))
            pools = [s.core for s in views.values()]
        if mode == 'cursor' and pending is not None:
            rank = pending
        else:
            rank = min(r.rank for rows in pools for r in rows if not r.support & failed)
        if mode == 'core':
            assert decision.winner.rank == rank
        saved = dict(views={b: [encode_rows(v.core), sorted(v.anchor)] for b, v in views.items()},
                     store={b: encode_rows(c) for b, c in store.items()},
                     pending=rank if mode == 'cursor' else None)
        path.write_text(json.dumps(saved))
        output(['send', rank])
        if json.loads(input()) != 'ack':
            raise ValueError('expected receipt')
        pending = saved['pending'] = None
        path.write_text(json.dumps(saved))
        output('ok')


def source(cache, project, work):
    data = archive(project, cache)
    files = sources(project, data)
    sites = discover(files, ruff_binary(cache), limit=100)
    assert len(sites) == 100 and sites[:16] == project['sites']
    p = dict(project, sites=sites,
             files={s['path']: digest(files[s['path']]) for s in sites})
    clean = work / 'original' / p['name']
    edited = work / 'edited' / p['name']
    with tarfile.open(cache / 'sdists' / p['filename']) as tf:
        for entry in tf:
            if not entry.isfile():
                continue
            parts = Path(entry.name).parts[1:]
            if not parts or '..' in parts or Path(*parts).is_absolute():
                raise ValueError('unsafe entry')
            raw = tf.extractfile(entry).read()
            for root in (clean, edited):
                target = root.joinpath(*parts)
                target.parent.mkdir(exist_ok=True, parents=True)
                target.write_bytes(raw)
    return p, clean, edited


def plan(p, root):
    batches = {str(i): [] for i in BIRTH}
    requests = {}
    sites = p['sites']
    order = sorted(range(100), key=lambda i: (sites[i]['path'], sites[i]['line']))
    for j, i in enumerate(order):
        site = sites[i]
        batch = batches[str(BIRTH[i//25])]
        line = (root / site['path']).read_bytes().decode().split('\n')[site['line']-1]
        target = line[site['column']-1:site['end_column']-1]
        for retry in (0, 1):
            rank = 2*j + retry
            batch.append(Row(rank, frozenset([2*i] if retry else [2*i, 2*i+1])))
            message = target if retry else 'Line: '+line.strip()+'\nReplace: '+target
            requests[rank] = i, BASE + utterance(message, [])
    return batches, requests


def episode(mode, service, p, root, temp):
    batches, requests = plan(p, root)
    db = sqlite3.connect(temp / 'ledger.sqlite')
    db.execute('create table receipts(atom integer primary key, replacement text)')
    available, steps = {}, []
    child = None
    applied = {}
    try:
        while len(applied) < 100:
            if child is None:
                child = subprocess.Popen([sys.executable, '-B', __file__, 'worker',
                                          str(temp / 'state.json'), mode],
                                         stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
            retired = {r[0] for r in db.execute('select atom from receipts')}
            born = {b: c for b, c in batches.items() if int(b) == len(applied) and b not in available}
            available.update(born)
            obs = dict(retired=sorted(retired), available=list(available),
                       born={b: encode_rows(c) for b, c in born.items()})
            reads = []
            what, arg = exchange(child, obs)
            while what == 'read':
                reads.append(arg)
                what, arg = exchange(child, encode_rows(available[arg]))
            rank = arg
            expected = min(r.rank for c in available.values() for r in c if not r.support & retired)
            repeat = mode == 'cursor' and steps and steps[-1][-1]
            assert what == 'send' and rank == (steps[-1][0] if repeat else expected)
            i, prompt = requests[rank]
            rec = service.call(prompt)
            token = rec['answer'].strip().strip('`').strip()
            if i in applied:
                assert repeat
                effect = 'duplicate'
            elif token == p['sites'][i]['kind'].lower():
                effect = 'write'
                with db:
                    db.execute('insert into receipts values(?,?)', (2*i, token))
                applied[i] = token
            elif rank % 2 == 0:
                effect = 'reject'
                with db:
                    db.execute('insert into receipts values(?,NULL)', (2*i+1,))
            else:
                effect = 'stop'
            death = effect == 'write' and len(applied) in range(10, 100, 10)
            steps.append([rank, i, rec['key'], effect, list(born), reads, death])
            if death:
                child.kill()
                assert both_streams_close(child) == -signal.SIGKILL
                child = None
            else:
                assert exchange(child, 'ack') == 'ok'
            if effect == 'stop':
                break
    finally:
        if child:
            both_streams_close(child)
        db.close()
    return steps, applied


def materialize(p, root, edited, applied):
    if len(applied) == 100:
        assert verify_project(p, root, applied, count=100)
    for i, token in applied.items():
        s = p['sites'][i]
        path = edited / s['path']
        lines = path.read_bytes().decode().split('\n')
        line = lines[s['line']-1]
        lines[s['line']-1] = line[:s['column']-1] + token + line[s['end_column']-1:]
        path.write_bytes('\n'.join(lines).encode())
    return {path: digest((edited / path).read_bytes()) for path in sorted(p['files'])}


def main():
    ap = argparse.ArgumentParser()
    for opt in ('cache', 'trees', 'out', 'weights'):
        ap.add_argument('--'+opt, type=Path, required=opt != 'weights')
    args = ap.parse_args()
    if args.weights:
        with args.weights.open('rb') as f:
            assert hashlib.file_digest(f, 'sha256').hexdigest() == MODELS['1.5B']
    args.out.mkdir(exist_ok=True, parents=True)
    args.trees.mkdir(parents=True)
    results = {}
    service = Service(args.weights, args.out / 'source-calls.jsonl', not args.weights)
    for name in NAMES:
        project = next(p for p in json.loads(SPEC.read_text())['projects'] if p['name'] == name)
        p, root, edited = source(args.cache, project, args.trees)
        results[name] = {'modes': {}}
        for mode in MODES:
            with tempfile.TemporaryDirectory() as tmp:
                steps, applied = episode(mode, service, p, root, Path(tmp))
            results[name]['modes'][mode] = steps
            if mode == 'core':
                original = applied
                results[name]['modified'] = materialize(p, root, edited, applied)
            else:
                assert original == applied
            print(name, mode, len(steps), len(applied), len(service.records), flush=True)
    data = json.dumps(results, separators=(',', ':')) + '\n'
    dest = args.out / 'source-runs.json'
    if args.weights:
        dest.write_text(data)
    else:
        assert data == dest.read_text()


if __name__ == '__main__':
    if sys.argv[1:2] == ['worker']:
        worker(Path(sys.argv[2]), sys.argv[3])
    else:
        main()
