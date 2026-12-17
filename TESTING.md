# Testing

What was checked, how, and what is still unproven. Rerun everything with `npm test`.

## v0.6.1 (17 December 2026): run it on your own machine

The server can run on any computer that stays on (a Mac mini, a Linux box, a NAS), in Docker, reached by Claude through Tailscale Funnel. New: `AGENTS.md` route H, a README section, a guide screen.

Code changes, small:
- `PUBLIC_URL` drops a trailing slash. A slash would have made sign-in links like `https://host//connect`.
- A `PUBLIC_URL` that is not `https://host` (no path) gets a warning in the log. Claude only connects over HTTPS.
- `DATA_DIR` and `LP_COMPANY_ID` are trimmed: a settings file saved on Windows ends lines with an invisible `\r`, which would have put the session outside the volume. Not covered by a test.

A second reviewer read the home route as a non-developer and their agent would. It found that the Mac's `tailscale` command is not on the path by default (the human docs now give the full path), and gaps around: running the agent on a different computer than the server, restarts needing a sign-in on the machine, plain-text settings files, Windows paths, and Linux `sudo`. All are now in the docs.

### `npm test`: 111 checks, all passed

New **F. Hosted at home, 4 checks:**
- the sign-in link uses `PUBLIC_URL`, with the trailing slash dropped;
- a correct `PUBLIC_URL` gives no warning;
- that link opens the sign-in form on the server, and a forged link shows "expired";
- an `http://` address gets a warning.

Not run here: the Docker commands themselves (no Docker on the test machine) and Tailscale Funnel. Scenario F runs the same server with the same variables, without Docker. The Tailscale commands (`tailscale funnel --bg 3000`, `tailscale funnel status`) were checked against Tailscale's documentation on 17 Dec 2026. Docker Desktop's and macOS's menu labels were not checked and can differ.

## v0.6.0 (17 December 2026): five writes, each with a switch

Every write was read in the code of pro.legalplace.fr on 16 and 17 December 2026 (868 script files, 172 write calls). The server sends what the website sends, and refuses what the website refuses.

| Write | Default | What the website sends | Refused, as on the website |
|---|---|---|---|
| Notes (`add_notes`) | On | `PUT /api/transaction/{id}` `{comment}` | over 2,000 characters |
| Category (`set_category`) | On | `PUT /api/transaction/{id}` `{operations}`: id, amount, category, the category's default VAT, geography `FRA` when that VAT is 0, supplier link kept | card pre-authorisation, expense report, mileage allowance, receipt declared lost, closed accounting period, split into several lines, fixed asset, the locked categories D138 and D142, a category for the other direction (money in/out), fixed-asset categories, accountant-only categories |
| Similar (`categorize_similar`) | Off | `POST /api/transaction/{id}/categorize-similar` `{isAllSelected: true, exceptTransactionIds, categoryId, beforeCreatedAt, categorizableItemId, vat, geography}` | the list changed since it was shown (count check); the closed, split, other-direction and other cases above are excluded one by one |
| Attach a purchase invoice (`attach_purchase_invoice`) | Off | `POST /api/transaction/{id}/proof` `{transactionId, fileId, source: "Transactions Page"}` | invoice without a file, money in, pre-authorisation, closed period |
| Purchase invoice status (`set_purchase_invoice_status`) | Off | `PUT /api/company/{c}/buying-invoice/{id}/status` `{invoiceStatus}` | any status but ToPay, Paid, Rejected |

Other facts read in the code:
- A transaction is locked when its date is on or before the company's `lastFinishedAccountingClosureEndDate` or `lastOngoingCollaboratorAccountingClosureEndDate` (from `GET /api/company/{id}`).
- A new transaction may have no line yet. The website then creates one line for the full amount, without an id. The server does the same.
- Purchase invoices have no category: their editable fields are name, amounts, supplier, due date and status. Amounts are in cents.

Left out on purpose:
- **Declaring a receipt lost:** it has tax effects, and the website sends an "associate" for personal expenses that couldn't be pinned down.
- **Sales invoices:** customers see them, and numbering is a legal matter.
- **Receipt file upload:** files can't pass cleanly between connectors, and Qonto already syncs receipts.
- **Deletions, payments, cards, tax filings, settings.**

Switches: `ALLOW_NOTES`, `ALLOW_CATEGORIES` (on unless `0`), `ALLOW_CATEGORIZE_SIMILAR`, `ALLOW_ATTACH_INVOICES`, `ALLOW_INVOICE_STATUS` (off unless `1`), `READ_ONLY=1` (all off). A value that is neither yes nor no counts as off for an `ALLOW_` switch and as read-only for `READ_ONLY`, and the log warns.

