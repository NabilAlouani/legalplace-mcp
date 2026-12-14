// legalplace-mcp: an unofficial MCP server that lets Claude read your own LegalPlace Pro / ComptaPlace account.
// LegalPlace publishes no API. This server signs in like the web app (via a reconnect page you open),
// keeps the session alive, and reads. The one exception, off unless ALLOW_NOTES is set: add_notes adds text
// to a transaction's note. Nothing else is ever changed in LegalPlace.
// Sections: 1 configuration, 2 endpoint allowlist, 3 helpers, 4 tools, 5 HTTP.

import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import express from "express";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { LegalPlace, LoginError, NotConnected } from "./legalplace.js";
import { connectPage } from "./connect-page.js";

const VERSION = "0.5.0";

// ---------- 1. Configuration ----------

// Local runs read .env; Docker and Railway inject the variables, so a missing file is fine.
try { process.loadEnvFile(); } catch { /* no .env file */ }

if (!process.env.MCP_BEARER) {
  console.error("Missing env: MCP_BEARER. Copy .env.example to .env and fill it in.");
  process.exit(1);
}

const cfg = {
  BEARER: process.env.MCP_BEARER.trim(),
  BASE: new URL(process.env.LP_API_BASE || "https://pro.legalplace.fr").origin,
  PUBLIC_URL: process.env.PUBLIC_URL,           // optional: otherwise taken from the request (Railway sets the headers)
  COMPANY_ID: process.env.LP_COMPANY_ID,        // optional: only if the account has several companies
  PORT: Number(process.env.PORT ?? 3000),
  MAX_CHARS: 60_000,
  // The one write: adding notes to transactions. Off unless set to 1, true, yes or on.
  ALLOW_NOTES: /^(1|true|yes|on)$/i.test(process.env.ALLOW_NOTES?.trim() ?? ""),
};

const lp = new LegalPlace({
  base: cfg.BASE,
  secret: cfg.BEARER,
  dataDir: process.env.DATA_DIR,                 // a Railway volume: sessions survive restarts and deploys
});

// ---------- 2. Endpoint allowlist, for the generic read tool ----------

interface Endpoint { method: string; template: string; statuses: number[]; query: string[]; auth_related?: boolean; response_shape?: unknown }
const map: { generated_at?: string; endpoints: Endpoint[] } = existsSync("endpoints.json")
  ? JSON.parse(readFileSync("endpoints.json", "utf8"))
  : { endpoints: [] };

// Tracking, flags, onboarding, tax credentials, sign-in, personal details: never called, whatever the capture says.
const BLOCKED = /^\/(ampli|api\/(auth|analytics|feature-flags|onboarding-flow|referral|payment-method|user\/))|\/(academy|badges|referral|tax-credentials|user)(\/|$)/;

// 304 means the browser reused its cache: the endpoint works. The server never sends cache headers, so it gets a 200.
const readable = map.endpoints
  .filter((e) => e.method === "GET" && !e.auth_related && !BLOCKED.test(e.template) && e.statuses.some((s) => (s >= 200 && s < 300) || s === 304))
  .map((e) => ({ ...e, re: new RegExp(`^${e.template.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\{[a-z]+\}/g, "[^/]+")}$`) }));

// ---------- 3. Helpers ----------

const text = (s: string, isError = false): CallToolResult => ({ content: [{ type: "text", text: s }], ...(isError ? { isError } : {}) });

function json(v: unknown): CallToolResult {
  const s = JSON.stringify(v, null, 2);
  if (s.length <= cfg.MAX_CHARS) return text(s);
  return text(s.slice(0, cfg.MAX_CHARS) + `\n\n[truncated: ${s.length} characters in total. Ask for a smaller page or a shorter period.]`);
}

const publicUrl = (h: IncomingHttpHeaders) =>
  cfg.PUBLIC_URL || `${String(h["x-forwarded-proto"] ?? "http").split(",")[0]}://${h["x-forwarded-host"] ?? h.host}`;

