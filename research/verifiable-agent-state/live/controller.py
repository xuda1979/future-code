"""Disposable task coordinator. The independent tool host owns the effects.

A crash occurs after the host commits and before this process sees the reply.
The compact coordinator serializes only a core, its anchor and pending request.
No generated text is evaluated as Python or shell code.
"""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from state import Row, audit, build_proofs, check, decode, first  # noqa: E402


def send(data):
    print(json.dumps(data, separators=(',', ':')), flush=True)


def run(mode, path):
    def checkpoint():
        tmp = path.with_suffix('.next')
        tmp.write_text(json.dumps(state, sort_keys=True))
        tmp.replace(path)

    state = json.loads(path.read_text()) if path.exists() else {'ack': 0}
    for line in sys.stdin:
        obs = json.loads(line)
        if 'ack' in obs:
            state['ack'] = obs['ack']
            checkpoint()
            send('ack')
            continue
        failed = frozenset(obs['retired'])
        count = obs['size']
        reloads = 0
        if mode == 'cursor':
            rank = state['ack']
        elif mode == 'core':
            if 'kept' in state:
                c = tuple(Row(i, frozenset([i])) for i in state['kept'])
                anchor = frozenset(state['anchor'])
                if not anchor <= failed:
                    raise ValueError('non-monotone cut')
                cert = decode(c, failed-anchor, 2, 1)
                if not check(c, failed-anchor, 2, 1, cert):
                    raise ValueError('bad proof')
            else:
                cert = {'exact': False}
            if cert['exact']:
                rank = cert['candidate']
            else:
                send('read')
                rows = json.loads(input())
                live = [Row(i, frozenset([i])) for i in rows if i not in failed]
                c = audit(live, 2, 1, build_proofs(live, 2, 1))
                rank = c[0].rank if c else None
                state.update(kept=[r.rank for r in c], anchor=sorted(failed))
                checkpoint()
                reloads += 1
        else:
            send('read')
            rows = json.loads(input())
            winner = first([Row(i, frozenset([i])) for i in rows], failed)
            rank = winner.rank if winner else None
            reloads += 1
        if rank is None or not 0 <= rank < count:
            raise ValueError('no eligible edit in unfinished task')
        send([rank, reloads])


if __name__ == '__main__':
    run(sys.argv[1], Path(sys.argv[2]))
