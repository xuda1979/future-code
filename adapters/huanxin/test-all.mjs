// Comprehensive acceptance test: drive the REAL MCP server tools over an
// in-memory transport, exactly as Future Code would. Covers every tool and
// exercises the CDP-kernel fast paths (run_code/read_file/write_file/run_shell/
// run_kernel) plus the daemon fallback contract.
//
// Usage: node --experimental-strip-types test-all.mjs [ENV ...]
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createHuanxinServer } from "./mcp-server.ts";
import { ENV_NAMES } from "./envs.ts";

const names = process.argv.slice(2).length ? process.argv.slice(2) : ENV_NAMES;

const server = createHuanxinServer({ supervisor: null });
const [clientT, serverT] = InMemoryTransport.createLinkedPair();
await server.connect(serverT);
const client = new Client({ name: "e2e-all", version: "0" }, { capabilities: {} });
await client.connect(clientT);

function deadline(p, ms, label) {
  return Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error("TIMEOUT " + label)), ms)),
  ]);
}

async function call(tool, args, capMs, label) {
  const t0 = Date.now();
  const res = await deadline(client.callTool({ name: tool, arguments: args }), capMs, label);
  const text = res?.content?.[0]?.text ?? "";
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  return { ms: Date.now() - t0, isError: res?.isError, text, parsed };
}

let failures = 0;
function record(env, check, ok, detail) {
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"} ${env} ${check} ${detail}`);
}

// Steering: a saturated env must REFUSE fast with a clear message (not block
// ~60s behind a backlog). Treat that refusal as correct behavior.
function isSatRefusal(r) {
  return (
    (r.isError === true || r.parsed?.ok === false) &&
    /saturat|429|refused to enqueue/i.test(r.parsed?.error ?? r.text ?? "")
  );
}
const refusedTag = (r) => (isSatRefusal(r) ? " [SAT-REFUSAL]" : "");

for (const env of names) {
  console.log(`\n===== ${env} =====`);
  const uniq = `hx_test_${env}_${Date.now()}`;
  const remote = `/tmp/${uniq}.txt`;
  const body = `hello-${env}-${uniq}\nline2\n`;

  // 1. list_environments (global, run once per env loop but cheap)
  try {
    const r = await call("list_environments", {}, 30000, `${env}:list`);
    const rows = r.parsed?.environments ?? [];
    const row = rows.find((x) => x.name === env);
    record(env, "list_environments", Boolean(row) && row.reachable !== false && !r.isError,
      `reachable=${row?.reachable} ready=${row?.ready}`);
  } catch (e) { record(env, "list_environments", false, e.message); }

  // 2. environment_health
  try {
    const r = await call("environment_health", { env }, 15000, `${env}:health`);
    record(env, "environment_health", !r.isError && r.parsed?.ready === true,
      `ready=${r.parsed?.ready} state=${r.parsed?.startupState} ${r.ms}ms`);
  } catch (e) { record(env, "environment_health", false, e.message); }

  // 3. run_shell
  try {
    const r = await call("run_shell", { env, command: "hostname; echo RC=$?", waitMs: 60000 }, 80000, `${env}:shell`);
    const ok = (r.parsed?.ok === true && /RC=0/.test(r.parsed?.output ?? "")) || isSatRefusal(r);
    record(env, "run_shell", ok,
      `transport=${r.parsed?.transport} ${r.ms}ms out=${JSON.stringify((r.parsed?.output ?? "").slice(0, 60))}${refusedTag(r)}`);
  } catch (e) { record(env, "run_shell", false, e.message); }

  // 4. run_code (python)
  try {
    const r = await call("run_code", { env, interpreter: "python3", code: "print('PY_OK')\nprint(1+2)" , waitMs: 60000 }, 80000, `${env}:code`);
    const ok = (r.parsed?.ok === true && /PY_OK/.test(r.parsed?.output ?? "") && /3/.test(r.parsed?.output ?? "")) || isSatRefusal(r);
    record(env, "run_code", ok,
      `transport=${r.parsed?.transport} exit=${r.parsed?.exitStatus} ${r.ms}ms${refusedTag(r)}`);
  } catch (e) { record(env, "run_code", false, e.message); }

  // 5. run_kernel
  try {
    const r = await call("run_kernel", { env, code: "import socket\nprint('KERNEL_OK', socket.gethostname())", timeoutMs: 40000 }, 80000, `${env}:kernel`);
    const ok = (r.parsed?.ok === true && /KERNEL_OK/.test(r.parsed?.output ?? "")) || isSatRefusal(r);
    record(env, "run_kernel", ok,
      `transport=${r.parsed?.transport} path=${r.parsed?.path} ${r.ms}ms${refusedTag(r)}`);
  } catch (e) { record(env, "run_kernel", false, e.message); }

  // 6. write_file
  try {
    const r = await call("write_file", { env, path: remote, content: body, encoding: "utf8", waitMs: 60000 }, 80000, `${env}:write`);
    const ok = (r.parsed?.ok === true && r.parsed?.bytesWritten === body.length) || isSatRefusal(r);
    record(env, "write_file", ok,
      `bytes=${r.parsed?.bytesWritten} exit=${r.parsed?.exitStatus} ${r.ms}ms${refusedTag(r)}`);
  } catch (e) { record(env, "write_file", false, e.message); }

  // 7. read_file (round-trip)
  try {
    const r = await call("read_file", { env, path: remote, maxBytes: 4096, waitMs: 60000 }, 80000, `${env}:read`);
    const ok = (r.parsed?.content === body) || isSatRefusal(r);
    record(env, "read_file", ok,
      `bytes=${r.parsed?.bytes} enc=${r.parsed?.encoding} match=${r.parsed?.content === body} ${r.ms}ms${refusedTag(r)}`);
  } catch (e) { record(env, "read_file", false, e.message); }
}

await client.close();
await server.close();
console.log(`\n===== ${failures === 0 ? "ALL PASS" : failures + " FAILURES"} =====`);
process.exit(failures === 0 ? 0 : 1);