// The one message Claude needs when LegalPlace is signed out: what to say, the link, and what to do next.
const reconnect = (link: string) => text(
  "LegalPlace is not connected right now (the session ended or was never started). Nothing is broken.\n" +
  "Tell the user, in their language, in one short message:\n" +
  `"Your LegalPlace connection needs a quick sign-in. Open this link (it works once, for 15 minutes): ${link} . ` +
  "Sign in with your LegalPlace email, password and code, then tell me done.\"\n" +
  "Then stop and wait. When the user says done, call the same tool again. Do not ask for their password or code in the chat.",
  true);

// Logs one line per call and turns errors into results Claude can act on.
async function run(name: string, link: () => string, fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  const t0 = Date.now();
  const r = await fn().catch((e: unknown) => (e instanceof NotConnected ? reconnect(link()) : text(e instanceof Error ? e.message : String(e), true)));
  console.log(`${name} ${Date.now() - t0}ms ${r.isError ? "error" : "ok"}`);
  return r;
}

type Row = Record<string, any>;
const listOf = (r: unknown): Row[] => (Array.isArray(r) ? r : ((r as Row)?.data ?? (r as Row)?.companies ?? (r as Row)?.items ?? [])) as Row[];

// LegalPlace counts money in cents (the web app divides by 100 to display) and VAT rates in hundredths of a percent.
const eur = (cents: unknown): number | null => {
  const n = typeof cents === "string" ? Number(cents) : cents;
  return typeof n === "number" && Number.isFinite(n) ? Math.round(n) / 100 : null;
};
// Dashboard objects: every number (or numeric string) is an amount in cents, except dates, shares and counts.
const NOT_MONEY = /date|weight|count|percent|rate|id$/i;
const eurDeep = (v: unknown, key = ""): unknown => {
  if (Array.isArray(v)) return v.map((x) => eurDeep(x));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, eurDeep(x, k)]));
  if (NOT_MONEY.test(key)) return v;
  if (typeof v === "number" || (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v))) return eur(v);
  return v;
};

// LegalPlace's own receipt statuses (proofStatus), as named in its web app.
const RECEIPT: Record<string, string> = {
  Missing: "missing",
  RequiresForceUpload: "missing (required)",
  Uploaded: "attached",
  UploadedForRequirement: "attached",
  UploadedNotNecessary: "attached (not needed)",
  NotNecessary: "not needed",
  LostProofPersonalExpense: "declared lost (personal expense)",
  LostProofProfessionalExpense: "declared lost (professional expense)",
};
const TO_PROVIDE = new Set(["Missing", "RequiresForceUpload"]);

async function companies() {
  return listOf(await lp.get("/api/company")).map((c) => ({
    id: String(c.id),
    name: c.name ?? c.denomination ?? c.legalName ?? c.companyName ?? c.corporateName ?? null,
  }));
}

async function companyId(given?: string): Promise<string> {
  if (given) return given;
  if (cfg.COMPANY_ID) return cfg.COMPANY_ID;
  const all = await companies();
  if (all.length === 1) return all[0].id;
  if (!all.length) throw new Error("No company found on this LegalPlace account.");
  throw new Error(`This account has ${all.length} companies. Ask the user which one, then pass company_id: ${JSON.stringify(all)}`);
}

// What Claude needs from a transaction, in euros, without the icons and internal flags.
const tx = (t: Row) => ({
  id: t.id, date: t.date, label: t.label, amount_eur: eur(t.amount), type: t.type, status: t.status,
  receipt: RECEIPT[t.proofStatus] ?? t.proofStatus ?? null, proofStatus: t.proofStatus ?? null,
  receipts_attached: Array.isArray(t.proofs) ? t.proofs.filter((p: Row) => p?.status !== "RefusedByAI").length : null,
  accountingStatus: t.accountingStatus,
  comment: t.comment ?? undefined,
  operations: (t.operations ?? []).map((o: Row) => ({
    amount_eur: eur(o.amount),
    vat_rate_percent: typeof o.vat === "number" ? o.vat / 100 : null,
    category: o.category?.fullLabel ?? o.category?.label ?? null,
  })),
});

