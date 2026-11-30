#!/usr/bin/env python3
"""Exact finite-state comparison and paired simulation of the crystallization model."""
from __future__ import annotations

import argparse
from dataclasses import asdict, dataclass, replace
from functools import cache
import json
import math
import random
import statistics
from typing import NamedTuple


class State(NamedTuple):
    remaining: int
    phase: str = "draft"
    scope: int = 0  # same-module, leased dependency, workspace-wide
    split: bool = False
    constraint: bool = False
    deferred: bool = False
    seen_failure: bool = False


@dataclass(frozen=True)
class Scenario:
    name: str
    modules: int
    dependency: float
    failure: float
    melt: float
    cross: float
    rework: float
    roam: float


SCENARIOS = (
    Scenario("modular", 12, 0.16, 0.12, 0.15, 0.045, 0.075, 0.30),
    Scenario("coupled", 16, 0.40, 0.16, 0.21, 0.10, 0.11, 0.44),
    Scenario("weakly-specified", 12, 0.28, 0.28, 0.32, 0.075, 0.14, 0.42),
)
ACTIONS = ("freeze", "split", "expand", "shrink", "verify", "rollback", "defer", "add_constraint")
ARMS = ("roam", "fixed", "progressive", "greedy", "optimal", "no_scope_lease", "no_constraint")
TERMINAL_PER_MODULE = 18000
TOKEN_PER_SECOND = 50


class Loss(NamedTuple):
    probability: float
    cost: float
    tokens: float
    after: int


class Estimate(NamedTuple):
    tokens: float
    check_ms: float
    costs: tuple[Loss, ...]  # melt, cross-module repair, local rework, roaming
    transitions: tuple[tuple[float, State], ...]


def eligible(s: State, arm: str) -> tuple[str, ...]:
    if not s.remaining:
        return ()
    if s.phase == "stale":
        return ("rollback",)
    actions = []
    if s.phase == "checked":
        actions += ["freeze"]
    else:
        actions += ["verify"]
        if s.phase == "draft" and not s.deferred:
            actions += ["defer"]
        if not s.split:
            actions += ["split"]
        if s.seen_failure and not s.constraint and arm != "no_constraint":
            actions += ["add_constraint"]
        if s.scope == 0 and (s.phase == "blocked" if arm != "roam" else True) and arm != "no_scope_lease":
            actions += ["expand"]
    if s.scope:
        actions += ["shrink"]
    return tuple(a for a in ACTIONS if a in actions)


@cache
def model(scenario: Scenario, s: State, action: str, wide: bool) -> Estimate:
    scope = s.scope
    extra = (0, 150, 900)[scope]
    exit_probability = 0.0
    transitions = ((1.0, s),)
    check_ms = 0.0
    if action == "freeze":
        tokens = 140 + extra / 3
        exit_probability = scenario.melt * (1, 0.91, 1.40)[scope]
        exit_probability *= (0.76 if s.split else 1) * (0.24 if s.constraint else 1)
        transitions = ((1 - exit_probability, State(s.remaining - 1, scope=2 if wide else 0)),
                       (exit_probability, s._replace(phase="stale")))
    elif action == "split":
        tokens = 1200 + extra / 2
        transitions = ((1.0, s._replace(split=True)),)
    elif action == "expand":
        tokens = 2050 if wide else 1200
        transitions = ((1.0, s._replace(scope=2 if wide else 1)),)
    elif action == "shrink":
        tokens = 220
        transitions = ((1.0, s._replace(scope=0)),)
    elif action == "verify":
        tokens = 750 + extra
        check_ms = 2100 + (0, 250, 800)[scope] + (350 if s.constraint else 0)
        if s.phase == "blocked":
            clear = (0.42 if s.split else 0.12, 0.80, 0.86)[scope] * (1 - scenario.failure * 0.45)
            transitions = ((clear, s._replace(phase="checked")), (1 - clear, s))
        else:
            blocked = scenario.dependency * (1, 0.35, 0.20)[scope] * (0.68 if s.split else 1)
            repeat = scenario.failure * (0.70 if s.split else 1) * (0.62 if s.constraint else 1)
            transitions = ((1 - blocked - repeat, s._replace(phase="checked")),
                           (blocked, s._replace(phase="blocked", seen_failure=True)),
                           (repeat, s._replace(seen_failure=True)))
    elif action == "rollback":
        tokens = 1050
        transitions = ((1.0, s._replace(phase="draft", scope=2 if wide else 0, seen_failure=True)),)
    elif action == "add_constraint":
        tokens = 620
        transitions = ((1.0, s._replace(constraint=True)),)
    elif action == "defer":
        tokens = 750
        transitions = ((1.0, s._replace(deferred=True)),)
    else:
        raise ValueError(f"unknown action {action}")

    active_scope = (2 if wide else 1) if action == "expand" else scope
    exposed = action in {"verify", "expand", "freeze"}
    cross = scenario.cross * (0.16, 0.65, 1.75)[active_scope] if exposed else 0.0
    rework = scenario.rework * (0.65, 0.80, 1.15)[active_scope] if action == "verify" else 0.0
    rework *= (0.72 if s.split else 1) * (0.55 if s.constraint else 1)
    roam = scenario.roam * (0.08, 0.35, 1.0)[active_scope] if exposed else 0.0
    # A melt charge covers later coordination only. Rollback/verification
    # decisions in the successor trajectory carry their own direct usage.
    losses = (
        Loss(exit_probability, 1400, 0, 3),
        Loss(cross, 2200, 1500, 2),
        Loss(rework, 4800, 3700, 2),
        Loss(roam, 1400, 1400, 1),
    )
    return Estimate(tokens, check_ms, losses, transitions)


