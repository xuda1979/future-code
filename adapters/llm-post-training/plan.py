"""Config-audit contract for LLM post-training runs; no training policy in the kernel.

The adapter is project-owned (mirrors adapters/chip-verification). All domain
invariants are declared in a project-authored JSON config; this module only
enforces generic structural rules (relative paths, budgets, unique output dirs)
plus the project's declared invariants verbatim.
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import re


def require(condition, message):
    if not condition:
        raise ValueError(message)


def fields(value, required, optional=()):
    require(isinstance(value, dict) and set(required) <= value.keys()
            and not value.keys() - set(required) - set(optional), "invalid fields")


def relative(value):
    require(isinstance(value, str) and value and not value.startswith("/")
            and not any(x in value for x in ("\\", "\0", ":"))
            and all(x and x not in (".", "..", ".git") for x in value.split("/")),
            "unsafe relative path")
    return value


def confined(root, path):
    path = (Path(root) / relative(path)).resolve()
    require(path.is_relative_to(Path(root).resolve()), "path escapes root")
    return path


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def digest(value):
    return hashlib.sha256(canonical(value)).hexdigest()


def _unique(pairs):
    value = {}
    for key, item in pairs:
        require(key not in value, "duplicate JSON key")
        value[key] = item
    return value


def read_json(text):
    def invalid(value):
        raise ValueError("nonfinite JSON")

    value = json.loads(text, object_pairs_hook=_unique, parse_constant=invalid)
    canonical(value)  # Reject overflow, including 1e999.
    return value


def load_yaml(text):
    """Minimal flat/one-level YAML reader for config keys (no anchors, no tags).

    Post-training configs are flat key: value maps with 2-space nested dicts.
    Deliberately NOT a general YAML parser: anything it cannot understand is
    an audit error rather than a silent skip.
    """
    require(isinstance(text, str) and "\0" not in text, "invalid config text")
    root: dict = {}
    # Stack of (indent, container). A scalar key pushes a None container so a
    # deeper-indented line after it fails "cannot nest under scalar key".
    stack: list[tuple[int, object]] = [(-1, root)]
    for number, raw in enumerate(text.splitlines(), 1):
        line = raw.split("#", 1)[0].rstrip()
        if not line.strip():
            continue
        indent = len(line) - len(line.lstrip(" "))
        require(line.lstrip(" ") == line.strip(), f"line {number}: tabs or trailing spaces")
        while len(stack) > 1 and indent <= stack[-1][0]:
            stack.pop()
        require(stack and indent > stack[-1][0], f"line {number}: bad indentation")
        body = line.strip()
        require(":" in body, f"line {number}: expected 'key: value'")
        key, _, value = body.partition(":")
        key = key.strip().strip("'\"")
        value = value.strip()
        require(re.fullmatch(r"[A-Za-z_][A-Za-z0-9_.-]{0,127}", key), f"line {number}: bad key {key!r}")
        parent = stack[-1][1]
        require(isinstance(parent, dict), f"line {number}: cannot nest under scalar key")
        require(key not in parent, f"line {number}: duplicate key {key!r}")
        if value == "":
            child: dict = {}
            parent[key] = child
            stack.append((indent, child))
        else:
            stack.append((indent, None))
            if value.startswith(("'", '"')) and value.endswith(value[0]) and len(value) >= 2:
                parent[key] = value[1:-1]
            elif value in ("true", "false"):
                parent[key] = value == "true"
            elif re.fullmatch(r"-?\d+", value):
                parent[key] = int(value)
            elif re.fullmatch(r"-?\d+\.\d*", value):
                parent[key] = float(value)
            else:
                parent[key] = value
    return root


def flatten(prefix, value, out):
    if isinstance(value, dict):
        for key, item in value.items():
            flatten(f"{prefix}.{key}" if prefix else key, item, out)
    else:
        out[prefix] = value
    return out


def validate(audit):
    """Structural validation of the project-authored audit contract."""
    fields(audit, ["schema", "name", "runConfig", "invariants", "smoke", "budget"],
           ["baseline"])
    require(audit["schema"] == 1 and isinstance(audit["name"], str)
            and 0 < len(audit["name"]) <= 128, "invalid audit identity")
    relative(audit["runConfig"])
    budget = audit["budget"]
    fields(budget, ["timeoutMs", "maxOutputBytes", "maxLogBytes"], ["metricKeys", "breaker"])
    for key in ("timeoutMs", "maxOutputBytes", "maxLogBytes"):
        require(type(budget[key]) is int and budget[key] > 0, f"invalid {key} budget")
    require(budget["timeoutMs"] <= 3_600_000, "timeout exceeds bound")
    _validate_watchdog_budget(budget)
    _validate_invariants(audit["invariants"])
    _validate_smoke(audit["smoke"])
    if "baseline" in audit:
        fields(audit["baseline"], ["config"], ["overrides"])
        relative(audit["baseline"]["config"])
        overrides = audit["baseline"].get("overrides", {})
        require(isinstance(overrides, dict) and all(isinstance(k, str) and isinstance(v, (str, int, float, bool))
                for k, v in overrides.items()), "invalid baseline overrides")
    return audit


def _validate_watchdog_budget(budget):
    metric_keys = budget.get("metricKeys", ["loss"])
    require(isinstance(metric_keys, list) and 0 < len(metric_keys) <= 32
            and all(isinstance(key, str) and 0 < len(key) <= 128 for key in metric_keys)
            and len(set(metric_keys)) == len(metric_keys), "invalid metric keys")
    breaker = budget.get("breaker", {})
    fields(breaker, [], ["nanInfKeys", "spikeKeys", "flatlineKeys", "spikeFactor", "spikeWindow", "flatlineZeroSteps"])
    for name in ("nanInfKeys", "spikeKeys", "flatlineKeys"):
        keys = breaker.get(name, [])
        require(isinstance(keys, list) and len(keys) <= len(metric_keys)
                and all(key in metric_keys for key in keys), f"invalid {name}: use declared metrics")
    factor = breaker.get("spikeFactor", 10)
    require(type(factor) in (int, float) and 1 < factor < float("inf"), "invalid spike factor")
    for name, default, minimum in (("spikeWindow", 20, 4), ("flatlineZeroSteps", 10, 1)):
        value = breaker.get(name, default)
        require(type(value) is int and minimum <= value <= 10_000, f"invalid {name}")


INVARIANT_RULES = ("unique_output_dir", "key_values", "keys_present", "no_override_baseline")


def _validate_invariants(invariants):
    require(isinstance(invariants, list) and 0 < len(invariants) <= 64, "invalid invariants")
    for row in invariants:
        fields(row, ["id", "rule"], ["keys", "values", "errorSignature"])
        require(isinstance(row["id"], str) and re.fullmatch(r"[a-z][a-z0-9_-]{0,63}", row["id"]), "invalid invariant id")
        require(row["rule"] in INVARIANT_RULES, f"unknown invariant rule: {row['rule']}")
        if "keys" in row:
            require(isinstance(row["keys"], list) and 0 < len(row["keys"]) <= 16
                    and all(isinstance(k, str) and k for k in row["keys"]), "invalid invariant keys")
        if "values" in row:
            require(isinstance(row["values"], dict), "invalid invariant values")


def _validate_smoke(smoke):
    fields(smoke, ["maxSteps", "evalSteps", "saveSteps"], ["argv", "gateScript"])
    for key in ("maxSteps", "evalSteps", "saveSteps"):
        require(type(smoke[key]) is int and 0 < smoke[key] <= 64, f"invalid {key}")
    if "argv" in smoke:
        require(isinstance(smoke["argv"], list) and 0 < len(smoke["argv"]) <= 64
                and all(isinstance(x, str) and x and "\0" not in x for x in smoke["argv"]), "invalid smoke argv")
    if "gateScript" in smoke:
        relative(smoke["gateScript"])


def check_unique_output(audit, project):
    """Unique output_dir / run names: good checkpoints are never overwritten."""
    config = flatten("", load_yaml(confined(project, audit["runConfig"]).read_text()), {})
    errors = []
    for row in audit["invariants"]:
        rule = row["rule"]
        if rule == "unique_output_dir":
            value = config.get(row["keys"][0]) if row.get("keys") else None
            if not value or not isinstance(value, str):
                errors.append({"invariant": row["id"], "error": "output_dir missing or empty"})
                continue
            require(not str(value).startswith("/"), "output_dir must be relative to the project")
            target = (Path(project) / str(value)).resolve()
            require(target.is_relative_to(Path(project).resolve()), "output_dir escapes project")
            marker = target / ".future-training-complete"
            if marker.exists():
                errors.append({"invariant": row["id"], "error": f"output_dir already has a completed run: {value}"})
        elif rule == "key_values":
            for key, expected in (row.get("values") or {}).items():
                observed = config.get(key)
                if observed != expected:
                    errors.append({"invariant": row["id"], "error":
                                   f"{key}={observed!r} but run requires {expected!r}"})
        elif rule == "keys_present":
            for key in row.get("keys", []):
                if key not in config:
                    errors.append({"invariant": row["id"], "error": f"missing config key {key}"})
        elif rule == "no_override_baseline":
            baseline = audit.get("baseline")
            if baseline:
                base = flatten("", load_yaml(confined(project, baseline["config"]).read_text()), {})
                for key, expected in (baseline.get("overrides") or {}).items():
                    observed = config.get(key)
                    if observed != expected and observed is not None:
                        errors.append({"invariant": row["id"],
                                       "error": f"{key}={observed!r} drifts from healthy baseline {expected!r}"})
        else:
            raise ValueError(f"unknown invariant rule: {rule}")
    return {"schema": 1, "config": audit["runConfig"], "keys": len(config), "errors": errors}
