"""Independent check of paid batches and retained rows in the 100-edit runs.

The full catalog is reconstructed retrospectively from the visited positions.
We use neither the production decoder nor its certificates. At a snapshot, each
live item has a first proposal (if still unused) and a final proposal. To expose
an item, at least one hit per preceding live item is necessary, and retiring
each preceding item suffices. To expose a fallback behind a live first proposal
requires one more hit. Thus at k=2 at most five rows survive per batch.
"""
from itertools import combinations


def subsets(items):
    for k in range(3):
        for group in combinations(sorted(items), k):
            yield frozenset(group)


def capture(batch, retired):
    kept = []
    earlier = 0
    for rank, i in batch:
        if 2*i in retired:
            continue
        if earlier > 2:
            break
        untried = 2*i+1 not in retired
        if untried:
            kept.append((rank, {2*i, 2*i+1}))
        if earlier + untried <= 2:
            kept.append((rank+1, {2*i}))
        earlier += 1
    assert len(kept) <= 5
    return kept


def sufficient(kept, retired, priority):
    # Any unrecorded competitor before the true winner must be hidden by
    # this prefix. Enumerate every hypothetical live support (projected to
    # prefix atoms) and all bounded exposing tests. Empty sets are allowed.
    prefix = [s for p, s in kept if p < priority]
    assert all(s & retired for s in prefix)
    names = set().union(*prefix)
    hits = [t for t in subsets(names) if all(s & t for s in prefix)]
    return all(any(not (t & d) for t in hits) for d in subsets(names - retired))


def verify(log):
    keys = {i: 2*(rank//2) for rank, i, *_ in log}
    if len(keys) != 100:
        return None
    assert sorted(keys.values()) == list(range(0, 200, 2))
    batches = {str(c): sorted((keys[i], i) for i in range(25*b, 25*b+25))
               for b, c in enumerate((0, 14, 28, 42))}
    snapshots, retired, intervals, last = {}, set(), [], {}
    max_retained = changes = paid = carried = 0
    for t, (rank, i, _, outcome, arrivals, reads, death) in enumerate(log):
        for b in arrivals:
            snapshots[b] = capture(batches[b], retired)
            last[b] = t
        candidates = [(p + int(2*j+1 in retired), j) for b in snapshots
                      for p, j in batches[b] if 2*j not in retired]
        assert min(candidates) == (rank, i)
        forced = {b for b, keep in snapshots.items() if not sufficient(keep, retired, rank)}
        assert set(reads) == forced and len(reads) == len(forced)
        for b in forced:
            intervals.append((b, last[b], t))
            assert last[b] < t
            last[b] = t
            snapshots[b] = capture(batches[b], retired)
        assert all(sufficient(keep, retired, rank) for keep in snapshots.values())
        paid += len(reads)
        current = sum(map(len, snapshots.values()))
        max_retained = max(max_retained, current)
        carried += current
        retired.add(2*i + int(outcome == 'reject'))
        changes += int(death)
    assert len(intervals) == paid and changes == 9
    return dict(mandatory_reads=paid, peak_rows=max_retained, row_steps=carried)
