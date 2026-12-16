# AGENTS.md: deploy legalplace-mcp for the user

You are an AI agent (Claude Code or similar) running on the user's computer, in a copy of this repository. Your job: put this server online on Railway, then guide the user to connect it in Claude. Follow the steps in order. Do not improvise other approaches.

## How to talk to the user

- The user is not a developer. Use plain words, short sentences, their language.
- One step at a time. Before each step, say in one sentence what you are about to do and why.
- Ask only at the moments marked **ASK**, with the sentence given (translated if needed). Ask one thing at a time, then wait.
- Do not explain code, Docker, tokens or MCP unless asked.
- If a step fails: say what failed in one sentence, try the fix listed for that step once, and if it still fails, stop and show the user the last 20 lines of output.

## Rules you never break

- Never ask for, type, store or print the user's LegalPlace email, password or 2FA code. They type those only on the server's sign-in page.
- Never commit or push anything, and never create files with secrets in the repository.
- Show `MCP_BEARER` to the user exactly once, at step 7, and tell them to keep it private.
- Do not change the code. If something seems broken in the code, stop and tell the user to contact the person who shared the repo.

## Step 1. Check the tools

Run `node -v`.

- 20.12 or higher: continue.
- Missing or lower: **ASK** "Your computer needs Node.js to run the setup. Please install the LTS version from nodejs.org, then tell me when it's done." Wait, then run `node -v` again.

Then run `npx -y @railway/cli@latest --version`. It should print `railway` and a version. Use `npx -y @railway/cli@latest` wherever this file says `railway`.

## Step 2. Sign in to Railway

Railway is the service that will run the server online. It costs about $5 a month (Hobby plan, usage included).

**ASK** "A browser window will open so you can sign in to Railway, or create a free account. If Railway asks you to pick a plan, Hobby is enough. Tell me when the page says you're signed in."

Then run `railway login`. On a machine without a browser, run `railway login --browserless` and show the user the code and link it prints.

Check: `railway whoami` prints an email. If not, run `railway login` again.

## Step 3. Deploy

Run, from the repository folder:

```
railway up --new --name legalplace-mcp --yes --detach
```

This creates a Railway project and a service, uploads this folder and starts a build. Then find the service name:

```
railway service list --json
```

Use that name as `<service>` below (usually `legalplace-mcp`).

The first start fails with "Missing env: MCP_BEARER". That is expected: step 5 fixes it.

## Step 4. Add storage

The server keeps the LegalPlace session in one encrypted file, so the user does not have to sign in again after each restart.

```
railway volume add --service <service> --mount-path /data
```

## Step 5. Set the variables

Generate a secret:

```
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Keep the output as `<bearer>`.

**ASK** "One choice before we go on: what Claude may change in your LegalPlace. By default it can (1) add notes to your transactions, for example to copy your Qonto notes, and (2) change a transaction's category. It always shows you the change and waits for your yes. Three more changes can be switched on: (3) give similar transactions the same category in one go, (4) attach a purchase invoice to a payment as its receipt, (5) set a purchase invoice's status (to pay, paid, rejected). Or nothing at all: read-only. Which do you want? If unsure, keep the defaults: you can change this later."

Then:

```
railway variable set --service <service> MCP_BEARER=<bearer> DATA_DIR=/data PORT=3000
```

Then add to the end of that command, from the user's answer:

| The user wants | Add |
|---|---|
| The defaults (notes and categories), or is unsure | nothing |
| Read-only, no changes at all | `READ_ONLY=1` |
| No notes | `ALLOW_NOTES=0` |
| No category changes | `ALLOW_CATEGORIES=0` |
| (3) similar transactions in one go | `ALLOW_CATEGORIZE_SIMILAR=1` |
| (4) attach purchase invoices | `ALLOW_ATTACH_INVOICES=1` |
| (5) purchase invoice status | `ALLOW_INVOICE_STATUS=1` |

Combine as needed, for example `ALLOW_CATEGORIZE_SIMILAR=1 ALLOW_INVOICE_STATUS=1`. Use only these names and the values 1 or 0.

Railway redeploys by itself.

## Step 6. Give it an address and check it

```
railway domain --service <service> --port 3000
```

Keep the printed domain as `<domain>` (it ends in `.up.railway.app`). Wait about a minute, then:

```
curl -s https://<domain>/health
```

It must print `ok`. If not, wait one more minute and retry. Still not `ok`: run `railway logs --service <service> -n 50` and follow "If something fails" below.

The logs should contain `listening on :3000, LegalPlace not connected` and end with `writes:` followed by what the user chose at step 5 (`writes: notes, categories` by default, `writes: none (read-only)` with READ_ONLY=1). If a line starts with `warning:`, a switch was mistyped: fix it with `railway variable set`. "Not connected" is normal: the user signs in at step 8.

## Step 7. Connect it in Claude

You cannot do this step for the user. Show them this, with the real values filled in:

> Two connectors to add in Claude (claude.ai or the Claude app): Customize › Connectors.
>
> 1. **Qonto**: Browse connectors › Qonto › Connect, then sign in on Qonto's page.
> 2. **LegalPlace**: Add custom connector.
>    - Name: `LegalPlace`
>    - URL: `https://<domain>/mcp`
>    - Sign-in: pick **API key** (or **No sign-in**, then **Request headers**). Send it as **Authorization** and paste this key: `<bearer>`. With or without the word Bearer in front, both work.
>    - Claude can't edit this later. To change it, remove the connector and add it again.
>
> Keep that key private: with the URL, it gives access to your accounting.

