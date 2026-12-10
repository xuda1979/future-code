#!/usr/bin/env node
/**
 * CDP Jupyter-kernel worker (stable + fast path).
 *
 * Attaches over CDP to the daemon's ALREADY-AUTHENTICATED Chrome (same profile
 * that holds the OAuth2-proxy cookie), opens a DEDICATED page/tab for the
 * kernel, and runs Jupyter code there. Because it uses its own page — never the
 * daemon's xterm page — kernel execs do NOT contend with the daemon's shell
 * lock: verified ~0.4s while a long shell/training command holds the daemon,
 * vs the in-daemon /kernel endpoint blocking 16s+.
 *
 * Protocol (length-safe newline JSON over stdio):
 *   stdin  -> {"id":<n>,"op":"exec"|"ping"|"drop"|"reset","code":"...","timeoutMs":...}
 *   stdout -> {"id":<n>,"ok":true,"ms":...,"output":"...","result":"..."} | {"id":<n>,"ok":false,"error":"..."}
 *
 * Configured via argv/env:
 *   HX_CDP_PORT   (or argv[2])  Chrome remote-debugging port  (e.g. 9224)
 *   HX_ENV_ID     (or argv[3])  train-dev env id (dl-…)        (e.g. dl-9a5a…)
 *   HX_ORIGIN     default https://aihuanxin.cn
 *   HX_INGRESS_ID default 68b329
 *   HX_PROJECT_ID default 21b4208dde424e96b159362ef49c9c96
 *
 * Autonomy note: this only drives a browser the user already runs for this
 * purpose; it takes no new credentials and performs no writes outside the env.
 */
const readline = require('readline');

const fs = require('fs');
const path = require('path');

/**
 * Locate a playwright-core without depending on any particular repo. The
 * globally-installed playwright MCP server bundles one; we also accept a
 * vendored copy beside this adapter or an explicit HX_PLAYWRIGHT override.
 */
function resolvePlaywright() {
  const candidates = [process.env.HX_PLAYWRIGHT];
  // vendored next to this adapter (if present)
  candidates.push(path.join(__dirname, 'node_modules', 'playwright-core'));
  // globally-installed @playwright/mcp ships playwright-core (any fnm version)
  const fnmRoot = path.join(process.env.HOME || '', '.local/share/fnm/node-versions');
  try {
    for (const v of fs.readdirSync(fnmRoot)) {
      candidates.push(path.join(fnmRoot, v, 'installation/lib/node_modules/@playwright/mcp/node_modules/playwright-core'));
    }
  } catch {}
  // bun global installs
  candidates.push(path.join(process.env.HOME || '', '.bun/install/global/node_modules/playwright-core'));

  for (const c of candidates.filter(Boolean)) {
    try {
      return require(c);
    } catch {}
  }
  try {
    return require('playwright-core');
  } catch {}
  try {
    return require('playwright');
  } catch {}
  throw new Error('playwright-core not found (set HX_PLAYWRIGHT to its path)');
}

const CDP_PORT = Number(process.env.HX_CDP_PORT || process.argv[2] || 9224);
const ENV_ID = process.env.HX_ENV_ID || process.argv[3] || 'dl-9a5a098accce31c28cf4c6ca23391341';
const ENV_NAME = process.env.HX_ENV_NAME || process.argv[4] || 'ASI1';
const ORIGIN = process.env.HX_ORIGIN || 'https://aihuanxin.cn';
const INGRESS = process.env.HX_INGRESS_ID || '68b329';
const POOL = process.env.HX_POOL_ID || '6';
const PROJECT = process.env.HX_PROJECT_ID || '21b4208dde424e96b159362ef49c9c96';
const BASE = `/kunlun/ingress/${INGRESS}/${PROJECT}/${ENV_ID}-0`;
// The REAL per-env SPA URL the daemon uses. Loading this (not a bare
// /kunlun/kl-web) is what gives the SPA the project context that Jupyter
// kernel auth (RBAC) requires — otherwise PM requests on ASI2/3/4 return
// "403 RBAC: access denied". The worker re-uses the daemon's authenticated
// Chrome profile via CDP, so this is just navigation, not a new login.
const ENV_URL =
  `${ORIGIN}/kunlun/kl-web?poolId=${POOL}&projectId=${PROJECT}` +
  `#/train-dev/environment/${ENV_ID}?name=${encodeURIComponent(ENV_NAME)}`;

