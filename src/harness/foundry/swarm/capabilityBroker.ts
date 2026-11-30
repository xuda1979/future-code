import { checkPins } from "../commands.ts";
import { canonical, digest, invariant } from "../kernel.ts";
import { validateValue } from "../operations/contracts.ts";
import type { Capsule, Json } from "../types.ts";
import { inScope, type AgentProfile, type PinnedSwarm } from "./config.ts";

export interface CapabilityCard {
  name: string;
  version: string;
  binding: string;
  effect: "read" | "write";
  summary: string;
  inputs: string[];
}
export interface CapabilityGrants {
  fence: number;
  cards: CapabilityCard[];
  refreshes: number;
}
export function pinnedCapabilityIndex(cfg: PinnedSwarm): CapabilityCard[] {
  if (!cfg.operations) return [];
  return Object.entries(cfg.operations.policy.capabilities).flatMap(([name, spec]) => spec.catalog ? [{
    name, version: spec.catalog.version, effect: spec.effect, summary: spec.catalog.summary,
    binding: digest({ project: cfg.baseCommit, namespace: cfg.operations!.policy.namespace,
      name, implementation: cfg.operations!.adapters[name], spec }),
    inputs: Object.entries(spec.input.properties ?? {}).slice(0, 6).map(([key, input]) => `${key}:${input.type}`),
  }] : []).sort((a, b) => a.name.localeCompare(b.name));
}

function compatible(cfg: PinnedSwarm, c: Capsule, profile: AgentProfile, name: string): boolean {
  const cap = cfg.operations?.policy.capabilities[name];
  if (!cap?.catalog || !profile.capabilities?.includes(name)) return false;
  const scopes = cap.effect === "write" ? c.task.writeScope : [...c.task.writeScope, ...(c.task.readScope ?? [])];
  return (cap.catalog.paths ?? []).every(path => inScope(path, scopes));
}

export function capabilityCards(cfg: PinnedSwarm, c: Capsule, profile: AgentProfile, query: string): CapabilityCard[] {
  const terms = query.toLowerCase().split(/[^a-z0-9_-]+/).filter(Boolean);
  const ranked = (cfg.capabilityIndex ?? []).filter(card => compatible(cfg, c, profile, card.name)).map(card => {
    const label = (card.name + " " + card.summary).toLowerCase();
    return { card, score: terms.filter(term => label.includes(term)).length };
  }).filter(item => !terms.length || item.score > 0)
    .sort((a, b) => b.score - a.score || a.card.name.localeCompare(b.card.name));
  const cards: CapabilityCard[] = [];
  const limit = cfg.spec.capabilityBroker?.maxCards ?? 5;
  for (const { card } of ranked) {
    if (cards.length >= limit) break;
    // A conservative wire budget keeps the whole card block within 512 tokens
    // even for byte-level tokenizers. The executable schema remains host-side.
    if (Buffer.byteLength(canonical([...cards, card])) <= 512) cards.push(card);
  }
  return cards;
}

export function validateGrantedCapability(cfg: PinnedSwarm, c: Capsule, profile: AgentProfile,
  grants: CapabilityGrants | undefined, args: Record<string, Json>): void {
  invariant(grants?.fence === c.fence && typeof args.name === "string", "capability grant is stale or absent");
  const card = grants.cards.find(card => card.name === args.name && card.version === args.version && card.binding === args.binding);
  invariant(card && compatible(cfg, c, profile, card.name), "capability version, scope or lease does not match an admitted card");
  const latest = cfg.capabilityIndex?.find(entry => entry.name === card.name);
  invariant(latest?.binding === card.binding && latest.version === card.version, "stale capability binding");
  validateValue(args.input, cfg.operations!.policy.capabilities[card.name].input);
  checkPins(cfg.operations!.adapters[card.name]);
}
