import { invariant } from "../../foundry/kernel.ts";
import { inScope, type SwarmSpec } from "../../foundry/swarm/config.ts";
import type { Task } from "../../foundry/types.ts";

const available = (task: Task) => [...task.writeScope, ...(task.readScope ?? [])];

/** Compile operator-owned bindings for model-proposed replacement tasks.
 * Existing scheduler checks still validate DAG, profile and global authority. */
export function inheritCrystalRecovery(spec: SwarmSpec, previous: Task[], proposed: Task[]): Task[] {
  if (spec.crystallization?.mode !== "enforce") return proposed;
  const controlled = previous.filter(task => task.crystallization);
  if (!controlled.length) return proposed;
  return proposed.map(task => {
    invariant(task.crystallization === undefined, "recovery cannot author crystallization contracts");
    const authority = available(task);
    const sharesAcceptance = (prior: Task) => task.acceptance.some(item => prior.acceptance.includes(item));
    const sameId = controlled.find(prior => prior.id === task.id);
    const fits = (prior: Task) => sharesAcceptance(prior) &&
      task.writeScope.every(path => inScope(path, prior.writeScope)) &&
      prior.crystallization!.focus.some(focus =>
        authority.some(path => inScope(path, [focus]) || inScope(focus, [path])));
    const candidates = sameId ? [sameId].filter(fits) : controlled.filter(fits);
    if (candidates.length === 0) {
      const protectedWrite = controlled.some(prior => task.writeScope.some(path =>
        prior.writeScope.some(old => inScope(path, [old]) || inScope(old, [path]))));
      invariant(!sameId && !protectedWrite && controlled.length < previous.length,
        "recovery task lacks an operator-pinned crystallization predecessor");
      return task;
    }
    invariant(candidates.length === 1, "recovery task has ambiguous crystallization predecessors");
    const prior = candidates[0]!, binding = prior.crystallization!;
    const focus = [...new Set(binding.focus.flatMap(focus => authority.flatMap(path =>
      inScope(path, [focus]) ? [path] : inScope(focus, [path]) ? [focus] : [])))].sort();
    const edges = binding.edges?.filter(edge => task.dependencies.includes(edge.dependency) &&
      inScope(edge.path, authority) && !inScope(edge.path, focus));
    return { ...task, crystallization: { focus, check: binding.check, estimatedCheckMs: binding.estimatedCheckMs,
      ...(edges?.length ? { edges } : {}) },
      ...(prior.closure?.scopeExclusions ? { closure: { ...task.closure, scopeExclusions: prior.closure.scopeExclusions } } : {}) };
  });
}
