// The LegalPlace side: sign-in, session, renewal, GET calls, and the few writes this server may make.
// LegalPlace publishes no API. This file does what pro.legalplace.fr does in a browser, as read in its
// own front-end code (Dec 2026):
//   - The session lives in cookies that LegalPlace sets. The web app never sends an Authorization header.
//   - Sign-in: POST /api/auth/v2/login, then if a code is needed, POST /api/auth/confirmation/confirm/{id}
//     and POST /api/auth/v2/login/confirm. The first sign-in sends no deviceId; LegalPlace returns one.
//   - Renewal: on 401 "Token Expired", POST /api/auth/refresh?deviceId=..., no body, then retry once.
//   - Every call carries "lpp-user-origin: WEB" (the mobile apps send IOS or ANDROID). Without it: 401.
//   - Writes, each exactly as the web app sends it (read in its code, Dec 2026). Whether a write is switched on,
//     and the checks before it, are decided in writes.ts; this file only sends.
//       note              PUT  /api/transaction/{id}                       {comment}
//       category          PUT  /api/transaction/{id}                       {operations}
//       similar           POST /api/transaction/{id}/categorize-similar    {isAllSelected, exceptTransactionIds, categoryId, ...}
//       attach invoice    POST /api/transaction/{id}/proof                 {transactionId, fileId, source}
//       invoice status    PUT  /api/company/{c}/buying-invoice/{id}/status {invoiceStatus}
// The access tokens LegalPlace also returns in the JSON body are kept too and sent as a Bearer header
// while valid, as a fallback. The password is used once to sign in and never kept.

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export class NotConnected extends Error {}
export class LoginError extends Error {}

const USER_AGENT = "legalplace-mcp/0.6 (personal connector)"; // honest: no browser disguise
const RENEW_PATH = "/api/auth/refresh";
const LINK_MINUTES = 15;
const MAX_CODE_TRIES = 5;
const ACCESS_SECONDS = 3600; // seen in the capture: the access token lives 1 hour

interface Cookie { v: string; exp?: number } // exp: unix seconds

interface Session {
  deviceId?: string;                 // given by LegalPlace on first sign-in, then sent back
  cookies: Record<string, Cookie>;   // LegalPlace's cookies, as a browser would keep them
  access_token?: string;             // from the JSON body, if LegalPlace sends it
  refresh_token?: string;
  trust_token?: string;
  connected_at?: string;
  fresh_at?: number;                 // last sign-in or renewal, unix seconds
}

const jwtExp = (t?: string): number | undefined => {
  const part = t?.split(".")[1];
  if (!part) return undefined;
  try { return (JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as { exp?: number }).exp; } catch { return undefined; }
};

const now = () => Math.floor(Date.now() / 1000);
type Renewal = "ok" | "refused" | "unreachable" | "waf";

// AWS WAF in front of LegalPlace can answer 405 + x-amzn-waf-action: captcha. A server cannot solve it, and must not try.
const isWafCaptcha = (res: Response) => res.status === 405 && (res.headers.get("x-amzn-waf-action") ?? "").toLowerCase() === "captcha";
const WAF_MESSAGE = "LegalPlace's firewall asked for a captcha. This server cannot solve one, by design. Try again later; if it keeps happening, LegalPlace is blocking server access and this connector cannot work from this host.";

// One operation (a line of a transaction), as the web app sends it after its sanitizeOperations().
export interface Operation {
  id?: string; amount: string; vat?: number | null; geography?: string; immobilisation?: unknown;
  lastUpdateSource?: string; categorizationSource?: string; categoryId?: string; categorizableItemId?: string;
}
export interface SimilarBody {
  isAllSelected: true; exceptTransactionIds: string[]; categoryId: string; beforeCreatedAt: string;
  categorizableItemId?: string; vat?: number | null; geography?: string;
}
// Ids go into URL paths: letters, digits, _ and - only.
const safeId = (id: string) => {
  if (!/^[\w-]{1,100}$/.test(id)) throw new Error(`Invalid id "${id}".`);
  return id;
};

