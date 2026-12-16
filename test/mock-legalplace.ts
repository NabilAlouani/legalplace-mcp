// A fake pro.legalplace.fr for tests, built to behave like the real one as read in its web app (Dec 2026):
// - sign-in in up to 4 steps; the first login has no deviceId and LegalPlace hands one back
// - the session lives in httpOnly cookies; 401 {"message":"Token Expired"} when the access cookie is stale
// - renewal: POST /api/auth/refresh?deviceId=..., no body, reads the refresh cookie, sets new cookies
// - a "trusted browser" cookie lets the next login skip the code
// - amounts in cents, VAT rates in hundredths of a percent, LegalPlace's real proofStatus values
// Switches: MOCK_PORT (4010), MOCK_ACCESS_TTL seconds (3600),
//   MOCK_AUTH=bearer  -> no cookies at all; the JSON tokens must be sent as Authorization: Bearer (fallback path)
//   MOCK_WAF=1        -> every call answers 405 + x-amzn-waf-action: captcha (AWS WAF challenge)
import express from "express";
import { randomUUID } from "node:crypto";

const PORT = Number(process.env.MOCK_PORT ?? 4010);
const TTL = Number(process.env.MOCK_ACCESS_TTL ?? 3600);
const MODE = process.env.MOCK_AUTH === "bearer" ? "bearer" : "cookie";
const WAF = process.env.MOCK_WAF === "1";
const EMAIL = "user@example.com", PASSWORD = "correct-horse", CODE = "424242";

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (kind: string, ttl: number) => { const now = Math.floor(Date.now() / 1000); return `${b64({ alg: "HS256" })}.${b64({ kind, iat: now, exp: now + ttl, n: Math.random() })}.sig`; };
const exp = (t: string) => { try { return JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString()).exp as number; } catch { return 0; } };
const access = new Set<string>(), refresh = new Set<string>(), trusted = new Set<string>();
const confirmed = new Set<string>(), requests = new Map<string, string>(); // requestId -> deviceId
let counter = 0;

const cookies = (req: express.Request) => Object.fromEntries(String(req.headers.cookie ?? "").split(";").map((c) => c.trim().split("=")).filter((p) => p[0]).map(([k, ...v]) => [k, v.join("=")]));

// Issue a session: cookies in cookie mode, plus the JSON body LegalPlace also returns.
const issue = (res: express.Response, deviceId: string, trust: boolean) => {
  const a = jwt("access", TTL), r = jwt("refresh", 86400), t = jwt("trust", 7776000);
  access.add(a); refresh.add(r);
  if (trust) trusted.add(t);
  if (MODE === "cookie") {
    res.append("Set-Cookie", `access_token=${a}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${TTL}`);
    res.append("Set-Cookie", `refresh_token=${r}; Path=/api/auth; HttpOnly; Secure; SameSite=Lax; Max-Age=86400`);
    if (trust) res.append("Set-Cookie", `trust_token=${t}; Path=/api/auth; HttpOnly; Secure; Max-Age=7776000`);
  }
  return { access_token: a, refresh_token: r, deviceId, type: "Tokens", ...(trust ? { trust_token: t } : {}) };
};

const app = express();
app.use(express.json());
app.use((req, res, next) => {
  if (WAF) { res.status(405).set("x-amzn-waf-action", "captcha").send("captcha"); return; }
  // Like the real API: every call must say which app it comes from.
  if (req.path.startsWith("/api/") && !req.headers["lpp-user-origin"]) { res.status(401).json({ message: "Missing user origin request header", error: "Unauthorized", statusCode: 401 }); return; }
  const c = cookies(req);
  const bearer = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
  const a = MODE === "cookie" ? c.access_token : bearer;
  (req as any).auth = !a ? "none" : access.has(a) && exp(a) * 1000 > Date.now() ? "valid" : access.has(a) ? "expired" : "bad";
  console.log(`mock ${req.method} ${req.path} auth=${(req as any).auth}${c.trust_token ? " trust-cookie" : ""}${req.headers["user-agent"]?.startsWith("legalplace-mcp") ? "" : " (unexpected user-agent)"}`);
  next();
});

