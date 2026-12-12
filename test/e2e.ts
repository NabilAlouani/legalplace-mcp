// End-to-end test: starts the fake LegalPlace and the server, then drives the sign-in page, every tool,
// renewal, a restart, a trusted-device sign-in and a sign-out, in three LegalPlace variants.
// Usage: npm test   (needs `npm run build` first; npm test does it)
// Ports 4410-4412 (mock) and 3410-3412 (server). Prints one line per check and exits 1 if any fails.
//
// Antivirus note: some antivirus web shields (seen with Norton on Windows) rewrite local responses on paths
// ending in /mcp, even over HTTPS, and every MCP check fails. Then run: E2E_PIPE=1 npm test
// MCP calls then go through a local pipe (test/pipe-preload.cjs) instead of the network. The server is unchanged.

import { spawn, type ChildProcess } from "node:child_process";
import { request } from "node:http";
import { Readable } from "node:stream";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const KEY = "e2e-test-key-0123456789abcdef";
const EMAIL = "user@example.com", PASSWORD = "correct-horse", CODE = "424242";
const SCHEME = "http";
const PIPE = process.env.E2E_PIPE === "1";
const pipeOf = (port: number) => (process.platform === "win32" ? `\\\\.\\pipe\\lpmcp-e2e-${port}` : join(tmpdir(), `lpmcp-e2e-${port}.sock`));

// fetch for /mcp calls: over the local pipe when E2E_PIPE=1, else the normal fetch.
const mcpFetch = (base: string) => !PIPE ? fetch : (input: string | URL | Request, init: RequestInit = {}) => new Promise<Response>((resolve, reject) => {
  const u = new URL(input instanceof Request ? input.url : String(input));
  const headers: Record<string, string> = {};
  new Headers(init.headers).forEach((v, k) => { headers[k] = v; });
  const req = request({ socketPath: pipeOf(Number(new URL(base).port)), path: u.pathname + u.search, method: init.method ?? "GET", headers }, (res) => {
    const h = new Headers();
    for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) h.set(k, Array.isArray(v) ? v.join(", ") : v);
    const empty = res.statusCode === 204 || res.statusCode === 304;
    resolve(new Response(empty ? null : (Readable.toWeb(res) as ReadableStream), { status: res.statusCode, headers: h }));
  });
  req.on("error", reject);
  init.signal?.addEventListener("abort", () => req.destroy());
  if (init.body) req.write(init.body as string);
  req.end();
});
const TTL = 6; // seconds: short, so renewal happens during the test

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${!ok && detail ? `\n      ${detail.slice(0, 400)}` : ""}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Proc { p: ChildProcess; log: string[] }
function start(cmd: string, args: string[], env: Record<string, string>, ready: RegExp): Promise<Proc> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"], shell: process.platform === "win32" });
    const log: string[] = [];
    const onData = (d: Buffer) => { for (const l of d.toString().split("\n")) if (l.trim()) { log.push(l); if (ready.test(l)) resolve({ p, log }); } };
    p.stdout!.on("data", onData); p.stderr!.on("data", onData);
    p.on("exit", (c) => reject(new Error(`${cmd} exited ${c}: ${log.slice(-5).join(" | ")}`)));
    setTimeout(() => reject(new Error(`${cmd} not ready: ${log.slice(-5).join(" | ")}`)), 20_000);
  });
}
const stop = async (x?: Proc) => {
  if (!x?.p.pid) return;
  x.p.removeAllListeners("exit");
  if (process.platform === "win32") spawn("taskkill", ["/pid", String(x.p.pid), "/T", "/F"]);
  else x.p.kill();
  await sleep(500);
};

const mock = (port: number, env: Record<string, string> = {}) =>
  start("npx", ["tsx", "test/mock-legalplace.ts"], { MOCK_PORT: String(port), MOCK_ACCESS_TTL: String(TTL), ...env }, /mock LegalPlace on/);
const server = (port: number, mockPort: number, dataDir: string) =>
  start("node", ["dist/server.js"], {
    MCP_BEARER: KEY, PORT: String(port), DATA_DIR: dataDir, LP_API_BASE: `http://127.0.0.1:${mockPort}`,
    ...(PIPE ? { NODE_OPTIONS: "--require ./test/pipe-preload.cjs", E2E_PIPE_PATH: pipeOf(port) } : {}),
  }, /listening on/);

