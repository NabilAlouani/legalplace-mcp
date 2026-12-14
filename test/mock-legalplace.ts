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

const cat = (label: string, proofRequired: boolean, balanceType = "Debit") => ({ id: "cat_" + label.length, label, fullLabel: "Charges > " + label, proofRequired, requiresVatInput: true, defaultVatInput: 2000, balanceType });
// amount in cents; proofStatus as LegalPlace names it
const T = (id: string, date: string, label: string, amount: number, proofs: number, category: ReturnType<typeof cat>, proofStatus: string) => ({
  id, date, label, type: amount < 0 ? "Debit" : "Credit", amount, status: "Booked", balanceType: amount < 0 ? "Debit" : "Credit", accountingStatus: "ToReview", proofStatus,
  operationsStatus: "Categorized", comment: null as string | null, aiMatchingStatus: "None",
  proofs: Array.from({ length: proofs }, (_, i) => ({ id: `p_${id}_${i}`, status: "Uploaded", file: { id: "f1", fileName: "receipt.pdf", createdAt: date } })),
  operations: [{ id: "op_" + id, amount: String(amount), transactionDate: date, transactionLabel: label, vat: 2000, category }],
  account: { id: "acc_1", categorizableItem: null },
});
const TX = [
  T("tx_7", "2026-12-08", "APPLE.COM/BILL", -299, 0, cat("Software", true), "Missing"),
  T("tx_6", "2026-11-28", "VIR CLIENT ACME", 240000, 0, cat("Sales", false, "Credit"), "NotNecessary"),
  T("tx_5", "2026-11-21", "FRAIS BANCAIRES", -900, 0, cat("Bank fees", false), "NotNecessary"),
  T("tx_4", "2026-11-14", "SNCF CONNECT", -8900, 0, cat("Travel", true), "Missing"),
  T("tx_3", "2026-11-08", "OVH SAS", -1499, 1, cat("Hosting", true), "Uploaded"),
  T("tx_2", "2026-11-03", "LAPTOP STORE", -64550, 0, cat("Equipment", true), "RequiresForceUpload"),
  T("tx_1", "2026-10-30", "URSSAF", -31200, 1, cat("Social charges", true), "Uploaded"),
];
TX.find((t) => t.id === "tx_3")!.comment = "Facture OVH novembre"; // an existing note, to prove add_notes keeps it

// Test hook: LegalPlace forgets every session (as after a password change) but remembers trusted devices.
app.post("/__test/forget-sessions", (_q, r) => { access.clear(); refresh.clear(); r.json({ ok: true }); });

app.get("/api/company", guard, (_q, r) => { r.json([{ id: "c_1", name: "Exemple Conseil SASU" }]); });
app.get("/api/transaction", guard, (q, r) => {
  const page = Number(q.query.page ?? 1), take = Number(q.query.take ?? 20), start = (page - 1) * take, pageCount = Math.ceil(TX.length / take);
  r.json({ data: TX.slice(start, start + take), meta: { page, take, itemCount: TX.length, pageCount, hasPreviousPage: page > 1, hasNextPage: page < pageCount } });
});
app.get("/api/transaction/:id", guard, (q, r) => { const t = TX.find((x) => x.id === q.params.id); if (t) r.json(t); else r.status(404).json({ message: "Not found" }); });
// The note field, as the web app saves it: PUT with {comment} only. Anything else in the body is refused,
// so a passing test proves the server sends nothing but the note.
app.put("/api/transaction/:id", guard, (q, r) => {
  const t = TX.find((x) => x.id === q.params.id);
  const keys = Object.keys(q.body ?? {});
  console.log(`mock note write ${q.params.id} keys=${keys.join(",")}`);
  if (!t) { r.status(404).json({ message: "Not found" }); return; }
  if (keys.join() !== "comment" || typeof q.body.comment !== "string") { r.status(400).json({ message: "only comment expected in this test" }); return; }
  t.comment = q.body.comment;
  r.json(t);
});
app.get("/api/company/:id/vat-balance", guard, (_q, r) => { r.json({ vatBalance: 124050, collectedVat: 48000, deductableVat: 15000, paymentVat: 0, creditedVat: 0, vatBalanceAtStart: 91050, vatReferenceDate: "2026-01-01" }); });
app.get("/api/company/:id/accounting-impacts", guard, (_q, r) => { r.json({ Turnover: 240000, Charges: -47348, totalResult: 192652 }); });
app.get("/api/company/:id/main-expenses", guard, (_q, r) => { r.json({ totalExpenses: "47348", expenses: [{ label: "Social charges", weight: "0.66", amount: "31200" }] }); });
app.get("/api/company/:id/financial-results", guard, (_q, r) => { r.json([{ date: "2026-11", turnover: "240000", operatingCosts: "47348", notCategorizedCashFlow: "0", operatingIncome: "192652" }]); });
app.get("/api/company/:id/cash-flow", guard, (_q, r) => { r.json([{ date: "2026-11", cashInflow: "240000", cashOutflow: "47348", balance: "812033" }]); });
app.get("/api/operation/categories/leaf", guard, (_q, r) => { r.json([cat("Travel", true), cat("Bank fees", false)]); });
app.get("/api/immobilisation", guard, (_q, r) => { r.json([]); });
app.get("/api/company/:id/user", guard, (_q, r) => { r.json([{ email: "should-never-be-read@example.com" }]); });

app.listen(PORT, () => console.log(`mock LegalPlace on :${PORT}, ${MODE} sessions, access TTL ${TTL}s${WAF ? ", WAF captcha on" : ""}`));
