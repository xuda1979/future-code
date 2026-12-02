#!/usr/bin/env bun
/**
 * scripts/lint-layers.ts — v4.1 Milestone M0 gate linter (spec §3.2 / §3.4).
 *
 * Enforces the forward-only package lattice:
 *   packages/01-protocol < 02-config < 03-ledger < 04-sandbox < 05-tools <
 *   06-memory < 07-brain < 08-fleet < adapters/*
 * plus the frozen Block-2 doc caps (AGENTS.md <= 120 lines, MEMORY.md <= 30
 * lines, combined <= 150 lines / <= 20 KB).
 *
 * Upward, circular and same-layer-foreign imports are violations that emit
 * `[FC-LINT-LAYER-*]` diagnostics carrying an exact `REMEDIATION:` hint in the
 * §3.4 format, e.g.:
 *
 *   [FC-LINT-LAYER-001] Forbidden upward import in packages/03-ledger/wal.ts:14
 *     Imported: "../07-brain/scheduler" (Layer 07 -> into Layer 03)
 *     Allowed imports for Layer 03: packages/01-protocol, packages/02-config
 *     REMEDIATION: Move the shared interface into packages/01-protocol/types.ts
 *     and import it from "@fc/protocol" in both modules.
 *
 * Usage: bun run scripts/lint-layers.ts [rootDir]
 * Exit 0 only when the tree is clean; gate requires < 500 ms wall time.
 */
