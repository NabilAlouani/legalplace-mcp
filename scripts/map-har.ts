// map-har: turn a browser capture (.har) of the LegalPlace Pro web app into an endpoint map.
// Usage: npm run map -- captures/legalplace.har [--host legalplace]
// Writes docs/endpoints.md (for humans) and endpoints.json (read by the server).
// Only names and types leave the capture: no header values, no cookie values, no body values.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

interface Header { name: string; value: string }
interface Entry {
  _resourceType?: string;
  request: { method: string; url: string; headers: Header[]; postData?: { mimeType?: string; text?: string } };
  response: { status: number; content?: { mimeType?: string; text?: string; encoding?: string } };
}

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
const hostIdx = args.indexOf("--host");
const hostFilter = (hostIdx >= 0 ? args[hostIdx + 1] : "legalplace").toLowerCase();
if (!file) {
  console.error("Usage: npm run map -- <capture.har> [--host legalplace]");
  process.exit(1);
}

const har = JSON.parse(readFileSync(file, "utf8")) as { log: { entries: Entry[] } };

// ---------- path templates ----------

const ID_PATTERNS: [RegExp, string][] = [
  [/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "{id}"],
  [/^\d{4}-\d{2}-\d{2}$/, "{date}"],
  [/^\d+$/, "{id}"],
  [/^[0-9a-f]{12,}$/i, "{id}"],
  [/^[^@/]+@[^@/]+\.[a-z]{2,}$/i, "{email}"],
  // Long mixed tokens (ObjectIds, nanoids, hashes) carry digits; plain words do not.
  [/^(?=.*\d)[A-Za-z0-9_-]{16,}$/, "{id}"],
];

const templateOf = (path: string) =>
  path.split("/").map((seg) => {
    const s = decodeURIComponent(seg);
    return ID_PATTERNS.find(([re]) => re.test(s))?.[1] ?? seg;
  }).join("/");

// ---------- shapes: keys and types, never values ----------

function shapeOf(v: unknown, depth = 0): unknown {
  if (v === null) return "null";
  if (Array.isArray(v)) return v.length ? [shapeOf(v[0], depth)] : [];
  if (typeof v === "object") {
    if (depth >= 3) return "object";
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>).slice(0, 40)) out[k] = shapeOf(val, depth + 1);
    return out;
  }
  return typeof v;
}

function parseJson(text?: string, encoding?: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(encoding === "base64" ? Buffer.from(text, "base64").toString("utf8") : text);
  } catch {
    return undefined;
  }
}

// ---------- auth clues ----------

function jwtLifetime(value: string): number | undefined {
  const token = value.replace(/^Bearer\s+/i, "");
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  const payload = parseJson(Buffer.from(parts[1], "base64url").toString("utf8")) as { exp?: number; iat?: number } | undefined;
  return payload?.exp && payload?.iat ? payload.exp - payload.iat : undefined;
}

const AUTH_PATH = /(login|signin|sign-in|auth|token|refresh|session|otp|2fa|mfa|verify)/i;
const STATIC = new Set(["script", "stylesheet", "image", "font", "media", "document", "manifest", "other"]);

// ---------- grouping ----------

interface Group {
  method: string;
  origin: string;
  template: string;
  count: number;
  statuses: number[];
  query: string[];
  request_keys: string[];
  response_shape?: unknown;
  auth_related: boolean;
}

const groups = new Map<string, Group>();
const authSchemes = new Set<string>();
const cookieNames = new Set<string>();
const extraHeaders = new Set<string>();
let jwtSeconds: number | undefined;
let skipped = 0;

