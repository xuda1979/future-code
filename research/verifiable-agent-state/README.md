# Verifiable State Management for Long-Horizon Agents

**David Hsu · China Mobile Research Institute**

[Verifiable-Agent-State.pdf](Verifiable-Agent-State.pdf) · [Verifiable-Agent-State.tex](Verifiable-Agent-State.tex) · [Offline checker](verify.py) · [Migration results](live/results/summary.json) · [Patch queue](live/choice/results/stats.json)

This research artifact extends the earlier checkpoint study in the same branch. The runtime under study is [Future-Code at c5b103a](https://github.com/xuda1979/future-code/tree/c5b103a3c4badcedfbd6157d16ca205503313aa7). The experiments run outside the production scheduler and admission gates. They do not grant execution authority or provide production crash consistency.

## What the experiments show

- A compact checkpoint admits an independently checkable test for identifying the first live record beyond its original withdrawal budget. A single omitted record suffices to demonstrate ambiguity. A failed certificate, missing dependency information or timeout requires reconciliation.
- With independently arriving batches and cumulative withdrawals, lower bounds on the first possible hidden record give an online policy minimizing paid reads of each batch. This is relative to a specified checkpoint interface. An authoritative committed-prefix index is simpler for the two fixed queues. The specialized index agrees with their receipt-based runs and requires no whole-catalog reads. We separately change the release order in a 100-site maintenance test.
- In 48 dynamic projections of 100 first-parent commits, all 4,288 choices matched the full scan. Including initial construction in the primary projection, the selector read 1,199 rows, the local policy 1,410 and the eager global policy 1,203.
- With the 1.5B model, all five policies finished 32/32 projects within 20 calls. With 16–18 calls, the receipt checkpoint finished 32 and the acknowledgment cursor finished zero. With current-item prompts the checkpoint and full scan used identical tokens, while the checkpoint used 192 whole-catalog reads versus 512.
- In [three 100-edit jobs](live/results/source-summary.json) the checkpoint and full scan each completed two jobs by 110 calls. The acknowledgment cursor completed none by this cutoff. At equal work the checkpoint used 18,934 logical tokens versus 20,463 for Cursor. It advanced immediately after 26/27 interruptions. All six policies produced the same final edits. The original and edited distributions each passed 2,234 upstream tests. Click skipped 21 with one expected failure. Werkzeug excluded 24 server tests.
- The independent checker verifies all 99 paid batch reads in those longer runs. Scan used 1,040, local and eager also used 99 and a full store used zero. Checkpoint storage peaked at 20 retained rows versus 200 in the full store, excluding receipts and metadata. Six decisions in Jinja2 disagree with the simple contiguous ordinal rule.
- On the interleaved patch stream the 0.5B model chose A for every issue, succeeding on 64/128 first choices. Under a budget of 192 slots, both receipt policies completed 128 issues and the cursor completed 113. This tests scheduling under weak first choices.
- The 0.5B model completed 2/32 migrations with only the current item and 31/32 with the dialogue. Two verified examples completed 32/32 at 32,164 logical tokens versus 72,174 for history. The examples treatment was exploratory. Its expected completion under uniformly permuted sites cannot exceed 81.64% for this response table.
- An exploratory finite prompt check identifies 13 input signatures that need no example and four requiring one. The verified response table covers all permutations of the known forms. Replaying forward and reverse order gives 32/32 each. The nominal cost of the forward order including setup is 24,367 tokens. A direct lookup could also return the answers.
- The archived coding traces contain 19,514 actual actions. The reported total of 421,335,905 tokens is observed. The additional 40,333,505 tokens from repeating selected requests are a sensitivity calculation. The patch queue also uses historical execution grades. Neither study produces a new SWE-bench leaderboard score.

## One-command verification

Run commands from this directory with normal Python assertions enabled. The recorded environment used Linux, Python 3.12.16, Node 24.24.0 and a virtualized Intel Xeon Platinum 8573C. The default check needs only the Python standard library. It verifies the recorded service offline and repeats process-death tests on the patch queue. Supply the migration source cache as described below to repeat those coordinator deaths and independent source checks too.

~~~bash
python3 -B verify.py
python3 -B verify.py --long
~~~

The long option reruns the 40,320-order sweep and the 53,965-query stress workload in a temporary directory. Runtime varies. Measured timings in [costs.json](costs.json) are descriptive and excluded from equality comparisons.

## Models and controlled restarts

The frozen migration [protocol](live/protocol.md) is recorded in [deec521](https://github.com/xuda1979/future-code/commit/deec521a0bb5619fd73d25da50744c533b377be4). The [two-example intervention](live/examples-plan.md) followed early observations on the smaller model. See also the [patch protocol](live/choice/design.md) and [position calibration check](live/choice/calibration.md). These are versioned study plans within this repository.

**Local setup.** Use a fresh environment. Only new generations need model files. The historical patch collector uses requests and PyArrow. The migration collector and grader use Ruff. These commands treat third-party code as data. Running upstream tests is a separate, explicit step below.

~~~bash
work=$(mktemp -d)
python3 -m venv "$work/env"
source "$work/env/bin/activate"
python3 -m pip install ruff==0.11.13 requests==2.34.2 pyarrow==25.0.1
python3 live/collect_migrations.py --cache "$work/migrations"
python3 -B verify.py --migration-cache "$work/migrations"
python3 live/choice/download.py "$work/issues"
~~~

**New inference.** Use the official Q4_K_M releases below. The code rejects weights whose SHA-256 does not match [run_live.py](live/run_live.py). The CPU build and single-thread settings are part of the recorded setup. Hardware and numeric kernels may alter greedy outputs. A new directory avoids accidental cache reuse. Downloading the two weights requires about 1.61 GB before the temporary data and runtime.

~~~bash
python3 -m pip install --extra-index-url https://abetlen.github.io/llama-cpp-python/whl/cpu \
  llama-cpp-python==0.3.38 numpy==2.3.5 diskcache==5.6.4 jinja2==3.1.6
curl -fL 'https://huggingface.co/Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF/resolve/f86cb2c1fa58255f8052cc32aeede1b7482d4361/qwen2.5-coder-1.5b-instruct-q4_k_m.gguf' -o "$work/1.5B.gguf"
curl -fL 'https://huggingface.co/Qwen/Qwen2.5-Coder-0.5B-Instruct-GGUF/resolve/ebb2015119c907b064c512bf053e945850b5875f/qwen2.5-coder-0.5b-instruct-q4_k_m.gguf' -o "$work/0.5B.gguf"
export OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 MODEL_MMAP=1
for size in 1.5B 0.5B; do
  python3 -B live/run_live.py --size "$size" --weights "$work/$size.gguf" \
    --cache "$work/migrations" --out "$work/runs"
done
python3 -B live/run_live.py --size 0.5B --examples --weights "$work/0.5B.gguf" \
  --cache "$work/migrations" --out "$work/runs"
python3 -B live/analyze.py --data "$work/runs" --cache "$work/migrations" --with-examples > "$work/metrics.json"
python3 -B live/cold_start.py "$work/runs"
python3 -B live/choice/queue_study.py --issues "$work/issues/issues.jsonl" \
  --weights "$work/0.5B.gguf" --out "$work/queue"
python3 -B live/choice/controls.py --issues "$work/issues/issues.jsonl" \
  --out "$work/queue" > "$work/controls.json"
~~~

The initial live experiments resumed from append-only response ledgers after host memory pressure. Memory mapping was enabled on restart. Only completed, referenced responses and complete episode records enter the published counts. Aborted work and setup time are not billed as successful calls. Elapsed times are per unique completed generation, not end-to-end policy timings. Identical prompt bytes within a model share a frozen response. A logical request always incurs its full input and generated tokens for comparison. Rates average project-level accepted edits per 1,000 logical tokens. Checksums bind the source manifest and request bytes. Checksums alone do not attest to live execution.

The migration controller is killed after commit before acknowledgment at accepted edits 4, 9 and 13. The model service, tool host, prompt state and committed SQLite results survive. Success means 16 exact, statically checked substitutions within 20 attempts. The isolated current-item prompt sees the target name, not a full source file. The [manifest](live/migration_specs.json) pins releases and positions. The [verifier](live/verify_migration.py) compares against safe single-site patches, compiles in memory and rescans the modified files. This is a narrow integration test. It gives no evidence that Ruff needs a model to perform this transformation.

The patch queue contains 128 execution-graded issue pairs, distributed in eight batches and reused in one interleaved stream. A failed first attempt consumes a validation slot and leaves one admissible alternative. The model selects between two existing candidates on the first attempt. No upstream test environment runs here. Reusing the decisions in [controls.py](live/choice/controls.py) isolates the effect of a logit offset fitted to the first 32 inputs without consulting labels. No original issue statements, diffs or third-party weights are included.

## Additional prompt and maintenance experiments

The [finite prompt protocol](live/prompt_plan.md) and [maintenance protocol](live/maintenance.md) describe exploratory follow-ups. Calibration inspects known signatures and labels. The six seed examples and 51 probe cells are charged separately from the execution pass. The results rely on a frozen response per request. Only 13 cells were missing from the original ledger. The second ordering reuses the same records.

The maintenance experiment shares the original sampling rule, but extends it to the first 100 sites in three releases. The first request includes the actual source line. A rejected proposal enables an isolated-name retry. Responses are cached separately from the 16-site experiment. Edits are committed to SQLite as the coordinator works. The final set is checked and materialized into an otherwise identical copy of each distribution. The six policies have separate coordinator runs. Tests are shared only for identical output trees. A policy is charged for a full batch on each initial arrival and each paid read.

Run these commands after the preceding setup. The prompt extension reads the original published response ledger to reproduce its fixed lookup basis. Choose a fresh directory for the trees on every run. Omit the weights from the maintenance driver and point it at the recorded output directory to re-execute the workflow with frozen responses.

~~~bash
python3 -B live/prompt_check.py --weights "$work/0.5B.gguf" --out "$work/runs" > "$work/probes.json"
python3 -B live/routed.py --cache "$work/migrations" --out "$work/runs" > "$work/routes.json"
python3 -B live/maintenance.py --cache "$work/migrations" --trees "$work/trees" \
  --weights "$work/1.5B.gguf" --out "$work/runs"
python3 -B live/maintenance_stats.py "$work/runs" > "$work/extended.json"
~~~

### Upstream regression checks

These optional commands run the pinned packages' own test code. Use a disposable offline test environment with no secrets. The launcher copies the trees, clears the inherited environment, limits plugins, disables Python IP sockets and DNS and permits Unix-domain sockets. The Python guard does not provide OS isolation. We exclude 24 Werkzeug server tests and allow three Python 3.12 deprecation warnings to be reported. Plain assertions are active. We selected the pinned dependency set on unmodified sources. The initial pytest 7.4.4 environment had fixture incompatibilities.

~~~bash
python3.12 -m venv "$work/tests"
python3 -B -c "from live.upstream_check import REQUIREMENTS; print(*REQUIREMENTS.split(), sep=chr(10))" > "$work/test-pins.txt"
"$work/tests/bin/python" -m pip install -r "$work/test-pins.txt"
for tree in original edited; do
  "$work/tests/bin/python" -B live/upstream_check.py "$work/trees/$tree"
done
python3 -B verify.py --migration-cache "$work/migrations" --upstream-python "$work/tests/bin/python"
~~~

## Reading the ledgers

| File | Record |
| --- | --- |
| [Migration calls and runs](live/results/) | One response per distinct model/prompt digest with input, output and elapsed nanoseconds. Step fields are rank, key, outcome, whole-catalog reads and death flag. The extra ledger is exploratory. |
| [Paired analysis](live/analyze.py) | Reconstructs every request, committed prefix and death. Reports paired project bootstrap intervals, discordances, conditional recovery, fixed budgets, distinct generations and per-arm logical token counts. |
| [Finite response matrix](live/results/prompt_results.json) | Per-form digest, correctness and token cost at each context length. [Forward and reverse replay](live/results/routing.json) uses only checked entries. |
| [Long maintenance](live/results/source-summary.json) | [Recorded attempts](live/results/source-runs.json) include rank, site, prompt digest, tool result, arrivals, paid reads and process-death flag. The index check compares the true rank with the next ordinal inferred from a contiguous retired prefix. The [independent oracle](live/maintenance_oracle.py) reconstructs the catalog from completed ranks, derives the retained rows directly and enumerates possible hidden supports at every step. |
| [Upstream baseline](live/results/upstream-original.json) and [patched results](live/results/upstream-edited.json) | Pytest outcomes for the original and final trees. See [launcher](live/upstream_check.py) for all filters and dependency pins. |
| [Cold start](live/cold_start.json) | Five recorded failed attempts at a first item already preclude completion. The bound sums over uniformly randomized starting sites. |
| [Queue results](live/choice/results/) | Logits, grades and input digests per issue. Episode step fields are slot, grade, input, output, batch loads and death flag. One selected A/B token is counted. |
| [Index control](live/index_results.json) | Recomputes ranks directly from the retired prefix, checks initial versus paid reads, and gives equal weight to each unique lexical sequence. |
| [Archived observations](live/traces/README.md) | Reproduction from public original trajectories, checks against harness reports and quantitative replay. No live re-execution of the source agent. |

## Verification mechanisms and supporting experiments

| Implementation | Companion data |
| --- | --- |
| [Checkpoint builder, decoder and checker](state.py) | [Exhaustive small instances, boundary and mutation tests](test_state.py) |
| [Interleaved arrivals](live/cohorts.py) | [Exhaustive schedules](live/cohort_results.json), [price bounds](live/price_results.json), [10,000 randomized checks](live/test_multibatch.py) |
| [Git path history](gitpaths.py) | [Changes](gitpaths.json), [fixed anchors](gitresults.json), [batch projections](live/git_batches.json) |
| [Runtime exercise](fixture.mjs) | [Foundry and compaction results](fixture.json) |
| [Symbolic program adapter](external.py) | [External workload](external.json) |
| [Full recovery sweep](replay.py) | [Order and correlated support results](results.json) |

To regenerate the supporting data in a full checkout, use the following commands. The Git comparison needs full first-parent history. Node uses the surrounding TypeScript sources and a temporary SQLite database. The external program experiment imports a digest-checked generator at the stated revision. The timing script writes machine-specific results to standard output.

~~~bash
python3 -B gitpaths.py --from-git | cmp - gitpaths.json
node fixture.mjs
git diff --exit-code -- fixture.json
curl -fL 'https://raw.githubusercontent.com/jw-chae/memory-repair/35d1dfc729bd62b3902029534ddfda2adfd6a4b9/src/generator.py' -o "$work/generator.py"
python3 -B external.py --generator "$work/generator.py" | cmp - external.json
python3 -B costs.py
~~~

## Manuscript build

The source includes the bibliography and vector figures. Use Tectonic with the IEEEtran bundle or compile twice with a standard TeX distribution that includes IEEEtran, TikZ, AMS packages, booktabs and the PSNFSS fonts.

~~~bash
tectonic Verifiable-Agent-State.tex
~~~