export class LegalPlace {
  private s: Session;
  private readonly key: Buffer;
  private readonly file?: string;
  private pending = new Map<string, { requestId: string; trusted: boolean; tries: number; expires: number }>();
  private used = new Set<string>();
  private renewing?: Promise<Renewal>;

  constructor(private cfg: { base: string; secret: string; dataDir?: string }) {
    this.key = createHash("sha256").update(`legalplace-mcp:${cfg.secret}`).digest();
    if (cfg.dataDir) {
      mkdirSync(cfg.dataDir, { recursive: true });
      this.file = join(cfg.dataDir, "session.enc");
    }
    this.s = this.load() ?? { cookies: {} };
  }

  // ---------- storage: one encrypted file, unreadable without MCP_BEARER ----------

  private load(): Session | undefined {
    if (!this.file || !existsSync(this.file)) return undefined;
    try {
      const raw = Buffer.from(readFileSync(this.file, "utf8"), "base64");
      const d = createDecipheriv("aes-256-gcm", this.key, raw.subarray(0, 12));
      d.setAuthTag(raw.subarray(12, 28));
      const s = JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8")) as Session;
      s.cookies ??= {};
      return s;
    } catch {
      console.log("session file unreadable (MCP_BEARER changed?), starting signed out");
      return undefined;
    }
  }

  private save() {
    if (!this.file) return;
    const iv = randomBytes(12), c = createCipheriv("aes-256-gcm", this.key, iv);
    const body = Buffer.concat([c.update(JSON.stringify(this.s), "utf8"), c.final()]);
    try { writeFileSync(this.file, Buffer.concat([iv, c.getAuthTag(), body]).toString("base64"), { mode: 0o600 }); }
    catch (e) { console.log(`could not write session file: ${(e as Error).message}`); }
  }

  // ---------- cookies: what a browser keeps for pro.legalplace.fr ----------

  private liveCookies(): [string, string][] {
    const t = now();
    return Object.entries(this.s.cookies).filter(([, c]) => !c.exp || c.exp > t).map(([n, c]) => [n, c.v]);
  }

  private takeCookies(res: Response) {
    for (const line of res.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(";");
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim(), value = pair.slice(eq + 1).trim();
      let exp: number | undefined;
      for (const a of attrs) {
        const [k, v = ""] = a.split("=").map((x) => x.trim());
        if (/^max-age$/i.test(k)) exp = now() + Number(v);
        else if (/^expires$/i.test(k) && exp === undefined) { const d = Date.parse(v); if (!Number.isNaN(d)) exp = Math.floor(d / 1000); }
      }
      if (!value || (exp !== undefined && exp <= now())) delete this.s.cookies[name];
      else this.s.cookies[name] = { v: value, exp };
    }
  }

  // Expiry of the access and refresh tokens, from the JSON body or from JWT cookies named like them.
  private expiry(kind: "access" | "refresh" | "trust"): number | undefined {
    const fromBody = jwtExp(kind === "access" ? this.s.access_token : kind === "refresh" ? this.s.refresh_token : this.s.trust_token);
    if (fromBody) return fromBody;
    const c = Object.entries(this.s.cookies).find(([n]) => n.toLowerCase().includes(kind))?.[1];
    return c ? (jwtExp(c.v) ?? c.exp) : undefined;
  }

  private hasSession() { return !!this.s.connected_at && (this.liveCookies().length > 0 || !!this.s.access_token); }

  // ---------- one HTTP call to LegalPlace, with cookies ----------