const day = (s?: string) => (s ? String(s).slice(0, 10) : "");

// ---------- 4. Tools ----------

const company = z.string().optional().describe("Company id. Leave empty if the account has one company.");
const READS: ToolAnnotations = { readOnlyHint: true, openWorldHint: true };
const NOTE_MAX = 2000; // the web app's limit on the note field
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

// What Claude reads when it connects, before any tool call.
const CAN_CHANGE = cfg.ALLOW_NOTES
  ? "notes only: add_notes can add text to a transaction's note. It cannot change anything else: no category, amount, receipt, invoice, payment or setting."
  : "nothing: this connector is read-only. (Its owner can allow adding notes to transactions with the ALLOW_NOTES setting.)";

const INSTRUCTIONS = [
  `This server reads the user's own LegalPlace Pro / ComptaPlace account (French online accounting). What it can change in LegalPlace: ${CAN_CHANGE}`,
  "Start with session_status. If any tool says LegalPlace is not connected, pass the sign-in link to the user exactly as the tool words it, in their language, then wait for them to say done. Never ask for their LegalPlace password or 2FA code in the chat: they type those on the sign-in page only.",
  "LegalPlace holds the accounting view: categories, VAT, receipt status, turnover and charges. Bank-side questions and receipt files in the bank go to the Qonto connector if it is available.",
  "The named tools give amounts in euros (fields ending in _eur, and the dashboard figures); negative means money out. Dates are YYYY-MM-DD. The read tool returns LegalPlace's raw data instead: amounts in cents, VAT rates in hundredths of a percent (2000 = 20 %).",
  "For receipts still to provide, use missing_receipts with a period. Prefer the named tools; list_endpoints and read are a fallback.",
  "When the user wants anything else changed (a category, a receipt), tell them where to do it in LegalPlace or Qonto; do not claim you changed it.",
  ...(cfg.ALLOW_NOTES ? [
    "Adding notes (add_notes), for example copying Qonto notes into LegalPlace: first match each Qonto transaction to its LegalPlace transaction by date and amount (the label helps). " +
    "Leave out any match that is not certain (two candidates, or none) and say so. Then show the user a table (date, amount, label, the note to add) and add the notes only after they say yes. " +
    "Notes are added below any existing note, never replace it, and a note already there is skipped. Afterwards, report what add_notes returned: added, already there, or failed.",
  ] : []),
].join("\n");

