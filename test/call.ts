// Call one MCP tool and print the result. Usage: npx tsx test/call.ts <url> <bearer> <tool> '<json args>'
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
const [url, bearer, tool, args] = process.argv.slice(2);
const client = new Client({ name: "test", version: "0" });
await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${bearer}` } } }));
if (tool === "info") { console.log(client.getInstructions()); }
else if (tool === "list") { console.log((await client.listTools()).tools.map((t) => t.name).join(", ")); }
else {
  const r = await client.callTool({ name: tool, arguments: args ? JSON.parse(args) : {} });
  console.log(JSON.stringify({ isError: !!r.isError, text: (r.content as { text: string }[])[0]?.text }));
}
await client.close();