app.post("/api/auth/v2/login", (req, res) => {
  const { username, password, deviceId } = req.body ?? {};
  console.log(`mock login deviceId=${deviceId ? "given" : "none"}`);
  if (username !== EMAIL || password !== PASSWORD) { res.status(400).json({ message: "invalid_credentials", error: "Bad Request", statusCode: 400 }); return; }
  const dev = deviceId ?? randomUUID();
  // A trusted browser skips the code: the trust cookie must come back with the same device.
  const t = cookies(req).trust_token;
  if (t && trusted.has(t) && exp(t) * 1000 > Date.now()) { res.json(issue(res, dev, false)); return; }
  const id = `acr_${++counter}`;
  requests.set(id, dev);
  res.json({ authConfirmationRequestId: id, type: "Challenge", expirationDate: new Date(Date.now() + 600_000).toISOString() });
});
app.get("/api/auth/confirmation/:id", (_req, res) => { res.json({ scope: "Login", availableMethods: [{ channel: "Sms", label: "SMS" }], target: "+33 6 •• •• •• 42", channel: "Sms", lastResendDate: new Date().toISOString() }); });
app.post("/api/auth/confirmation/confirm/:id", (req, res) => {
  if (!requests.has(req.params.id)) { res.status(401).json({ message: "Request expired" }); return; }
  if (req.body?.code !== CODE) { res.status(400).json({ message: "Invalid code" }); return; }
  confirmed.add(req.params.id); res.status(201).json({ expirationDate: new Date(Date.now() + 600_000).toISOString() });
});
app.post("/api/auth/v2/login/confirm", (req, res) => {
  const { authConfirmationRequestId: id, isTrustedBrowser } = req.body ?? {};
  if (!confirmed.has(id)) { res.status(401).json({ message: "Not confirmed" }); return; }
  confirmed.delete(id);
  res.json(issue(res, requests.get(id)!, !!isTrustedBrowser));
});
// Renewal, as the web app calls it: no body, the refresh token comes from its cookie (or the Bearer header in bearer mode).
app.post("/api/auth/refresh", (req, res) => {
  const r = MODE === "cookie" ? cookies(req).refresh_token : String(req.headers.authorization ?? "").replace(/^Bearer /, "");
  if (!r || !refresh.has(r) || exp(r) * 1000 < Date.now()) { res.status(401).json({ message: "Invalid refresh token" }); return; }
  refresh.delete(r);
  const body = issue(res, String(req.query.deviceId ?? "dev"), false);
  // The real web app ignores this body; in cookie mode, send none, to prove the server copes.
  if (MODE === "cookie") res.status(201).end(); else res.json(body);
});

const guard: express.RequestHandler = (req, res, next) => {
  const a = (req as any).auth;
  if (a === "valid") { next(); return; }
  res.status(401).json({ message: a === "expired" ? "Token Expired" : "Unauthorized" });
};

// Categories as /api/operation/categories/leaf returns them. Ids are unique; balanceType says money out (Debit) or in (Credit).
type Cat = { id: string; label: string; fullLabel: string; externalId: string; proofRequired: boolean; requiresVatInput: boolean; defaultVatInput: number | null; balanceType: string; immobilisationInput?: string | null; categoryVisibility?: string };
const cat = (id: string, label: string, proofRequired: boolean, balanceType = "Debit", defaultVatInput: number | null = 2000, extra: Partial<Cat> = {}): Cat =>
  ({ id, label, fullLabel: (balanceType === "Credit" ? "Revenus > " : "Charges > ") + label, externalId: "D" + id.slice(4), proofRequired, requiresVatInput: defaultVatInput !== null, defaultVatInput, balanceType, ...extra });
