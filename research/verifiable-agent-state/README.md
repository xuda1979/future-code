# 长程智能体的可验证状态管理

**Verifiable State Management for Long-Horizon Agents**  
*When does a compact checkpoint still determine the next witness?*

[论文 PDF（15 页，末页为中文摘要）](Verifiable-Agent-State.pdf) · [独立 LaTeX 源文件](Verifiable-Agent-State.tex) · [判定与核验代码](state.py) · [测试](test_state.py)

本研究从 Future-Code 的版本化证据与上下文压缩出发。原始代码固定在 [c5b103a](https://github.com/xuda1979/future-code/tree/c5b103a3c4badcedfbd6157d16ca205503313aa7)。分支只增加研究目录，未改动调度器、验收条件、生产存储或外部操作权限。英文研究稿暂未署名。

## 具体问题

给定一组按优先级排序的证据记录，每条记录依赖至多 $d$ 个证据源。任一依赖失效，该条记录就失效。系统在压缩时承诺，任意至多 $k$ 个证据源失效后，仍能选出与完整历史相同的第一条有效记录。若实际失效数超过 $k$，系统能否仅凭检查点知道完整历史会选谁？

- **定理 2** 给出充要条件。发生歧义时，只要插入一条被压缩掉的假想记录，就能构造出两段检查点相同、当前答案不同的历史。
- **定理 4** 给出简化判据与完整算法的精确分界。存在二者严格分离的实例，当且仅当 $(k-1)(d-1)\ge 4$。低于分界时，不必为提高覆盖率做第二层搜索。
- **定理 5 与推论 6** 证明在固定顺序、证据只会累积失效、每次回查成本相等、每一步必须答对且仅能观察规范检查点的模型中，遇到第一次歧义再回查即可使回查次数最少。
- **定理 7** 给出规范检查点约束下的复杂度。一般情形为 $\Pi_2^P$ 完全，宽度为 2 时为 NP 完全。

**关键例子**见论文图 1。优先级 6 和 8 的两条证据都可以证明同一结论。撤回两个证据源后，直接使用压缩状态会选优先级 8 的记录，而未压缩的证据目录会选优先级 6。结论正确并不能证明所引证据的身份正确。

## 结果与解释

| 实验 | 观测结果 | 能说明什么 |
| --- | --- | --- |
| 100 次真实 Git 变更，51 个重叠窗口 | $k=2,d=3$ 时保留 179/1,338 条候选记录，可确认 1,007/1,020 个答案 | 文件级只读审阅选择。窗口重叠，不作独立样本推断 |
| Foundry 存储、判定与撤回逻辑 | 256 个撤回集合，8,192 个候选状态与独立规则一致，33 种不同选择对应同一上下文投影 | 主机流程真实执行，提议和验证器返回值由脚本生成 |
| 外部符号生成器，6,000 个程序实例 | $k=1$ 时确认 5,471 次，盲用检查点会出错 122 次 | 评估既有证明能否继续使用，未测模型回答质量 |
| 8 个证据源的 40,320 种撤回顺序 | $k=2$ 时回查 42,192 次，按失效数量回查为 80,640 次 | 每个前缀都与离线动态规划的最小回查数一致 |
| 1,000 条记录的成对依赖压力测试 | $k=8$ 时完整判据回查 4,766 次，前缀判据回查 5,493 次 | 构造负载展示严格差异，不能推算线上分布 |

回查次数与端到端耗时需要分别判断。小目录若已在内存中，直接扫描更快。真实 Git 窗口和外部符号程序上，前缀判据与完整算法的覆盖率相同。论文表 5 给出单机计时和成本公式。没有使用在线模型，没有测量真实任务成功率或生产部署加速。

## Reproduction

Run these commands from this directory in a checkout of the research branch. The Python experiments use only the standard library. The recorded environment used CPython 3.12.16 and Node 24.24.0 on Linux. Keep Python assertions enabled. Use Node 24 for native TypeScript support and SQLite.

```bash
python3 -B -m unittest -v
python3 -B gitpaths.py | cmp - gitresults.json
node fixture.mjs
python3 -B replay.py
git diff --exit-code -- fixture.json results.json
python3 -B costs.py
```

The fixture uses a temporary database and rewrites only its own result file here. It requires the runtime and tests in the enclosing repository. The Python checks can also use the included fixture without Node. The full replay includes the exhaustive schedule sweep and a parameterized search on the long traces and can take several minutes. Timings vary by machine.

To verify the input trace using a checkout with the full parent history, run the following command. The trace stores integer path names, commit IDs and the first parent immediately preceding the sample. Both sides of renames count.

```bash
python3 -B gitpaths.py --from-git | cmp - gitpaths.json
```

For the external experiment, download the unmodified public [generator.py](https://github.com/jw-chae/memory-repair/blob/35d1dfc729bd62b3902029534ddfda2adfd6a4b9/src/generator.py) from Chae et al. The adapter checks its SHA-256 before loading it. No model credentials are involved. The original generator remains in its upstream repository.

```bash
work=$(mktemp -d)
curl --fail --location --silent --show-error \
  https://raw.githubusercontent.com/jw-chae/memory-repair/35d1dfc729bd62b3902029534ddfda2adfd6a4b9/src/generator.py \
  --output "$work/generator.py"
python3 -B external.py --generator "$work/generator.py" | cmp - external.json
```

Compile the self-contained manuscript using Tectonic 0.17 or run XeLaTeX twice. The source contains the figures and bibliography. It uses Noto Serif CJK SC with a Fandol fallback.

```bash
tectonic Verifiable-Agent-State.tex
```

## Smallest runnable example

```python
from state import Row, audit, build_proofs, check, decode

h = [Row(p, frozenset(s)) for p, s in
     [(2, {6, 14}), (4, {6, 16}), (6, {6, 20}), (8, {13, 21})]]
k, d = 1, 2
core = audit(h, k, d, build_proofs(h, k, d))
for failed in ({14, 99}, {14, 16}):
    result = decode(core, failed, k, d)
    assert check(core, failed, k, d, result)
    print(result["candidate"] if result["exact"] else "reload")
# 4
# reload
```

**Trust boundary.** The host supplies a complete ordered stream, authentic withdrawal history and a consistent epoch. Rank labels are opaque priorities with insertable gaps. The decoder knows no exact history length or hidden grammar. The checkers validate combinatorial evidence and cannot attest to missing inputs. A checked ambiguity proof still requires reload. A checked exact answer with candidate `None` means no surviving record. Never interpret either as permission for external effects. Restored dependencies, reordered priorities and changed authority rules require a new snapshot under this model.

| Artifact | Purpose |
| --- | --- |
| [state.py](state.py) | Streaming build, proof generation, independent checks and query decoding |
| [test_state.py](test_state.py) | Exhaustive small catalogs, mutation testing, boundary examples and regressions |
| [fixture.mjs](fixture.mjs) · [fixture.json](fixture.json) | Pinned runtime experiment and all 256 masks |
| [gitpaths.py](gitpaths.py) · [gitpaths.json](gitpaths.json) · [gitresults.json](gitresults.json) | Real edit order, prescribed review selection and window sensitivity |
| [external.py](external.py) · [external.json](external.json) | Public symbolic program adaptation and regime-level results |
| [replay.py](replay.py) · [results.json](results.json) | Snapshot, priority, schedule and paired-dependency experiments |
| [costs.py](costs.py) · [costs.json](costs.json) | Descriptive in-memory timings and proof lengths |