// The SDK allows one transport per server instance, so each request gets its own server.
function createServer(link: () => string): McpServer {
  const server = new McpServer({ name: "legalplace-mcp", version: VERSION }, { instructions: INSTRUCTIONS });
  // Every tool but add_notes only reads; the hint lets Claude's apps treat them that way.
  const tool = (name: string, description: string, inputSchema: z.ZodRawShape, fn: (a: any) => Promise<CallToolResult>, annotations: ToolAnnotations = READS) =>
    server.registerTool(name, { description, inputSchema, annotations }, (a: any) => run(name, link, () => fn(a)));

  tool("session_status",
    "Check the LegalPlace connection with a real call: connected or not, when the session renews, how long this server stays trusted, " +
    "and what this connector may change in LegalPlace. " +
    "If not connected, it returns the sign-in link to give the user.",
    {}, async () => {
      const list = await companies(); // throws NotConnected when signed out
      return json({ connected: true, companies: list.length, can_change: CAN_CHANGE, ...lp.status() });
    });

  tool("list_companies", "List the companies on the LegalPlace account, with their ids.", {}, async () => json(await companies()));

  tool("list_transactions",
    "List bank transactions in LegalPlace (ComptaPlace), newest first, one page at a time. Each row has the amount in euros, " +
    "the receipt status, the accounting status, and its operations with category and VAT rate.",
    {
      company_id: company,
      page: z.number().int().min(1).default(1),
      take: z.number().int().min(1).max(100).default(50),
      filters: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional()
        .describe("Extra filters the web app uses, e.g. {\"operationsStatus[]\": [\"…\"]}. Values are LegalPlace's own codes."),
    },
    async ({ company_id, page, take, filters }) => {
      const r = (await lp.get("/api/transaction", { companyId: await companyId(company_id), page, take, ...(filters ?? {}) })) as Row;
      return json({ meta: r.meta, transactions: listOf(r).map(tx) });
    });

  tool("get_transaction", "Everything about one transaction: receipts attached, operations, category, VAT. Raw LegalPlace data: amounts in cents.",
    { id: z.string().regex(/^[\w-]+$/, "A transaction id") }, async ({ id }) => json(await lp.get(`/api/transaction/${encodeURIComponent(id)}`)));

  tool("missing_receipts",
    "Find transactions whose receipt is still to provide, over a period, using LegalPlace's own receipt status. Reads up to max_pages " +
    "pages of 100 transactions, newest first. Also counts transactions by receipt status.",
    {
      company_id: company,
      from: isoDate.optional().describe("First day, YYYY-MM-DD"),
      to: isoDate.optional().describe("Last day, YYYY-MM-DD"),
      max_pages: z.number().int().min(1).max(30).default(10),
    },
    async ({ company_id, from, to, max_pages }) => {
      const id = await companyId(company_id);
      const counts: Record<string, number> = {};
      const missing: ReturnType<typeof tx>[] = [];
      let scanned = 0, pages = 0, more = true;
      while (more && pages < max_pages) {
        const r = (await lp.get("/api/transaction", { companyId: id, page: ++pages, take: 100 })) as Row;
        const rows = listOf(r);
        for (const t of rows) {
          const d = day(t.date);
          if ((from && d < from) || (to && d > to)) continue;
          scanned++;
          const label = RECEIPT[t.proofStatus] ?? t.proofStatus ?? "unknown";
          counts[label] = (counts[label] ?? 0) + 1;
          if (TO_PROVIDE.has(t.proofStatus)) missing.push(tx(t));
        }
        more = !!r.meta?.hasNextPage && rows.length > 0;
        // Newest first: once a whole page is older than "from", stop.
        if (from && rows.length && rows.every((t) => day(t.date) < from)) more = false;
      }
      const total = missing.reduce((s, m) => s + (m.amount_eur ?? 0), 0);
      return json({
        period: { from: from ?? null, to: to ?? null }, scanned, pages_read: pages, complete: !more,
        receipt_counts: counts, missing_count: missing.length, missing_total_eur: Math.round(total * 100) / 100, missing,
      });
    });

  tool("financial_summary",
    "Turnover, charges and result, main expenses, monthly results and cash flow for a period, in euros, as LegalPlace's dashboard shows them.",
    { company_id: company, start_date: isoDate, end_date: isoDate },
    async ({ company_id, start_date, end_date }) => {
      const id = await companyId(company_id), q = { startDate: start_date, endDate: end_date };
      const parts = ["accounting-impacts", "main-expenses", "financial-results", "cash-flow"] as const;
      const got = await Promise.allSettled(parts.map((p) => lp.get(`/api/company/${encodeURIComponent(id)}/${p}`, q)));
      if (got.some((g) => g.status === "rejected" && g.reason instanceof NotConnected)) throw new NotConnected();
      return json(Object.fromEntries(parts.map((p, i) => {
        const g = got[i];
        return [p, g.status === "fulfilled" ? eurDeep(g.value) : { error: String((g.reason as Error)?.message ?? g.reason) }];
      })));
    });

  tool("vat_balance", "The current VAT balance as LegalPlace computes it (collected, deductible, paid, balance), in euros.", { company_id: company },
    async ({ company_id }) => json(eurDeep(await lp.get(`/api/company/${encodeURIComponent(await companyId(company_id))}/vat-balance`))));

  tool("list_categories", "The accounting categories LegalPlace uses, with which ones require a receipt or VAT.", {}, async () => {
    const r = await lp.get("/api/operation/categories/leaf");
    const rows = listOf(r);
    return json(rows.length ? rows.map((c) => ({
      id: c.id, label: c.fullLabel ?? c.label, proofRequired: c.proofRequired, requiresVatInput: c.requiresVatInput,
      default_vat_rate_percent: typeof c.defaultVatInput === "number" ? c.defaultVatInput / 100 : null,
    })) : r);
  });

  tool("list_endpoints",
    "Other LegalPlace read endpoints this server may call with read, for questions the named tools do not cover.",
    {}, async () => json(readable.map(({ template, query, response_shape }) => ({ path: template, query, response_shape }))));

  tool("read",
    "A GET on one path from list_endpoints, with {id} replaced. Read-only. Raw LegalPlace data: amounts in cents. Prefer the named tools when one fits.",
    {
      path: z.string().startsWith("/").describe("For example /api/company/123/cash-flow"),
      query: z.record(z.string(), z.union([z.string(), z.number(), z.array(z.string())])).optional(),
    },
    async ({ path, query }) => {
      const p = path.split("?")[0];
      // Plain path characters only: no encoded or backslash tricks, no . or .. segments.
      if (!/^\/[A-Za-z0-9_~\-./]*$/.test(p) || p.includes("//") || p.split("/").some((s: string) => s === "." || s === "..")) throw new Error(`Invalid path "${path}".`);
      if (!readable.some((e) => e.re.test(p))) throw new Error(`"${p}" is not a readable endpoint. Call list_endpoints for the list.`);
      return json(await lp.get(p, query ?? {}));
    });

  if (cfg.ALLOW_NOTES) tool("add_notes",
    "Add a note to one or more LegalPlace transactions (the note field on the transaction). The text is added below any existing note, " +
    "never replaces it; a note already there is skipped, so calling twice is harmless. Changes nothing else. " +
    "Show the user the list and get their yes before calling. Ids come from list_transactions or missing_receipts.",
    {
      notes: z.array(z.object({
        transaction_id: z.string().regex(/^[\w-]+$/, "A LegalPlace transaction id"),
        note: z.string().trim().min(1).max(NOTE_MAX),
      })).min(1).max(50).describe("Up to 50 notes, one per transaction"),
      source: z.string().trim().max(30).optional()
        .describe("Where the notes come from, written before each one, e.g. \"Qonto\" gives \"Qonto: <note>\". Set it when copying from another app."),
    },
    async ({ notes, source }) => {
      const results: Awaited<ReturnType<typeof addNote>>[] = [];
      for (const { transaction_id, note } of notes) results.push(await addNote(transaction_id, source ? `${source}: ${note}` : note));
      const count = (s: string) => results.filter((r) => r.result === s).length;
      return json({ added: count("added"), already_there: count("already there"), failed: count("failed"), results });
    },
    { title: "Add notes to LegalPlace transactions", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true });

  return server;
}