const CATS: Cat[] = [
  cat("cat_10", "Software", true), cat("cat_11", "Sales", false, "Credit"), cat("cat_12", "Bank fees", false, "Debit", 0),
  cat("cat_13", "Travel", true, "Debit", 1000), cat("cat_14", "Hosting", true), cat("cat_15", "Equipment", true),
  cat("cat_16", "Social charges", true, "Debit", 0), cat("cat_17", "Meals", true, "Debit", 1000),
  cat("cat_18", "Computer (fixed asset)", true, "Debit", 2000, { immobilisationInput: "Required" }),
  cat("cat_19", "Accountant adjustment", false, "Debit", 0, { categoryVisibility: "OnlyAccountingCollaborator" }),
  cat("cat_20", "Internal transfer", false, "Debit", 0, { externalId: "D138" }),
];
const C = (id: string) => CATS.find((c) => c.id === id)!;

// amount in cents; proofStatus as LegalPlace names it. ops: one line by default, [] for "no line yet", or several (split).
const T = (id: string, date: string, label: string, amount: number, proofs: number, category: Cat | null, proofStatus: string, extra: Record<string, unknown> = {}) => ({
  id, date, label, type: amount < 0 ? "Debit" : "Credit", amount, status: "Booked", balanceType: amount < 0 ? "Debit" : "Credit", accountingStatus: "ToReview", proofStatus,
  operationsStatus: "Categorized", comment: null as string | null, aiMatchingStatus: "None", authorizationType: null as string | null,
  proofs: Array.from({ length: proofs }, (_, i) => ({ id: `p_${id}_${i}`, status: "Uploaded", file: { id: `f_${id}_${i}`, fileName: "receipt.pdf", createdAt: date } })) as any[],
  operations: (category ? [{ id: "op_" + id, amount: String(amount), transactionDate: date, transactionLabel: label, vat: category.defaultVatInput, category, categorizableItem: { id: "ci_" + id } }] : []) as any[],
  account: { id: "acc_1", categorizableItem: null },
  ...extra,
});
const TX = [
  T("tx_7", "2026-12-08", "APPLE.COM/BILL", -299, 0, C("cat_10"), "Missing"),
  T("tx_6", "2026-11-28", "VIR CLIENT ACME", 240000, 0, C("cat_11"), "NotNecessary"),
  T("tx_5", "2026-11-21", "FRAIS BANCAIRES", -900, 0, C("cat_12"), "NotNecessary"),
  T("tx_4", "2026-11-14", "SNCF CONNECT", -8900, 0, C("cat_13"), "Missing"),
  T("tx_3", "2026-11-08", "OVH SAS", -1499, 1, C("cat_14"), "Uploaded"),
  T("tx_2", "2026-11-03", "LAPTOP STORE", -64550, 0, C("cat_15"), "RequiresForceUpload"),
  T("tx_1", "2026-10-30", "URSSAF", -31200, 1, C("cat_16"), "Uploaded"),
];
TX.find((t) => t.id === "tx_3")!.comment = "Facture OVH novembre"; // an existing note, to prove add_notes keeps it
// Not in the transaction list (so read checks above stay as they are), but reachable by id, for the write checks:
const EXTRA = [
  T("tx_20", "2026-12-12", "RESTAURANT LE ZINC", -4200, 0, null, "Missing"),                          // no line yet
  T("tx_21", "2026-12-01", "SNCF CONNECT", -5600, 0, C("cat_10"), "Missing"),                          // similar to tx_4
  T("tx_22", "2026-12-05", "SNCF CONNECT", -3100, 0, null, "Missing"),                                 // similar, no line yet
  T("tx_23", "2026-10-20", "SNCF CONNECT", -2500, 0, C("cat_10"), "Missing"),                          // similar, closed period
  T("tx_24", "2026-12-09", "AMAZON", -15000, 0, C("cat_15"), "Missing", {                              // split in two lines
    operations: [{ id: "op_24a", amount: "-10000", vat: 2000, category: C("cat_15") }, { id: "op_24b", amount: "-5000", vat: 2000, category: C("cat_10") }] }),
  T("tx_25", "2026-12-14", "HOTEL CB", -12000, 0, null, "Missing", { status: "Pending", authorizationType: "PreAuthorization" }), // pre-authorisation
  T("tx_26", "2026-12-03", "VIREMENT INTERNE", -50000, 0, C("cat_20"), "NotNecessary"),                // locked category
  { ...T("tx_29", "2026-12-11", "REMBOURSEMENT", 3000, 0, null, "Missing"), balanceType: undefined }, // no balanceType: direction from the sign
  T("tx_28", "2026-10-31T09:30:00.000Z", "SNCF CONNECT", -1800, 0, C("cat_10"), "Missing"),            // last closed day, with a time
  T("tx_27", "2026-11-30", "MACBOOK", -249900, 0, C("cat_15"), "Missing", {                            // fixed asset
    operations: [{ id: "op_27", amount: "-249900", vat: 2000, category: C("cat_15"), immobilisationDetails: { capitalizationDate: "2026-11-30" } }] }),
];
const ALL = [...TX, ...EXTRA];
const SIMILAR: Record<string, string[]> = { tx_4: ["tx_21", "tx_22", "tx_23"] };
// The company record carries the closing dates that lock older transactions.
const COMPANY = { id: "c_1", name: "Exemple Conseil SASU", lastFinishedAccountingClosureEndDate: "2026-10-31T00:00:00.000Z", lastOngoingCollaboratorAccountingClosureEndDate: null };
// Purchase invoices (buying-invoice), amounts in cents.
const INVOICES = [
  { id: "bi_1", fileId: "file_bi_1", name: "Facture SNCF 2026-11", supplierName: "SNCF", taxFreeTotal: "8091", vatAmount: "809", invoiceStatus: "ToPay", dueDate: "2026-12-14", createdAt: "2026-11-15", linkedResources: [] as any[] },
  { id: "bi_2", fileId: null, name: "Devis sans fichier", supplierName: "ACME", taxFreeTotal: "10000", vatAmount: "2000", invoiceStatus: "Pending", dueDate: null, createdAt: "2026-11-20", linkedResources: [] as any[] },
];
// Every write the server makes, for the tests to inspect: "<route> <id> keys=<sorted body keys>".
const writes: string[] = [];
const wrote = (route: string, id: string, body: unknown) => {
  const line = `${route} ${id} keys=${Object.keys((body as object) ?? {}).sort().join(",")}`;
  writes.push(line); console.log(`mock write ${line}`);
};

