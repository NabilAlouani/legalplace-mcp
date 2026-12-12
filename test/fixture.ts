// Test fixture: a fake LegalPlace API and a synthetic browser capture of it.
// Usage: tsx test/fixture.ts har -> writes captures/test.har (for npm run map). The fake API is test/mock-legalplace.ts.
import { writeFileSync } from "node:fs";

const ORIGIN = "http://api.legalplace.localhost:4010";
const now = Math.floor(Date.now() / 1000);
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
export const JWT = `${b64({ alg: "HS256" })}.${b64({ sub: "user-1", iat: now, exp: now + 3600 })}.sig`;
const COMPANY = "3f2b8c1e-9a4d-4e6b-8f1a-2c3d4e5f6a7b";

const transactions = [
  { id: "tx_01HZX8K2M9QWERTY1234", date: "2026-11-03", label: "OVH SAS", amount: -14.99, category: "Hébergement", receipt: true },
  { id: "tx_01HZX8K2M9QWERTY5678", date: "2026-11-08", label: "SNCF CONNECT", amount: -89.0, category: null, receipt: false },
  { id: "tx_01HZX8K2M9QWERTY9012", date: "2026-11-15", label: "VIR CLIENT ACME", amount: 2400.0, category: "Ventes", receipt: true },
];

const entry = (method: string, url: string, status: number, body: unknown, opts: { type?: string; reqBody?: unknown; auth?: boolean } = {}) => ({
  _resourceType: opts.type ?? "fetch",
  request: {
    method, url,
    headers: [
      ...(opts.auth === false ? [] : [{ name: "Authorization", value: `Bearer ${JWT}` }]),
      { name: "Cookie", value: "lp_session=SECRET-COOKIE-VALUE; _ga=GA1.2.3" },
      { name: "x-company-id", value: COMPANY },
    ],
    ...(opts.reqBody ? { postData: { mimeType: "application/json", text: JSON.stringify(opts.reqBody) } } : {}),
  },
  response: { status, content: { mimeType: opts.type === "script" ? "application/javascript" : "application/json", text: JSON.stringify(body) } },
});

if (process.argv[2] === "har") {
  const har = { log: { entries: [
    entry("GET", "https://app.legalplace.localhost/static/main.js", 200, "", { type: "script" }),
    entry("POST", "https://www.google-analytics.com/collect", 204, {}),
    entry("POST", `${ORIGIN}/auth/login`, 200, { token: JWT, mfa_required: true }, { reqBody: { email: "friend@example.com", password: "hunter2" }, auth: false }),
    entry("POST", `${ORIGIN}/auth/otp/verify`, 200, { token: JWT }, { reqBody: { code: "123456" }, auth: false }),
    entry("GET", `${ORIGIN}/v1/me`, 200, { id: "user-1", email: "friend@example.com", companies: [{ id: COMPANY, name: "Friend SASU" }] }),
    entry("GET", `${ORIGIN}/v1/companies/${COMPANY}/transactions?page=1&per_page=50&from=2026-11-01`, 200, { data: transactions, meta: { page: 1, total: 3 } }),
    entry("GET", `${ORIGIN}/v1/companies/${COMPANY}/transactions/tx_01HZX8K2M9QWERTY5678`, 200, transactions[1]),
    entry("GET", `${ORIGIN}/v1/companies/${COMPANY}/vat/2026-11-30`, 200, { collected: 400, deductible: 2.5, due: 397.5 }),
    entry("GET", `${ORIGIN}/v1/companies/${COMPANY}/documents`, 403, { error: "forbidden" }),
    entry("PATCH", `${ORIGIN}/v1/companies/${COMPANY}/transactions/tx_01HZX8K2M9QWERTY5678`, 200, { ok: true }, { reqBody: { category: "Transport" } }),
  ] } };
  writeFileSync("captures/test.har", JSON.stringify(har));
  console.log(`LP_AUTH=Bearer ${JWT}`);
}