const { chromium } = resolvePlaywright();

let browser = null;
let page = null;
let booting = null;
let bootGen = 0;

// A CDP bootstrap can wedge silently (connectOverCDP against an unresponsive
// Chrome, a hung newPage, or installClient's in-page fetch with no timeout).
// doExec MUST await it with a bound, or one stuck boot makes the worker never
// answer again → client stdio hardcap → breaker trips → env's CDP fast path
// dead until the MCP server restarts (silent ~27s shell for hours/days).
const BOOT_MS = Number(process.env.HX_WORKER_BOOT_MS) || 30000;
// A backend can ACCEPT a request and then never answer (TLS ok, body never
// arrives): an unbounded in-page fetch then holds a Chrome connection forever,
// stalls every exec until doExec's wrap floor, trips the breaker, and pins the
// page's per-host connection pool even after the backend heals. The ws-open
// path is already bounded (20s); its fetch siblings must not stay the
// unbounded exception. Bounded on the exec path (default 20s, tunable).
const FETCH_MS = Number(process.env.HX_INPAGE_FETCH_MS) || 20000;
// How long a FALLBACK-derived ingress base stays valid before the detail API is
// re-probed (bounded) to recover the authoritative jupyterUrl. Small in tests so
// the TTL-expiry path is reachable; production default 60s.
const FALLBACK_TTL = Number(process.env.HX_BASE_FALLBACK_TTL_MS) || 60000;

