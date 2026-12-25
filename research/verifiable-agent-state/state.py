"""Exact recovery of ordered witness identity from a trusted canonical core.

Read-only research oracle. No authority to execute, accept or authorize a task.
Python 3.10+. Atoms are integer names of invalidation domains. Row priorities
are rank labels, not gap-free ordinals of a known-length source list.
"""
from dataclasses import dataclass
from functools import lru_cache
from itertools import chain


@dataclass(frozen=True, order=True)
class Row:
    rank: int
    support: frozenset[int]


def first(rows, failed):
    return next((r for r in rows if r.support.isdisjoint(failed)), None)


def _validate(rows, k, d=None):
    if type(k) is not int or k < 0 or (d is not None and (type(d) is not int or d < 0)):
        raise ValueError("invalid bound")
    prev = None
    for r in rows:
        if type(r.rank) is not int or (prev is not None and r.rank <= prev):
            raise ValueError("rank labels must increase strictly")
        if not isinstance(r.support, frozenset) or any(type(x) is not int for x in r.support):
            raise ValueError("invalid support")
        if d is not None and len(r.support) > d:
            raise ValueError("width exceeded")
        prev = r.rank


def _hitter(edges, k, forbidden, prove=False):
    """Return (transversal, None) or (None, refutation tree if requested)."""
    # Each split uses a still unhit edge. An empty residual edge or an
    # exhausted budget is a terminal refutation, but only if an edge remains.
    def visit(t):
        index = next((i for i, s in enumerate(edges) if s.isdisjoint(t)), None)
        if index is None:
            return t, None
        branches = []
        if len(t) < k:
            for x in sorted(edges[index] - forbidden):
                sol, proof = visit(t | {x})
                if sol is not None:
                    return sol, None
                if prove:
                    branches.append(proof)
        return None, [index, branches] if prove else None
    return visit(frozenset())


def _stream(rows, k, d):
    _validate((), k, d)
    last = None
    for row in rows:
        _validate((row,), k, d)
        if last is not None and row.rank <= last:
            raise ValueError("rank labels must increase strictly")
        yield row
        last = row.rank


def compact(rows, k):
    """One pass in priority order. Retain winners for at most k withdrawals."""
    kept, edges = [], []
    for r in _stream(rows, k, None):
        if _hitter(edges, k, r.support)[0] is not None:
            kept.append(r)
            edges.append(r.support)
    return tuple(kept)


def build_proofs(rows, k, d):
    """One local keep/drop justification per input, discarded after audit."""
    edges = []
    for row in _stream(rows, k, d):
        sol, refute = _hitter(edges, k, row.support, prove=True)
        if sol is None:
            yield [False, refute]
        else:
            edges.append(row.support)
            yield [True, sorted(sol)]


def audit(rows, k, d, proofs):
    """Rebuild from the host's frozen, complete stream. Fail on missing proof,
    extra proof, invalid keep or invalid drop. Raise before publishing a core.
    """
    kept, edges = [], []
    it = iter(proofs)
    for row in _stream(rows, k, d):
        decision, node = _pair(next(it, None))
        if decision is True:
            t = _atoms(node, k)
            if not t.isdisjoint(row.support) or any(t.isdisjoint(s) for s in edges):
                raise ValueError("incorrect keep")
            kept.append(row)
            edges.append(row.support)
        elif decision is not False or not _impossible(node, frozenset(), edges, row.support, k):
            raise ValueError("incorrect drop")
    if any(True for _ in it):
        raise ValueError("extra proof")
    return tuple(kept)


def _inputs(core, failed, k, d):
    core = tuple(core)
    _validate(core, k, d)
    failed = frozenset(failed)
    if any(type(x) is not int for x in failed):
        raise ValueError("invalid failure identifier")
    winner = first(core, failed)
    prefix = [r.support for r in core if winner is None or r.rank < winner.rank]
    return prefix, None if winner is None else winner.rank


def cheap(core, failed, k):
    """Sufficient condition: hit the prefix with ≤k actually failed domains."""
    failed = frozenset(failed)
    p, _ = _inputs(core, failed, k, None)
    return _hitter([s & failed for s in p], k, frozenset())[0] is not None


def decode(core, failed, k, d):
    """Generate a checkable proof of exactness or a counterhistory certificate.

    On ambiguity the candidate is only the core's answer. Reload before use.
    """
    failed = frozenset(failed)
    p, rank = _inputs(core, failed, k, d)
    # First attempt the cheap one-node proof.
    sol, _ = _hitter([s & failed for s in p], k, frozenset())
    if sol is not None:
        return dict(exact=True, candidate=rank, proof=[sorted(sol), []])

    @lru_cache(None)
    def visit(banned):
        hit, refutation = _hitter(p, k, banned, prove=True)
        if hit is None:
            return False, [sorted(banned), refutation]
        children = []
        if len(banned) < d:
            for x in sorted(hit - failed):
                ok, child = visit(banned | {x})
                if not ok:
                    return False, child
                children.append(child)
        return True, [sorted(hit), children]

    exact, proof = visit(frozenset())
    return dict(exact=exact, candidate=rank, proof=proof)


def _pair(node):
    if type(node) is not list or len(node) != 2 or type(node[1]) is not list:
        raise ValueError("malformed proof node")
    return node

def _atoms(seq, budget):
    if (type(seq) is not list or len(seq) > budget or
            any(type(x) is not int for x in seq) or seq != sorted(set(seq))):
        raise ValueError("malformed atom list")
    return frozenset(seq)

def _impossible(node, t, p, disabled, k):
    i, kids = _pair(node)
    if type(i) is not int or not 0 <= i < len(p) or not p[i].isdisjoint(t):
        return False
    xs = sorted(p[i] - disabled) if len(t) < k else []
    return len(kids) == len(xs) and all(
        _impossible(child, t | {x}, p, disabled, k) for x, child in zip(xs, kids))

def check(core, failed, k, d, cert):
    """Independent local proof checker, without solving a hitting-set problem.

    Check against trusted inputs from one epoch. Recompute the candidate here.
    Does not attest that the host supplied a faithful core or failure stream.
    """
    def universal(node, banned):
        raw, kids = _pair(node)
        t = _atoms(raw, k)
        if not t.isdisjoint(banned) or any(t.isdisjoint(s) for s in p):
            return False
        xs = sorted(t - failed) if len(banned) < d else []
        return len(kids) == len(xs) and all(
            universal(child, banned | {x}) for x, child in zip(xs, kids))

    try:
        failed = frozenset(failed)
        p, rank = _inputs(core, failed, k, d)
        if type(cert) is not dict or set(cert) != {"exact", "candidate", "proof"}:
            return False
        if type(cert["candidate"]) is not type(rank) or cert["candidate"] != rank:
            return False
        if cert["exact"] is True:
            return universal(cert["proof"], frozenset())
        if cert["exact"] is False:
            raw, tree = _pair(cert["proof"])
            disabled = _atoms(raw, d)
            universe = set(chain.from_iterable(p))
            return (disabled <= universe and disabled.isdisjoint(failed) and
                    _impossible(tree, frozenset(), p, disabled, k))
        return False
    except (ValueError, KeyError, TypeError, RecursionError, AttributeError):
        return False
