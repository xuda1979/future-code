import { canonical, invariant } from "../kernel.ts";
import type { Capsule } from "../types.ts";
import { inScope, isProtectedWorkspacePath, workerChecks, safePath, type AgentProfile, type PinnedSwarm } from "./config.ts";
import { checkExclusions } from "../../long-project/convergent/contractClosure.ts";
import type { Call } from "./context.ts";
import { definitionsFor } from "./model.ts";
import { toolEffectContract } from "./toolEffects.ts";
import { validateSourceSearch } from "./sourceSearch.ts";

/** Validate the advertised finite schema before any tool can produce effects. */
function shape(value: any, schema: any): void {
  if (!schema || !Object.keys(schema).length) { canonical(value); return; }
  if (schema.enum) invariant(schema.enum.includes(value), "invalid tool enum value");
  if (schema.type === "string") {
    invariant(typeof value === "string", "tool field must be text");
    invariant((schema.minLength === undefined || value.length >= schema.minLength) &&
      (schema.maxLength === undefined || value.length <= schema.maxLength), "tool text length out of bounds");
  }
  if (schema.type === "number" || schema.type === "integer") {
    invariant(typeof value === "number" && Number.isFinite(value) && (schema.type !== "integer" || Number.isSafeInteger(value)), "invalid tool number");
    invariant((schema.minimum === undefined || value >= schema.minimum) && (schema.maximum === undefined || value <= schema.maximum), "tool number out of bounds");
  }
  if (schema.type === "array") {
    invariant(Array.isArray(value) && (schema.minItems === undefined || value.length >= schema.minItems) &&
      (schema.maxItems === undefined || value.length <= schema.maxItems), "invalid tool array");
    if (schema.uniqueItems) invariant(new Set(value.map(canonical)).size === value.length, "duplicate tool item");
    for (const item of value) shape(item, schema.items);
  }
  if (schema.type === "object") {
    invariant(value && typeof value === "object" && !Array.isArray(value), "invalid tool object");
    for (const key of schema.required ?? []) invariant(Object.hasOwn(value, key), `missing tool ${key}`);
    for (const key of Object.keys(value)) {
      invariant(schema.additionalProperties !== false || Object.hasOwn(schema.properties ?? {}, key), `unexpected tool ${key}`);
      shape(value[key], schema.properties?.[key]);
    }
  }
}

export function validateToolProposal(c: Capsule, cfg: PinnedSwarm, profile: AgentProfile, call: Call, additionallyPinned?: (path: string) => boolean, ownedPin?: string): void {
  invariant(profile.tools.includes(call.name as any), "tool not allowed");
  const definition = definitionsFor(cfg).find(def => def.name === call.name);
  invariant(definition, "unknown tool proposal");
  shape(call.arguments, definition.schema);
  toolEffectContract(cfg, call.name as any, call.arguments);
  if (call.name === "search_files") validateSourceSearch(call.arguments, [...c.task.writeScope, ...(c.task.readScope ?? [])]);
  if (["read_file", "write_file", "edit_file", "delete_file"].includes(call.name)) {
    const path = call.arguments.path as string; safePath(path);
    const write = call.name !== "read_file";
    invariant(inScope(path, write ? c.task.writeScope : [...c.task.writeScope, ...(c.task.readScope ?? [])]), "tool path outside task authority");
    if (write) invariant((path === ownedPin && !inScope(path, cfg.spec.protectedPaths)) ||
      (!isProtectedWorkspacePath(cfg.spec, path) && !additionallyPinned?.(path)), "protected tool path");
  }
  // Contract-closure exclusions (FC-Convergent Layer 1). Additive and inert for
  // every legacy task: only a task that declares `closure.scopeExclusions` is
  // subject to the structural blacklist, checked alongside writeScope.
  if (c.task.closure?.scopeExclusions?.length) {
    const verdict = checkExclusions({ tool: call.name, args: call.arguments as Record<string, unknown>,
      exclusions: c.task.closure.scopeExclusions });
    invariant(!verdict.blocked, verdict.reason);
  }
  if (call.name === "run_check") invariant(workerChecks(cfg.spec, profile).includes(call.arguments.name as string), "check not permitted");
  if (call.name === "run_probe") invariant(profile.probes?.includes(call.arguments.name as string), "probe not permitted");
  if (call.name === "run_job") invariant(profile.jobs?.includes(call.arguments.name as string), "job not permitted");
  if (call.name === "invoke_capability") invariant(profile.capabilities?.includes(call.arguments.name as string), "external capability not permitted");
}
