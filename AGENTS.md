# AGENTS.md: deploy legalplace-mcp for the user

You are an AI agent (Claude Code or similar) running on the user's computer, in a copy of this repository. Your job: put this server online, on Railway or on a machine of the user's, then guide the user to connect it in Claude. Follow the steps in order. Do not improvise other approaches.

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
- Never open a port on the user's router or expose the server without HTTPS. At home, the only way in is the tunnel in route H.
- Do not change the code. If something seems broken in the code, stop and tell the user to contact the person who shared the repo.

## Step 0. Where it runs

**ASK** "Where should the server run? (A) On Railway, an online service: about $5 a month, nothing to keep switched on. (B) On a computer of yours that stays on day and night, such as a Mac mini or a home server: free, but it must never sleep. If unsure, pick A."

- A, or unsure: follow steps 1 to 6, then step 7 onwards.
- B: **ASK** "Is the computer we are on now the one that will run the server?" If yes, follow **route H** (below the steps), then step 7 onwards. If not, stop and tell the user: "Please copy this folder to that computer, open Claude Code there, and paste the same request. I'll take it from there."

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

## Route H: on the user's own machine

The same server, in Docker, on a machine that stays on. Claude reaches it over HTTPS through Tailscale Funnel, a free tunnel: no router settings, no domain to buy, and an address that never changes. Wherever steps 7 to 9 say `railway logs --service <service> -n 20` (or `-n 50`), use `docker logs --tail 20 legalplace-mcp` (or `--tail 50`) instead.

### H1. Check Docker

Run `docker version`. It must show a **Server** section.

- Missing: **ASK** "This computer needs Docker to run the server. Please install Docker Desktop from docker.com (on Linux: Docker Engine), open it once, and turn on its setting to start when you sign in. Tell me when it's done." Then run `docker version` again.
- Installed but no Server section: **ASK** "Please open Docker Desktop and wait until it says it's running, then tell me." On Linux, run `sudo systemctl start docker` instead.

### H2. Install Tailscale and switch on Funnel

**ASK** "The server needs a secure public address so Claude can reach it. We use Tailscale for this: free, and nothing to change on your router. Please install Tailscale from tailscale.com on this computer, sign in (the free Personal plan is enough), and tell me when it shows as connected."

Run `tailscale status`. On a Mac, if `tailscale` is not found, use `/Applications/Tailscale.app/Contents/MacOS/Tailscale` wherever this file says `tailscale`. On Linux, put `sudo` before the `tailscale funnel` commands.

Then run:

```
tailscale funnel --bg 3000
```

The first time, it prints a link to switch on HTTPS and Funnel for the user's tailnet, and it may wait until that is approved instead of finishing. So run it in the background or with a timeout of about 30 seconds, and read the link from its output. **ASK** "Please open this link, approve, and tell me when it's done: <link>". Then run the command again: this time it finishes at once.

Run `tailscale funnel status`. Keep the `https://….ts.net` host it shows, without `https://`, as `<domain>`. `--bg` keeps Funnel on after restarts.

### H3. Build the image

From the repository folder:

```
docker build -t legalplace-mcp .
```

### H4. Settings file

Generate a secret (Docker brings its own Node.js, so none is needed on the machine):

```
docker run --rm node:22-slim node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Keep the output as `<bearer>`. Then ask step 5's **ASK** (what Claude may change), and write a plain-text file named `legalplace-mcp.env` in the user's home folder, **outside the repository**, with no comments after the values:

```
MCP_BEARER=<bearer>
DATA_DIR=/data
PORT=3000
PUBLIC_URL=https://<domain>
```

Add one line per switch from step 5's table, for example `ALLOW_INVOICE_STATUS=1`. On macOS and Linux, run `chmod 600` on the file.

### H5. Start the server

```
docker run -d --name legalplace-mcp --restart unless-stopped -p 127.0.0.1:3000:3000 -v legalplace-data:/data --env-file <path to legalplace-mcp.env> legalplace-mcp
```

Use the file's full path (on Windows PowerShell, `~` does not work: use `$HOME\legalplace-mcp.env`).

- `127.0.0.1:3000` keeps the server off the home network: only the tunnel reaches it.
- `legalplace-data` is the storage for the session. It survives restarts and updates.
- `--restart unless-stopped` starts the server again whenever Docker starts.

### H6. Check it

1. `curl -s http://127.0.0.1:3000/health` must print `ok`.
2. `curl -s https://<domain>/health` must print `ok` too. The first time, this can take a few minutes; retry.
3. `docker logs legalplace-mcp` must show one line with `listening on :3000, LegalPlace not connected` and `writes:` as in step 6, and no line starting with `warning:`.

### H7. Keep it on

**ASK** "Last thing for this computer: it must stay on and awake, or LegalPlace will ask you to sign in again after a day. Please set it to never sleep (on a Mac: System Settings › Energy, turn on the option that prevents automatic sleeping), and make sure Docker and Tailscale both start when you sign in. One more thing to know: after a restart (a power cut, an update), Docker and Tailscale wait until someone signs in on this computer, so sign in on it once after any restart. Tell me when it's done."

Then continue at step 7, with `<domain>` from H2.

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
| Route H: `port is already allocated` | Something else uses port 3000. Run `tailscale funnel reset`, then use another port in H2 (`tailscale funnel --bg 3001`) and in H5 (`-p 127.0.0.1:3001:3000`). |
| Route H: local `/health` is `ok`, the `https://` one is not | Run `tailscale funnel status`. Nothing listed: run H2's `tailscale funnel --bg 3000` again. Still failing: wait five minutes (the address can take that long the first time). |
| Route H: `warning: PUBLIC_URL=…` in the logs | `PUBLIC_URL` must be `https://<domain>`, exactly as `tailscale funnel status` shows it. Fix the file, then redo H5 after `docker rm -f legalplace-mcp`. |
| Route H: the user must sign in again every day | The machine sleeps or switches off. Redo H7. |
| Route H: down after a restart | Nobody has signed in on the machine yet: Docker and Tailscale start only after a sign-in. Ask the user to sign in on it. |
| Route H: a switch on or off later | Edit `legalplace-mcp.env`, then `docker rm -f legalplace-mcp` and run H5's command again. The session stays. |

## Updating later

When the person who shared the repo publishes a new version: get the new files (git pull, or download again), then run `railway up --service <service> --detach` from the folder. The session and variables stay.

Route H: get the new files, then from the folder run `docker build -t legalplace-mcp .`, then `docker rm -f legalplace-mcp`, then H5's command again. The session stays in `legalplace-data`.

From version 0.6, notes and category changes are on by default. If the user wants to stay read-only, run `railway variable set --service <service> READ_ONLY=1` before updating (route H: add `READ_ONLY=1` to `legalplace-mcp.env`).
