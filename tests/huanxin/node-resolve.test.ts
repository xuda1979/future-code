/**
 * Regression: resolveNode() must find a REAL node binary (nvm scan when the fnm
 * dir is absent) instead of falling back to process.execPath. On nvm-only Linux
 * hosts (no .local/share/fnm/node-versions), the adapter's run-mcp.sh executes
 * the MCP server under bun, so process.execPath is bun; the kernel worker,
 * daemon and auto-login children are then all spawned under bun, which violates
 * the documented node-only requirement (bun's CDP WebSocket client times out
 * against the daemon's Chrome) → circuit breaker trips → every call silently
 * degrades to the ~27s serialized shell.
 *
 * The assertions are path-specific against a fake $HOME layout: with only a
 * fake nvm tree present, the resolver MUST return the fake nvm node binary —
 * before the fix, it skipped nvm entirely and returned process.execPath, so
 * these assertions are red on the old code and green on the new.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveNode } from "../../adapters/huanxin/node-resolve.ts";

function makeFakeHome(versions: Array<[string, string]>): string {
  // versions: [versionDir, nodePathWithinLayout] pairs; last component of the
  // node path (installation/bin/node vs bin/node) selects the layout flavor.
  const home = `${tmpdir()}/hx-node-resolve-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  for (const [v, rel] of versions) {
    const p = join(home, ".nvm/versions/node", v, rel);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, "#!/usr/bin/env node\n");
  }
  return home;
}

test("resolveNode returns the nvm node when the fnm dir is missing (bun-fallback bug)", () => {
  const home = makeFakeHome([["v20.0.0", "bin/node"], ["v22.16.0", "bin/node"]]);
  const saved = process.env.HOME;
  try {
    process.env.HOME = home;
    const resolved = resolveNode();
    assert.equal(
      resolved,
      join(home, ".nvm/versions/node/v22.16.0/bin/node"),
      `expected the highest nvm node; got ${resolved} (execPath fallback bypassed the nvm scan?)`,
    );
  } finally {
    if (saved === undefined) delete process.env.HOME;
    else process.env.HOME = saved;
    rmSync(home, { recursive: true, force: true });
  }
});

test("resolveNode picks the numerically highest version, not lexicographic", () => {
  const home = makeFakeHome([["v9.0.0", "bin/node"], ["v10.1.0", "bin/node"]]);
  const saved = process.env.HOME;
  try {
    process.env.HOME = home;
    // Lexicographic sort would rank v9.0.0 above v10.1.0; numeric must pick v10.
    assert.equal(resolveNode(), join(home, ".nvm/versions/node/v10.1.0/bin/node"));
  } finally {
    if (saved === undefined) delete process.env.HOME;
    else process.env.HOME = saved;
    rmSync(home, { recursive: true, force: true });
  }
});

test("resolveNode falls back to process.execPath only when no manager is present", () => {
  const home = `${tmpdir()}/hx-node-resolve-empty-${Date.now()}`;
  mkdirSync(home, { recursive: true });
  const saved = process.env.HOME;
  try {
    process.env.HOME = home;
    assert.equal(resolveNode(), process.execPath);
  } finally {
    if (saved === undefined) delete process.env.HOME;
    else process.env.HOME = saved;
    rmSync(home, { recursive: true, force: true });
  }
});

test("resolveNode honors the HX_NODE override before any scan", () => {
  const home = makeFakeHome([["v20.0.0", "bin/node"]]);
  const flake = join(home, "custom-node-bin");
  writeFileSync(flake, "#!/usr/bin/env node\n");
  const savedHome = process.env.HOME;
  const savedHx = process.env.HX_NODE;
  try {
    process.env.HOME = home;
    process.env.HX_NODE = flake;
    assert.equal(resolveNode(), flake);
  } finally {
    process.env.HOME = savedHome;
    if (savedHx === undefined) delete process.env.HX_NODE;
    else process.env.HX_NODE = savedHx;
    rmSync(home, { recursive: true, force: true });
  }
});
