# Testing

What was checked, how, and what is still unproven. Rerun everything with `npm test`.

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

## Earlier versions

- **v0.3.0** (12 Dec 2026): server briefing and the user guide (`CLICKME.html`, 13 screens, checked at 1440x900 and 390x844).
- **v0.2.0**: reconnect page and named tools, 27 checks against an earlier mock.
- **v0.1.0**: capture mapper and `CAPTURE.html`. The real capture of pro.legalplace.fr (12 Dec 2026): 148 entries, 38 endpoints, 5 sign-in calls, tokens of 1 hour, 24 hours and 90 days. A synthetic recording with a planted password, email, IBAN, code and tokens: none reached the report.