  private async call(method: "GET" | "POST" | "PUT", url: URL, body?: unknown, extra: Record<string, string> = {}) {
    const headers: Record<string, string> = { Accept: "application/json", "User-Agent": USER_AGENT, "lpp-user-origin": "WEB", ...extra };
    const jar = this.liveCookies();
    if (jar.length) headers.Cookie = jar.map(([n, v]) => `${n}=${v}`).join("; ");
    const xsrf = jar.find(([n]) => n === "XSRF-TOKEN")?.[1];
    if (xsrf) headers["X-XSRF-TOKEN"] = decodeURIComponent(xsrf);
    // Fallback: the body token as a Bearer header, only while it is valid.
    const acc = jwtExp(this.s.access_token);
    if (this.s.access_token && acc && acc > now() + 5 && !headers.Authorization) headers.Authorization = `Bearer ${this.s.access_token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
    this.takeCookies(res);
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try { json = text ? JSON.parse(text) : {}; } catch { /* not JSON */ }
    return { res, status: res.status, ok: res.ok, json, text };
  }

  private url(path: string) { return new URL(path, this.cfg.base); }

  // ---------- status ----------

  status() {
    const iso = (t?: number) => (t ? new Date(t * 1000).toISOString() : null);
    return {
      signed_in: this.hasSession(),
      connected_at: this.s.connected_at ?? null,
      access_expires_at: iso(this.expiry("access")),
      renewal_possible_until: iso(this.expiry("refresh")),
      trusted_device_until: iso(this.expiry("trust")),
      sessions_survive_restarts: !!this.file,
    };
  }

  // ---------- reconnect links: signed, 15 minutes, single use ----------

  private sign(v: string) { return createHmac("sha256", this.key).update(v).digest("base64url").slice(0, 22); }

  makeLink(publicUrl: string): string {
    const id = randomBytes(9).toString("base64url"), exp = now() + LINK_MINUTES * 60;
    return `${publicUrl.replace(/\/$/, "")}/connect?k=${id}.${exp}.${this.sign(`${id}.${exp}`)}`;
  }

  checkLink(k: unknown): string | undefined {
    if (typeof k !== "string") return undefined;
    const [id, exp, sig] = k.split(".");
    if (!id || !exp || !sig) return undefined;
    const want = Buffer.from(this.sign(`${id}.${exp}`)), got = Buffer.from(sig);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return undefined;
    if (Number(exp) < now() || this.used.has(id)) return undefined;
    return id;
  }

  // ---------- sign-in, as the LegalPlace login page does it ----------

  private loginError(r: { res: Response; status: number; json: Record<string, unknown> }, step: "login" | "confirm"): LoginError {
    // LegalPlace's reason, never the email or password: makes a refused sign-in diagnosable from the logs.
    console.log(`sign-in ${step} refused: ${r.status} ${String(r.json.message ?? "").slice(0, 120)}`);
    if (isWafCaptcha(r.res)) return new LoginError(WAF_MESSAGE);
    const msg = String(r.json.message ?? "").toLowerCase();
    if (msg.includes("recaptcha")) return new LoginError("LegalPlace asked for a captcha check. This server cannot pass one. Try again later.");
    if (r.status === 423) return new LoginError("LegalPlace has locked this account after too many attempts. Unlock it on pro.legalplace.fr first.");
    if (r.status === 429) return new LoginError("Too many attempts on LegalPlace. Wait a few minutes, then try again.");
    if (step === "login" && msg.includes("invalid_credentials")) return new LoginError("LegalPlace did not accept this email and password.");
    if (step === "confirm" && r.status === 401) return new LoginError("This sign-in request expired on LegalPlace. Start again.");
    return new LoginError(`LegalPlace refused the sign-in (${r.status}${msg ? `: ${String(r.json.message).slice(0, 80)}` : ""}). Try again in a minute; if it repeats, tell the person who shared this connector.`);
  }

  // Step 1. The password goes to LegalPlace in this one request and is then out of scope.
  async startLogin(linkId: string, email: string, password: string, trusted: boolean) {
    const r = await this.call("POST", this.url("/api/auth/v2/login"), { username: email, password, deviceId: this.s.deviceId });
    if (!r.ok) throw this.loginError(r, "login");
    // "Challenge": a code is needed. Anything else: signed in already (a trusted device).
    if (r.json.type !== "Challenge" && !r.json.authConfirmationRequestId) { this.finish(linkId, r.json); return { done: true as const }; }
    const requestId = String(r.json.authConfirmationRequestId ?? "");
    if (!requestId) throw new LoginError("LegalPlace answered in an unexpected way. Tell the person who shared this connector.");
    this.pending.set(linkId, { requestId, trusted, tries: 0, expires: Date.now() + LINK_MINUTES * 60_000 });
    // Step 2. Where the code was sent, for the page.
    const info = await this.call("GET", this.url(`/api/auth/confirmation/${encodeURIComponent(requestId)}`)).catch(() => undefined);
    const j = (info?.ok ? info.json : {}) as { channel?: string; target?: string };
    return { done: false as const, channel: j.channel ?? null, target: j.target ?? null };
  }

  // Steps 3 and 4. The code, then the session.
  async confirmCode(linkId: string, code: string) {
    const p = this.pending.get(linkId);
    if (!p || p.expires < Date.now()) throw new LoginError("This sign-in has expired. Start again.");
    if (++p.tries > MAX_CODE_TRIES) { this.pending.delete(linkId); throw new LoginError("Too many wrong codes. Start again."); }
    const c = await this.call("POST", this.url(`/api/auth/confirmation/confirm/${encodeURIComponent(p.requestId)}`), { code, deviceId: this.s.deviceId });
    if (!c.ok) {
      if (isWafCaptcha(c.res) || c.status === 423 || c.status === 429) throw this.loginError(c, "confirm");
      throw new LoginError("That code did not work. Check it and try again.");
    }
    const t = await this.call("POST", this.url("/api/auth/v2/login/confirm"), { authConfirmationRequestId: p.requestId, isTrustedBrowser: p.trusted, deviceId: this.s.deviceId });
    if (!t.ok) throw this.loginError(t, "confirm");
    this.finish(linkId, t.json);
    return { done: true as const };
  }

  private keepTokens(t: Record<string, unknown>) {
    if (typeof t.access_token === "string") this.s.access_token = t.access_token;
    if (typeof t.refresh_token === "string") this.s.refresh_token = t.refresh_token;
    if (typeof t.trust_token === "string") this.s.trust_token = t.trust_token;
    if (typeof t.deviceId === "string" && t.deviceId) this.s.deviceId = t.deviceId;
  }

  private finish(linkId: string, body: Record<string, unknown>) {
    this.pending.delete(linkId);
    this.used.add(linkId);
    this.keepTokens(body);
    this.s.connected_at = new Date().toISOString();
    this.s.fresh_at = now();
    this.save();
    if (!this.hasSession()) console.log("signed in, but LegalPlace set no cookie and sent no token: reads will likely fail");
    // Cookie names only, never values: enough to see how LegalPlace keeps the session.
    console.log(`signed in (cookies: ${this.liveCookies().map(([n]) => n).join(", ") || "none"}${this.s.access_token ? "; body token" : ""}), access until ${this.status().access_expires_at ?? "unknown"}`);
  }

  // Signed out for good: forget the session, keep the device id and any "trusted device" cookie.
  private drop(reason: string) {
    if (!this.s.connected_at) return;
    const keep = Object.fromEntries(Object.entries(this.s.cookies).filter(([n]) => /trust|device/i.test(n)));
    this.s = { deviceId: this.s.deviceId, cookies: keep, trust_token: this.s.trust_token };
    this.save();
    console.log(`signed out: ${reason}`);
  }

  // ---------- renewal: the same call as the web app ----------

  // ok: renewed. refused: LegalPlace said no, the session is gone. unreachable / waf: keep the session, try later.
  private renew(): Promise<Renewal> {
    this.renewing ??= (async (): Promise<Renewal> => {
      if (!this.hasSession()) return "refused";
      const url = this.url(RENEW_PATH);
      if (this.s.deviceId) url.searchParams.set("deviceId", this.s.deviceId);
      let r = await this.call("POST", url).catch(() => undefined);
      // Fallback when LegalPlace set no cookies: present the body refresh token instead.
      if (r && !r.ok && !isWafCaptcha(r.res) && !this.liveCookies().length && this.s.refresh_token) {
        r = await this.call("POST", url, undefined, { Authorization: `Bearer ${this.s.refresh_token}` }).catch(() => undefined);
      }
      if (!r || r.status >= 500) { console.log(`renewal failed: LegalPlace ${r ? `answered ${r.status}` : "unreachable"}, will retry`); return "unreachable"; }
      if (isWafCaptcha(r.res)) { console.log("renewal blocked by LegalPlace's captcha firewall"); return "waf"; }
      if (!r.ok) { this.drop(`renewal refused (${r.status})`); return "refused"; }
      // If the body carries no new access token, the old one is stale: stop sending it.
      if (typeof r.json.access_token !== "string") this.s.access_token = undefined;
      this.keepTokens(r.json);
      this.s.fresh_at = now();
      this.save();
      console.log(`renewed, access until ${this.status().access_expires_at ?? "unknown"}`);
      return "ok";
    })().finally(() => { this.renewing = undefined; });
    return this.renewing;
  }

  // Called by a timer: renew a few minutes before the hour is up, so a quiet server stays signed in.
  async keepAlive() {
    if (!this.hasSession()) return;
    const acc = this.expiry("access") ?? (this.s.fresh_at ?? 0) + ACCESS_SECONDS;
    if (acc - now() < 10 * 60) await this.renew();
  }

  // ---------- reads, and the one write ----------

  async get(path: string, query: Record<string, string | number | string[] | undefined> = {}): Promise<unknown> {
    const url = this.url(path);
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === "") continue;
      for (const one of Array.isArray(v) ? v : [v]) url.searchParams.append(k, String(one));
    }
    return this.request("GET", url);
  }

  // ---------- writes: one method each, nothing generic ----------

  async setNote(transactionId: string, comment: string): Promise<unknown> {
    return this.request("PUT", this.url(`/api/transaction/${safeId(transactionId)}`), { comment });
  }

  async setOperations(transactionId: string, operations: Operation[]): Promise<unknown> {
    return this.request("PUT", this.url(`/api/transaction/${safeId(transactionId)}`), { operations });
  }

  async categorizeSimilar(transactionId: string, body: SimilarBody): Promise<unknown> {
    return this.request("POST", this.url(`/api/transaction/${safeId(transactionId)}/categorize-similar`), body);
  }

  async attachFile(transactionId: string, fileId: string): Promise<unknown> {
    const id = safeId(transactionId);
    return this.request("POST", this.url(`/api/transaction/${id}/proof`), { transactionId: id, fileId: safeId(fileId), source: "Transactions Page" });
  }

  async setPurchaseInvoiceStatus(companyId: string, invoiceId: string, invoiceStatus: string): Promise<unknown> {
    return this.request("PUT", this.url(`/api/company/${safeId(companyId)}/buying-invoice/${safeId(invoiceId)}/status`), { invoiceStatus });
  }

  private async request(method: "GET" | "PUT" | "POST", url: URL, body?: unknown): Promise<unknown> {
    if (!this.hasSession()) throw new NotConnected();
    const acc = this.expiry("access");
    if (acc && acc - now() < 30) await this.renew();
    let renewed = false;
    for (let attempt = 0; attempt < 4; attempt++) {
      if (!this.hasSession()) throw new NotConnected();
      const r = await this.call(method, url, body);
      if (r.status === 401 && !renewed) {
        renewed = true;
        const how = await this.renew();
        if (how === "ok") continue;
        if (how === "waf") throw new Error(WAF_MESSAGE);
        if (how === "unreachable") throw new Error("LegalPlace could not renew the session just now. Try again in a minute.");
        throw new NotConnected();
      }
      if (r.status === 401 || r.status === 412) { this.drop(`LegalPlace answered ${r.status}`); throw new NotConnected(); }
      if (isWafCaptcha(r.res)) throw new Error(WAF_MESSAGE);
      if (r.status === 429 && attempt < 3) { await new Promise((ok) => setTimeout(ok, 1000 * (attempt + 1))); continue; }
      if (!r.ok) throw new Error(`LegalPlace ${r.status} on ${method} ${url.pathname}: ${r.text.slice(0, 200)}`);
      if (method !== "GET" && !r.text) return {};
      try { return JSON.parse(r.text); } catch { throw new Error(`LegalPlace sent non-JSON on ${method} ${url.pathname}`); }
    }
    throw new Error(`LegalPlace kept answering 429 on ${method} ${url.pathname}. Try again in a minute.`);
  }
}
