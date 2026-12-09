"""qrag command-line interface.

Subcommands:
  search   <query>            ranked hits (human or --json)
  context  <query>            the leak-safe prompt block models consume
  serve    [--host --port]    HTTP API (/search, /context, /health)
  coverage                    API-coverage report vs benchmark requirement list
  leakcheck --bench PATH...   prove docs don't reproduce benchmark text
  stats                       doc counts per kind

Designed to be separable: install via `pip install -e .` and depend on any
sibling project by importing `qrag` or by POSTing to the server.
"""
from __future__ import annotations

import argparse
import json
import sys

from .library import Library, get_library


def _load_lib(args) -> Library:
    paths = args.knowledge or None
    return get_library(paths)


def cmd_search(args) -> int:
    lib = _load_lib(args)
    hits = lib.search(args.query, k=args.k, precision=not args.raw)
    if args.json:
        print(json.dumps([h.to_dict() for h in hits], indent=2, ensure_ascii=False))
    else:
        for i, h in enumerate(hits, 1):
            print(f"{i}. [{h.score:.2f}] ({h.doc.kind}) {h.doc.title}  <{h.doc.id}>")
    return 0


def cmd_context(args) -> int:
    lib = _load_lib(args)
    print(lib.context(args.query, k=args.k, max_chars=args.max_chars,
                      precision=not args.raw))
    return 0


def cmd_coverage(args) -> int:
    lib = _load_lib(args)
    rep = lib.coverage(args.api_file)
    if args.json:
        print(json.dumps(rep, indent=2))
    else:
        print(f"API coverage: {rep['covered']}/{rep['required']} = {rep['rate']*100:.1f}%")
        if rep["missing"]:
            print("MISSING:", ", ".join(rep["missing"]))
    return 0 if rep["rate"] >= args.min_rate else 1


def cmd_leakcheck(args) -> int:
    lib = _load_lib(args)
    rep = lib.leakcheck(args.bench)
    if args.json or True:
        print(json.dumps(rep, indent=2))
    if not rep["clean"]:
        print(f"LEAK: {len(rep['violations'])} violation(s)", file=sys.stderr)
        return 1
    print(f"CLEAN: {rep['docs_checked']} docs vs {rep['benchmark_items']} benchmark items",
          file=sys.stderr)
    return 0


def cmd_stats(args) -> int:
    lib = _load_lib(args)
    print(json.dumps(lib.stats(), indent=2))
    return 0


def cmd_serve(args) -> int:
    from .server import serve
    serve(host=args.host, port=args.port, knowledge=args.knowledge)
    return 0


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog="qrag", description="Qiskit quantum knowledge RAG")
    ap.add_argument("--knowledge", nargs="*", default=None,
                    help="knowledge dirs/files (default: bundled knowledge/)")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("search", help="ranked retrieval")
    p.add_argument("query")
    p.add_argument("-k", type=int, default=5)
    p.add_argument("--json", action="store_true")
    p.add_argument("--raw", action="store_true",
                   help="unfiltered BM25 (skip precision gating)")
    p.set_defaults(func=cmd_search)

    p = sub.add_parser("context", help="leak-safe prompt block")
    p.add_argument("query")
    p.add_argument("-k", type=int, default=5)
    p.add_argument("--max-chars", type=int, default=4000)
    p.add_argument("--raw", action="store_true",
                   help="unfiltered BM25 (skip precision gating)")
    p.set_defaults(func=cmd_context)

    p = sub.add_parser("serve", help="HTTP API")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=8770)
    p.set_defaults(func=cmd_serve)

    p = sub.add_parser("coverage", help="API coverage vs benchmark requirements")
    p.add_argument("--api-file", default=None)
    p.add_argument("--min-rate", type=float, default=0.95)
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=cmd_coverage)

    p = sub.add_parser("leakcheck", help="benchmark leakage proof")
    p.add_argument("--bench", nargs="+", required=True,
                   help="benchmark jsonl file(s) to check against")
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=cmd_leakcheck)

    p = sub.add_parser("stats", help="library stats")
    p.set_defaults(func=cmd_stats)
    return ap


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