// Adds one line to a transaction's note, then reads it back to confirm LegalPlace kept it.
// Logs the transaction id and length, never the text.
async function addNote(id: string, line: string) {
  try {
    const before = String(((await lp.get(`/api/transaction/${id}`)) as Row).comment ?? "");
    // "Already there" means the same paragraph, not a few matching words inside a longer note.
    const paragraphs = before.split(/\n\s*\n/).map((p) => p.trim());
    if (paragraphs.includes(line) || (line.includes("\n") && before.includes(line))) return { transaction_id: id, result: "already there", note: before };
    const after = before.trim() ? `${before.trimEnd()}\n\n${line}` : line;
    if (after.length > NOTE_MAX) return { transaction_id: id, result: "failed", error: `The note would be ${after.length} characters; LegalPlace allows ${NOTE_MAX}.` };
    await lp.setNote(id, after);
    const saved = String(((await lp.get(`/api/transaction/${id}`)) as Row).comment ?? "");
    if (!saved.includes(line)) return { transaction_id: id, result: "failed", error: "LegalPlace accepted the change but the note does not show it. Check it in LegalPlace." };
    console.log(`note added to ${id} (${line.length} characters)`);
    return { transaction_id: id, result: "added", note: saved };
  } catch (e) {
    if (e instanceof NotConnected) throw e; // the whole call turns into a sign-in link
    return { transaction_id: id, result: "failed", error: e instanceof Error ? e.message : String(e) };
  }
}