async function mcp(base: string, fn: (c: Client) => Promise<unknown>, headers: Record<string, string> = { Authorization: `Bearer ${KEY}` }) {
  const c = new Client({ name: "e2e", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers }, fetch: mcpFetch(base) }));
  try { return await fn(c); } finally { await c.close(); }
}
async function tool(base: string, name: string, args: Record<string, unknown> = {}) {
  return mcp(base, async (c) => {
    const r = await c.callTool({ name, arguments: args });
    const t = (r.content as { text: string }[])[0]?.text ?? "";
    let j: any; try { j = JSON.parse(t); } catch { /* text */ }
    return { err: !!r.isError, text: t, json: j };
  }) as Promise<{ err: boolean; text: string; json: any }>;
}
const linkIn = (t: string) => t.match(/https?:\/\/\S+\/connect\?k=[\w.-]+/)?.[0];
const post = async (base: string, step: string, body: object) => {
  const r = await fetch(`${base}/connect/${step}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => ({})) as any };
};
async function signIn(base: string) {
  const r = await tool(base, "session_status");
  const link = linkIn(r.text)!;
  const k = new URL(link).searchParams.get("k")!;
  const a = await post(base, "login", { k, email: EMAIL, password: PASSWORD, trusted: true });
  if (a.json.done) return { k, first: a };
  return { k, first: a, second: await post(base, "code", { k, code: CODE }) };
}

// ---------- Scenario A: cookie sessions, like the real LegalPlace ----------
async function scenarioCookies() {
  console.log("\n# A. Cookie sessions (as pro.legalplace.fr)");
  const dir = mkdtempSync(join(tmpdir(), "lpmcp-")), M = 4410, S = 3410, base = `${SCHEME}://127.0.0.1:${S}`;
  let m = await mock(M), s = await server(S, M, dir);
  try {
    check("health says ok", (await (await fetch(`${base}/health`)).text()) === "ok");
    for (const [label, h, want] of [
      ["no key -> 401", {}, 401], ["wrong key -> 401", { Authorization: "Bearer nope" }, 401],
      ["Authorization: Bearer <key> accepted", { Authorization: `Bearer ${KEY}` }, 200],
      ["Authorization: <key> (no prefix) accepted", { Authorization: KEY }, 200],
      ["X-API-Key: <key> accepted", { "X-API-Key": KEY }, 200],
    ] as const) {
      const r = await mcpFetch(base)(`${base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...h },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "0" } } }) });
      await r.text();
      check(label, r.status === want, `got ${r.status}`);
    }
    const info = await mcp(base, async (c) => ({ i: c.getInstructions() ?? "", t: (await c.listTools()).tools.map((t) => t.name) })) as { i: string; t: string[] };
    check("server briefing sent on connect", info.i.includes("session_status") && info.i.includes("cents"));
    check("10 tools listed", info.t.length === 10, info.t.join(","));

    const st = await tool(base, "session_status");
    const link = linkIn(st.text);
    check("not connected: error with a sign-in link", st.err && !!link, st.text);
    const lt = await tool(base, "list_transactions");
    check("not connected: other tools give the link too", lt.err && !!linkIn(lt.text));

    const k = new URL(link!).searchParams.get("k")!;
    check("sign-in page shows the form", (await (await fetch(link!.replace(/^https?:\/\/[^/]+/, base))).text()).includes(`if ("form" === "expired")`));
    const bad = await post(base, "login", { k, email: EMAIL, password: "wrong", trusted: true });
    check("wrong password refused", bad.status === 400 && /did not accept/.test(bad.json.error), JSON.stringify(bad));
    const ok1 = await post(base, "login", { k, email: EMAIL, password: PASSWORD, trusted: true });
    check("right password: code step, where it was sent", ok1.status === 200 && ok1.json.done === false && /42/.test(ok1.json.target), JSON.stringify(ok1));
    const badc = await post(base, "code", { k, code: "111111" });
    check("wrong code refused", badc.status === 400 && /did not work/.test(badc.json.error), JSON.stringify(badc));
    const okc = await post(base, "code", { k, code: CODE });
    check("right code: done", okc.status === 200 && okc.json.done === true, JSON.stringify(okc));
    check("used link: page says expired", (await (await fetch(`${base}/connect?k=${k}`)).text()).includes(`if ("expired" === "expired")`));
    check("used link: post refused", (await post(base, "login", { k, email: EMAIL, password: PASSWORD })).status === 410);
    const [id, exp] = k.split(".");
    check("forged link refused", (await (await fetch(`${base}/connect?k=${id}.${Number(exp) + 999}.AAAAAAAAAAAAAAAAAAAAAA`)).text()).includes(`if ("expired" === "expired")`));
    check("first login sent no deviceId, like the web app", m.log.filter((l) => l.startsWith("mock login"))[0] === "mock login deviceId=none", m.log.filter((l) => l.startsWith("mock login")).join(" | "));
    check("honest User-Agent on every call", !m.log.some((l) => l.includes("unexpected user-agent")));

    const st2 = await tool(base, "session_status");
    check("session_status: connected, 1 company", !st2.err && st2.json?.connected === true && st2.json?.companies === 1, st2.text);
    const lc = await tool(base, "list_companies");
    check("list_companies", !lc.err && lc.json?.[0]?.name === "Exemple Conseil SASU", lc.text);
    const tr = await tool(base, "list_transactions", { take: 3 });
    check("list_transactions: 3 rows, cents turned into euros", !tr.err && tr.json.transactions.length === 3 && tr.json.transactions[0].amount_eur === -2.99 && tr.json.transactions[0].operations[0].vat_rate_percent === 20, tr.text.slice(0, 300));
    check("list_transactions: receipt status in words", tr.json?.transactions?.[0]?.receipt === "missing");
    const gt = await tool(base, "get_transaction", { id: "tx_3" });
    check("get_transaction", !gt.err && gt.json?.id === "tx_3");
    const bad_id = await tool(base, "get_transaction", { id: "../company" });
    check("get_transaction refuses a path as id", bad_id.err);
    const mr = await tool(base, "missing_receipts", { from: "2026-11-01", to: "2026-11-30" });
    check("missing_receipts (Nov): SNCF and the laptop only, total -734.50",
      !mr.err && mr.json.missing.map((x: any) => x.id).join() === "tx_4,tx_2" && mr.json.missing_total_eur === -734.5 && mr.json.complete === true, mr.text.slice(0, 400));
    check("missing_receipts: counts by status", mr.json?.receipt_counts?.["not needed"] === 2 && mr.json?.receipt_counts?.attached === 1, JSON.stringify(mr.json?.receipt_counts));
    const fs = await tool(base, "financial_summary", { start_date: "2026-11-01", end_date: "2026-11-30" });
    check("financial_summary in euros, dates and shares untouched",
      !fs.err && fs.json["accounting-impacts"].Turnover === 2400 && fs.json["main-expenses"].expenses[0].amount === 312 && fs.json["main-expenses"].expenses[0].weight === "0.66" && fs.json["cash-flow"][0].date === "2026-11" && fs.json["cash-flow"][0].balance === 8120.33, fs.text.slice(0, 400));
    const vb = await tool(base, "vat_balance");
    check("vat_balance in euros", !vb.err && vb.json.vatBalance === 1240.5 && vb.json.vatReferenceDate === "2026-01-01", vb.text);
    const cats = await tool(base, "list_categories");
    check("list_categories: VAT as a percent", !cats.err && cats.json[0].default_vat_rate_percent === 20, cats.text);
    const le = await tool(base, "list_endpoints");
    check("list_endpoints: no sign-in, user or tracking endpoints", !le.err && !/\/auth\/|\/user|ampli|tax-credentials/.test(le.text), le.text.slice(0, 200));
    check("read allowed on /api/immobilisation", !(await tool(base, "read", { path: "/api/immobilisation" })).err);
    for (const p of ["/api/company/c_1/user", "/api/auth/informations", "/ampli-api/sdk/v1/decide", "/api/company/%2e%2e/vat-balance", "/api/company/c_1\\..\\user", "/api/company/./vat-balance", "/api/company/../auth/informations"]) {
      check(`read refused: ${p}`, (await tool(base, "read", { path: p })).err);
    }
    check("blocked endpoint never reached LegalPlace", !m.log.some((l) => l.includes("/user")));

    console.log(`      waiting ${TTL + 2}s for the access cookie to expire...`);
    await sleep((TTL + 2) * 1000);
    const after = await tool(base, "list_companies");
    check("after expiry: renewed by itself, call works", !after.err, after.text);
    check("renewal used POST /api/auth/refresh with the cookie", s.log.some((l) => l.startsWith("renewed")) && m.log.some((l) => l.includes("POST /api/auth/refresh")), s.log.slice(-5).join(" | "));

    await stop(s);
    s = await server(S, M, dir);
    const rs = await tool(base, "session_status");
    check("after a restart: still connected, no new sign-in", !rs.err && rs.json?.connected === true, rs.text);

    const file = readFileSync(join(dir, "session.enc"), "utf8");
    check("session file: no email, password, cookie or token in clear", ![EMAIL, PASSWORD, "access_token", "eyJ", "refresh"].some((x) => file.includes(x)));
    check("server log: no email or password", ![EMAIL, PASSWORD].some((x) => s.log.join("\n").includes(x)));

    // LegalPlace forgets every session (as after a password change): tools must ask for a sign-in, cleanly.
    await stop(m);
    m = await mock(M);
    const gone = await tool(base, "list_companies");
    check("session gone on LegalPlace: tool gives a new sign-in link", gone.err && !!linkIn(gone.text), gone.text);
    check("server logged the sign-out", s.log.some((l) => l.startsWith("signed out")));
  } finally { await stop(s); await stop(m); rmSync(dir, { recursive: true, force: true }); }
}

// ---------- Scenario A2: "Trust this server" skips the code next time ----------
async function scenarioTrusted() {
  console.log("\n# A2. Trusted device");
  const dir = mkdtempSync(join(tmpdir(), "lpmcp-")), M = 4411, S = 3411, base = `${SCHEME}://127.0.0.1:${S}`;
  const m = await mock(M), s = await server(S, M, dir);
  try {
    const one = await signIn(base);
    check("first sign-in with 'trust' ticked needs the code", one.first.json.done === false && one.second?.json.done === true, JSON.stringify(one));
    await fetch(`http://127.0.0.1:${M}/__test/forget-sessions`, { method: "POST" });
    const gone = await tool(base, "list_companies");
    check("LegalPlace forgot the session: sign-in link given", gone.err && !!linkIn(gone.text), gone.text);
    const two = await signIn(base);
    check("next sign-in: no code asked (trusted device)", two.first.json.done === true && !two.second, JSON.stringify(two));
    check("it sent the trust cookie and LegalPlace's deviceId", m.log.filter((l) => l.includes("POST /api/auth/v2/login ")).pop()?.includes("trust-cookie") === true && m.log.filter((l) => l.startsWith("mock login")).pop() === "mock login deviceId=given", m.log.slice(-6).join(" | "));
    check("tools work again", !(await tool(base, "list_companies")).err);
  } finally { await stop(s); await stop(m); rmSync(dir, { recursive: true, force: true }); }
}

// ---------- Scenario B: LegalPlace without cookies (Bearer tokens only) ----------
async function scenarioBearer() {
  console.log("\n# B. Fallback: tokens in the JSON body only, sent as Authorization: Bearer");
  const dir = mkdtempSync(join(tmpdir(), "lpmcp-")), M = 4412, S = 3412, base = `${SCHEME}://127.0.0.1:${S}`;
  const m = await mock(M, { MOCK_AUTH: "bearer" }), s = await server(S, M, dir);
  try {
    const r = await signIn(base);
    check("sign-in works", r.second?.json.done === true, JSON.stringify(r));
    check("tools work with the Bearer token", !(await tool(base, "list_companies")).err);
    await sleep((TTL + 2) * 1000);
    const after = await tool(base, "list_companies");
    check("after expiry: renewed with the refresh token as Bearer", !after.err && s.log.some((l) => l.startsWith("renewed")), after.text + " | " + s.log.slice(-4).join(" | "));
  } finally { await stop(s); await stop(m); rmSync(dir, { recursive: true, force: true }); }
}

// ---------- Scenario C: LegalPlace's firewall asks for a captcha ----------
async function scenarioWaf() {
  console.log("\n# C. AWS WAF captcha in front of LegalPlace");
  const dir = mkdtempSync(join(tmpdir(), "lpmcp-")), M = 4412, S = 3412, base = `${SCHEME}://127.0.0.1:${S}`;
  const m = await mock(M, { MOCK_WAF: "1" }), s = await server(S, M, dir);
  try {
    const st = await tool(base, "session_status");
    const k = new URL(linkIn(st.text)!).searchParams.get("k")!;
    const r = await post(base, "login", { k, email: EMAIL, password: PASSWORD, trusted: true });
    check("sign-in page explains the captcha block plainly", r.status === 400 && /captcha/i.test(r.json.error), JSON.stringify(r));
  } finally { await stop(s); await stop(m); rmSync(dir, { recursive: true, force: true }); }
}

try {
  await scenarioCookies();
  await scenarioTrusted();
  await scenarioBearer();
  await scenarioWaf();
} catch (e) {
  failures++;
  console.log(`FAIL  test run crashed: ${(e as Error).message}`);
}
console.log(`\n${failures ? `${failures} check(s) failed` : "All checks passed"}`);
process.exit(failures ? 1 : 0);
