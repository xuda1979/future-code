# E5 design — phase-routed reasoning + host ledgers (measured before building)

## What the probes established (2026-11-23, direct upstream probes)

1. GLM-5.3 accepts `reasoning_effort` (low/default/high/max all HTTP 200).
2. The lever does NOT bite reliably on T_out:
   - Pinned prompt, n=3 per arm, 4096 budget: completion-token means
     low 1412 (sd 189) vs default 1368 (sd 189) vs high 1207 (sd 375).
     No monotone effect; deltas << spread.
   - Hard diagnosis prompt (NAT idle-timeout ConnectionError): `low`
     burned MORE reasoning chars (26,179, hit the cap, no answer) than
     default (22,143, answered correctly). Effort=low on a
     reasoning-bound turn *degrades* both T_out and completion.
3. The proxy forwards thinking/reasoning params only for GLM-5.2
   (`is_glm52`); GLM-5.3 live sessions get NO reasoning params — live
   T_out today is the model's default reasoning mode, which is 65–79%
   of output chars on real repair tasks.
4. T_out composition (E2 A/B telemetry, 24 trials): thinking 65–79%,
   tool args ~26% (Edit 15.6k chars/21 calls, Bash 32.8k/49, Read
   8k/103), prose ~5%.

## Design consequences

**Sub-lever 1 — per-turn effort routing: implement exactly as the plan
specifies, binary, env-gated, and let the A/B decide.** The probes say
the expected value is low, but the plan's ship bar (T_out −30% +
completion parity INCLUDING a diagnosis fixture) is the decision
procedure, and probe n=3 is not the live contract. Implementation:

- Proxy: forward `reasoning_effort` for GLM-5.3 too (from
  `output_config.effort`), env-gated `HUANXIN_GLM53_SEND_REASONING_PARAMS`
  (default OFF) — mirrors the existing 5.2 wiring at lines 1109–1118.
  No effort default injection for 5.3 (unlike 5.2's "max"): absence of
  output_config.effort means "don't send the param" so the ON arm's
  behavior is fully host-controlled.
- CLI: per-request effort already resolves through
  `resolveAppliedEffort` → `output_config.effort`. A tiny env-gated
  router (`FUTURE_CODE_ROUTINE_EFFORT`, default unset): when set (e.g.
  `low`), requests whose conversation-so-far contains no failure signal
  (no errored tool_result in visible history) send
  `output_config.effort=<value>`; requests after a failure signal fall
  through to the existing chain — which for GLM-5.3 (unknown 1P model)
  resolves to `high`, i.e. explicit escalation. Verified by request
  capture: OFF-arm CLI sends `effort: high` (proxy strips it: upstream
  sees nothing — byte-identical to E2/E3/E4 baselines); ON-arm CLI
  sends `effort: low` (router) or `high` (escalation), and the ON-arm
  proxy forwards it. This is the BOUNDED_DELIBERATION semantic as a
  binary, not a 3-tier router (memory: "don't implement 3-tier elastic
  execution").

**Sub-lever 2 — hunk edits: NOT implemented in E5.** The measured Edit
overhead is 15.6k chars over 24 trials (~650/trial) — <2% of T_out.
The plan lists it as a separate sub-experiment with its own bar; at
this magnitude it cannot move T_out −30% and does not justify a new
edit-input surface (with its own repair-retry risk). Recorded here as
a deliberate deferral with the measurement that justifies it.

**Sub-lever 3 — host-generated control ledgers: NOT applicable to the
live A/B contract.** The general-research fixture sessions write no
events.jsonl/STATUS.md via the LLM (changed_paths across all 24 E2
trials: only the 4 case files). There is nothing to move to host
hooks in this contract; the lever targets long-running goal sessions,
which is a different (future) experiment.

## A/B contract (per PLAN.md E5)

- Harness: `e5_live_ab.py`, same shape as E2's — same 4 repair cases ×
  3 reps × 2 arms, interleaved, fresh git repo per trial, external
  checker, out-of-scope guard, E0 telemetry, distillation OFF both
  arms, lazy-tools OFF both arms (isolate the E5 lever).
- PLUS the diagnosis fixture (hard gate): a 5th case with a seeded
  cross-module bug requiring root-cause reasoning (symptom in module A,
  cause in module B; fix in B is the only accepted answer). Completion
  on this fixture is a hard gate — the plan says escalation must still
  engage.
- Arms: off = plain binary (current behavior); on = same binary +
  `FUTURE_CODE_ROUTINE_EFFORT=low` + proxy
  `HUANXIN_GLM53_SEND_REASONING_PARAMS=1`.
- Metrics: T_out per accepted task (primary), non-payload output share;
  guards: completion parity incl. diagnosis fixture (hard), foundry
  suite, requests/trial, wall time.
- Ship bar: T_out −30% AND full completion parity INCLUDING diagnosis.

## Expected outcome (honest prior)

NO-SHIP. The probes predict the effort lever doesn't reduce GLM-5.3
T_out on the live contract and may hurt the diagnosis fixture. The A/B
still runs because (a) the plan mandates the live arm for this exact
question, (b) probe n=3 on two prompts is weaker evidence than the
24-trial contract, and (c) a measured negative with the diagnosis
fixture evidence closes the blueprint-E line with the same rigor as
E1/E3.