// ---------- 5. HTTP ----------

const app = express();
app.set("trust proxy", true);
app.use(express.json({ limit: "100kb" }));

app.get("/health", (_req, res) => { res.type("text/plain").send("ok"); });

// The reconnect page: no bearer (it is opened in a browser), protected by the signed one-time link instead.
const pageHeaders = (res: express.Response) => res.set({
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
});

app.get("/connect", (req, res) => {
  pageHeaders(res).type("html").send(connectPage(lp.checkLink(req.query.k) ? "form" : "expired"));
});

const tries = new Map<string, number[]>();
const tooMany = (ip: string) => {
  const now = Date.now(), list = (tries.get(ip) ?? []).filter((t) => now - t < 15 * 60_000);
  list.push(now); tries.set(ip, list);
  return list.length > 20;
};

app.post("/connect/:step", async (req, res) => {
  pageHeaders(res);
  if (tooMany(req.ip ?? "?")) { res.status(429).json({ error: "Too many attempts. Wait 15 minutes." }); return; }
  const linkId = lp.checkLink(req.body?.k);
  if (!linkId) { res.status(410).json({ error: "This link has expired." }); return; }
  try {
    if (req.params.step === "login") {
      const { email, password, trusted } = req.body ?? {};
      if (typeof email !== "string" || typeof password !== "string" || !email || !password) { res.status(400).json({ error: "Email and password are both needed." }); return; }
      res.json(await lp.startLogin(linkId, email, password, trusted !== false));
    } else if (req.params.step === "code") {
      const code = String(req.body?.code ?? "");
      if (!/^\d{4,8}$/.test(code)) { res.status(400).json({ error: "The code is made of digits only." }); return; }
      res.json(await lp.confirmCode(linkId, code));
    } else res.status(404).json({ error: "Unknown step." });
  } catch (e) {
    if (e instanceof LoginError) { res.status(400).json({ error: e.message }); return; }
    console.log(`connect ${req.params.step} failed: ${(e as Error).message}`);
    res.status(502).json({ error: "LegalPlace could not be reached. Try again in a minute." });
  }
});

// MCP: the key, sent as "Authorization: Bearer <key>", "Authorization: <key>" or "X-API-Key: <key>".
// Claude's connector dialogs differ: some add "Bearer " for you, some send exactly what was typed. All three work.
const digest = (s: string) => createHash("sha256").update(s).digest();
const WANT = digest(cfg.BEARER);
const keyOf = (h: IncomingHttpHeaders) => {
  const a = String(h.authorization ?? h["x-api-key"] ?? "").trim();
  return a.replace(/^bearer\s+/i, "").trim();
};
app.use("/mcp", (req, res, next) => {
  if (!timingSafeEqual(digest(keyOf(req.headers)), WANT)) { res.status(401).send("unauthorized"); return; }
  next();
});

// Stateless: a fresh server and transport per request.
app.post("/mcp", async (req, res) => {
  const server = createServer(() => lp.makeLink(publicUrl(req.headers)));
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => { void server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});

app.all("/mcp", (_req, res) => { res.status(405).send("method not allowed"); });

// Renew a few minutes before the hour runs out, so the session lives while nobody is chatting.
setInterval(() => { void lp.keepAlive().catch(() => undefined); }, 5 * 60_000).unref();

app.listen(cfg.PORT, () => {
  const s = lp.status();
  console.log(`legalplace-mcp ${VERSION} listening on :${cfg.PORT}, LegalPlace ${s.signed_in ? "signed in" : "not connected"}, ${readable.length} extra read endpoints, notes ${cfg.ALLOW_NOTES ? "on (add_notes)" : "off (read-only)"}`);
});
