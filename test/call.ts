// Call one MCP tool and print the result. Usage: npx tsx test/call.ts <url> <key> <tool> '<json args>'
// <tool> can also be "info" (server briefing) or "list" (tool names).
// E2E_PIPE_PATH=<pipe>: talk to a server started with test/pipe-preload.cjs, for PCs whose antivirus breaks local /mcp.
import { request } from "node:http";
import { Readable } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const [url, key, tool, args] = process.argv.slice(2);
const pipe = process.env.E2E_PIPE_PATH;
const pipeFetch = (input: string | URL | Request, init: RequestInit = {}) => new Promise<Response>((resolve, reject) => {
  const u = new URL(input instanceof Request ? input.url : String(input));
  const headers: Record<string, string> = {};
  new Headers(init.headers).forEach((v, k) => { headers[k] = v; });
  const req = request({ socketPath: pipe, path: u.pathname + u.search, method: init.method ?? "GET", headers }, (res) => {
    const h = new Headers();
    for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) h.set(k, Array.isArray(v) ? v.join(", ") : v);
    resolve(new Response(res.statusCode === 204 ? null : (Readable.toWeb(res) as ReadableStream), { status: res.statusCode, headers: h }));
  });
  req.on("error", reject);
  init.signal?.addEventListener("abort", () => req.destroy());
  if (init.body) req.write(init.body as string);
  req.end();
});

const client = new Client({ name: "call", version: "0" });
await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${key}` } }, ...(pipe ? { fetch: pipeFetch } : {}) }));
if (tool === "info") console.log(client.getInstructions());
else if (tool === "list") console.log((await client.listTools()).tools.map((t) => t.name).join(", "));
else {
  const r = await client.callTool({ name: tool, arguments: args ? JSON.parse(args) : {} });
  console.log(JSON.stringify({ isError: !!r.isError, text: (r.content as { text: string }[])[0]?.text }));
}
await client.close();
