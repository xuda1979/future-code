# Observational replay of coding-agent trajectories

This exercise measures recovery bookkeeping on the action sequences of an existing agent run. The commands, observations and original task outcomes are fixed. The crashes are hypothetical. No model, shell command from a trace, dependency, patch or upstream test is run.

## Source and coverage

We use the public SWE-bench Verified submission for Gemini 3.5 Flash with mini-SWE-agent 2.4.2. Both source revisions are frozen.

- [Submission metadata](https://github.com/SWE-bench/experiments/blob/40f164d5b8f1d249bf95a6df8b74b577fd8e519d/evaluation/verified/20260901_mini-v2.4.2_gemini-3-5-flash/metadata.yaml)
- [Per-instance calls and outcome labels](https://github.com/SWE-bench/experiments/blob/40f164d5b8f1d249bf95a6df8b74b577fd8e519d/evaluation/verified/20260901_mini-v2.4.2_gemini-3-5-flash/per_instance_details.json)
- [Archived trajectories and evaluation reports](https://github.com/SWE-bench/20260901_mini-v2.4.2_gemini-3-5-flash/tree/2f6637a2557da1f7b5f2b583ab7090a077bbeed2)

The submission exposes exactly 441 trajectories, 441 per-instance records and 441 corresponding harness reports. We include them all. Every published label agrees with its archived report, with 359 resolved and no report marked as an infrastructure failure. The remaining 59 of the benchmark's 500 instances are absent from these materials. We neither impute their outcomes nor calculate a new leaderboard score. The sample covers 12 repositories, with 231 tasks from Django. Outcomes are those of the original run.

Each recorded assistant action contains a single bash call. We verify a nonempty command and an instance-local unique call ID. The following tool observation must match this ID. The terminal call instead leads to a submitted exit. There are 19,073 observed tool steps plus 441 terminal submission calls. We retain unsuccessful tool returns because a failed command can still produce a committed observation. The median tape contains 42 calls, with a range of 14 to 127. One task, scikit-learn issue 12585, has 38 reported API calls but 37 recorded actions. We count the latter. All other action counts equal the published API counts.

## Reproduction

Run the commands in this directory using Python 3.10 or later. The first pair uses only the released numbers. The second pair downloads the pinned public data into a separate scratch cache and checks it against those numbers. The final pair regenerates the numerical rows themselves.

```sh
python3 replay_traces.py > /tmp/replayed.json
cmp /tmp/replayed.json summary.json

python3 replay_traces.py --cache /tmp/swe-replay > /tmp/checked.json
cmp /tmp/checked.json summary.json

python3 replay_traces.py --cache /tmp/swe-replay --emit-csv > /tmp/checked.csv
cmp /tmp/checked.csv tasks.csv
```

The downloader uses a streaming tar reader without extracting a checkout. It checks the digest of the labels and of a sorted, compact JSON map from relative member paths to SHA-256 digests for all 882 relevant members. GitHub can recompress a tar archive without changing these member bytes. Only the public task ID and numerical counts are redistributed. The CSV reports source command and tool-message payload lengths in UTF-8 bytes. Retry bytes are the combined length of the commands at the designated failure positions under exact resubmission. They carry no implication about measured network traffic, tokens or money.

## Query and fault model

For a tape of length N, we index slots 1 through N in hindsight. At slot j, the host has committed exactly the prefix through j−1. A committed observation retires its singleton slot. The historical command sequence can be arbitrarily complex, but this projection discards semantic dependencies. It assumes a complete ordered catalog of positions. A live agent would still have to choose its next command.

- **Full scan.** Load the catalog once before each proposal and choose its first unretired position.
- **Audited checkpoint.** Save the first three surviving singleton rows for k = 2, d = 1. Run the repository's proof builder and audit at every load. Restore the serialized checkpoint, check the decoded proof at each reuse attempt and reload when uncertain. Initial loads count. The selected ordinal must match the full scan on every step. This takes ceil(N/3) whole-catalog loads by construction.
- **Host index.** With a guaranteed consecutive prefix and an authoritative committed counter, the next slot is simply counter + 1. This stronger specialized interface needs no catalog load. We check its answers alongside the scan. The general checkpoint has no advantage over this index here.
- **Acknowledged cursor.** Lose volatile coordinator state after the host commits every tenth nonterminal slot, before the local acknowledgement is persisted. The cursor proposes the same position once more. The host recognizes the stable ID, rejects the duplicate without executing anything and returns the current receipt. Charge one proposal slot for this retry. The original suffix then continues unchanged. A separately batched receipt lookup could avoid the retry.

The scan, checkpoint and host index consult the durable host cut and hence share one set of receipt-based outcomes. A whole-catalog load is a logical operation. It excludes access to the committed set, checkpoint serialization, audit CPU, storage bytes and proof-checking costs. Fewer such loads alone do not establish a latency gain.

## Interpretation

Across the complete tapes the checkpoint requires 6,658 catalog loads compared with 19,514 scans. Periodic cursor loss costs 1,711 duplicate proposals. We separately consider each of the 19,073 nonterminal boundaries as a single loss. These positions share trajectories and are not independent samples. Restoring a serialized checkpoint before every choice tests next-position recovery at every boundary. The single-fault totals weight positions, whereas the budget table weights tasks.

The primary cap is 50 proposal slots per task. The receipt-based methods can replay 322 complete tapes within this cap, preserving 280 originally resolved outcomes under identical continuation. The acknowledged cursor can replay 287 complete tapes and preserves 253 such outcomes. A task contributes a retained positive label only if the original submission resolved it and its entire sequence through submission fits the cap. A truncated tape gets no retention credit, even if a prefix might already contain a working patch. The summary also reports caps of 20, 40, 60, 80 and 100. The cursor can reach position j within B slots exactly when j + floor((j−1)/10) ≤ B.

These counts describe the capacity to retain existing successful sequences under an unchanged suffix. They estimate neither model accuracy after interruption nor the probability of real coordinator failure. The fixed-order abstraction makes the load reduction arithmetic. The empirical input is the distribution of observed sequences, command sizes and task outcomes.

## Reported token usage

[meter.csv](meter.csv) contains aggregate numerical fields per task. [meter.py](meter.py) computes the results in [meter.json](meter.json) offline. To recheck the raw data, first populate the cache with the commands above.

~~~sh
python3 meter.py | cmp - meter.json
python3 meter.py --cache /tmp/swe-replay | cmp - meter.json
python3 meter.py --cache /tmp/swe-replay --emit-csv | cmp - meter.csv
~~~

Every recorded action has a reported total. The residual after the reported prompt and completion fields is left unclassified. Cached counts have incomplete coverage and are never added or subtracted. The exact-retry scenario adds the measured usage of every tenth nonterminal action once more. Local receipt reconciliation has no duplicate inference. Only original calls were observed. The maximum gap is a retrospective scan over possible per-task caps. The area over the budget axis counts the total retry exposure of passing tasks, and the area with logarithmic spacing weights equal proportional changes equally.