import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { join, dirname, basename, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";

const PKG_RE = /^(\d{2})-/;
const ADAPTER_LAYER = 9;
export const WORKSPACE_LAYER: Readonly<Record<string, number>> = {
  "@fc/protocol": 1,
  "@fc/config": 2,
  "@fc/ledger": 3,
  "@fc/sandbox": 4,
  "@fc/tools": 5,
  "@fc/memory": 6,
  "@fc/brain": 7,
  "@fc/fleet": 8,
};
const DOC_CAPS = [
  { file: "AGENTS.md", maxLines: 120, code: "004" },
  { file: "MEMORY.md", maxLines: 30, code: "005" },
] as const;

export interface LintViolation {
  code: string;
  file: string; // repo-relative path
  line: number;
  detail: string[]; // trailing lines after the header (already formatted)
  header: string; // single-line [FC-LINT-LAYER-XXX] ... header
}

export type LayerEntry = { dir: string; layer: number };

/** Detect layer root dirs. packages/NN-name -> layer NN; adapters/* -> 9. */
export function buildLayerMap(rootDir: string): LayerEntry[] {
  const entries: LayerEntry[] = [];
  const pkgs = join(rootDir, "packages");
  if (existsSync(pkgs)) {
    for (const dir of readdirSync(pkgs)) {
      const m = PKG_RE.exec(dir);
      if (!m) continue;
      const layer = Number(m[1]);
      if (layer >= 1 && layer <= 8) entries.push({ dir, layer });
    }
  }
  const adapters = join(rootDir, "adapters");
  if (existsSync(adapters)) {
    for (const dir of readdirSync(adapters)) {
      if (dir === "surface" || dir === "research") continue; // pre-v4.1 legacy surfaces
      if (!statSync(join(adapters, dir)).isDirectory()) continue;
      entries.push({ dir: join("adapters", dir), layer: ADAPTER_LAYER });
    }
  }
  return entries.sort((a, b) => a.layer - b.layer);
}

function packageDirOf(rootDir: string, absPath: string): string | null {
  const rel = relative(rootDir, absPath).split(sep);
  if (rel[0] === "packages" && rel[1] && PKG_RE.test(rel[1])) {
    return join(rootDir, "packages", rel[1]);
  }
  if (rel[0] === "adapters" && rel[1]) {
    const d = join(rootDir, "adapters", rel[1]);
    if (statSync(d).isDirectory()) return d;
  }
  return null;
}

/** Resolve the layer of a scanned file's package dir, or null if ungoverned. */
export function layerOfPackageDir(rootDir: string, absPath: string, layerMap: LayerEntry[]): number | null {
  const pkgDir = packageDirOf(rootDir, absPath);
  if (!pkgDir) return null;
  const rel = relative(rootDir, pkgDir).split(sep);
  const key = rel.length === 2 ? rel[1] : join(rel[0], rel[1]);
  if (rel.length === 2 && rel[0] === "packages") {
    for (const e of layerMap) if (e.dir === key) return e.layer;
    return null;
  }
  for (const e of layerMap) if (e.dir === join(rel[0], rel[1])) return e.layer;
  return null;
}

const CANONICAL_DIRS: Readonly<Record<number, string>> = {
  1: "01-protocol",
  2: "02-config",
  3: "03-ledger",
  4: "04-sandbox",
  5: "05-tools",
  6: "06-memory",
  7: "07-brain",
  8: "08-fleet",
};

export function allowedImportList(layer: number, layerMap: LayerEntry[]): string {
  const names: string[] = [];
  for (let l = 1; l < layer; l++) {
    const entry = layerMap.find((e) => e.layer === l);
    names.push(entry ? `packages/${entry.dir}` : `packages/${CANONICAL_DIRS[l] ?? `${String(l).padStart(2, "0")}-x`}`);
  }
  if (names.length === 0) return "none (Layer 01 is the protocol foundation)";
  return names.join(", ");
}

function importerPackageName(rootDir: string, absPath: string): string | null {
  const pkgDir = packageDirOf(rootDir, absPath);
  if (!pkgDir) return null;
  const pj = join(pkgDir, "package.json");
  if (!existsSync(pj)) return null;
  try {
    const name = (JSON.parse(readFileSync(pj, "utf8")) as { name?: string }).name;
    return typeof name === "string" && name.startsWith("@fc/") ? name : null;
  } catch {
    return null;
  }
}

const FROM_RE = /(?:from|import)\s*\(\s*["']([^"']+)["']\s*\)|from\s*["']([^"']+)["']|import\s*["']([^"']+)["']/g;

/**
 * Analyze one file's source for forbidden imports. Layering is decided by the
 * directory name (packages/NN-*) so unit tests can inject synthetic trees.
 */
export function analyzeFile(
  code: string,
  fileAbs: string,
  rootDir: string,
  layerMap: LayerEntry[],
): LintViolation[] {
  const violations: LintViolation[] = [];
  const importerLayer = layerOfPackageDir(rootDir, fileAbs, layerMap);
  if (importerLayer === null) return violations;
  const importerPkgDir = packageDirOf(rootDir, fileAbs);
  const ownPkgName = importerPackageName(rootDir, fileAbs);
  const fileRel = relative(rootDir, fileAbs);
  const dir = dirname(fileAbs);
  const lines = code.split("\n");

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    FROM_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = FROM_RE.exec(line)) !== null) {
      const spec = m[1] ?? m[2] ?? m[3];
      if (!spec) continue;
      const lineNo = i + 1;
      let targetLayer: number | null = null;
      let targetLabel = spec;
      let legacy = false;

      if (spec.startsWith(".")) {
        const resolved = resolve(dir, spec);
        const pkgDir = packageDirOf(rootDir, resolved);
        if (pkgDir) {
          // Intra-package relative import (e.g. ./wal.ts inside 03-ledger):
          // same package, same layer — never a layering escape.
          if (pkgDir === importerPkgDir) continue;
          const relPkg = relative(rootDir, pkgDir);
          const top = relPkg.split(sep)[0];
          const key = top === "packages" ? basename(pkgDir) : join(top, basename(pkgDir));
          // Resolve the target layer from the dir name directly; layerMap only
          // supplies the "Allowed imports" roster and may not know every target.
          for (const e of layerMap) if (e.dir === key) targetLayer = e.layer;
          if (targetLayer === null) {
            const m = PKG_RE.exec(top === "packages" ? key : "");
            targetLayer = top === "adapters" ? ADAPTER_LAYER : m ? Number(m[1]) : null;
          }
          targetLabel = spec;
        } else if (resolve(dir, spec).startsWith(resolve(rootDir, "src") + sep)) {
          legacy = true;
        }
      } else if (spec.startsWith("@fc/")) {
        if (ownPkgName && spec === ownPkgName) continue; // self-import is fine
        targetLayer = WORKSPACE_LAYER[spec] ?? null;
        if (targetLayer === null && spec.startsWith("@fc/adapter-")) targetLayer = ADAPTER_LAYER;
        targetLabel = spec;
      } else if (spec.startsWith("/") || spec.startsWith("#") || spec.startsWith("node:") || spec.startsWith("bun:")) {
        targetLayer = null;
      }
      // Bare specifiers (npm deps) stay external; nothing to check.

      if (legacy) {
        violations.push({
          code: "002",
          file: fileRel,
          line: lineNo,
          header: `[FC-LINT-LAYER-002] Forbidden import of legacy src/ runtime in ${fileRel}:${lineNo}`,
          detail: [
            `  Imported: "${spec}" (legacy src/ runtime)`,
            "  REMEDIATION: Migrate the shared interface upstream into the lowest package layer that can host it (@fc/protocol by default) and import it from there in both modules.",
          ],
        });
        continue;
      }
      if (targetLayer === null || targetLayer <= importerLayer) {
        if (targetLayer !== null && targetLayer === importerLayer) {
          // Same-layer, different package dir only (self already skipped above).
          violations.push({
            code: "001",
            file: fileRel,
            line: lineNo,
            header: `[FC-LINT-LAYER-001] Forbidden same-layer foreign import in ${fileRel}:${lineNo}`,
            detail: [
              `  Imported: "${targetLabel}" (Layer ${String(importerLayer).padStart(2, "0")} -> into Layer ${String(importerLayer).padStart(2, "0")})`,
              `  Allowed imports for Layer ${String(importerLayer).padStart(2, "0")}: ${allowedImportList(importerLayer, layerMap)}`,
              '  REMEDIATION: Move the shared interface into packages/01-protocol/types.ts and import it from "@fc/protocol" in both modules.',
            ],
          });
        }
        continue;
      }
      violations.push({
        code: "001",
        file: fileRel,
        line: lineNo,
        header: `[FC-LINT-LAYER-001] Forbidden upward import in ${fileRel}:${lineNo}`,
        detail: [
          `  Imported: "${targetLabel}" (Layer ${String(targetLayer).padStart(2, "0")} -> into Layer ${String(importerLayer).padStart(2, "0")})`,
          `  Allowed imports for Layer ${String(importerLayer).padStart(2, "0")}: ${allowedImportList(importerLayer, layerMap)}`,
          '  REMEDIATION: Move the shared interface into packages/01-protocol/types.ts and import it from "@fc/protocol" in both modules.',
        ],
      });
    }
  }
  return violations;
}

