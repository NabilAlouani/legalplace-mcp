// Writes: what Claude may change in LegalPlace. Each write has its own switch (an environment variable).
// Notes and categories are on unless switched off. The other writes are off unless switched on.
// READ_ONLY=1 switches every write off.
//
// Every write sends exactly what pro.legalplace.fr sends (see legalplace.ts), refuses what the web app refuses
// (closed periods, split transactions, fixed assets, ...), and reads the result back to confirm LegalPlace kept it.
// Logs name the transaction or invoice and what changed, never note text.

import { z } from "zod";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { NotConnected, type LegalPlace, type Operation } from "./legalplace.js";

type Row = Record<string, any>;

// ---------- 1. Switches ----------

export const SWITCHES = {
  notes:          { env: "ALLOW_NOTES",              on: true,  what: "add notes to transactions" },
  categories:     { env: "ALLOW_CATEGORIES",         on: true,  what: "change a transaction's category" },
  similar:        { env: "ALLOW_CATEGORIZE_SIMILAR", on: false, what: "give similar transactions the same category, in one go" },
  attach:         { env: "ALLOW_ATTACH_INVOICES",    on: false, what: "attach a purchase invoice to a payment as its receipt" },
  invoice_status: { env: "ALLOW_INVOICE_STATUS",     on: false, what: "set a purchase invoice's status (to pay, paid, rejected)" },
} as const;
export type Write = keyof typeof SWITCHES;
const KEYS = Object.keys(SWITCHES) as Write[];

const YES = /^(1|true|yes|on)$/i, NO = /^(0|false|no|off)$/i;

// A typo never switches a write on: an ALLOW_ value that is neither yes nor no counts as off, and a READ_ONLY
// value that is neither counts as read-only. Both with a warning in the log.
export function readSwitches(env: NodeJS.ProcessEnv) {
  const warnings: string[] = [];
  const flag = (name: string, fallback: boolean, onTypo: boolean, typo: string) => {
    const v = env[name]?.trim() ?? "";
    if (!v) return fallback;
    if (YES.test(v)) return true;
    if (NO.test(v)) return false;
    warnings.push(`${name}=${v} is not understood (use 1 or 0): ${typo}.`);
    return onTypo;
  };
  const readOnly = flag("READ_ONLY", false, true, "treated as read-only");
  const on = new Set<Write>();
  for (const k of KEYS) if (flag(SWITCHES[k].env, SWITCHES[k].on, false, "treated as off") && !readOnly) on.add(k);
  return { on, readOnly, warnings };
}

// What session_status reports: what is on, and how to switch on the rest.
export function describeWrites(on: Set<Write>) {
  return {
    can_change: on.size ? KEYS.filter((k) => on.has(k)).map((k) => SWITCHES[k].what) : "nothing: read-only",
    switched_off: KEYS.filter((k) => !on.has(k)).map((k) => `${SWITCHES[k].what} (switch: ${SWITCHES[k].env}=1)`),
  };
}

// What Claude reads about writes when it connects.
export function writeBriefing(on: Set<Write>): string[] {
  if (!on.size) return ["What this connector can change in LegalPlace: nothing. It is read-only. The owner can switch writes on; session_status lists them."];
  const lines = [
    `What this connector can change in LegalPlace: ${KEYS.filter((k) => on.has(k)).map((k) => SWITCHES[k].what).join("; ")}. ` +
    "Nothing else: no amount, payment, sales invoice, deletion or setting.",
    "Before any change, show the user exactly what will change (date, amount, label, before and after) and wait for their yes. " +
    "Leave out anything uncertain and say why. Afterwards, report what the tool returned for each line: done, already so, refused (with the reason) or failed.",
  ];
  if (on.has("notes")) lines.push(
    "add_notes, for example to copy Qonto notes into LegalPlace: match each Qonto transaction to its LegalPlace transaction by date and amount (the label helps); " +
    "leave out any match that is not certain. Notes go below any existing note, never replace it; a note already there is skipped.");
  if (on.has("categories")) lines.push(
    "set_category: take category ids from list_categories. LegalPlace then applies the category's default VAT rate, as its website does: show the new VAT rate too. " +
    "It refuses split transactions, fixed assets, pre-authorisations, expense reports, mileage allowances, lost receipts and closed accounting periods: for those, tell the user to do it in LegalPlace.");
  if (on.has("similar")) lines.push(
    "categorize_similar: first call similar_transactions and show the list. Then pass expected_count, the number that will change. If the list changed meanwhile, nothing is changed.");
  if (on.has("attach")) lines.push(
    "attach_purchase_invoice: find the invoice with list_purchase_invoices and match supplier, amount and date with the payment before proposing it.");
  if (on.has("invoice_status")) lines.push(
    "set_purchase_invoice_status: statuses are ToPay, Paid and Rejected. Show the invoice (supplier, amount, current status) before changing it.");
  return lines;
}

