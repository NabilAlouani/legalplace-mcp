# legalplace-mcp

**Your LegalPlace accounting, in Claude.** Ask in plain words: "Which November payments still need a receipt?", "What is my VAT position?", "How did turnover and charges move this quarter?". Claude reads your LegalPlace Pro / ComptaPlace account through this connector, and your bank through Qonto's official connector, and answers with both.

It mostly reads. It can also make a few changes, each with its own switch: adding notes and changing a transaction's category are on by default, three more can be switched on, and everything can be switched off. Your password is used once and never stored. One server per person: on Railway (about $5 a month), or free on a computer of yours that stays on, such as a Mac mini.

## Start here

1. **Open the guide.** Download [`CLICKME.html`](CLICKME.html) (on GitHub: open the file › Download raw file) and open it in your browser. It walks you through setup, daily use and fixes, one screen at a time.
2. **Let Claude set it up.** Download this repo (green **Code** button › **Download ZIP**, then unzip), open Claude Code in the folder and paste:

   ```
   Follow AGENTS.md in this folder and set this up for me. Keep it simple and ask me only when you need me.
   ```

   Claude puts the server online and asks you only a few things: where it runs (Railway or your own machine), which changes Claude may make (it suggests the defaults), add two connectors in Claude, sign in to LegalPlace once.

Prefer doing it yourself? The guide has a by-hand route (six commands), and the steps are also below.

## What you need