async function ensurePage() {
  if (page && !page.isClosed()) return page;
  if (booting) return booting;
  const gen = ++bootGen;
  booting = new Promise((resolve, reject) => {
    // Reject a wedged boot after BOOT_MS so the caller fails (bounded) instead
    // of awaiting a never-settling promise forever.
    const timer = setTimeout(() => {
      reject(new Error('cdp boot timeout after ' + BOOT_MS + 'ms (stuck connectOverCDP/newPage/installClient?)'));
    }, BOOT_MS);
    (async () => {
      try {
        const b = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`, { timeout: 15000 });
        const ctx = b.contexts()[0] || (await b.newContext());
        // Dedicated tab on the REAL per-env page (project context required for
        // kernel RBAC); shares the context cookies (OAuth), so no re-login.
        const p = await ctx.newPage();
        await p
          .goto(ENV_URL, { waitUntil: 'domcontentloaded', timeout: 30000 })
          .catch(() => {});
        // Let the SPA bind project/env state before touching the kernel API.
        await p.waitForTimeout(1500).catch(() => {});
        await installClient(p);
        if (bootGen !== gen) {
          // A newer boot has taken over (this one overran an earlier reject):
          // never let the stale boot's half-open browser/page clobber it.
          await b.close().catch(() => {});
          return;
        }
        browser = b;
        page = p;
        clearTimeout(timer);
        resolve(p);
      } catch (e) {
        clearTimeout(timer);
        reject(e);
      }
    })();
  });
  try {
    return await booting;
  } finally {
    if (bootGen === gen) booting = null;
  }
}

// Page-resident engine: persistent channels WebSocket, serial execs on it.
async function installClient(pg) {
  await pg.evaluate(({ base, envId, project, pool, fetchMs, fallbackTtl }) => {
    if (window.__hxw && window.__hxw.ready) return;
    const K = { ready: false, base, envId, project, pool, kernelId: null, ws: null, pending: new Map() };
    window.__hxw = K;

    // Bound every in-page fetch on the exec path (default 20s): a backend that
    // accepts but never answers must not hold a Chrome connection forever nor
    // stall an exec until doExec's wrap floor (breaker trip + per-host pool
    // pinned after the backend heals). The ws-open path is already bounded; the
    // fetch siblings are the unbounded exception. AbortController is what makes
    // the fetch actually release its connection; the race is the backstop that
    // settles regardless (a signal can be ignored by the transport, or absent
    // in an old page / test sandbox) — same deadline either way, one timer.
    K.fetchB = (url, opts) => {
      const ms = fetchMs || 20000;
      const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      let timer = null;
      const guard = new Promise((_, rej) => {
        timer = setTimeout(() => {
          if (ctl) ctl.abort();
          rej(new Error('fetch timeout after ' + ms + 'ms'));
        }, ms);
      });
      const p = ctl
        ? fetch(url, Object.assign({}, opts, { signal: ctl.signal }))
        : fetch(url, opts);
      return Promise.race([p, guard]).then(
        (v) => { if (timer) clearTimeout(timer); return v; },
        (e) => { if (timer) clearTimeout(timer); throw e; },
      );
    };

    // The ingress base is NOT a stable constant: each env's Jupyter lab is
    // served from a per-env `jupyterUrl` (the ingress id / path can differ, and
    // a wrong base returns a 503/404 HTML page for /api/kernels). The SPA keeps
    // the OIDC bearer in localStorage; the detail API returns the authoritative
    // jupyterUrl (status: 2=running, 4=stopped). Resolve it once per page.
    // (Ported from the proven huanxin_kernel_client.js — the hardcoded base
    // only happened to work on ASI1.)
    K.getAccessToken = () => {
      try {
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && k.indexOf('oidc.user:') === 0) {
            const v = JSON.parse(localStorage.getItem(k));
            if (v && v.access_token) return v.access_token;
          }
        }
      } catch (e) {}
      return null;
    };
    K.baseFromUrl = () => {
      const q = new URLSearchParams(location.search);
      const projectId = q.get('projectId');
      const m = location.hash.match(/\/environment\/(dl-[0-9a-f]+)/i);
      const id = K.envId || (m && m[1]);
      if (!projectId || !id) return null;
      const ingress = K.ingressId || '68b329';
      return '/kunlun/ingress/' + ingress + '/' + projectId + '/' + id + '-0';
    };
    // Single-flight ingress-base probe. Returns the running probe so concurrent
    // callers share it (never two detail-API probes in flight at once).
    let probing = null;
    K.probeBase = () => {
      if (probing) return probing;
      probing = (async () => {
        const tok = K.getAccessToken();
        try {
          // The detail API REQUIRES `projectid` + `poolid` headers; without them
          // it returns code 170029 "项目id为空" (project id empty) and no
          // jupyterUrl, which sent us to the hardcoded ASI1-only ingress ->
          // 503/404 on ASI2/3/4 (so the fast path silently fell back to the slow
          // shell). With the headers it returns each env's authoritative
          // jupyterUrl for any env.
          const hdrs = { projectid: K.project, poolid: K.pool };
          if (tok) hdrs.Authorization = 'Bearer ' + tok;
          const r = await K.fetchB('/kunlun/web/develop/v1/detail?id=' + encodeURIComponent(K.envId), {
            credentials: 'include',
            headers: hdrs,
          });
          if (r.ok) {
            const j = await r.json();
            const jurl = j && j.data && j.data.jupyterUrl;
            K.status = j && j.data && j.data.status;
            if (jurl) {
              const mm = jurl.match(/\/kunlun\/ingress\/([^/]+)\//);
              if (mm) K.ingressId = mm[1];
              K.base = jurl.replace(/\/(lab|tree)(\?.*)?$/, '');
              K.fallbackUntil = null; // authoritative again
              K.resolved = true;
              return K.base;
            }
          }
        } catch (e) {}
        const derived = K.baseFromUrl();
        if (!derived) throw new Error('could not resolve ingress base (detail + url fallback failed)');
        K.base = derived;
        // A fallback base is only stale-valid: after the TTL the detail API is
        // re-probed (bounded) so the authoritative jupyterUrl is recovered the
        // moment the backend heals.
        K.fallbackUntil = Date.now() + (fallbackTtl || 60000);
        K.resolved = true;
        return K.base;
      })().finally(() => { probing = null; });
      return probing;
    };

    K.resolveBase = async (bust) => {
      // A base resolved from the detail API is authoritative for the page's
      // life. A FALLBACK base (detail API down) is only stale-valid. When its
      // TTL expires the re-probe runs in the BACKGROUND: the expiring exec keeps
      // the current base and returns immediately — a synchronous stall on a dead
      // detail API once per TTL window, forever, is exactly the repeated
      // slowness this adapter previously shipped. The single-flight probe still
      // recovers the authoritative jupyterUrl the moment the detail API heals,
      // and a failed probe re-arms the TTL (at most ONE probe per window).
      if (K.resolved && !bust) {
        if (!K.fallbackUntil || Date.now() < K.fallbackUntil) return K.base;
        K.probeBase().catch(() => {}); // background; failures re-arm the TTL
        return K.base;
      }
      // First resolution (or an explicit bust): no cached base to return yet, so
      // the probe must complete before the caller can proceed.
      return K.probeBase();
    };

    K.api = async (path, opts) => {
      const b = await K.resolveBase();
      // jupyterUrl may be ABSOLUTE (https://aihuanxin.cn/kunlun/ingress/…) or a
      // path. Joining via `new URL` handles both; naive string concat produced
      // "https://aihuanxin.cnhttps://…" for absolute URLs -> "Failed to fetch".
      const u = new URL(b + '/api' + path, location.origin).toString();
      return K.fetchB(u, Object.assign({ credentials: 'include' }, opts || {}));
    };

    // Prune kernels our leaked fire-and-forget DELETEs left behind: idle
    // (connections:0) kernels older than STALE_MS are orphans from dead
    // sessions. Only touch clearly-dead ones so a live session's kernel (or a
    // busy one) is never disturbed. Bounded so it can't stall kernel-create.
    K.pruneStale = async () => {
      const STALE_MS = 30 * 60 * 1000;
      try {
        const r = await K.api('/kernels');
        if (!r.ok) return 0;
        const kids = await r.json();
        if (!Array.isArray(kids)) return 0;
        const now = Date.now();
        let pruned = 0;
        for (const k of kids) {
          if (!k || !k.id || k.connections !== 0 || k.execution_state !== 'idle') continue;
          const t = Date.parse(k.last_activity || '');
          if (!Number.isFinite(t) || now - t < STALE_MS) continue;
          if (pruned >= 30) break;
          try { await K.api('/kernels/' + k.id, { method: 'DELETE' }); pruned++; } catch {}
        }
        return pruned;
      } catch { return 0; }
    };

    K.createKernel = async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const r = await K.api('/kernels', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'python3' }),
        });
        const txt = await r.text();
        let k = null; try { k = JSON.parse(txt); } catch {}
        if (r.ok && k && k.id) return k.id;
        // 503 = the Jupyter backend is unavailable/restarting (ingress up, kernel
        // service down — the exact ASI2 state observed 2026-12-10). Retrying
        // create within ~1s is futile and pruneStale's own GET just 503s too, so
        // the old loop burned ~4.8s (3× POST + prune + backoff) on EVERY cold
        // CDP attempt before failing the same way. Fail FAST here: the pool trips
        // its circuit breaker and the caller falls to the shell; real recovery is
        // the breaker's 90s cooldown re-probe, not this loop.
        if (r.status === 503) {
          throw new Error('kernel create failed: backend unavailable (503)' + (txt ? ': ' + txt.slice(0, 120) : ''));
        }
        // Genuine resource pressure (kernel cap / 409 / transient 500): free stale
        // orphans and retry with a short backoff instead of collapsing to the
        // slow shell.
        if (r.status === 409 || r.status === 500 || /cap|limit|exceed/i.test(txt)) {
          await K.pruneStale();
          await new Promise((res) => setTimeout(res, 250 * (attempt + 1)));
          continue;
        }
        throw new Error('kernel create failed: ' + txt.slice(0, 200));
      }
      throw new Error('kernel create failed after retries (kernel cap reached?)');
    };

    // Reuse an existing idle kernel (connections:0, execution_state:idle).
    // On a long-lived env dozens of idle kernels accumulate; forcing a fresh
    // POST then hits the server kernel cap ("kernel create failed after
    // retries"). The platform only charges a websocket connection when we
    // attach, so adopting a truly-idle kernel is safe and instant. Only fall
    // back to creating one when none is idle.
    K.adoptIdle = async () => {
      try {
        const r = await K.api('/kernels');
        if (!r.ok) return null;
        const kids = await r.json();
        if (!Array.isArray(kids)) return null;
        for (const k of kids) {
          if (k && k.id && k.name === 'python3' && k.connections === 0 && k.execution_state === 'idle') {
            return k.id;
          }
        }
      } catch {}
      return null;
    };

    K.open = async () => {
      if (K.ws && K.ws.readyState === 1) return K.ws;
      let created = false;
      if (!K.kernelId) {
        // Prefer reusing an idle kernel (instant, avoids the kernel cap);
        // create only when the env has none free.
        const adopted = await K.adoptIdle();
        if (adopted) K.kernelId = adopted;
        else { K.kernelId = await K.createKernel(); created = true; }
      }
      const uid = K.kernelId; // capture: a failed attach must never poison later opens
      // jupyterUrl may be ABSOLUTE (https://aihuanxin.cn/kunlun/ingress/…) or a
      // path; resolve against location.origin exactly like K.api does, then drop
      // the http(s) scheme to the ws(s) equivalent. Building from the static
      // compile-time BASE broke ASI2/3/4 (per-env ingress) — ws open timeout →
      // circuit breaker → silent fallback to the ~27s shell.
      const u = new URL(K.base + '/api/kernels/' + uid + '/channels', location.origin).toString();
      let ws;
      try {
        ws = new WebSocket(u.replace(/^http/, 'ws'));
        await new Promise((res, rej) => {
          const to = setTimeout(() => rej(new Error('ws open timeout')), 20000);
          ws.onopen = () => { clearTimeout(to); res(); };
          ws.onerror = () => { clearTimeout(to); rej(new Error('ws error')); };
        });
      } catch (e) {
        // Attach failed: this kernel is unreachable. If WE created it this
        // attempt it is a would-be orphan (never attached, never dropped, filling
        // the kernel cap until pruneStale's 30-min sweep) — free it best-effort.
        // MUST also reset kernelId so the next open adopts/creates FRESH instead
        // of re-attempting the same poisoned id forever: that loop retrips the
        // circuit breaker on every cooldown probe and keeps the env's CDP fast
        // path dead at the ~27s shell until the worker recycles or the MCP server
        // restarts.
        if (K.kernelId === uid) {
          if (created) { try { await K.api('/kernels/' + uid, { method: 'DELETE' }); } catch {} }
          K.kernelId = null;
        }
        throw e;
      }
      ws.onmessage = (ev) => {
        let m; try { m = JSON.parse(ev.data); } catch { return; }
        const pid = m.parent_header && m.parent_header.msg_id;
        if (!pid || !K.pending.has(pid)) return;
        const st = K.pending.get(pid);
        const ty = m.header && m.header.msg_type;
        if (ty === 'status' && m.content && m.content.execution_state === 'idle') {
          clearTimeout(st.timer); K.pending.delete(pid);
          st.resolve({ ok: true, ms: Math.round(performance.now() - st.t0), output: st.output, result: st.result });
          return;
        }
        if (ty === 'stream') st.output += (m.content && m.content.text) || '';
        else if (ty === 'execute_result') { const t = m.content && m.content.data && m.content.data['text/plain']; if (t != null) st.result = String(t); }
        else if (ty === 'error') st.output += 'ERR:' + (m.content && m.content.ename) + ':' + (m.content && m.content.evalue) + '\n';
      };
      ws.onclose = () => {
        if (K.ws === ws) {
          K.ws = null;
          // This kernel's connection is gone; the kernel itself may be dead too,
          // so forget the id — the next open re-adopts/creates fresh (a stale id
          // would re-attach to a dropped kernel whose channel opens but never
          // idles, then burn the full in-page timeout on every exec).
          K.kernelId = null;
        }
        // Fail in-flight execs NOW: they can never receive their status-idle
        // reply on a dead connection, so leaving them would burn their full
        // in-page timeout (default 60s) before the caller falls back to the
        // shell. Failing fast makes the fallback instant.
        for (const [pid, st] of [...K.pending]) {
          clearTimeout(st.timer);
          K.pending.delete(pid);
          st.resolve({ ok: false, err: 'ws closed', output: st.output, ms: Math.round(performance.now() - st.t0) });
        }
      };
      K.ws = ws;
      return ws;
    };

    K.exec = async (code, timeoutMs) => {
      const ws = await K.open();
      const id = 'w' + Math.random().toString(36).slice(2);
      return new Promise((resolve) => {
        const st = { output: '', result: undefined, t0: performance.now() };
        st.timer = setTimeout(() => {
          K.pending.delete(id);
          // The in-page timeout left the orphaned cell RUNNING on this kernel.
          // The ws is still open, so the next exec would send its execute_request
          // behind the busy cell (Jupyter runs one cell at a time), time out
          // again, and — because err:'timeout' never trips the pool's breaker —
          // degrade the env's CDP path to timeoutMs-per-exec forever. Recover:
          // detach the stuck ws, forget the kernel id, and best-effort DELETE
          // the dedicated stuck kernel (fire-and-forget so the timeout response
          // stays fast; K.api bounds the delete itself). The next open adopts an
          // idle kernel or creates a fresh, answering one.
          const stuck = K.kernelId;
          try { if (K.ws) K.ws.close(); } catch {}
          K.ws = null;
          K.kernelId = null;
          if (stuck) { K.api('/kernels/' + stuck, { method: 'DELETE' }).catch(() => {}); }
          resolve({ ok: false, err: 'timeout', output: st.output, ms: Math.round(performance.now() - st.t0) });
        }, timeoutMs || 60000);
        st.resolve = resolve;
        K.pending.set(id, st);
        ws.send(JSON.stringify({
          header: { msg_id: id, username: '', session: 'hxw', msg_type: 'execute_request', version: '5.3' },
          parent_header: {}, metadata: {},
          content: { code, silent: false, store_history: false, allow_stdin: false, stop_on_error: true },
          channel: 'shell', buffers: [],
        }));
      });
    };

    K.drop = async () => {
      // Capture the id BEFORE closing: ws.close() may synchronously fire
      // onclose, which nulls K.kernelId — on a sync-close transport the DELETE
      // below would then silently never run, orphaning the kernel until
      // pruneStale's 30-min sweep (kernel cap pressure on shared envs).
      const id = K.kernelId;
      try { if (K.ws) K.ws.close(); } catch {}
      K.ws = null; K.kernelId = null;
      // AWAIT the DELETE: a fire-and-forget here is why shared envs leaked
      // dozens of orphaned kernels (the worker exited before the request
      // landed). Awaiting guarantees the kernel is freed before we exit.
      if (id) { try { await K.api('/kernels/' + id, { method: 'DELETE' }); } catch {} }
      return { dropped: id };
    };

    K.ready = true;
  }, { base: BASE, envId: ENV_ID, project: PROJECT, pool: POOL, fetchMs: FETCH_MS, fallbackTtl: FALLBACK_TTL });
}

async function doExec(code, timeoutMs) {
  const pg = await ensurePage();
  const wrapMs = Math.max(30000, (timeoutMs || 60000) + 15000);
  const runner = pg.evaluate(({ c, t }) => window.__hxw.exec(c, t), { c: String(code || ''), t: timeoutMs || 60000 });
  let timer;
  const to = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('page timeout')), wrapMs); });
  try {
    return await Promise.race([runner, to]);
  } finally {
    clearTimeout(timer);
  }
}

async function handle(msg) {
  if (msg.op === 'ping') {
    await ensurePage();
    return { ok: true };
  }
  if (msg.op === 'drop') {
    if (page && !page.isClosed()) await page.evaluate(() => window.__hxw && window.__hxw.drop()).catch(() => {});
    return { ok: true };
  }
  if (msg.op === 'reset') {
    if (page && !page.isClosed()) await page.evaluate(() => window.__hxw && window.__hxw.drop()).catch(() => {});
    if (page && !page.isClosed()) await installClient(page);
    return { ok: true };
  }
  // Diagnostic: probe a set of candidate Jupyter URLs and report status +
  // content-type + a short body snippet. Discriminates "wrong base/path" from
  // "backend genuinely down" by comparing a working env (ASI1) to a broken one.
  if (msg.op === 'kprobe') {
    const pg = await ensurePage();
    const r = await pg.evaluate(async () => {
      const K = window.__hxw;
      if (!K) return { err: 'client not installed' };
      const out = [];
      const base = await K.resolveBase().catch((e) => null);
      const paths = ['/api/status', '/api/kernels', '/api/kernelspecs', '/lab', '/tree', '/api'];
      const candidates = [];
      if (base) for (const p of paths) candidates.push({ label: 'base' + p, url: new URL(base + p, location.origin).toString() });
      // Also probe the raw jupyterUrl host root (no ingress path) as a control.
      for (const c of candidates) {
        try {
          const res = await fetch(c.url, { credentials: 'include', redirect: 'manual' });
          const ct = res.headers.get('content-type') || '';
          const txt = await res.text();
          out.push({ label: c.label, url: c.url, status: res.status, type: res.type, ct, snippet: txt.slice(0, 100).replace(/\s+/g, ' ') });
        } catch (e) {
          out.push({ label: c.label, url: c.url, err: String(e) });
        }
      }
      return { base, probes: out };
    });
    return { ok: !r.err, diag: r };
  }
  // Diagnostic: list kernels (id/name/connections/execution_state) so we can
  // see orphans filling the per-env kernel cap. Uses the worker's own RBAC-
  // correct resolveBase, so it reads the same /api/kernels the exec path uses.
  if (msg.op === 'klist') {
    const pg = await ensurePage();
    const r = await pg.evaluate(async () => {
      const K = window.__hxw;
      if (!K) return { err: 'client not installed' };
      try {
        // Raw detail API response — tells us the env's jupyterUrl + status so we
        // can distinguish "Jupyter not provisioned" from "wrong ingress base".
        let detail = null;
        try {
          const tok = K.getAccessToken();
          const hdrs = { projectid: K.project, poolid: K.pool };
          if (tok) hdrs.Authorization = 'Bearer ' + tok;
          const dr = await fetch('/kunlun/web/develop/v1/detail?id=' + encodeURIComponent(K.envId), {
            credentials: 'include', headers: hdrs,
          });
          const dt = await dr.text();
          try { detail = { status: dr.status, data: JSON.parse(dt) }; } catch { detail = { status: dr.status, raw: dt.slice(0, 200) }; }
        } catch (e) { detail = { err: String(e) }; }
        const base = await K.resolveBase();
        const res = await K.api('/kernels');
        const txt = await res.text();
        let kids = null; try { kids = JSON.parse(txt); } catch {}
        return { base, kernApiStatus: res.status, count: Array.isArray(kids) ? kids.length : null,
          kernels: Array.isArray(kids) ? kids.map(k => ({ id: k.id, name: k.name, conn: k.connections, st: k.execution_state, last: k.last_activity })) : null,
          raw: Array.isArray(kids) ? undefined : txt.slice(0, 160), detail };
      } catch (e) { return { err: String(e) }; }
    });
    return { ok: !r.err, diag: r };
  }
  // Diagnostic: delete orphans (conn:0 idle older than maxAgeMs, default 0=any
  // age) to free the kernel cap. Bounded; never touches a connected kernel.
  if (msg.op === 'kprune') {
    const pg = await ensurePage();
    const maxAge = Number(msg.maxAgeMs || 0);
    const r = await pg.evaluate(async (age) => {
      const K = window.__hxw;
      if (!K) return { err: 'client not installed' };
      const now = Date.now();
      let deleted = 0, scanned = 0;
      try {
        const res = await K.api('/kernels');
        const kids = await res.json();
        if (!Array.isArray(kids)) return { err: 'no kernel array', status: res.status };
        for (const k of kids) {
          scanned++;
          if (!k || !k.id || k.connections !== 0 || k.execution_state !== 'idle') continue;
          const t = Date.parse(k.last_activity || '');
          if (Number.isFinite(t) && now - t < age) continue;
          try { await K.api('/kernels/' + k.id, { method: 'DELETE' }); deleted++; } catch {}
          if (deleted >= 50) break;
        }
        return { scanned, deleted };
      } catch (e) { return { err: String(e) }; }
    }, maxAge);
    return { ok: !r.err, diag: r };
  }
  // default: exec
  const r = await doExec(msg.code, msg.timeoutMs);
  return Object.assign({ ok: r.ok !== false }, r);
}

const rl = readline.createInterface({ input: process.stdin });
let inflight = 0;
let closing = false;
// The page + channels ws are a SINGLE serial resource ("serial execs" per the
// installClient comment) but every 'line' used to dispatch handle() concurrently.
// Two concurrent execs through a COLD worker then BOTH pass K.open()'s
// `if (!K.kernelId)` before either awaits — both create a kernel, the loser is
// orphaned (never connected, never dropped), and repeated cold races fill the
// server kernel cap → "kernel create failed after retries" → ~27s shell
// fallback. Chain every handle() so one message completes before the next runs.
let queue = Promise.resolve();

function enqueue(msg) {
  const run = queue.then(() => handle(msg));
  // Keep the chain alive across failures: a rejected run must not stall later
  // messages (the caller still gets the error via the returned promise).
  queue = run.catch(() => {});
  return run;
}

function maybeExit() {
  if (closing && inflight === 0 && !exiting) exitNow();
}
let exiting = false;
async function exitNow() {
  if (exiting) return;
  exiting = true;
  // Drop the remote Jupyter kernel BEFORE closing the page. This exitNow path
  // is reached via stdin EOF, i.e. the PARENT MCP process died — often by
  // SIGTERM, which Bun does NOT surface to process.once('exit') listeners
  // (verified 2026-12-11), so the pool's graceful dispose(true)/{op:'drop'} is
  // skipped. Closing the page only drops the kernel's websocket (connection→0);
  // the kernel itself persists server-side as an idle orphan. Over hours/days of
  // sessions/monitoring these leak against the shared per-env kernel cap (the
  // only other pruneStale call runs on cap pressure in createKernel, so orphans
  // otherwise accumulate), pushing 'kernel create' into 409/cap 503s. Mirror
  // K.drop: await the DELETE (bounded) so it lands before we exit, exactly as
  // the graceful path already promises at kernel-worker-client.ts dispose().
  try {
    if (page && !page.isClosed()) {
      await Promise.race([
        page.evaluate(() => window.__hxw && window.__hxw.drop()).catch(() => {}),
        new Promise((r) => setTimeout(r, 1500)),
      ]);
    }
  } catch {}
  // Close the dedicated tab BEFORE disconnecting. browser.close() over a
  // connectOverCDP connection only DISCONNECTS from the shared daemon browser;
  // it does NOT close tabs we created with ctx.newPage(). Without an explicit
  // page.close() every worker recycle (idle timeout, session end) orphans a
  // heavy kl-web SPA tab in the long-lived daemon browser, accumulating over
  // hours/days of monitoring (live 2026-12-10: ASI4=19, ASI2=13 tabs). Await
  // the close (bounded) so the CDP Target.closeTarget actually reaches the
  // daemon before process.exit truncates the socket; the parent hard-kills us
  // ~3s after 'drop', so the 1500ms bound is well inside its grace window.
  try {
    if (page && !page.isClosed()) {
      await Promise.race([page.close().catch(() => {}), new Promise((r) => setTimeout(r, 1500))]);
    }
  } catch {}
  try { if (browser) browser.close(); } catch {}
  process.exit(0);
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const id = msg.id;
  inflight++;
  // 'drop' must bypass the serial chain: it is the parent's shutdown/cleanup op
  // and the parent hard-kills us ~3s after sending it, so waiting behind a long
  // exec would orphan this kernel. Running it concurrently only deletes a kernel
  // we already own — the same behavior as before serialization.
  const run = msg.op === 'drop' ? handle(msg) : enqueue(msg);
  run
    .then((res) => process.stdout.write(JSON.stringify(Object.assign({ id }, res)) + '\n'))
    .catch((e) => process.stdout.write(JSON.stringify({ id, ok: false, error: e && e.message ? e.message : String(e) }) + '\n'))
    .finally(() => { inflight--; maybeExit(); });
});
// stdin EOF: finish in-flight requests, then exit (one-shot pipe friendly).
rl.on('close', () => { closing = true; maybeExit(); });
