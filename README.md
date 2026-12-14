# legalplace-mcp

**Your LegalPlace accounting, in Claude.** Ask in plain words: "Which November payments still need a receipt?", "What is my VAT position?", "How did turnover and charges move this quarter?". Claude reads your LegalPlace Pro / ComptaPlace account through this connector, and your bank through Qonto's official connector, and answers with both.

Read-only by default. If you choose, it can also add notes to your transactions, for example the notes you wrote in Qonto, and nothing else. Your password is used once and never stored. One server per person, on Railway, about $5 a month.

## Start here

1. **Open the guide.** Download [`CLICKME.html`](CLICKME.html) (on GitHub: open the file › Download raw file) and open it in your browser. It walks you through setup, daily use and fixes, one screen at a time.
2. **Let Claude set it up.** Download this repo (green **Code** button › **Download ZIP**, then unzip), open Claude Code in the folder and paste:

   ```
   Follow AGENTS.md in this folder and set this up for me. Keep it simple and ask me only when you need me.
   ```

   Claude puts the server online and asks you only a few things: sign in to Railway, whether Claude may add notes to your transactions (yes or no), add two connectors in Claude, sign in to LegalPlace once.

Prefer doing it yourself? The guide has a by-hand route (six commands), and the steps are also below.

## What you need

