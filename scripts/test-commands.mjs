// Test launcher for the slash-command suite. Most files are pure TypeScript
// with no Bun-specific imports and run under Node. A few import `bun:test`
// and/or Bun-style '.js' specifiers that resolve to '.ts' sources; those are
// routed to Bun, matching the other mixed-runtime lanes.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const root = fileURLToPath(new URL("../", import.meta.url));
const testDir = join(root, "tests/commands");
const all = readdirSync(testDir)
  .filter(s => s.endsWith(".test.ts"))
  .sort()
  .map(s => join(testDir, s));

if (!all.length) throw new Error("No tests discovered in tests/commands/");

// A file needs Bun if it imports `bun:test`, or imports a module that pulls in
// a '.js' specifier resolving to '.ts' (Bun's extensionless/'.js'->'.ts'
// resolution). The direct `bun:test` import is the reliable, file-local signal.
const needsBun = f => /from\s+['"]bun:test['"]/.test(readFileSync(f, "utf8"));
const bunTests = all.filter(needsBun);
const nodeTests = all.filter(f => !needsBun(f));
console.log(`Running ${nodeTests.length} Node test file(s) and ${bunTests.length} Bun test file(s) from tests/commands/`);

let failed = 0;

if (nodeTests.length) {
  const result = spawnSync(process.execPath, ["--experimental-strip-types", "--test", ...nodeTests], {
    cwd: root,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) failed += 1;
}

if (bunTests.length) {
  const result = spawnSync("bun", ["test", ...bunTests], { cwd: root, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) failed += 1;
}

process.exitCode = failed ? 1 : 0;
