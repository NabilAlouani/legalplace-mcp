// Test-only, loaded with NODE_OPTIONS=--require when E2E_PIPE is set (see test/e2e.ts).
// Makes the server also listen on a local pipe, so MCP calls in tests skip the network stack.
// Why: some antivirus web shields (seen with Norton) rewrite local responses on paths ending in /mcp,
// even over HTTPS on 127.0.0.1, and break them. The server itself is unchanged.
const http = require("node:http");
const pipe = process.env.E2E_PIPE_PATH;
const listen = http.Server.prototype.listen;
let done = false;
http.Server.prototype.listen = function (...args) {
  const out = listen.apply(this, args);
  const handler = this.listeners("request")[0];
  if (pipe && !done && handler) { done = true; http.createServer(handler).listen(pipe); }
  return out;
};
