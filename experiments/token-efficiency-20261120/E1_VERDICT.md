# E1: prefix stability — canonicalization — verdict: NO-SHIP (property test PASSES on baseline)

Question (PLAN.md E1): does per-turn mutation of dynamic state in the request
prefix (re-sorted tool keys, re-serialized messages, injected state) bust
upstream KV/prefix caching, and would canonical JSON key ordering on `tools`
and `messages` + stable serialization raise cache hits and cut T_in,uncached?

## Method (`e1_prefix_recorder.py`, runs r0/r1/r2 in `e1-artifacts/`)

No recorded multi-turn bodies exist anywhere (agent-benchmark results dirs
empty; cli-replay never routes through the proxy), so the property test had
to be generated, not replayed. The harness scripts a Future-Messages provider
(read → edit → finish on the frozen general-research fixture — the proven
cli-replay pattern) while recording every request body the REAL `future-code`
binary sends, then measures two layers:

- **Layer A** — what the client actually sends: byte-stability of
  `system`, `tools`, and the `messages` prefix across turns.
- **Layer B** — what the upstream re-renders: the recorded bodies pushed
  through the PRODUCTION `future_huanxin_future_proxy.build_upstream_body`
  (imported module, offline, GLM-5.3 stub).

Self-gates: ≥3 main turns, scripted edit applied to workspace metrics.py,
CLI exit 0, no byte-identical consecutive bodies (history must grow).
All gates green on r1 and r2 (identical results, ~1.3 s per run).

## Result: the prefix is already byte-stable — at BOTH layers

| Property | r1 | r2 |
| --- | --- | --- |
| Layer A system (order + content) | stable | stable |
| Layer A tools (order + content + names) | stable | stable |
| Layer A messages prefix (parsed + bytes) | stable | stable |
| Layer B system | stable | stable |
| Layer B tools serialization | stable | stable |
| Layer B messages prefix (parsed + bytes) | stable | stable |
| tool_use ids missing (uuid4 fallback would fire) | 0 | 0 |

Per-turn sizes (r1): system 1034 chars, tools 16355 chars — identical all
3 turns; messages grow 1 → 3 → 5 with the prior turns' bytes unchanged.

Details that close every candidate instability source:

- **Client zone is disciplined.** The only per-turn difference in the raw
  Layer A prefix is `cache_control: {"type": "ephemeral"}` moving to the
  newest tail block — that is the CLI's incremental cache-breakpoint
  management working as designed, not content mutation. With the annotation
  stripped, the prefix is byte-identical (`messages_prefix_raw_stable: false`
  vs `messages_prefix_bytes_stable: true` in analysis.json documents exactly
  this).
- **Proxy conversion adds no instability.** Layer B wire divergence lands
  exactly at the end of the prior turn's messages array (r0 cross-check:
  common prefix 1724 == expected 1724), i.e. the upstream's rendered prefix
  is a pure extension of the previous turn's.
- **uuid4 fallback (convert_messages line 365) never fires** on real client
  bodies: 0 of 2 tool_use blocks lacked ids (and the count is structural —
  the CLI always sends ids).
- **Thinking blocks cannot destabilize history**: convert_messages handles
  only `text` and `tool_use` in assistant content (lines 361-375); thinking
  blocks are dropped deterministically, so their presence/absence per turn
  changes nothing in the rendered prefix.
- `tool_arguments` (no sort_keys) and `convert_tools` (pass-through parameter
  dicts) are moot: the client sends the same parsed key order every turn, so
  the serialized output is identical anyway (tools_chars equal all turns).

## Why this is NO-SHIP (experiment-gated rule)

PLAN.md E1 no-ship condition, verbatim: "no-ship if the prefix is already
byte-stable (property test passes on baseline) — then the only win is
proxy-side canonicalization, which must clear the same bar on its own."
Both layers are byte-stable, so canonicalization would rewrite bytes that
are already identical turn-over-turn. It cannot move uncached input share,
let alone clear the ≥30% relative-drop ship bar. Shipping sort_keys or
stable serialization would be change without a measured win — exactly what
the experiment-gated rule forbids.

E0's telemetry (cd05048) remains the instrument for the experiments that
target real token mass (E4 tool-result distillation next, then E3, E2).

## Harness note

r0 exposed a harness bug (reused `toolu_fixture` id made the client collapse
the Edit exchange — turns 2/3 byte-identical). Fixed: unique ids per round
(`toolu_e1_r{n}`), a no-identical-bodies gate, and cache-annotation-stripped
comparison reported alongside the raw comparison. r1/r2 are the evidence
runs; the harness is deterministic and re-runnable in ~1.3 s.