export function checkDocCaps(rootDir: string): LintViolation[] {
  const out: LintViolation[] = [];
  let totalLines = 0;
  let totalBytes = 0;
  for (const cap of DOC_CAPS) {
    const p = join(rootDir, cap.file);
    if (!existsSync(p)) continue;
    const content = readFileSync(p, "utf8");
    const ln = content.split("\n").length;
    totalLines += ln;
    totalBytes += Buffer.byteLength(content, "utf8");
    if (ln > cap.maxLines) {
      out.push({
        code: cap.code,
        file: cap.file,
        line: 1,
        header: `[FC-LINT-LAYER-${cap.code}] ${cap.file} exceeds the frozen Block-2 line cap: ${ln} > ${cap.maxLines}`,
        detail: [
          `  Lines: ${ln} (cap ${cap.maxLines})`,
          `  REMEDIATION: Keep ${cap.file} within ${cap.maxLines} lines; move detail into docs/wiki/*.md pages.`,
        ],
      });
    }
  }
  if (totalLines > 150) {
    out.push({
      code: "006",
      file: "AGENTS.md+MEMORY.md",
      line: 1,
      header: `[FC-LINT-LAYER-006] Frozen Block-2 combined line cap exceeded: ${totalLines} > 150`,
      detail: [
        `  Combined lines: ${totalLines} (AGENTS.md + MEMORY.md, cap 150)`,
        "  REMEDIATION: Trim AGENTS.md/MEMORY.md; full detail belongs in docs/wiki/*.md.",
      ],
    });
  }
  if (totalBytes > 20 * 1024) {
    out.push({
      code: "007",
      file: "AGENTS.md+MEMORY.md",
      line: 1,
      header: `[FC-LINT-LAYER-007] Frozen Block-2 combined byte cap exceeded: ${totalBytes} > 20480`,
      detail: [
        `  Combined bytes: ${totalBytes} (cap 20480)`,
        "  REMEDIATION: Trim AGENTS.md/MEMORY.md; full detail belongs in docs/wiki/*.md.",
      ],
    });
  }
  return out;
}

function walkTs(rootDir: string, dir: string, out: string[]): void {
  if (dir.includes(`${sep}node_modules${sep}`) || dir.includes(`${sep}.git${sep}`)) return;
  let entries: ReturnType<typeof readdirSync>;
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const e of entries) {
    if (e === "node_modules" || e === ".git" || e === ".future-code" || e === "vendor") continue;
    const p = join(dir, e);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) walkTs(rootDir, p, out);
    else if (e.endsWith(".ts") && !e.endsWith(".d.ts")) out.push(p);
  }
}

export function scanTree(rootDir: string): string[] {
  const out: string[] = [];
  const pkgs = join(rootDir, "packages");
  if (existsSync(pkgs)) walkTs(rootDir, pkgs, out);
  const adapters = join(rootDir, "adapters");
  if (existsSync(adapters)) {
    for (const dir of readdirSync(adapters)) {
      if (dir === "surface" || dir === "research") continue;
      if (!statSync(join(adapters, dir)).isDirectory()) continue;
      walkTs(rootDir, join(adapters, dir), out);
    }
  }
  return out;
}

export function render(v: LintViolation): string {
  return [v.header, ...v.detail].join("\n");
}

export function lint(rootDir: string): { violations: LintViolation[]; scanned: number; elapsedMs: number } {
  const start = performance.now();
  const layerMap = buildLayerMap(rootDir);
  const violations: LintViolation[] = [];
  const files = scanTree(rootDir);
  for (const f of files) {
    let code: string;
    try {
      code = readFileSync(f, "utf8");
    } catch {
      continue;
    }
    violations.push(...analyzeFile(code, f, rootDir, layerMap));
  }
  violations.push(...checkDocCaps(rootDir));
  return { violations, scanned: files.length, elapsedMs: performance.now() - start };
}

// Direct CLI entry (bun run scripts/lint-layers.ts [rootDir]).
if (import.meta.main) {
  const rootDir = process.argv[2] ?? process.cwd();
  const { violations, scanned, elapsedMs } = lint(rootDir);
  for (const v of violations) console.error(render(v));
  console.error(`\nlint-layers: ${violations.length} violation(s) in ${scanned} file(s) (${elapsedMs.toFixed(1)} ms)`);
  process.exit(violations.length === 0 ? 0 : 1);
}