// ---------- 2. Shared checks ----------

const NOTE_MAX = 2000;                        // the web app's limit on the note field
const LOCKED_CATEGORIES = ["D138", "D142"];   // categories the web app never lets you edit (by externalId)
const LOST = ["LostProofPersonalExpense", "LostProofProfessionalExpense"];
const SETTABLE_STATUSES = ["ToPay", "Paid", "Rejected"] as const;

const eur = (cents: unknown): number | null => {
  const n = typeof cents === "string" ? Number(cents) : cents;
  return typeof n === "number" && Number.isFinite(n) ? Math.round(n) / 100 : null;
};
const vatPercent = (v: unknown) => (typeof v === "number" ? v / 100 : null);
const listOf = (r: unknown): Row[] => (Array.isArray(r) ? r : ((r as Row)?.data ?? (r as Row)?.items ?? [])) as Row[];
const day = (s?: string) => (s ? String(s).slice(0, 10) : null);
const catName = (c?: Row | null) => (c ? (c.fullLabel ?? c.label ?? c.id ?? null) : null);

// A date as a calendar day in France (YYYY-MM-DD), or null if it cannot be read. Dates are compared as days,
// so a time of day or a UTC offset never moves a transaction out of a closed period.
const PARIS = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit" });
export function parisDay(s: unknown): string | null {
  if (typeof s !== "string" || !s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : PARIS.format(d);
}

// The latest closing date (a day): the end of the last finished closing, or of a closing the accountant is working on.
// A transaction dated on or before it is locked, as in the web app. If the company record does not carry these
// fields, no write goes ahead: better refuse than write into a closed period.
const CLOSING = ["lastFinishedAccountingClosureEndDate", "lastOngoingCollaboratorAccountingClosureEndDate"];
async function lockedUntil(lp: LegalPlace, companyId: string): Promise<string | null> {
  const c = (await lp.get(`/api/company/${encodeURIComponent(companyId)}`)) as Row;
  if (!c || typeof c !== "object" || !CLOSING.some((k) => k in c))
    throw new Error("LegalPlace did not say up to which date the accounts are closed, so nothing was changed. Make this change in LegalPlace.");
  const days = CLOSING.map((k) => c[k]).filter(Boolean).map(parisDay);
  if (days.includes(null)) throw new Error("LegalPlace gave a closing date that cannot be read, so nothing was changed. Make this change in LegalPlace.");
  return (days as string[]).sort().reverse()[0] ?? null;
}

// Why the transaction's date keeps it from changing, or null.
function closed(t: Row, locked: string | null): string | null {
  if (!locked) return null;
  const d = parisDay(t.date);
  if (!d) return "its date cannot be read, so it may be in a closed accounting period";
  return d <= locked ? `it is in a closed accounting period (up to ${locked})` : null;
}

// Money out (Debit) or in (Credit): LegalPlace's field, or else the sign of the amount.
function direction(t: Row): "Debit" | "Credit" | null {
  if (t.balanceType === "Debit" || t.balanceType === "Credit") return t.balanceType;
  const n = Number(t.amount);
  return Number.isFinite(n) && n !== 0 ? (n < 0 ? "Debit" : "Credit") : null;
}

// Why the web app would not let the user change this transaction's lines, or null if it would.
function cannotEdit(t: Row, locked: string | null): string | null {
  if (t.status === "Pending" && ["PreAuthorization", "DataRequest"].includes(t.authorizationType)) return "it is a card pre-authorisation, not a final payment yet";
  if (t.type === "NoteDeFrais") return "it is an expense report: change it in LegalPlace";
  if (t.mileageAllowance) return "it is a mileage allowance: change it in LegalPlace";
  if (LOST.includes(t.proofStatus)) return "its receipt is declared lost: change it in LegalPlace";
  const shut = closed(t, locked);
  if (shut) return shut;
  const ops: Row[] = t.operations ?? [];
  if (ops.length > 1) return `it is split into ${ops.length} lines: change it in LegalPlace`;
  if (ops.some((o) => o.immobilisationDetails || o.immobilisation)) return "it is recorded as a fixed asset: change it in LegalPlace";
  if (ops.some((o) => LOCKED_CATEGORIES.includes(o.category?.externalId))) return "its category cannot be changed, even on LegalPlace's website";
  return null;
}

// Why this category cannot be given to this transaction, or null if it can.
function cannotUse(cat: Row | undefined, t: Row): string | null {
  if (!cat) return "unknown category id: take one from list_categories";
  if (cat.categoryVisibility === "OnlyAccountingCollaborator") return "only an accountant can use this category";
  if (cat.immobilisationInput) return "this category records a fixed asset: do it in LegalPlace";
  if (LOCKED_CATEGORIES.includes(cat.externalId)) return "this category cannot be used here, even on LegalPlace's website";
  const dir = direction(t);
  if (!dir) return "it is not clear whether this transaction is money in or out: do it in LegalPlace";
  if (cat.balanceType && cat.balanceType !== dir)
    return `this category is for money ${cat.balanceType === "Credit" ? "in" : "out"}, and this transaction is money ${dir === "Credit" ? "in" : "out"}`;
  return null;
}

const isPreAuth = (t: Row) => t.status === "Pending" && ["PreAuthorization", "DataRequest"].includes(t.authorizationType);

// ---------- 3. Tools ----------

type ToolFn = (name: string, description: string, inputSchema: z.ZodRawShape, fn: (a: any) => Promise<CallToolResult>, annotations?: ToolAnnotations) => void;
interface Ctx {
  lp: LegalPlace;
  on: Set<Write>;
  tool: ToolFn;
  json: (v: unknown) => CallToolResult;
  companyId: (given?: string) => Promise<string>;
}

// MCP hints: adding (a note, a receipt) is not destructive; replacing a value (a category, a status) is,
// so Claude's apps can ask for approval accordingly.
const ADDS: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const REPLACES: ToolAnnotations = { ...ADDS, destructiveHint: true };
const READ: ToolAnnotations = { readOnlyHint: true, openWorldHint: true };
const txId = z.string().regex(/^[\w-]{1,100}$/, "A LegalPlace transaction id");
const anyId = z.string().regex(/^[\w-]{1,100}$/, "A LegalPlace id");
const company = z.string().optional().describe("Company id. Leave empty if the account has one company.");

// Runs one line of a batch: a NotConnected error stops the whole call (it becomes a sign-in link); others fail that line only.
async function line<T extends Row>(id: string, fn: () => Promise<T>): Promise<T | { id: string; result: "failed"; error: string }> {
  try { return await fn(); } catch (e) {
    if (e instanceof NotConnected) throw e;
    return { id, result: "failed", error: e instanceof Error ? e.message : String(e) };
  }
}
const tally = (results: Row[]) => {
  const t: Record<string, number> = {};
  for (const r of results) { const k = String(r.result).replace(/ /g, "_"); t[k] = (t[k] ?? 0) + 1; }
  return t;
};

export function registerWrites({ lp, on, tool, json, companyId }: Ctx) {
  const getTx = async (id: string) => (await lp.get(`/api/transaction/${id}`)) as Row;
  const summary = (t: Row) => ({ date: day(t.date), label: t.label ?? null, amount_eur: eur(t.amount) });

  // Purchase invoices are worth reading whatever the switches: what is pending, what is paid, what lacks a payment.
  tool("list_purchase_invoices",
    "List purchase invoices (supplier invoices) stored in LegalPlace, newest first, with amounts in euros, status and linked payments.",
    {
      company_id: company,
      page: z.number().int().min(1).default(1),
      take: z.number().int().min(1).max(100).default(50),
      status: z.enum(["Pending", "ToPay", "Paid", "Rejected"]).optional().describe("Only invoices with this status, within the page read"),
    },
    async ({ company_id, page, take, status }) => {
      const r = (await lp.get(`/api/company/${encodeURIComponent(await companyId(company_id))}/buying-invoice`, { page, take })) as Row;
      const rows = listOf(r).map(invoice).filter((i) => !status || i.status === status);
      return json({ meta: (r as Row).meta, invoices: rows });
    }, READ);

  if (on.has("notes")) tool("add_notes",
    "Add a note to one or more LegalPlace transactions (the note field on the transaction). The text goes below any existing note, " +
    "never replaces it; a note already there is skipped, so calling twice is harmless. Changes nothing else. " +
    "Show the user the list and get their yes before calling. Ids come from list_transactions or missing_receipts.",
    {
      notes: z.array(z.object({ transaction_id: txId, note: z.string().trim().min(1).max(NOTE_MAX) })).min(1).max(50)
        .describe("Up to 50 notes, one per transaction"),
      source: z.string().trim().max(30).optional()
        .describe("Where the notes come from, written before each one: \"Qonto\" gives \"Qonto: <note>\". Set it when copying from another app."),
    },
    async ({ notes, source }) => {
      const results = [];
      for (const { transaction_id, note } of notes) results.push(await line(transaction_id, () => addNote(transaction_id, source ? `${source}: ${note}` : note)));
      return json({ ...tally(results), results });
    }, { title: "Add notes to LegalPlace transactions", ...ADDS });

  // One note: read, add below, write, read back.
  async function addNote(id: string, text: string) {
    const before = String((await getTx(id)).comment ?? "");
    // "Already there" means the same paragraph, not a few matching words inside a longer note.
    const paragraphs = before.split(/\n\s*\n/).map((p) => p.trim());
    if (paragraphs.includes(text) || (text.includes("\n") && before.includes(text))) return { id, result: "already there", note: before };
    const after = before.trim() ? `${before.trimEnd()}\n\n${text}` : text;
    if (after.length > NOTE_MAX) return { id, result: "refused", reason: `the note would be ${after.length} characters; LegalPlace allows ${NOTE_MAX}` };
    await lp.setNote(id, after);
    const saved = String((await getTx(id)).comment ?? "");
    if (!saved.includes(text)) return { id, result: "failed", error: "LegalPlace accepted the change but the note does not show it. Check it in LegalPlace." };
    console.log(`write note: ${id} (+${text.length} characters)`);
    return { id, result: "added", note: saved };
  }

  if (on.has("categories")) tool("set_category",
    "Change the category of one or more LegalPlace transactions, as when you pick a category on LegalPlace's website: the category's default VAT rate " +
    "is applied too. Refuses split transactions, fixed assets, pre-authorisations, expense reports, mileage allowances, lost receipts and closed periods. " +
    "Show the user each change (before and after, with the VAT rate) and get their yes before calling. Category ids come from list_categories.",
    {
      company_id: company,
      changes: z.array(z.object({ transaction_id: txId, category_id: anyId })).min(1).max(50).describe("Up to 50 changes, one per transaction"),
    },
    async ({ company_id, changes }) => {
      const cid = await companyId(company_id);
      const [locked, cats] = await Promise.all([lockedUntil(lp, cid), categoriesById()]);
      const results = [];
      for (const { transaction_id, category_id } of changes) results.push(await line(transaction_id, () => setCategory(transaction_id, cats.get(category_id), category_id, locked)));
      return json({ ...tally(results), locked_until: locked, results });
    }, { title: "Change the category of LegalPlace transactions", ...REPLACES });

  async function categoriesById() {
    const rows = listOf(await lp.get("/api/operation/categories/leaf"));
    return new Map(rows.map((c) => [String(c.id), c]));
  }

  // One category change: the same operation the website builds when a category is picked, then read back.
  async function setCategory(id: string, cat: Row | undefined, categoryId: string, locked: string | null) {
    const t = await getTx(id);
    const op: Row | undefined = (t.operations ?? [])[0];
    const before = { category: catName(op?.category), vat_rate_percent: vatPercent(op?.vat), vat_area: op?.geography ?? null };
    const why = cannotEdit(t, locked) ?? cannotUse(cat, t);
    if (why) return { id, ...summary(t), result: "refused", reason: why, before };
    if (op?.category?.id !== undefined && String(op.category.id) === categoryId) return { id, ...summary(t), result: "already so", before };
    // No line yet (a new transaction): one line for the full amount, without an id, as the website creates it.
    // VAT and VAT area are reset from the new category, as on the website; before/after shows both.
    const next: Operation = {
      ...(op?.id ? { id: String(op.id) } : {}),
      amount: String(op?.amount ?? t.amount),
      vat: cat!.defaultVatInput,
      geography: cat!.defaultVatInput === 0 ? "FRA" : undefined,
      categoryId: String(cat!.id),
      categorizableItemId: op?.categorizableItem?.id ? String(op.categorizableItem.id) : undefined,
    };
    await lp.setOperations(id, [next]);
    const saved = await getTx(id);
    const now: Row | undefined = (saved.operations ?? [])[0];
    if (String(now?.category?.id) !== String(cat!.id) || (saved.operations ?? []).length !== 1)
      return { id, ...summary(t), result: "failed", error: "LegalPlace accepted the change but the transaction does not show it. Check it in LegalPlace.", before };
    console.log(`write category: ${id} ${op?.category?.id ?? "none"} -> ${cat!.id}`);
    return { id, ...summary(t), result: "changed", before, after: { category: catName(now?.category ?? cat), vat_rate_percent: vatPercent(now?.vat), vat_area: now?.geography ?? null } };
  }

  if (on.has("similar")) {
    tool("similar_transactions",
      "List the transactions LegalPlace finds similar to one transaction (same supplier or label), and which of them categorize_similar would change. " +
      "Categorize the first transaction with set_category, then call this.",
      { company_id: company, transaction_id: txId }, async ({ company_id, transaction_id }) => {
        const plan = await similarPlan(transaction_id, await companyId(company_id), []);
        if ("refused" in plan) return json({ result: "refused", reason: plan.refused });
        const { except: _e, left_out_before: _b, ...shown } = plan;
        return json(shown);
      }, READ);

    tool("categorize_similar",
      "Give the transactions similar to one transaction the same category and VAT rate, in one go, as LegalPlace's 'categorize similar' button does. " +
      "Call similar_transactions first and show the list; pass the ids the user wants to leave out, and expected_count, the number that will change. " +
      "If that number no longer matches, nothing is changed.",
      {
        company_id: company,
        transaction_id: txId.describe("The transaction whose category is copied"),
        exclude_ids: z.array(txId).max(500).default([]).describe("Similar transactions to leave as they are"),
        expected_count: z.number().int().min(1).describe("How many transactions will change, as shown to the user"),
      },
      async ({ company_id, transaction_id, exclude_ids, expected_count }) => {
        const asOf = new Date().toISOString(); // only transactions that existed when the list was read
        const plan = await similarPlan(transaction_id, await companyId(company_id), exclude_ids);
        if ("refused" in plan) return json({ result: "refused", reason: plan.refused });
        if (plan.will_change.length !== expected_count)
          return json({ result: "refused", reason: `the list changed: ${plan.will_change.length} would change now, not ${expected_count}. Show the new list and ask again.`, will_change: plan.will_change, left_out: plan.left_out });
        await lp.categorizeSimilar(transaction_id, {
          isAllSelected: true, exceptTransactionIds: plan.except, categoryId: plan.source.category_id, beforeCreatedAt: asOf,
          categorizableItemId: plan.source.categorizable_item_id, vat: plan.source.vat, geography: plan.source.geography,
        });
        // Read back every transaction, the changed and the left out, 5 at a time; a failed read is reported, not thrown.
        const categoryOf = async (id: string) => { try { return String((await getTx(id)).operations?.[0]?.category?.id ?? "none"); } catch (e) { if (e instanceof NotConnected) throw e; return null; } };
        const want = plan.will_change.map((s) => s.id), kept = plan.left_out_before;
        const now = new Map<string, string | null>();
        const ids = [...want, ...Object.keys(kept)];
        for (let i = 0; i < ids.length; i += 5) await Promise.all(ids.slice(i, i + 5).map(async (id) => now.set(id, await categoryOf(id))));
        const done = want.filter((id) => now.get(id) === plan.source.category_id);
        const unchecked = ids.filter((id) => now.get(id) === null);
        const touched = Object.keys(kept).filter((id) => now.get(id) !== null && now.get(id) !== kept[id]);
        console.log(`write similar: from ${transaction_id}, ${done.length} of ${want.length} changed to ${plan.source.category_id}` + (touched.length ? `, ${touched.length} left-out changed too` : ""));
        return json({
          result: touched.length ? "changed more than planned" : done.length === want.length ? "changed" : "partly changed",
          changed: done.length, expected: want.length, category: plan.source.category,
          not_confirmed: want.filter((id) => !done.includes(id)),
          ...(touched.length ? { left_out_but_changed: touched, warning: "LegalPlace also changed transactions that were left out. Check them in LegalPlace." } : {}),
          ...(unchecked.length ? { could_not_check: unchecked } : {}),
        });
      }, { title: "Categorize similar LegalPlace transactions", ...REPLACES });
  }

  // Which similar transactions would change, and which are left out and why. Reads up to 5 pages of 100.
  async function similarPlan(id: string, cid: string, exclude: string[]) {
    const src = await getTx(id);
    const op: Row | undefined = (src.operations ?? [])[0];
    if ((src.operations ?? []).length !== 1 || !op?.category?.id) return { refused: "categorize this transaction first (one line, with a category), then try again" } as const;
    const locked = await lockedUntil(lp, cid);
    // The change applies to every similar transaction but the ones listed as left out, so the plan must see them all.
    const rows: Row[] = [];
    let page = 0, more = true, total: number | null = null;
    while (more && page < 5) {
      const r = (await lp.get("/api/transaction/similar", { transactionId: id, page: ++page, take: 100 })) as Row;
      const got = listOf(r);
      rows.push(...got);
      if (typeof r?.meta?.itemCount === "number") total = r.meta.itemCount;
      more = got.length > 0 && (typeof r?.meta?.hasNextPage === "boolean" ? r.meta.hasNextPage : got.length === 100);
    }
    if (more) return { refused: "LegalPlace finds more than 500 similar transactions: do this one in LegalPlace" } as const;
    if (total !== null && new Set(rows.map((t) => String(t.id))).size < total)
      return { refused: "LegalPlace's list of similar transactions came back incomplete, so nothing was changed. Try again, or do it in LegalPlace." } as const;
    const left_out: { id: string; reason: string }[] = [], will_change: Row[] = [], left_out_before: Record<string, string> = {};
    for (const t of rows) {
      const tid = String(t.id);
      if (tid === id) continue;
      const why = exclude.includes(tid) ? "left out by the user"
        : String((t.operations ?? [])[0]?.category?.id) === String(op.category.id) && (t.operations ?? []).length === 1 ? "already in this category"
        : cannotEdit(t, locked) ?? (direction(t) !== direction(src) ? "money in and out cannot share a category" : null);
      if (why) { left_out.push({ id: tid, reason: why }); left_out_before[tid] = String((t.operations ?? [])[0]?.category?.id ?? "none"); }
      else will_change.push({ id: tid, ...summary(t), category_now: catName((t.operations ?? [])[0]?.category) });
    }
    return {
      expected_count: will_change.length,
      source: {
        id, category_id: String(op.category.id), category: catName(op.category), vat: op.vat ?? null, vat_rate_percent: vatPercent(op.vat),
        geography: op.geography ?? undefined, categorizable_item_id: op.categorizableItem?.id ? String(op.categorizableItem.id) : undefined,
      },
      will_change, left_out, except: left_out.map((l) => l.id), left_out_before,
    };
  }

  const invoicePath = async (company_id: string | undefined, invoiceId: string) =>
    `/api/company/${encodeURIComponent(await companyId(company_id))}/buying-invoice/${invoiceId}`;

  if (on.has("attach")) tool("attach_purchase_invoice",
    "Attach a purchase invoice already in LegalPlace to a payment, as its receipt, as LegalPlace's 'add a receipt' window does. " +
    "Find the invoice with list_purchase_invoices; check supplier, amount and date match the payment, show the pair and get the user's yes first.",
    { company_id: company, transaction_id: txId, purchase_invoice_id: anyId },
    async ({ company_id, transaction_id, purchase_invoice_id }) => {
      const cid = await companyId(company_id);
      const [inv, t, locked] = await Promise.all([lp.get(await invoicePath(cid, purchase_invoice_id)) as Promise<Row>, getTx(transaction_id), lockedUntil(lp, cid)]);
      const base = { transaction: { id: transaction_id, ...summary(t) }, invoice: invoice(inv) };
      const fileId = inv?.fileId ? String(inv.fileId) : null;
      const why = !fileId ? "this invoice has no file in LegalPlace"
        : direction(t) !== "Debit" ? "purchase invoices go on payments (money out), and this transaction is not one"
        : isPreAuth(t) ? "it is a card pre-authorisation, not a final payment yet"
        : closed(t, locked);
      if (why) return json({ result: "refused", reason: why, ...base });
      const has = (x: Row) => (x.proofs ?? []).some((p: Row) => String(p?.file?.id ?? p?.fileId) === fileId);
      if (has(t)) return json({ result: "already so", ...base });
      const elsewhere = (Array.isArray(inv?.linkedResources) ? inv.linkedResources : []).filter((l: Row) => String(l?.id) !== transaction_id);
      if (elsewhere.length) return json({ result: "refused", reason: "this invoice is already attached to another payment. If it really covers two payments, do it in LegalPlace.", ...base });
      await lp.attachFile(transaction_id, fileId!);
      const saved = await getTx(transaction_id);
      if (!has(saved)) return json({ result: "failed", error: "LegalPlace accepted the change but the payment does not show the invoice. Check it in LegalPlace.", ...base });
      console.log(`write attach: invoice ${purchase_invoice_id} -> ${transaction_id}`);
      return json({ result: "attached", receipt_status_now: saved.proofStatus ?? null, ...base });
    }, { title: "Attach a purchase invoice to a LegalPlace payment", ...ADDS });

  if (on.has("invoice_status")) tool("set_purchase_invoice_status",
    "Set a purchase invoice's status in LegalPlace: ToPay, Paid or Rejected. Show the invoice and its current status and get the user's yes first.",
    { company_id: company, purchase_invoice_id: anyId, status: z.enum(SETTABLE_STATUSES) },
    async ({ company_id, purchase_invoice_id, status }) => {
      const cid = await companyId(company_id);
      const path = await invoicePath(cid, purchase_invoice_id);
      const before = invoice((await lp.get(path)) as Row);
      if (before.status === status) return json({ result: "already so", invoice: before });
      await lp.setPurchaseInvoiceStatus(cid, purchase_invoice_id, status);
      const after = invoice((await lp.get(path)) as Row);
      if (after.status !== status) return json({ result: "failed", error: "LegalPlace accepted the change but the invoice does not show it. Check it in LegalPlace.", invoice: after });
      console.log(`write invoice status: ${purchase_invoice_id} ${before.status} -> ${status}`);
      return json({ result: "changed", status_before: before.status, invoice: after });
    }, { title: "Set a LegalPlace purchase invoice's status", ...REPLACES });
}

// A purchase invoice in plain fields; amounts in euros (LegalPlace stores cents).
function invoice(i: Row) {
  const ht = eur(i?.taxFreeTotal), vat = eur(i?.vatAmount);
  return {
    id: i?.id ?? null, name: i?.name ?? null, supplier: i?.supplierName ?? null, status: i?.invoiceStatus ?? i?.status ?? null,
    amount_excl_vat_eur: ht, vat_eur: vat, total_eur: ht !== null && vat !== null ? Math.round((ht + vat) * 100) / 100 : null,
    due_date: day(i?.dueDate), created: day(i?.createdAt), has_file: !!i?.fileId,
    linked_payments: Array.isArray(i?.linkedResources) ? i.linkedResources.length : null,
  };
}
