// End-to-end test: starts the fake LegalPlace and the server, then drives the sign-in page, every tool,
// renewal, a restart, a trusted-device sign-in and a sign-out, in three LegalPlace variants, then the writes:
// the defaults (notes and categories on) and the optional ones, each with its switch.
// Usage: npm test   (needs `npm run build` first; npm test does it)
// Ports 4410-4415 (mock) and 3410-3416 (server). Prints one line per check and exits 1 if any fails.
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
import { parisDay, readSwitches } from "../src/writes.js";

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
const server = (port: number, mockPort: number, dataDir: string, env: Record<string, string> = {}) =>
  start("node", ["dist/server.js"], {
    ...env, MCP_BEARER: KEY, PORT: String(port), DATA_DIR: dataDir, LP_API_BASE: `http://127.0.0.1:${mockPort}`,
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
  console.log("\n# A. Cookie sessions (as pro.legalplace.fr), READ_ONLY=1");
  const dir = mkdtempSync(join(tmpdir(), "lpmcp-")), M = 4410, S = 3410, base = `${SCHEME}://127.0.0.1:${S}`;
  const RO = { READ_ONLY: "1" };
  let m = await mock(M), s = await server(S, M, dir, RO);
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
    const info = await mcp(base, async (c) => ({ i: c.getInstructions() ?? "", tools: (await c.listTools()).tools })) as { i: string; tools: { name: string; annotations?: { readOnlyHint?: boolean } }[] };
    const names = info.tools.map((t) => t.name);
    check("server briefing sent on connect", info.i.includes("session_status") && info.i.includes("cents"));
    check("READ_ONLY=1: 11 read tools, no write tool", names.length === 11 && !names.some((n) => /add_|set_|attach|categorize/.test(n)), names.join(","));
    check("READ_ONLY=1: briefing says nothing can change", /can change in LegalPlace: nothing/.test(info.i), info.i.slice(0, 300));
    check("every tool marked read-only", info.tools.every((t) => t.annotations?.readOnlyHint === true), JSON.stringify(info.tools.map((t) => [t.name, t.annotations])));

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
    const pi = await tool(base, "list_purchase_invoices");
    check("list_purchase_invoices: in euros, total = before VAT + VAT", !pi.err && pi.json.invoices[0].total_eur === 89 && pi.json.invoices[0].amount_excl_vat_eur === 80.91 && pi.json.invoices[0].supplier === "SNCF", pi.text.slice(0, 300));
    check("list_categories: money in or out, and usable flag", cats.json.find((c: any) => c.id === "cat_11")?.for === "money in" && cats.json.find((c: any) => c.id === "cat_18")?.usable_by_set_category === false && cats.json.find((c: any) => c.id === "cat_10")?.usable_by_set_category === true, cats.text.slice(0, 300));
    check("READ_ONLY=1: no write ever reached LegalPlace", !m.log.some((l) => /^mock (PUT|PATCH|DELETE)|note write/.test(l)) && !m.log.some((l) => /^mock POST (?!\/api\/auth\/)/.test(l)), m.log.filter((l) => !l.startsWith("mock GET")).join(" | "));

    console.log(`      waiting ${TTL + 2}s for the access cookie to expire...`);
    await sleep((TTL + 2) * 1000);
    const after = await tool(base, "list_companies");
    check("after expiry: renewed by itself, call works", !after.err, after.text);
    check("renewal used POST /api/auth/refresh with the cookie", s.log.some((l) => l.startsWith("renewed")) && m.log.some((l) => l.includes("POST /api/auth/refresh")), s.log.slice(-5).join(" | "));

    await stop(s);
    s = await server(S, M, dir, RO);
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

// ---------- Scenario D: the default writes, notes and categories ----------
const writesOf = async (M: number) => (await (await fetch(`http://127.0.0.1:${M}/__test/writes`)).json()) as string[];
const mockTx = async (M: number, id: string) => (await (await fetch(`http://127.0.0.1:${M}/__test/tx/${id}`)).json()) as any;
const toolsOf = (base: string) => mcp(base, async (c) => ({ i: c.getInstructions() ?? "", tools: (await c.listTools()).tools })) as Promise<{ i: string; tools: { name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }[] }>;

async function scenarioDefaults() {
  console.log("\n# D. Default writes: notes and categories (no switch set)");
  const dir = mkdtempSync(join(tmpdir(), "lpmcp-")), M = 4413, S = 3413, base = `${SCHEME}://127.0.0.1:${S}`;
  const m = await mock(M), s = await server(S, M, dir);
  const noteWrites = async () => (await writesOf(M)).filter((l) => l.startsWith("PUT transaction") && l.endsWith("keys=comment"));
  try {
    const info = await toolsOf(base);
    const names = info.tools.map((t) => t.name);
    const writeTools = info.tools.filter((t) => t.annotations?.readOnlyHint === false).map((t) => t.name).sort();
    check("defaults: 13 tools, the only writes are add_notes and set_category", info.tools.length === 13 && writeTools.join() === "add_notes,set_category", names.join(","));
    const hint = (n: string) => info.tools.find((t) => t.name === n)?.annotations?.destructiveHint;
    check("adding a note is marked not destructive; replacing a category is marked destructive", hint("add_notes") === false && hint("set_category") === true);
    check("briefing: lists what can change, show first and wait for yes", /add notes to transactions; change a transaction's category/.test(info.i) && /wait for their yes/.test(info.i), info.i.slice(0, 500));
    check("startup log names the writes", s.log.some((l) => /writes: notes, categories$/.test(l)), s.log.join(" | "));
    const early = await tool(base, "add_notes", { notes: [{ transaction_id: "tx_4", note: "x" }] });
    check("signed out: a write gives the sign-in link, writes nothing", early.err && !!linkIn(early.text) && (await writesOf(M)).length === 0, early.text);
    await signIn(base);
    const st = await tool(base, "session_status");
    check("session_status: 2 writes on, 3 off with their switch", st.json?.can_change?.length === 2 && st.json?.switched_off?.length === 3 && st.json.switched_off.some((x: string) => x.includes("ALLOW_INVOICE_STATUS=1")), st.text);

    // Notes
    const a = await tool(base, "add_notes", { source: "Qonto", notes: [{ transaction_id: "tx_4", note: "Train Paris-Lyon, client meeting" }, { transaction_id: "tx_3", note: "Hébergement site" }] });
    check("notes: 2 added", !a.err && a.json.added === 2 && !a.json.failed, a.text);
    check("notes: empty note becomes \"Qonto: <note>\"", (await mockTx(M, "tx_4")).comment === "Qonto: Train Paris-Lyon, client meeting");
    check("notes: existing note kept, new one below", (await mockTx(M, "tx_3")).comment === "Facture OVH novembre\n\nQonto: Hébergement site");
    const again = await tool(base, "add_notes", { source: "Qonto", notes: [{ transaction_id: "tx_4", note: "Train Paris-Lyon, client meeting" }, { transaction_id: "tx_3", note: "Hébergement site" }] });
    check("notes: same call again writes nothing", again.json?.already_there === 2 && (await noteWrites()).length === 2, again.text);
    const mixed = await tool(base, "add_notes", { notes: [{ transaction_id: "tx_99", note: "nope" }, { transaction_id: "tx_5", note: "Frais de tenue de compte" }] });
    check("notes: unknown transaction fails alone, the other is added", mixed.json?.failed === 1 && mixed.json?.added === 1 && mixed.json.results[0].result === "failed", mixed.text);
    const long = await tool(base, "add_notes", { notes: [{ transaction_id: "tx_3", note: "x".repeat(1990) }] });
    check("notes: over 2,000 characters refused before writing", long.json?.refused === 1 && /2000/.test(long.json.results[0].reason) && (await noteWrites()).length === 3, long.text.slice(0, 300));
    check("notes: bad id refused", (await tool(base, "add_notes", { notes: [{ transaction_id: "../company", note: "x" }] })).err);
    check("notes: log names the transaction, never the text", s.log.some((l) => l.startsWith("write note: tx_4 (")) && !s.log.join("\n").includes("Train Paris"), s.log.filter((l) => l.startsWith("write")).join(" | "));

    // Categories
    const c1 = await tool(base, "set_category", { changes: [{ transaction_id: "tx_5", category_id: "cat_17" }] });
    const t5 = await mockTx(M, "tx_5");
    check("category: changed, with before and after", c1.json?.changed === 1 && c1.json.results[0].before.category === "Charges > Bank fees" && c1.json.results[0].after.category === "Charges > Meals", c1.text);
    check("category: the new category's default VAT applied (10 %)", c1.json?.results?.[0]?.after?.vat_rate_percent === 10 && t5.operations[0].vat === 1000, JSON.stringify(t5.operations));
    check("category: same line id, amount and supplier link kept", t5.operations.length === 1 && t5.operations[0].id === "op_tx_5" && t5.operations[0].amount === "-900" && t5.operations[0].categorizableItem?.id === "ci_tx_5", JSON.stringify(t5.operations));
    const opWrites = async () => (await writesOf(M)).filter((l) => l.endsWith("keys=operations"));
    const c2 = await tool(base, "set_category", { changes: [{ transaction_id: "tx_5", category_id: "cat_17" }] });
    check("category: same change again writes nothing", c2.json?.already_so === 1 && (await opWrites()).length === 1, c2.text);
    const c3 = await tool(base, "set_category", { changes: [{ transaction_id: "tx_20", category_id: "cat_17" }] });
    const t20 = await mockTx(M, "tx_20");
    check("category: a transaction with no line gets one, for its full amount, sent without an id", c3.json?.changed === 1 && t20.operations.length === 1 && t20.operations[0].amount === "-4200" && t20.operations[0].id.startsWith("op_new_"), c3.text + JSON.stringify(t20.operations));
    const c4 = await tool(base, "set_category", { changes: [{ transaction_id: "tx_7", category_id: "cat_12" }] });
    check("category: a 0 % VAT category sets geography FRA, as the website does, and shows it", c4.json?.changed === 1 && (await mockTx(M, "tx_7")).operations[0].geography === "FRA" && c4.json.results[0].after.vat_area === "FRA", c4.text);
    const before = (await opWrites()).length;
    const refusals: [string, string, RegExp][] = [
      ["tx_1", "cat_17", /closed accounting period/], ["tx_24", "cat_17", /split into 2 lines/], ["tx_25", "cat_17", /pre-authorisation/],
      ["tx_26", "cat_17", /cannot be changed/], ["tx_27", "cat_17", /fixed asset/], ["tx_2", "cat_11", /money in/],
      ["tx_2", "cat_18", /fixed asset/], ["tx_2", "cat_19", /only an accountant/], ["tx_2", "cat_999", /unknown category/],
      ["tx_28", "cat_17", /closed accounting period/], ["tx_2", "cat_20", /cannot be used/], ["tx_29", "cat_17", /money in/],
    ];
    const rf = await tool(base, "set_category", { changes: refusals.map(([t, c]) => ({ transaction_id: t, category_id: c })) });
    const got = (rf.json?.results ?? []) as any[];
    check("category: 12 cases refused like the website (closed period, split, pre-authorisation, locked category, fixed asset, wrong direction, fixed-asset category, accountant-only, unknown, last closed day with a time, locked target category, money in without balanceType)",
      got.length === 12 && got.every((r, i) => r.result === "refused" && refusals[i][2].test(r.reason)), JSON.stringify(got.map((r) => [r.id, r.result, r.reason])));
    check("category: nothing written for refused cases", (await opWrites()).length === before);
    check("category: every operation sent has only the website's fields", (await opWrites()).length === 3);
    check("category: log names transaction and categories", s.log.some((l) => l === "write category: tx_5 cat_12 -> cat_17"), s.log.filter((l) => l.startsWith("write")).join(" | "));
    await fetch(`http://127.0.0.1:${M}/__test/hide-closing`, { method: "POST" });
    const nc = await tool(base, "set_category", { changes: [{ transaction_id: "tx_4", category_id: "cat_17" }] });
    check("category: no closing dates from LegalPlace means no write", nc.err && /closed/.test(nc.text) && (await opWrites()).length === 3, nc.text.slice(0, 200));
  } finally { await stop(s); await stop(m); rmSync(dir, { recursive: true, force: true }); }
}

// ---------- Scenario E: the optional writes switched on; notes off; a switch with a typo ----------
async function scenarioOptional() {
  console.log("\n# E. Optional writes on, ALLOW_NOTES=0, ALLOW_CATEGORIES=maybe");
  const dir = mkdtempSync(join(tmpdir(), "lpmcp-")), M = 4414, S = 3414, base = `${SCHEME}://127.0.0.1:${S}`;
  const m = await mock(M), s = await server(S, M, dir, {
    ALLOW_NOTES: "0", ALLOW_CATEGORIES: "maybe", ALLOW_CATEGORIZE_SIMILAR: "1", ALLOW_ATTACH_INVOICES: "yes", ALLOW_INVOICE_STATUS: "true",
  });
  try {
    const names = (await toolsOf(base)).tools.map((t) => t.name);
    check("switch=0 turns a default write off", !names.includes("add_notes"), names.join(","));
    const typo = readSwitches({ READ_ONLY: "y" });
    check("READ_ONLY with a typo counts as read-only, with a warning", typo.on.size === 0 && /READ_ONLY=y .*read-only/.test(typo.warnings.join()), JSON.stringify(typo));
    check("closing dates compared as days in France: Paris midnight stored in UTC is the right day",
      parisDay("2026-10-30T23:00:00.000Z") === "2026-10-31" && parisDay("2026-07-31T22:00:00.000Z") === "2026-08-01" && parisDay("2026-10-31") === "2026-10-31" && parisDay("not a date") === null && parisDay(undefined) === null);
    const dflt = readSwitches({});
    check("no variable set: notes and categories on, the rest off", [...dflt.on].sort().join() === "categories,notes");
    check("a switch with a typo counts as off, with a warning in the log", !names.includes("set_category") && s.log.some((l) => l.includes("ALLOW_CATEGORIES=maybe is not understood")), s.log.slice(0, 3).join(" | "));
    check("optional writes appear when switched on", ["similar_transactions", "categorize_similar", "attach_purchase_invoice", "set_purchase_invoice_status"].every((n) => names.includes(n)), names.join(","));
    await signIn(base);

    // Categorize similar
    const sim = await tool(base, "similar_transactions", { transaction_id: "tx_4" });
    check("similar: 2 would change, the closed-period one is left out with its reason",
      !sim.err && sim.json.will_change.map((x: any) => x.id).join() === "tx_21,tx_22" && sim.json.left_out[0]?.id === "tx_23" && /closed/.test(sim.json.left_out[0].reason) && sim.json.source.vat_rate_percent === 10, sim.text.slice(0, 500));
    const wrong = await tool(base, "categorize_similar", { transaction_id: "tx_4", expected_count: 3 });
    check("similar: count mismatch refused, nothing written", wrong.json?.result === "refused" && /the list changed/.test(wrong.json.reason) && !(await writesOf(M)).some((l) => l.startsWith("POST similar")), wrong.text.slice(0, 300));
    const cs = await tool(base, "categorize_similar", { transaction_id: "tx_4", exclude_ids: ["tx_22"], expected_count: 1 });
    const [t21, t22, t23] = await Promise.all(["tx_21", "tx_22", "tx_23"].map((id) => mockTx(M, id)));
    check("similar: the plan shown has the count first and no internal fields", Object.keys(sim.json ?? {})[0] === "expected_count" && !("except" in (sim.json ?? {})), Object.keys(sim.json ?? {}).join(","));
    check("similar: the chosen one changed, the excluded and closed ones untouched, and checked",
      cs.json?.result === "changed" && !cs.json.left_out_but_changed && !cs.json.could_not_check && cs.json.changed === 1 && t21.operations[0].category.id === "cat_13" && t21.operations[0].vat === 1000 && t22.operations.length === 0 && t23.operations[0].category.id === "cat_10", cs.text);
    await fetch(`http://127.0.0.1:${M}/__test/similar-mode/incomplete`, { method: "POST" });
    const inc = await tool(base, "categorize_similar", { transaction_id: "tx_4", expected_count: 1 });
    check("similar: an incomplete list from LegalPlace is refused, nothing written", inc.json?.result === "refused" && /incomplete/.test(inc.json.reason) && (await writesOf(M)).filter((l) => l.startsWith("POST similar")).length === 1, inc.text.slice(0, 200));
    await fetch(`http://127.0.0.1:${M}/__test/similar-mode/ignore-except`, { method: "POST" });
    const over = await tool(base, "categorize_similar", { transaction_id: "tx_4", expected_count: 1 });
    check("similar: if LegalPlace also changes left-out transactions, the tool says so", over.json?.result === "changed more than planned" && over.json.left_out_but_changed?.join() === "tx_23" && /Check them/.test(over.json.warning), over.text.slice(0, 400));
    await fetch(`http://127.0.0.1:${M}/__test/similar-mode/normal`, { method: "POST" });
    check("similar: sent with the website's fields only", (await writesOf(M)).filter((l) => l.startsWith("POST similar")).every((l) => l.endsWith("keys=beforeCreatedAt,categorizableItemId,categoryId,exceptTransactionIds,geography,isAllSelected,vat") || l.endsWith("keys=beforeCreatedAt,categorizableItemId,categoryId,exceptTransactionIds,isAllSelected,vat")), (await writesOf(M)).join(" | "));

    // Attach a purchase invoice
    const at = await tool(base, "attach_purchase_invoice", { transaction_id: "tx_4", purchase_invoice_id: "bi_1" });
    check("attach: invoice attached, the payment's receipt now Uploaded", at.json?.result === "attached" && at.json.receipt_status_now === "Uploaded" && (await mockTx(M, "tx_4")).proofs.length === 1, at.text.slice(0, 300));
    const at2 = await tool(base, "attach_purchase_invoice", { transaction_id: "tx_4", purchase_invoice_id: "bi_1" });
    check("attach: same again writes nothing", at2.json?.result === "already so" && (await writesOf(M)).filter((l) => l.startsWith("POST proof")).length === 1, at2.text.slice(0, 200));
    const r1 = await tool(base, "attach_purchase_invoice", { transaction_id: "tx_7", purchase_invoice_id: "bi_2" });
    const r2 = await tool(base, "attach_purchase_invoice", { transaction_id: "tx_6", purchase_invoice_id: "bi_1" });
    const r3 = await tool(base, "attach_purchase_invoice", { transaction_id: "tx_1", purchase_invoice_id: "bi_1" });
    const r4 = await tool(base, "attach_purchase_invoice", { transaction_id: "tx_21", purchase_invoice_id: "bi_1" });
    check("attach: refused without a file, on money in, in a closed period, and for an invoice already on another payment",
      r1.json?.result === "refused" && /no file/.test(r1.json.reason) && r2.json?.result === "refused" && /not one/.test(r2.json.reason) && r3.json?.result === "refused" && /closed/.test(r3.json.reason) &&
      r4.json?.result === "refused" && /another payment/.test(r4.json.reason) && (await writesOf(M)).filter((l) => l.startsWith("POST proof")).length === 1,
      [r1.text, r2.text, r3.text, r4.text].map((t) => t.slice(0, 120)).join(" | "));

    // Purchase invoice status
    const ps = await tool(base, "set_purchase_invoice_status", { purchase_invoice_id: "bi_1", status: "Paid" });
    check("invoice status: ToPay -> Paid", ps.json?.result === "changed" && ps.json.status_before === "ToPay" && ps.json.invoice.status === "Paid", ps.text.slice(0, 300));
    const ps2 = await tool(base, "set_purchase_invoice_status", { purchase_invoice_id: "bi_1", status: "Paid" });
    check("invoice status: same again writes nothing", ps2.json?.result === "already so" && (await writesOf(M)).filter((l) => l.startsWith("PUT invoice status")).length === 1);
    check("invoice status: only ToPay, Paid or Rejected", (await tool(base, "set_purchase_invoice_status", { purchase_invoice_id: "bi_1", status: "Draft" })).err);
    check("every write sent only the website's fields", (await writesOf(M)).every((l) => /keys=(comment|operations|fileId,source,transactionId|invoiceStatus|beforeCreatedAt,categorizableItemId,categoryId,exceptTransactionIds,(geography,)?isAllSelected,vat)$/.test(l)), (await writesOf(M)).join(" | "));
  } finally { await stop(s); await stop(m); rmSync(dir, { recursive: true, force: true }); }
}

// ---------- Scenario F: hosted at home, behind a tunnel, with PUBLIC_URL ----------
async function scenarioHome() {
  console.log("\n# F. Hosted at home behind a tunnel (PUBLIC_URL)");
  const dir = mkdtempSync(join(tmpdir(), "lpmcp-")), M = 4415, S = 3415, base = `${SCHEME}://127.0.0.1:${S}`;
  const m = await mock(M), s = await server(S, M, dir, { PUBLIC_URL: "https://mac-mini.example.ts.net/" });
  let s2: Awaited<ReturnType<typeof server>> | undefined;
  try {
    const link = linkIn((await tool(base, "session_status")).text) ?? "";
    check("sign-in link uses PUBLIC_URL, trailing slash dropped", link.startsWith("https://mac-mini.example.ts.net/connect?k="), link);
    check("a correct PUBLIC_URL gives no warning", !s.log.some((l) => l.startsWith("warning:")), s.log.join(" | "));
    const page = await (await fetch(link.replace("https://mac-mini.example.ts.net", `http://127.0.0.1:${S}`))).text();
    const badPage = await (await fetch(`http://127.0.0.1:${S}/connect?k=forged`)).text();
    const formShown = (p: string) => /id="fExp" hidden/.test(p) && !/id="fLogin" autocomplete="on" hidden/.test(p);
    check("that link opens the sign-in form on this server (a forged link shows 'expired')", formShown(page) && !formShown(badPage));
    s2 = await server(3416, M, mkdtempSync(join(tmpdir(), "lpmcp-")), { PUBLIC_URL: "http://192.168.1.20:3000" });
    check("a PUBLIC_URL that is not https gets a warning", s2.log.some((l) => /warning: PUBLIC_URL=http:\/\/192\.168\.1\.20:3000 should be an https/.test(l)), s2.log.join(" | "));
  } finally { if (s2) await stop(s2); await stop(s); await stop(m); rmSync(dir, { recursive: true, force: true }); }
}

// E2E_ONLY=D,E runs only those scenarios (A, A2, B, C, D, E, F). Default: all.
const ONLY = (process.env.E2E_ONLY ?? "").split(",").map((x) => x.trim()).filter(Boolean);
const run = (key: string) => !ONLY.length || ONLY.includes(key);
try {
  if (run("A")) await scenarioCookies();
  if (run("A2")) await scenarioTrusted();
  if (run("B")) await scenarioBearer();
  if (run("C")) await scenarioWaf();
  if (run("D")) await scenarioDefaults();
  if (run("E")) await scenarioOptional();
  if (run("F")) await scenarioHome();
} catch (e) {
  failures++;
  console.log(`FAIL  test run crashed: ${(e as Error).message}`);
}
console.log(`\n${failures ? `${failures} check(s) failed` : "All checks passed"}`);
process.exit(failures ? 1 : 0);