// Test hooks: LegalPlace forgets every session (as after a password change) but remembers trusted devices; list the writes.
app.post("/__test/forget-sessions", (_q, r) => { access.clear(); refresh.clear(); r.json({ ok: true }); });
app.get("/__test/writes", (_q, r) => { r.json(writes); });
app.get("/__test/tx/:id", (q, r) => { r.json(ALL.find((t) => t.id === q.params.id) ?? null); });
// How the similar list misbehaves, to prove the server notices: "incomplete" reports more rows than it sends,
// "ignore-except" changes every similar transaction, even the ones the server left out.
let similarMode = "normal";
app.post("/__test/similar-mode/:mode", (q, r) => { similarMode = q.params.mode; r.json({ ok: true }); });
// A company record without the closing dates, to prove the server then refuses to write.
app.post("/__test/hide-closing", (_q, r) => { delete (COMPANY as any).lastFinishedAccountingClosureEndDate; delete (COMPANY as any).lastOngoingCollaboratorAccountingClosureEndDate; r.json({ ok: true }); });

app.get("/api/company", guard, (_q, r) => { r.json([{ id: COMPANY.id, name: COMPANY.name }]); });
app.get("/api/company/:id", guard, (q, r) => { if (q.params.id === COMPANY.id) r.json(COMPANY); else r.status(404).json({ message: "Not found" }); });
app.get("/api/transaction", guard, (q, r) => {
  const page = Number(q.query.page ?? 1), take = Number(q.query.take ?? 20), start = (page - 1) * take, pageCount = Math.ceil(TX.length / take);
  r.json({ data: TX.slice(start, start + take), meta: { page, take, itemCount: TX.length, pageCount, hasPreviousPage: page > 1, hasNextPage: page < pageCount } });
});
app.get("/api/transaction/similar", guard, (q, r) => {
  const rows = (SIMILAR[String(q.query.transactionId)] ?? []).map((id) => ALL.find((t) => t.id === id)!);
  r.json({ data: rows, meta: { page: 1, take: 100, itemCount: rows.length + (similarMode === "incomplete" ? 1 : 0), pageCount: 1, hasPreviousPage: false, hasNextPage: false } });
});
app.get("/api/transaction/:id", guard, (q, r) => { const t = ALL.find((x) => x.id === q.params.id); if (t) r.json(t); else r.status(404).json({ message: "Not found" }); });