- LegalPlace Pro with ComptaPlace (your usual login and 2FA code)
- A paid Claude plan (Pro or above)
- Qonto, as owner or admin, for the Qonto connector
- A computer with [Node.js](https://nodejs.org) 20.12 or newer
- A Railway account, created during setup (Hobby plan: $5 a month, usage included)

## How it works

LegalPlace offers no API and no personal API keys. Its website talks to a private API after you sign in with email, password and a code. This server does the same, for you only:

1. The first time, Claude gives you a link to your server's **sign-in page**. You enter your LegalPlace email, password and code there, never in the chat.
2. The server keeps the session alive by itself, renewing it every hour with the same call the LegalPlace website uses.
3. If the session is ever lost (server off for over a day, LegalPlace signs you out), Claude gives you a new link. "Trust this server" asks LegalPlace to remember it for 90 days, so you may not need the code.

When Claude connects, the server tells it how to behave: check the connection first, pass the sign-in link as is, never ask for your password, never claim to change anything it can't.

The server copies what the LegalPlace website does in your browser, as read in the site's own code: the same sign-in steps, the session kept in cookies, the same renewal call. It says who it is (`legalplace-mcp`) instead of pretending to be a browser.

## What Claude can do

| Tool | What it does |
|---|---|
| `session_status` | Connected or not, checked with a real call; gives the sign-in link if needed. |
| `missing_receipts` | Payments over a period with no receipt where the category requires one, with the total. |
| `list_transactions` / `get_transaction` | Transactions with receipt status, category and VAT. |
| `financial_summary` | Turnover, charges, result, main expenses, monthly results, cash flow. |
| `vat_balance` | The VAT balance as LegalPlace computes it. |
| `list_companies` / `list_categories` | Companies on the account; categories and which need a receipt. |
| `list_endpoints` / `read` | Other read-only LegalPlace pages (bank accounts, fixed assets, files). Tracking, sign-in, tax credentials and personal details are blocked. |
| `add_notes` | **Only if you switch it on.** Adds a note to transactions, below any note already there. See below. |

Amounts come back in euros. (LegalPlace stores cents: the server converts them, so Claude never has to guess. `read` and `get_transaction` return LegalPlace's raw data, in cents, and Claude is told so.)

## Adding notes (optional)

Qonto syncs your transactions and receipts to LegalPlace, but not the notes you write on them. With notes switched on, Claude can copy them across: "Copy my November Qonto notes to LegalPlace."

- **Off by default.** To switch it on, set `ALLOW_NOTES=1` on the server (Railway: `variable set --service legalplace-mcp ALLOW_NOTES=1`). To switch it off, delete the variable.
- **Notes only.** The server can change one thing: the note on a transaction. Never a category, amount, receipt, invoice, payment or setting.
- **Shows before it writes.** Claude matches each Qonto payment to its LegalPlace transaction by date and amount, shows you the list, and writes only after you say yes. Unsure matches are left out, and Claude tells you which. Claude's app may also ask you to approve the tool.
- **Never erases.** A note is added below any note already there, as `Qonto: <your note>`. Copying twice adds nothing.
- **Easy to check.** Ask Claude "what can you change in LegalPlace?": it answers from the server itself. The server log shows `note added to <transaction> (<length> characters)`, never the text.

Try it on one transaction first, and check it in LegalPlace.

## Set it up by hand

From the downloaded folder, in a terminal:

```
npx -y @railway/cli@latest login
npx -y @railway/cli@latest up --new --name legalplace-mcp --yes --detach
npx -y @railway/cli@latest volume add --service legalplace-mcp --mount-path /data
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
npx -y @railway/cli@latest variable set --service legalplace-mcp MCP_BEARER=<the key above> DATA_DIR=/data PORT=3000
npx -y @railway/cli@latest domain --service legalplace-mcp --port 3000
```

The first deploy fails with "Missing env" until the variables are set: that's expected. If a command says the service is not found, run `npx -y @railway/cli@latest service list` and use that name. Open `https://<your-domain>/health`: it says `ok`.

Then in Claude, **Customize › Connectors**:

- **Browse connectors › Qonto** › connect and sign in.
- **Add custom connector**: URL `https://<your-domain>/mcp`. For sign-in pick **API key** (or **No sign-in** then **Request headers**), send it as **Authorization**, paste your key. With or without `Bearer ` in front: the server accepts both. Claude can't edit it later; to change the key, remove the connector and add it again.

Finally, in a new chat: "Check my LegalPlace connection", open the link, sign in, say "done".

Railway and Claude menu labels were checked on 12 Dec 2026 and can move.

## Good to know

- **Private API.** LegalPlace can change it without notice. Tools then fail with a clear error; nothing changes on your account. After each note it adds, the server reads the transaction back to confirm LegalPlace kept it.
- **Renewal.** The session lasts 1 hour and the server renews it a few minutes before, with LegalPlace's own renewal call (`POST /api/auth/refresh`, read in the website's code). The renewal window is 24 hours, so the server must stay on. The logs show `renewed, access until …`.
- **LegalPlace's firewall.** LegalPlace sits behind an AWS firewall that can ask a browser to solve a captcha. A server can't, and this one doesn't try. If LegalPlace ever asks, the sign-in page says so plainly. Whether LegalPlace asks servers on Railway is only known by trying.
- **Your account only.** Never share your server's address together with its key.
- **Terms.** LegalPlace's terms (article 4) restrict reusing the site's data without written permission. This reads your own data, for you.

## For maintainers

- `src/server.ts`: MCP tools, the server briefing, HTTP. `src/legalplace.ts`: sign-in, encrypted session file, renewal, the one write (`setNote`). `src/connect-page.ts`: the sign-in page.
- `endpoints.json`: a map of LegalPlace's private API (paths and field names, no values), from a capture on 12 Dec 2026. Used only by `read`.
- `CAPTURE.html`: turns a Chrome recording of pro.legalplace.fr into a report with no personal data, to refresh `endpoints.json`. `npm run map -- file.har` does the same in a terminal.
- `npm run dev` runs locally with `.env` (see `.env.example`). Claude can't reach `localhost`; test with `npx @modelcontextprotocol/inspector`.
- Tests: `npm test` starts `test/mock-legalplace.ts` (a fake LegalPlace that behaves like the real one: cookie session, 4-step sign-in, renewal, amounts in cents) and the server, then runs 73 checks, including the notes tool switched on. If an antivirus breaks local `/mcp` calls (seen with Norton), run `E2E_PIPE=1 npm test`. What was and wasn't verified: `TESTING.md`.

Created with Claude by Nabil Alouani. MIT license. Unofficial: not affiliated with LegalPlace or Qonto.