**ASK** "Tell me when both connectors are added."

## Step 8. First LegalPlace sign-in

**ASK** "Last step. In Claude, start a new chat and type: *Check my LegalPlace connection*. Claude will give you a link: open it, sign in with your LegalPlace email, password and code, then tell Claude *done*. Tell me here when Claude can see your LegalPlace."

When they confirm, run `railway logs --service <service> -n 20`. You should see a line starting with `signed in (`.

If the user says the sign-in page mentions a **captcha**: LegalPlace's firewall is blocking sign-ins from the server. Stop and tell them to try again in an hour, and to tell the person who shared the repo if it keeps happening. Do not try anything else.

## Step 9. Wrap up

Tell the user, in plain words:

- Setup is done. Try in Claude: "Which transactions from last month still need a receipt?"
- To try a change: "Copy my Qonto notes from last week to LegalPlace", or "Put my last SNCF payment in the Travel category". Claude shows the change first and writes only after they say yes. Suggest trying one transaction first and checking it in LegalPlace.
- If Claude ever says LegalPlace needs a sign-in, they open the link it gives and sign in again. Usually rare.
- About an hour later, the server renews the session on its own. Optional check: `railway logs --service <service> -n 50` shows `renewed, access until …`. If it shows `renewal refused` or `signed out`, tell the person who shared the repo.

## If something fails

| What you see | What to do |
|---|---|
| `Missing env: MCP_BEARER` after step 5 | Run `railway variable list --service <service>`. Set any missing variable again. |
| `/health` never says `ok` | `railway logs --service <service> --build -n 50`: if the build failed, run step 3's `railway up` again once. |
| `could not write session file` in logs | The volume is missing or mounted elsewhere: redo step 4 with `/data`. |
| Claude says the connector cannot connect | Check the URL ends with `/mcp`, starts with `https://`, and `/health` says `ok`. |
| Claude says `unauthorized` | The key in Claude doesn't match. Claude can't edit it: remove the connector and add it again, pasting `<bearer>` exactly. Run `railway variable list --service <service> --kv` to see it again. |
| The sign-in page mentions a captcha | LegalPlace's firewall is blocking the server. Wait an hour and retry once. Still blocked: stop and tell the user to contact the person who shared the repo. |
| The sign-in page says the link expired | Normal after 15 minutes or after one use. Ask Claude for a new link. |
| The user wants a change switched on or off later | `railway variable set --service <service> <SWITCH>=1` (on) or `=0` (off), with a switch name from step 5. Railway redeploys; the user starts a new chat in Claude. |
| Claude says a change was refused | Normal for split transactions, fixed assets, pre-authorisations, expense reports, mileage allowances, lost receipts and closed periods: the user makes those in LegalPlace. |

## Updating later

When the person who shared the repo publishes a new version: get the new files (git pull, or download again), then run `railway up --service <service> --detach` from the folder. The session and variables stay.

From version 0.6, notes and category changes are on by default. If the user wants to stay read-only, run `railway variable set --service <service> READ_ONLY=1` before updating.