### Independent review: 10 findings, fixed, then checked again

A second reviewer read the change without my notes. It found no wrong data written with the test data, but ten places where a check let a write through when LegalPlace's real data might differ from the test data. Each was fixed, and the same reviewer then checked the fixes.

| Finding | Fix | Test |
|---|---|---|
| `READ_ONLY=y` (a typo) left writes on | A typo in `READ_ONLY` means read-only | Yes |
| Dates compared as timestamps: a transaction on the last closed day with a time, or a Paris-midnight closing date, slipped through; an unreadable date passed | Compared as calendar days in France; an unreadable date is refused | Yes: a time on the last closed day, Paris midnight in UTC (winter and summer), unreadable dates |
| A company record without closing dates meant "nothing is closed" | No write without the closing dates | Yes |
| "Categorize similar" trusted `hasNextPage` alone | Also checks the count LegalPlace reports; a full page without paging info means "more" | Yes: a list shorter than its count is refused |
| After "categorize similar", only the planned transactions were checked | The left-out ones are read back too, and reported if LegalPlace changed them anyway | Yes: LegalPlace ignoring the left-out list is reported |
| Up to 500 reads at once after a bulk change; one failure hid the result | 5 at a time; a failed read is listed under `could_not_check` | No: the failing read is not simulated |
| The VAT area (geography) was reset without showing it | Shown before and after. The reset itself stays: the website's code does the same when a category is picked (`geography: defaultVatInput === 0 ? "FRA" : undefined`) | Yes, for the shown value |
| One purchase invoice could be attached to two payments | Refused; do it in LegalPlace if meant | Yes |
| Category and status changes were marked "not destructive" | Marked destructive (they replace a value), so Claude's apps can ask for approval | Yes |
| A transaction without `balanceType` was treated differently by each tool | The sign of the amount decides, the same way everywhere; if unclear, refused | Yes |

Also: the locked categories D138 and D142 can't be picked as a target either (tested), and the fake LegalPlace now refuses a "categorize similar" body missing a required field.

Left as they are, with the reason:
- **Several companies:** the closing date comes from the company Claude names (`company_id`), not from the transaction itself, because a transaction's company field was not found in the website's code. With one company, as most accounts have, this can't go wrong.
- **A page capped below 100 with no paging info at all:** the plan would read one page. LegalPlace's lists seen so far always carry paging info.
- **Linking check for purchase invoices** relies on `linkedResources`, the field the website shows. If a real invoice lacks it, the check passes and LegalPlace decides.

Also: the locked categories D138 and D142 can't be picked as a target either, and the fake LegalPlace now refuses a "categorize similar" body missing a required field.

### `npm test`: 107 checks, all passed

- **A, 53 checks**, now run with `READ_ONLY=1`: 11 read tools and no write tool. The briefing says nothing can change, and every tool is marked read-only. `list_purchase_invoices` comes back in euros. `list_categories` shows direction and whether a category is usable. No write of any kind reached LegalPlace.
- **A2 (5), B (3), C (1):** unchanged.
- **D, 25 checks, defaults:**
  - 13 tools, and the only writes are `add_notes` and `set_category`. `session_status` lists 2 writes on and 3 off, with their switches.
  - **Notes:** the 8 checks from v0.5.
  - **Category:** before and after are shown, and the category's default VAT is applied. The line id, amount and supplier link are kept. The same change twice writes nothing. A transaction with no line gets one, without an id. A 0 % category sets geography `FRA`.
  - **Category refusals:** 12 cases, each refused with the right reason and nothing written, including the last closed day with a time, a locked target category and money in without `balanceType`. A company record without closing dates means no write.
  - **Logs:** each write is logged.
- **E, 20 checks:**
  - **Switches:** `ALLOW_NOTES=0` removes notes. `ALLOW_CATEGORIES=maybe` counts as off, with a warning. `READ_ONLY=y` counts as read-only. No variable means notes and categories on. Closing dates are compared as days in France. The optional writes appear when switched on.
  - **Similar:** the plan lists 2 to change, plus 1 left out because it is in a closed period, with the count first. A count mismatch is refused, and so is an incomplete list. The user's exclusion is respected and every transaction is read back; if LegalPlace changes a left-out one anyway, the tool says so. Only the website's fields are sent.
  - **Attach:** the invoice is attached and the receipt status becomes Uploaded. The same attach twice writes nothing. It is refused without a file, on money in, in a closed period, and when the invoice is already on another payment.
  - **Invoice status:** ToPay becomes Paid. The same change twice writes nothing. Other statuses are refused.
  - **Every write in the run** sent only the website's fields.