- LegalPlace Pro with ComptaPlace (your usual login and 2FA code)
- A paid Claude plan (Pro or above)
- Qonto, as owner or admin, for the Qonto connector
- A computer with [Node.js](https://nodejs.org) 20.12 or newer, for the Railway route
- Somewhere to run it, one of:
  - a Railway account, created during setup (Hobby plan: $5 a month, usage included), or
  - a computer of yours that stays on day and night (Mac mini, Linux box, NAS) with Docker, plus a free Tailscale account for the HTTPS address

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
| `list_companies` / `list_categories` | Companies on the account; categories, which need a receipt, and whether they are for money in or out. |
| `list_purchase_invoices` | Supplier invoices stored in LegalPlace, with amounts, status and linked payments. |
| `list_endpoints` / `read` | Other read-only LegalPlace pages (bank accounts, fixed assets, files). Tracking, sign-in, tax credentials and personal details are blocked. |

Plus the writes below, if switched on.

Amounts come back in euros. (LegalPlace stores cents: the server converts them, so Claude never has to guess. `read` and `get_transaction` return LegalPlace's raw data, in cents, and Claude is told so.)

## What Claude can change

Each change has its own switch, an environment variable on your server. Two are on unless you switch them off; three are off unless you switch them on.

| Change | Tool | Default | Switch |
|---|---|---|---|
| Add notes to transactions, for example the notes you wrote in Qonto | `add_notes` | **On** | `ALLOW_NOTES` |
| Change a transaction's category (the VAT rate follows, as on LegalPlace's website) | `set_category` | **On** | `ALLOW_CATEGORIES` |
| Give similar transactions the same category in one go | `similar_transactions`, `categorize_similar` | Off | `ALLOW_CATEGORIZE_SIMILAR` |
| Attach a purchase invoice already in LegalPlace to a payment, as its receipt | `attach_purchase_invoice` | Off | `ALLOW_ATTACH_INVOICES` |
| Set a purchase invoice's status: to pay, paid, rejected | `set_purchase_invoice_status` | Off | `ALLOW_INVOICE_STATUS` |

- **Switch one on or off:** set it to `1` or `0`. On Railway: `npx -y @railway/cli@latest variable set --service legalplace-mcp ALLOW_INVOICE_STATUS=1`. Then start a new chat in Claude.
- **Everything off:** `READ_ONLY=1`. The connector then only reads.
- **A typo never switches a change on.** A value other than `1`/`0` (or yes/no, true/false, on/off) counts as off for an `ALLOW_` switch, and as read-only for `READ_ONLY`. The server log says so.

**What it never does:** move money, touch cards, create or change sales invoices, delete anything, declare a receipt lost, file a tax return, or change a setting. None of these exist in the server, whatever the switches.

**How every change works:**
- **Same as the website.** Each change sends exactly what LegalPlace's own website sends, as read in its code (December 2026). Nothing is guessed.
- **Same limits as the website.** A category change is refused for split transactions, fixed assets, card pre-authorisations, expense reports, mileage allowances, receipts declared lost, and transactions in a closed accounting period. Claude tells you to do those in LegalPlace. If LegalPlace doesn't say up to which date the accounts are closed, nothing is changed.
- **Shows before it writes.** Claude is told to list each change (before and after) and wait for your yes. Changes that replace something (a category, a status) are marked as such, so Claude's app can also ask you to approve them.
- **Checked after.** The server reads the result back and reports "failed" if LegalPlace didn't keep it.
- **Never erases.** A note goes below any note already there, as `Qonto: <your note>`. Doing the same change twice changes nothing the second time.
- **Easy to check.** Ask Claude "what can you change in LegalPlace?": it answers from the server itself. The server log has one line per change (`write category: tx_123 cat_5 -> cat_8`), never the text of a note.

Purchase invoices have no category in LegalPlace: the category belongs to the payment. To "change the category of an invoice", change the category of the payment it is attached to.

Try each change on one transaction first, and check it in LegalPlace.

**Updating from 0.5:** notes and categories are now on by default. To keep a read-only connector, set `READ_ONLY=1` before updating.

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

## Run it on your own machine

Any computer that stays on can host the server instead of Railway: a Mac mini used as a home server, a Linux box, a NAS with Docker. It is the same Docker image. Claude reaches it through [Tailscale Funnel](https://tailscale.com/docs/features/tailscale-funnel), a free tunnel: no router settings, no domain to buy, and an address that never changes. The guided setup (`AGENTS.md`, route H) does all of this for you.

From the downloaded folder, with Docker and Tailscale installed and signed in:

```
tailscale funnel --bg 3000
tailscale funnel status
docker build -t legalplace-mcp .
docker run --rm node:22-slim node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

On a Mac, write `/Applications/Tailscale.app/Contents/MacOS/Tailscale` instead of `tailscale`; on Linux, put `sudo` in front. The first command switches Funnel on (the first time, it gives a link to approve). The second shows your address, `https://<name>.<tailnet>.ts.net`. The last prints your key.

Put the settings in a plain-text file **outside** the folder, named exactly `legalplace-mcp.env`, in your home folder. (Mac TextEdit: Format › Make Plain Text before saving.)

```
MCP_BEARER=<the key>
DATA_DIR=/data
PORT=3000
PUBLIC_URL=https://<name>.<tailnet>.ts.net
```

Add the switches you want (see "What Claude can change"), one per line, then start it (on Windows PowerShell, write `$HOME\legalplace-mcp.env` instead of `~/legalplace-mcp.env`):

```
docker run -d --name legalplace-mcp --restart unless-stopped -p 127.0.0.1:3000:3000 -v legalplace-data:/data --env-file ~/legalplace-mcp.env legalplace-mcp
```

Check that `https://<name>.<tailnet>.ts.net/health` says `ok`, then add the connectors in Claude as above, with that address.

- **`PUBLIC_URL` is required at home.** The sign-in links use it. Railway works the address out by itself; a tunnel doesn't always.
- **Keep it awake.** The machine must not sleep, and Docker and Tailscale must start when you sign in. After a restart (power cut, update), sign in on the machine once: they wait for that. Off for over a day means signing in to LegalPlace again.
- **Never open a port on your router.** `127.0.0.1` keeps the server off your network; the tunnel is the only way in, and it is HTTPS.
- **Update:** get the new files, `docker build -t legalplace-mcp .`, `docker rm -f legalplace-mcp`, then the same `docker run`. The session stays in `legalplace-data`. To change a switch, edit the file and do the last two steps.
- **Already have a domain on Cloudflare?** A named Cloudflare Tunnel works too. Avoid quick tunnels (`trycloudflare.com`): their address changes at every restart, and Claude's connector would stop working.
- From home, LegalPlace sees your own internet connection, as when you use its website.

## Good to know

- **Private API.** LegalPlace can change it without notice. Tools then fail with a clear error, and a change that LegalPlace did not keep is reported as failed.
- **Renewal.** The session lasts 1 hour and the server renews it a few minutes before, with LegalPlace's own renewal call (`POST /api/auth/refresh`, read in the website's code). The renewal window is 24 hours, so the server must stay on. The logs show `renewed, access until …`.
- **LegalPlace's firewall.** LegalPlace sits behind an AWS firewall that can ask a browser to solve a captcha. A server can't, and this one doesn't try. If LegalPlace ever asks, the sign-in page says so plainly. Whether LegalPlace asks servers on Railway is only known by trying.
- **Your account only.** Never share your server's address together with its key.
- **Where it runs.** Railway and the Docker commands above use the same `Dockerfile`. Its base image (`node:22-slim`) exists for Intel and Apple Silicon, so it builds on either.
- **Terms.** LegalPlace's terms (article 4) restrict reusing the site's data without written permission. This reads your own data, for you.

## For maintainers

- `src/server.ts`: MCP tools, the server briefing, HTTP. `src/writes.ts`: the switches and every write tool, with their checks. `src/legalplace.ts`: sign-in, encrypted session file, renewal, and one narrow method per write. `src/connect-page.ts`: the sign-in page.
- `endpoints.json`: a map of LegalPlace's private API (paths and field names, no values), from a capture on 12 Dec 2026. Used only by `read`.
- `CAPTURE.html`: turns a Chrome recording of pro.legalplace.fr into a report with no personal data, to refresh `endpoints.json`. `npm run map -- file.har` does the same in a terminal.
- `npm run dev` runs locally with `.env` (see `.env.example`). Claude can't reach `localhost`; test with `npx @modelcontextprotocol/inspector`.
- Tests: `npm test` starts `test/mock-legalplace.ts` (a fake LegalPlace that behaves like the real one: cookie session, 4-step sign-in, renewal, amounts in cents) and the server, then runs 111 checks, including every write, its refusals, its switch, and a home setup behind a tunnel. If an antivirus breaks local `/mcp` calls (seen with Norton), run `E2E_PIPE=1 npm test`. What was and wasn't verified: `TESTING.md`.

Created with Claude by Nabil Alouani. MIT license. Unofficial: not affiliated with LegalPlace or Qonto.