def immediate(est: Estimate) -> float:
    return est.tokens + TOKEN_PER_SECOND * est.check_ms / 1000


def long_cost(est: Estimate, gamma: float, penalty_scale: float) -> float:
    return sum(event.probability * event.cost * gamma ** event.after for event in est.costs) * penalty_scale


def solve(scenario: Scenario, gamma: float, actions: str, penalty_scale: float):
    @cache
    def policy(horizon: int, state: State) -> tuple[float, str | None]:
        if not state.remaining:
            return 0.0, None
        if not horizon:
            return TERMINAL_PER_MODULE * state.remaining, None
        best = (math.inf, None)
        for action in eligible(state, actions):
            forecast = model(scenario, state, action, False)
            value = immediate(forecast) + long_cost(forecast, gamma, penalty_scale)
            for probability, successor in forecast.transitions:
                value += gamma * probability * policy(horizon - 1, successor)[0]
            if value < best[0]:
                best = (value, action)
        return best
    return policy


def rule(arm: str, scenario: Scenario, state: State) -> str:
    if state.phase == "stale":
        return "rollback"
    if state.phase == "checked":
        if arm == "progressive" and state.scope:
            return "shrink"
        return "freeze"
    if arm == "roam":
        return "expand" if state.scope != 2 else "verify"
    if arm == "fixed":
        return "split" if not state.split else "verify"
    if arm == "progressive":
        return "expand" if state.phase == "blocked" and state.scope == 0 else "verify"
    if arm == "greedy":
        productive = [a for a in eligible(state, arm) if a not in {"defer", "shrink"}]
        return min(productive, key=lambda a: immediate(model(scenario, state, a, False)))
    raise ValueError(arm)


class Metrics(NamedTuple):
    cost: float
    rounds: float
    completion: float
    rework_rate: float
    tokens: float
    complete_rounds: float  # E[tau * 1{tau <= T}]


def exact_evaluation(scenario: Scenario, arm: str, select, gamma: float,
                     horizon: int, penalty_scale: float) -> Metrics:
    @cache
    def evaluate(left: int, s: State, already_reworked: bool) -> Metrics:
        if not s.remaining:
            return Metrics(0, 0, 1, 0, 0, 0)
        if left == 0:
            return Metrics(s.remaining * TERMINAL_PER_MODULE, 0, 0, 0, 0, 0)
        action = select(left, s)
        est = model(scenario, s, action, arm == "roam")
        melt, cross, rework, _ = est.costs
        independent_repair = 1 - (1 - cross.probability) * (1 - rework.probability)
        cost = immediate(est) + long_cost(est, gamma, penalty_scale)
        rounds, completion, rate, complete_rounds = 1.0, 0.0, 0.0, 0.0
        tokens = est.tokens + sum(e.probability * e.tokens for e in est.costs)
        for p, successor in est.transitions:
            melted = melt.probability > 0 and successor.phase == "stale"
            incurred = 1.0 if melted else independent_repair
            module_closed = successor.remaining < s.remaining
            for event, chance in ((False, 1 - incurred), (True, incurred)):
                if chance == 0:
                    continue
                mass = p * chance
                next_metrics = evaluate(left - 1, successor, (already_reworked or event) and not module_closed)
                cost += gamma * mass * next_metrics.cost
                rounds += mass * next_metrics.rounds
                completion += mass * next_metrics.completion
                rate += mass * (next_metrics.rework_rate + (1 / scenario.modules if event and not already_reworked else 0))
                tokens += mass * next_metrics.tokens
                complete_rounds += mass * (next_metrics.complete_rounds + next_metrics.completion)
        return Metrics(cost, rounds, completion, rate, tokens, complete_rounds)
    return evaluate(horizon, State(scenario.modules, scope=2 if arm == "roam" else 0), False)