**Do the tests catch real mistakes?** Six deliberate breaks, each run against scenarios D and E. Each must make checks fail:

| Break | Checks that failed |
|---|---|
| No closed-period check | 9 |
| An extra field sent with a category | 8 |
| Categories off by default | 15 |
| No count check before "categorize similar" | 3 |
| Attaching a purchase invoice to money in | 1 |
| A note replacing the old one instead of going below | 2 |

`E2E_ONLY=D,E npm test` runs only some scenarios.

Not proven until a real LegalPlace Pro account:
- LegalPlace accepts these calls from the server as it does from its website.
- The real shapes of the similar-transactions list, the purchase-invoice list and the company record match what the website's code reads.

Try each write on one transaction first.

## v0.5.0 (14 December 2026): optional notes

One write, off unless `ALLOW_NOTES` is set: `add_notes` adds text to a transaction's note. It does what the note field on pro.legalplace.fr does, as read in the site's code on 14 Dec 2026 (`PUT /api/transaction/{id}` with the body `{comment}` and nothing else; the field takes up to 2,000 characters).

How it stays safe:
- The server's LegalPlace client has one write method, `setNote`, and it sends only `{comment}`.
- It reads the note first and adds the new text below. The same text already there is skipped, so a second run writes nothing.
- After writing, it reads the transaction back and reports "failed" if LegalPlace didn't keep the note.
- Claude is told to show the list and wait for a yes. The tool is marked as a change, not destructive, so Claude's apps can ask for approval. Every other tool is marked read-only.
- The log records which transaction got a note and its length, never the text.

### `npm test`: 73 checks, all passed

16 new checks on top of v0.4's 57. Scenario A (notes off) gains 3: no `add_notes` tool, the briefing says nothing can change, every tool marked read-only, and no write of any kind reached LegalPlace. A now has 51 checks.

New **D. Notes on, 13 checks**:
- the tool appears and is marked as a change;
- signed out, it gives the sign-in link and writes nothing;
- `session_status` says "notes only";
- an empty note becomes `Qonto: <note>`, and an existing note is kept with the new one below it;
- the same call twice writes nothing the second time;
- an unknown transaction fails on its own while the others go through;
- a note over 2,000 characters is refused before any write;
- a bad id is refused;
- LegalPlace only ever received `{comment}`: the fake LegalPlace refuses any other field;
- the log never holds the note text.

Not proven until a real account: that LegalPlace accepts the note call from the server as it does from the website. Try it on one transaction first.

## v0.4.0 (12 December 2026): matched to LegalPlace's own web app

v0.3 was built from a browser capture whose security headers had been stripped. v0.4 was checked against the code of pro.legalplace.fr itself (its public JavaScript, read on 12 Dec 2026). That reading changed six things:

| What v0.3 assumed | What LegalPlace's code does | v0.4 |
|---|---|---|
| Session sent as `Authorization: Bearer` | The web app never sends that header. The session lives in cookies; the tokens in the JSON body are ignored. | Keeps LegalPlace's cookies like a browser. Still sends the body token while valid, as a fallback. |
| Renewal call unknown: 12 guesses | `POST /api/auth/refresh?deviceId=…`, no body, after a 401 `Token Expired` | That exact call. No guessing. |
| The server invents a `deviceId` | The first sign-in sends none; LegalPlace returns one, sent back after | Same as the web app |
| Amounts in euros | Amounts in cents (the app divides by 100 to display), VAT rates in hundredths of a percent | Named tools convert to euros; `read` is raw and Claude is told so |
| Missing receipt = no file and a category that needs one | LegalPlace computes `proofStatus`: `Missing` and `RequiresForceUpload` mean "to provide" | `missing_receipts` uses LegalPlace's own status |
| Nothing about bot protection | An AWS firewall can answer 405 + `x-amzn-waf-action: captcha` | Detected and explained in plain words. Never solved. |