for (const e of har.log.entries) {
  const url = new URL(e.request.url);
  const mime = e.response.content?.mimeType ?? "";
  const isApi = e._resourceType === "xhr" || e._resourceType === "fetch" || mime.includes("json");
  if (!url.hostname.toLowerCase().includes(hostFilter) || !isApi || (e._resourceType && STATIC.has(e._resourceType) && !mime.includes("json"))) {
    skipped++;
    continue;
  }

  for (const h of e.request.headers) {
    const name = h.name.toLowerCase();
    if (name === "authorization") {
      authSchemes.add(h.value.split(" ")[0] || "(raw)");
      jwtSeconds ??= jwtLifetime(h.value);
    } else if (name === "cookie") {
      for (const c of h.value.split(";")) { const n = c.split("=")[0]?.trim(); if (n) cookieNames.add(n); }
    } else if (name.startsWith("x-") && name !== "x-requested-with") {
      extraHeaders.add(name);
    }
  }

  const method = e.request.method.toUpperCase();
  const template = templateOf(url.pathname);
  const key = `${method} ${url.origin}${template}`;
  const g = groups.get(key) ?? {
    method, origin: url.origin, template, count: 0, statuses: [], query: [], request_keys: [],
    auth_related: AUTH_PATH.test(url.pathname),
  };
  g.count++;
  if (!g.statuses.includes(e.response.status)) g.statuses.push(e.response.status);
  for (const q of url.searchParams.keys()) if (!g.query.includes(q)) g.query.push(q);
  const body = parseJson(e.request.postData?.text);
  if (body && typeof body === "object" && !Array.isArray(body)) {
    for (const k of Object.keys(body)) if (!g.request_keys.includes(k)) g.request_keys.push(k);
  }
  if (!g.response_shape && e.response.status < 300) {
    const parsed = parseJson(e.response.content?.text, e.response.content?.encoding);
    if (parsed !== undefined) g.response_shape = shapeOf(parsed);
  }
  groups.set(key, g);
}

const endpoints = [...groups.values()].sort((a, b) => (a.origin + a.template + a.method).localeCompare(b.origin + b.template + b.method));
const origins = [...new Set(endpoints.map((e) => e.origin))];

// ---------- outputs ----------

const map = {
  generated_at: new Date().toISOString(),
  source: file.split("/").pop(),
  api_bases: origins,
  auth: {
    authorization_schemes: [...authSchemes],
    cookie_names: [...cookieNames],
    extra_headers: [...extraHeaders],
    jwt_lifetime_seconds: jwtSeconds ?? null,
  },
  endpoints,
};
writeFileSync("endpoints.json", JSON.stringify(map, null, 2) + "\n");

const line = (g: Group) =>
  `| ${g.method} | \`${g.template}\` | ${g.count} | ${g.statuses.join(", ")} | ${g.query.join(", ") || "-"} | ${g.request_keys.join(", ") || "-"} |`;
const table = (rows: Group[]) =>
  ["| Method | Path | Calls | Status | Query params | Body keys |", "|---|---|---|---|---|---|", ...rows.map(line)].join("\n");

const md = [
  "# LegalPlace endpoints seen in the capture",
  "",
  `Generated by \`npm run map\` from \`${map.source}\` on ${map.generated_at.slice(0, 10)}. Names and types only: no values were copied from the capture.`,
  "",
  "## Where and how",
  "",
  `- API origins: ${origins.map((o) => `\`${o}\``).join(", ") || "none found"}`,
  `- Authorization header schemes: ${map.auth.authorization_schemes.join(", ") || "none in the capture (a sanitized export removes them: read them in DevTools > Headers)"}`,
  `- Cookie names: ${map.auth.cookie_names.join(", ") || "none"}`,
  `- Extra x- headers: ${map.auth.extra_headers.join(", ") || "none"}`,
  `- Session token lifetime: ${jwtSeconds ? `${Math.round(jwtSeconds / 60)} minutes (JWT iat to exp)` : "not a JWT, or unknown"}`,
  "",
  "## Sign-in and session calls",
  "",
  table(endpoints.filter((g) => g.auth_related)),
  "",
  "## Data calls",
  "",
  table(endpoints.filter((g) => !g.auth_related)),
  "",
  "## Response shapes (2xx, first sample)",
  "",
  ...endpoints.filter((g) => g.response_shape !== undefined).flatMap((g) => [
    `### ${g.method} ${g.template}`,
    "",
    "```json",
    JSON.stringify(g.response_shape, null, 2),
    "```",
    "",
  ]),
].join("\n");
mkdirSync("docs", { recursive: true });
writeFileSync("docs/endpoints.md", md);

console.log(`${har.log.entries.length} entries, ${skipped} skipped, ${endpoints.length} endpoints on ${origins.length} origin(s).`);
const authSeen = [...authSchemes, ...[...cookieNames].map((c) => `cookie ${c}`)];
console.log(authSeen.length
  ? `Auth: ${authSeen.join(", ")}` + (jwtSeconds ? `, token lives ${Math.round(jwtSeconds / 60)} min` : "")
  : "Auth: not in this capture (Chrome sanitized it). Copy it from DevTools > Network > a request > Headers.");
console.log("Wrote endpoints.json and docs/endpoints.md. Review them before committing.");
