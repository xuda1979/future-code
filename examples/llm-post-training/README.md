# LLM post-training adapter

Project-owned domain adapter mirroring `adapters/chip-verification/`. The
future-code core stays domain-generic (no training policy in the kernel);
every invariant, threshold, and command below is project-authored config.

## Modules

| Module | Role |
| --- | --- |
| `plan.py` | Config audit contract: validates the project's audit JSON, parses the run config, checks invariants (unique `output_dir`, `bf16`/`fp16` flags, baseline drift). |
| `verify.py` | Pre-launch smoke gate CLI: config check + declared micro-run (`max_steps=3`-style) with budgets; exit 0 = safe to launch. |
| `evidence.py` | Rank-deduplicated telemetry: N identical per-rank tracebacks collapse to the root-cause one; scalar metrics summarize into a bounded JSON health receipt. |
| `runner.py` | Resident watchdog: supervises a job in its own process group, aborts on NaN/Inf, grad-norm spikes (>10x rolling median), metric flatlines (NCCL hang), or timeout; snapshots diagnostics. |
| `gates.py` | Tiered verification (L0-L3) over `src/harness/foundry/prepared_commands.py`. A failing tier short-circuits later tiers: a typo costs 3 seconds, not a cold model load. |

## Usage

```bash
# Audit config only (fast, no job)
python adapters/llm-post-training/verify.py --audit audit/sft-qwen.json --project . --config-only

# Full pre-launch gate: config audit + micro-run smoke
python adapters/llm-post-training/verify.py --audit audit/sft-qwen.json --project .

# Tiered gates (see examples/llm-post-training/gates.example.json)
python adapters/llm-post-training/gates.py --config gates.json --project . --stop-after L1

# Supervised resident run (L3): blocks, wakes on trip/milestone/exit
python adapters/llm-post-training/runner.py --audit audit/sft-qwen.json --project . \
  --argv-json '["python", "train.py", "--config", "configs/sft_qwen.yaml"]' \
  --log runs/current/train.log
```

## Gate tiers

| Tier | Target | What runs | Catches |
| --- | --- | --- | --- |
| L0 | < 3s, CPU | lint + config schema + collator/reward unit tests | typos, bad config keys, broken chat templates |
| L1 | < 20s, 1 GPU | 2-layer/64-dim surrogate config, 2 train/eval/save steps | shape mismatches, advantage broadcasting, optimizer wiring |
| L2 | 45-90s, target GPUs | `verify.py` micro-run with full weights + FSDP/DeepSpeed | VRAM OOMs, NCCL mismatches, checkpoint sharding bugs |
| L3 | async | `runner.py` supervised run | divergence at step 200, NaN loss, NCCL hangs — without polling turns |

## Tests

```bash
python3 -m unittest discover -s tests/llm-post-training -p "test_*.py" -v
node --experimental-strip-types --test tests/foundry/lesson-ledger.test.ts
```