Also in v0.4: every call sends `lpp-user-origin: WEB` like the web app (found in the live test below), the MCP key works with or without `Bearer ` (Claude's connector dialogs differ), `read` refuses encoded or dotted paths, the server identifies itself honestly (`User-Agent: legalplace-mcp/0.4`), a 401/412 from LegalPlace signs out cleanly and keeps the "trusted device" cookie, the Docker image moved from Node 20 (end of life April 2026) to Node 22.

### `npm test`: 57 checks, all passed

Run on Windows 11, Node 22.14, against `test/mock-legalplace.ts`, rebuilt to behave like LegalPlace's code above. Every check is in `test/e2e.ts`.

- **A. Cookie sessions (as pro.legalplace.fr), 48 checks.** Key accepted three ways, wrong or missing key refused. Server briefing and 10 tools. Signed out: every tool gives a sign-in link. Sign-in page: wrong password, code step with the masked phone, wrong code, right code, link single-use, forged link refused. First login sends no deviceId. Every tool once connected, with amounts in euros and VAT in percent. `missing_receipts` for November returns exactly the two "to provide" transactions and the right total. `read` refuses 7 unsafe paths, and none reached LegalPlace. Access expires, the next call renews with `POST /api/auth/refresh` and the cookie. Restart: still signed in. Session file holds no email, password, cookie or token in clear; the log holds no email or password. LegalPlace forgets the session: clean sign-out and a new link.
- **A2. Trusted device, 5 checks.** With "Trust this server" ticked, the next sign-in sends the trust cookie and LegalPlace's deviceId, and no code is asked.
- **B. LegalPlace without cookies, 3 checks.** If LegalPlace only honoured the JSON tokens, sign-in, reads and renewal still work.
- **C. Firewall captcha, 1 check.** The sign-in page says so plainly.

Plus: `npm run check` (TypeScript, strict) clean; `npm audit` 0 vulnerabilities; `CLICKME.html` and `CAPTURE.html` scripts parse; every Railway command in `AGENTS.md` and the guide checked against `railway --help` (CLI 5.81.1).

Windows note: Norton's web shield rewrites local HTTP and HTTPS responses on any path ending in `/mcp`, which breaks local MCP tests. `E2E_PIPE=1 npm test` routes them through a local pipe. Railway is not affected: Claude connects from the internet.

## Live test against the real pro.legalplace.fr (12 December 2026)

The server ran on a Windows PC against the real LegalPlace, and the sign-in went through its own `/connect` page. The account used was a new www.legalplace.fr account with no LegalPlace Pro access, so the test went as far as LegalPlace checking the password.

- **Bug found and fixed.** LegalPlace answered `401 Missing user origin request header` before even checking the password. Its web app sends `lpp-user-origin: WEB` on every call; the server now does too, and the fake LegalPlace enforces it so the tests catch it. Before the fix the sign-in page wrongly said "did not accept this email and password": it now shows LegalPlace's real reason, and the log records it (`sign-in login refused: <status> <reason>`, never the email or password).
- **After the fix**, LegalPlace answered `400 invalid_credentials`: the request was accepted and the password checked. The same email and password were also refused on LegalPlace's own Pro sign-in page: a www.legalplace.fr account is not a LegalPlace Pro account.
- **Firewall.** LegalPlace answered through CloudFront with no captcha, from a home connection. Not yet tried from a Railway server.

## Not proven until a real sign-in with a LegalPlace Pro account

- [ ] Sign-in from Railway is not stopped by LegalPlace's firewall (the biggest unknown).
- [ ] The code step (2FA) and the final step work as read in the web app's code.
- [ ] LegalPlace sets its session cookies on the server's sign-in exactly as for a browser. If it relied only on the JSON tokens, fallback B covers it.
- [ ] After an hour, the Railway logs show `renewed, access until …`.
- [ ] The next sign-in with "Trust this server" ticked asks for no code.
- [ ] `missing_receipts` for last month matches LegalPlace's own "Justificatif manquant" filter.
- [ ] `financial_summary` matches the dashboard figures in euros.
- [ ] `add_notes` on one transaction shows the note in LegalPlace, and an existing note is kept.
- [ ] `set_category` on one transaction shows the new category and VAT rate in LegalPlace.
- [ ] If switched on: `categorize_similar`, `attach_purchase_invoice`, `set_purchase_invoice_status`, each on one item.

## Earlier versions

- **v0.3.0** (12 Dec 2026): server briefing and the user guide (`CLICKME.html`, 13 screens, checked at 1440x900 and 390x844).
- **v0.2.0**: reconnect page and named tools, 27 checks against an earlier mock.
- **v0.1.0**: capture mapper and `CAPTURE.html`. The real capture of pro.legalplace.fr (12 Dec 2026): 148 entries, 38 endpoints, 5 sign-in calls, tokens of 1 hour, 24 hours and 90 days. A synthetic recording with a planted password, email, IBAN, code and tokens: none reached the report.