def sampled_cost(scenario: Scenario, arm: str, select, gamma: float,
                 horizon: int, seed: int, penalty_scale: float) -> float:
    rng = random.Random(seed)
    cost, s = 0.0, State(scenario.modules, scope=2 if arm == "roam" else 0)
    for turn in range(horizon):
        if not s.remaining:
            break
        action = select(horizon - turn, s)
        est = model(scenario, s, action, arm == "roam")
        outcome, cross, rework, roam = (rng.random() for _ in range(4))
        remaining_probability = outcome
        successor = est.transitions[-1][1]
        for probability, candidate in est.transitions:
            remaining_probability -= probability
            if remaining_probability < 0:
                successor = candidate
                break
        arrivals = (action == "freeze" and successor.phase == "stale", cross < est.costs[1].probability,
                    rework < est.costs[2].probability, roam < est.costs[3].probability)
        cost += gamma ** turn * (immediate(est) + penalty_scale * sum(
            loss.cost * gamma ** loss.after for loss, happened in zip(est.costs, arrivals) if happened))
        s = successor
    return cost + gamma ** horizon * TERMINAL_PER_MODULE * s.remaining


def comparison(gamma: float, horizon: int, trials: int, seed: int, penalty_scale: float) -> dict:
    cases = []
    for case_index, scenario in enumerate(SCENARIOS):
        selectors = {}
        scores = {}
        for arm in ARMS:
            if arm in {"optimal", "no_scope_lease", "no_constraint"}:
                dp = solve(scenario, gamma, arm, penalty_scale)
                selectors[arm] = lambda left, s, dp=dp: dp(left, s)[1]
            else:
                selectors[arm] = lambda _left, s, arm=arm: rule(arm, scenario, s)
            m = exact_evaluation(scenario, arm, selectors[arm], gamma, horizon, penalty_scale)
            scores[arm] = dict(m._asdict())
            if arm in {"optimal", "no_scope_lease", "no_constraint"}:
                assert math.isclose(m.cost, dp(horizon, State(scenario.modules))[0], rel_tol=1e-10)
        mc = None
        if trials >= 2:
            savings = []
            for i in range(trials):
                pair_seed = seed + case_index * trials + i
                base = sampled_cost(scenario, "roam", selectors["roam"], gamma, horizon, pair_seed, penalty_scale)
                opt = sampled_cost(scenario, "optimal", selectors["optimal"], gamma, horizon, pair_seed, penalty_scale)
                savings.append(base - opt)
            mean = statistics.mean(savings)
            half = 1.96 * statistics.stdev(savings) / math.sqrt(trials)
            mc = {"mean": mean, "mean_ci95": [mean - half, mean + half],
                  "exact": scores["roam"]["cost"] - scores["optimal"]["cost"]}
        sample_states = {key: selectors["optimal"](horizon, state) for key, state in {
            "draft": State(scenario.modules), "dependency_blocked": State(scenario.modules, "blocked", seen_failure=True),
            "dependency_blocked_constrained": State(scenario.modules, "blocked", constraint=True, seen_failure=True),
            "verified_local": State(scenario.modules, "checked"),
            "verified_leased": State(scenario.modules, "checked", scope=1),
            "minted_then_invalidated": State(scenario.modules, "stale"),
        }.items()}
        cases.append({"scenario": asdict(scenario), "arms": scores, "optimal_examples": sample_states, "paired_monte_carlo": mc})
    aggregate = {arm: {field: statistics.mean(case["arms"][arm][field] for case in cases)
                       for field in Metrics._fields} for arm in ARMS}
    for metrics in aggregate.values():
        metrics["conditional_rounds"] = metrics["complete_rounds"] / metrics["completion"] if metrics["completion"] else None
        metrics["token_multiple_vs_roam"] = metrics["tokens"] / aggregate["roam"]["tokens"]
    return {"gamma": gamma, "horizon": horizon, "trials_per_case": trials, "seed": seed,
            "penalty_scale": penalty_scale, "token_equivalents_per_check_second": TOKEN_PER_SECOND,
            "terminal_per_unfinished_module": TERMINAL_PER_MODULE, "aggregate": aggregate, "cases": cases}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--horizon", type=int, default=150)
    parser.add_argument("--gamma", type=float, default=0.99)
    parser.add_argument("--trials", type=int, default=3000)
    parser.add_argument("--seed", type=int, default=20261129)
    parser.add_argument("--penalty-scale", type=float, default=1)
    args = parser.parse_args()
    if (not 1 <= args.horizon <= 200 or not 0 < args.gamma < 1 or args.trials < 0 or
            not math.isfinite(args.penalty_scale) or args.penalty_scale < 0):
        parser.error("use 1 <= horizon <= 200, 0 < gamma < 1, nonnegative trials and penalty scale")
    print(json.dumps(comparison(args.gamma, args.horizon, args.trials, args.seed, args.penalty_scale), indent=2))