// PUT /api/transaction/{id}: the web app sends {comment} for a note, {operations} for a category (sanitizeOperations shape).
// Anything else in the body is refused, so a passing test proves the server sends only what the website sends.
const OP_KEYS = new Set(["id", "amount", "vat", "geography", "immobilisation", "lastUpdateSource", "categorizationSource", "categoryId", "categorizableItemId"]);
app.put("/api/transaction/:id", guard, (q, r) => {
  const t = ALL.find((x) => x.id === q.params.id);
  const keys = Object.keys(q.body ?? {});
  wrote("PUT transaction", q.params.id, q.body);
  if (!t) { r.status(404).json({ message: "Not found" }); return; }
  if (keys.join() === "comment" && typeof q.body.comment === "string") { t.comment = q.body.comment; r.json(t); return; }
  if (keys.join() === "operations" && Array.isArray(q.body.operations)) {
    const ops = q.body.operations as Record<string, any>[];
    const bad = ops.find((o) => Object.keys(o).some((k) => !OP_KEYS.has(k)) || !C(String(o.categoryId)) || typeof o.amount !== "string");
    if (bad) { r.status(400).json({ message: `bad operation ${JSON.stringify(bad)}` }); return; }
    const sum = ops.reduce((a, o) => a + Number(o.amount), 0);
    if (sum !== t.amount) { r.status(400).json({ message: "Unbalanced" }); return; }
    t.operations = ops.map((o, i) => ({ id: o.id ?? `op_new_${t.id}_${i}`, amount: o.amount, vat: o.vat ?? null, geography: o.geography, category: C(o.categoryId), categorizableItem: o.categorizableItemId ? { id: o.categorizableItemId } : null }));
    r.json(t); return;
  }
  r.status(400).json({ message: "only comment or operations expected in this test" });
});

// POST /api/transaction/{id}/categorize-similar, as the "categorize similar" window sends it.
const SIMILAR_KEYS = "beforeCreatedAt,categorizableItemId,categoryId,exceptTransactionIds,geography,isAllSelected,vat";
app.post("/api/transaction/:id/categorize-similar", guard, (q, r) => {
  wrote("POST similar", q.params.id, q.body);
  const b = q.body ?? {};
  const keys = Object.keys(b).sort().join(",");
  const required = ["beforeCreatedAt", "categoryId", "exceptTransactionIds", "isAllSelected"];
  if (!keys.split(",").every((k) => SIMILAR_KEYS.split(",").includes(k)) || !required.every((k) => k in b) || b.isAllSelected !== true || !Array.isArray(b.exceptTransactionIds) || !C(String(b.categoryId)) || isNaN(Date.parse(b.beforeCreatedAt))) {
    r.status(400).json({ message: `bad body ${keys}` }); return;
  }
  for (const id of SIMILAR[q.params.id] ?? []) {
    if (b.exceptTransactionIds.includes(id) && similarMode !== "ignore-except") continue;
    const t = ALL.find((x) => x.id === id)!;
    t.operations = [{ id: t.operations[0]?.id ?? `op_sim_${id}`, amount: String(t.amount), vat: b.vat ?? null, geography: b.geography, category: C(b.categoryId), categorizableItem: b.categorizableItemId ? { id: b.categorizableItemId } : null }];
  }
  r.status(201).json({});
});

