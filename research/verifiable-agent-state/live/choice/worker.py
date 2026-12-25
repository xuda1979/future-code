"""A disposable coordinator with no access to issue text, choices or grades."""
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from state import Row, first
from live.cohorts import Snapshot, select


def send(message):
    print(json.dumps(message, separators=(',', ':')), flush=True)


def pack(views):
    return {b: [sorted(v.anchor), [[r.rank, sorted(r.support)] for r in v.core]]
            for b, v in views.items()}


def unpack(data):
    return {b: Snapshot(tuple(Row(i, frozenset(s)) for i, s in rows),
                        frozenset(f), 2, 2) for b, (f, rows) in data.items()}


def main(path, arm):
    state = json.loads(path.read_text()) if path.exists() else {'ack': 0, 'views': {}}

    def persist():
        scratch = path.with_suffix('.new')
        scratch.write_text(json.dumps(state))
        scratch.replace(path)

    for line in sys.stdin:
        obs = json.loads(line)
        if 'ack' in obs:
            state['ack'] = obs['ack']
            persist()
            send('ok')
            continue
        reads = []

        def load(b):
            reads.append(b)
            send(['read', b])
            return tuple(Row(i, frozenset(s)) for i, s in json.loads(input()))

        f = frozenset(obs['retired'])
        if arm == 'cursor':
            rank = state['ack']
        elif arm == 'scan':
            rank = min(row.rank for b in obs['blocks'] if (row := first(load(b), f)))
        else:
            views = unpack(state['views'])
            for b in obs['blocks']:
                if b not in views:
                    views[b] = Snapshot.capture(load(b), f, 2, 2)
            result = select(views, f, load)
            rank = result.winner.rank
            state['views'] = pack(result.snapshots)
            persist()
        send(['selected', rank, reads])


if __name__ == '__main__':
    main(Path(sys.argv[1]), sys.argv[2])