// POST /api/transaction/{id}/proof: attach a file already in LegalPlace (here, a purchase invoice's file).
app.post("/api/transaction/:id/proof", guard, (q, r) => {
  wrote("POST proof", q.params.id, q.body);
  const t = ALL.find((x) => x.id === q.params.id);
  const b = q.body ?? {};
  if (!t) { r.status(404).json({ message: "Not found" }); return; }
  if (Object.keys(b).sort().join(",") !== "fileId,source,transactionId" || b.transactionId !== t.id || b.source !== "Transactions Page") { r.status(400).json({ message: "bad body" }); return; }
  const inv = INVOICES.find((i) => i.fileId === b.fileId);
  if (!inv) { r.status(404).json({ message: "file not found" }); return; }
  t.proofs.push({ id: `p_${t.id}_${t.proofs.length}`, status: "Uploaded", file: { id: inv.fileId!, fileName: inv.name + ".pdf", createdAt: "2026-12-16" } });
  t.proofStatus = "Uploaded";
  inv.linkedResources.push({ id: t.id, type: "Transaction" });
  r.status(201).json({ isInvoiceMarkedAsPaid: false });
});

app.get("/api/company/:id/buying-invoice", guard, (_q, r) => { r.json({ data: INVOICES, meta: { page: 1, take: 50, itemCount: INVOICES.length, pageCount: 1, hasNextPage: false } }); });
app.get("/api/company/:id/buying-invoice/:inv", guard, (q, r) => { const i = INVOICES.find((x) => x.id === q.params.inv); if (i) r.json(i); else r.status(404).json({ message: "Not found" }); });
app.put("/api/company/:id/buying-invoice/:inv/status", guard, (q, r) => {
  wrote("PUT invoice status", q.params.inv, q.body);
  const i = INVOICES.find((x) => x.id === q.params.inv);
  if (!i) { r.status(404).json({ message: "Not found" }); return; }
  if (Object.keys(q.body ?? {}).join() !== "invoiceStatus" || !["Pending", "ToPay", "Paid", "Rejected"].includes(q.body.invoiceStatus)) { r.status(400).json({ message: "bad body" }); return; }
  i.invoiceStatus = q.body.invoiceStatus;
  r.json(i);
});

app.get("/api/company/:id/vat-balance", guard, (_q, r) => { r.json({ vatBalance: 124050, collectedVat: 48000, deductableVat: 15000, paymentVat: 0, creditedVat: 0, vatBalanceAtStart: 91050, vatReferenceDate: "2026-01-01" }); });
app.get("/api/company/:id/accounting-impacts", guard, (_q, r) => { r.json({ Turnover: 240000, Charges: -47348, totalResult: 192652 }); });
app.get("/api/company/:id/main-expenses", guard, (_q, r) => { r.json({ totalExpenses: "47348", expenses: [{ label: "Social charges", weight: "0.66", amount: "31200" }] }); });
app.get("/api/company/:id/financial-results", guard, (_q, r) => { r.json([{ date: "2026-11", turnover: "240000", operatingCosts: "47348", notCategorizedCashFlow: "0", operatingIncome: "192652" }]); });
app.get("/api/company/:id/cash-flow", guard, (_q, r) => { r.json([{ date: "2026-11", cashInflow: "240000", cashOutflow: "47348", balance: "812033" }]); });
app.get("/api/operation/categories/leaf", guard, (_q, r) => { r.json(CATS); });
app.get("/api/immobilisation", guard, (_q, r) => { r.json([]); });
app.get("/api/company/:id/user", guard, (_q, r) => { r.json([{ email: "should-never-be-read@example.com" }]); });

app.listen(PORT, () => console.log(`mock LegalPlace on :${PORT}, ${MODE} sessions, access TTL ${TTL}s${WAF ? ", WAF captcha on" : ""}`));
