// The reconnect page, served by the server at /connect. Swiss drafting style, one file, no dependencies.
// States: form (email + password) -> code (2FA) -> done. A bad or used link shows "expired".

export function connectPage(state: "form" | "expired"): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>Reconnect LegalPlace</title>
<style>
:root{--paper:#fff;--ink:#111;--ink-2:#6f6f6f;--ink-3:#a8a8a8;--hair:#e7e7e7;--red:#E11900;--red-tint:#fceae6;--green:#1A9E4B;--green-tint:#e9f6ee;--yellow:#FFC400;--track:#eee;
--font:"Helvetica Neue",Helvetica,Arial,sans-serif;--mono:ui-monospace,"SF Mono",Menlo,Consolas,"Roboto Mono",monospace;--pad:clamp(16px,2.4vw,42px)}
*{box-sizing:border-box;margin:0;padding:0;min-width:0}
html,body{height:100%}
body{font-family:var(--font);color:var(--ink);background:var(--paper);display:flex;flex-direction:column;height:100dvh;overflow:hidden;-webkit-font-smoothing:antialiased;font-size:16px;line-height:1.5}
body::before{content:"";position:fixed;inset:0;pointer-events:none;z-index:0;background:linear-gradient(var(--hair) 1px,transparent 1px) 0 0/100% clamp(36px,4.4vh,52px);opacity:.32}
body>*{position:relative;z-index:1}
header{display:flex;justify-content:space-between;align-items:flex-end;gap:16px;padding:clamp(12px,2vh,26px) var(--pad) clamp(8px,1.4vh,16px);border-bottom:2px solid var(--ink)}
.kicker,.mono{font-family:var(--mono);text-transform:uppercase;letter-spacing:.22em;font-size:11px;color:var(--ink-2)}
.kicker{letter-spacing:.3em}
h1{font-weight:800;font-size:clamp(32px,5vw,64px);letter-spacing:-.025em;line-height:.95;margin:6px 0}
.dot{color:var(--red)}
.sub{color:var(--ink-2);max-width:70ch;font-size:clamp(14px,1.25vw,17px);line-height:1.35}
.pill{display:flex;align-items:center;gap:8px;border:2px solid var(--ink);padding:6px 10px;font-family:var(--mono);font-size:11px;letter-spacing:.18em;text-transform:uppercase;white-space:nowrap;flex:none}
.led{width:8px;height:8px;background:var(--ink-3);display:inline-block;transition:background .3s}
main{flex:1;overflow-y:auto;padding:clamp(16px,3vh,36px) var(--pad)}
.grid{display:grid;grid-template-columns:minmax(0,1.1fr) minmax(0,.9fr);gap:clamp(18px,3vw,48px);max-width:1180px;align-items:start}
.card{border:2px solid var(--ink);padding:clamp(16px,2vw,26px);display:grid;gap:14px}
.card h2{font-size:clamp(22px,2.2vw,30px);font-weight:800;letter-spacing:-.015em;line-height:1.05}
.field{display:grid;gap:5px}
.field label{font-family:var(--mono);font-size:10.5px;letter-spacing:.16em;text-transform:uppercase}
.field input{font-family:var(--mono);font-size:16px;border:2px solid var(--ink);padding:11px 12px;width:100%;background:var(--paper);color:var(--ink);border-radius:0}
.field input:focus{outline:none;border-color:var(--red)}
#code{font-size:clamp(24px,3vw,32px);letter-spacing:.4em;text-align:center}
.chk{display:flex;gap:10px;align-items:flex-start;cursor:pointer;font-size:15px;background:none;border:0;font-family:var(--font);text-align:left;color:var(--ink);padding:2px 0}
.chk .bx{width:18px;height:18px;border:2px solid var(--ink);flex:none;margin-top:2px;display:grid;place-items:center;font-size:12px;color:#fff;font-weight:700}
.chk[aria-pressed=true] .bx{background:var(--ink)}
.chk[aria-pressed=true] .bx::after{content:"✓"}
.chk small{display:block;color:var(--ink-2);font-size:13px}
.btn{font-family:var(--mono);text-transform:uppercase;letter-spacing:.16em;font-size:12px;border:2px solid var(--ink);background:var(--paper);color:var(--ink);padding:12px 16px;min-height:46px;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:6px;transition:transform .12s}
.btn:hover{transform:translateY(-1px)}.btn:active{transform:translateY(1px)}
.btn.primary{background:var(--red);border-color:var(--red);color:#fff}
.btn.primary::after{content:" ▸"}
.btn[disabled]{opacity:.45;cursor:default;transform:none}
.btn.link{border:0;padding:6px 0;min-height:0;color:var(--ink-2);text-decoration:underline;text-underline-offset:3px}
:focus-visible{outline:2px solid var(--red);outline-offset:2px}
.err{border-left:6px solid var(--red);background:var(--red-tint);padding:8px 12px;font-size:15px;display:none}
.err.on{display:block}
.steps{display:grid;gap:0}
.st{display:grid;grid-template-columns:36px 1fr;gap:12px;padding:10px 0;position:relative;align-items:start}
.st::before{content:"";position:absolute;left:17px;top:0;bottom:0;width:2px;background:var(--ink)}
.st:first-child::before{top:50%}.st:last-child::before{bottom:50%}
.st .sq{width:36px;height:36px;border:2px solid var(--ink);background:var(--paper);display:grid;place-items:center;font-family:var(--mono);font-size:12px;font-weight:700;position:relative;z-index:1;transition:background .3s,color .3s,border-color .3s}
.st b{font-size:16px;display:block}
.st span.d{font-size:14px;color:var(--ink-2)}
.st.cur .sq{border-color:var(--red);color:var(--red)}
.st.ok .sq{background:var(--ink);color:#fff}
.box{border:2px dashed var(--ink);padding:12px 14px;display:grid;gap:6px;margin-top:14px}
.box h4{font-family:var(--mono);font-size:10.5px;letter-spacing:.2em;text-transform:uppercase}
.box li{font-size:14.5px;list-style:none;padding-left:16px;position:relative}
.box li::before{content:"";position:absolute;left:0;top:.6em;width:7px;height:7px;background:var(--green)}
.big{font-size:clamp(48px,8vw,104px);font-weight:800;letter-spacing:-.03em;line-height:.9}
.card.done{border-color:var(--green)}
.card.done .big{color:var(--green)}
.card.expired{border-color:var(--red)}
.say{font-family:var(--mono);font-size:14px;border:2px solid var(--ink);padding:10px 12px;background:#fafafa}
[hidden]{display:none!important}
footer{border-top:2px solid var(--ink);padding:10px var(--pad);display:flex;justify-content:space-between;gap:10px;font-family:var(--mono);font-size:10px;letter-spacing:.14em;color:var(--ink-3);text-transform:uppercase}
.mark{text-transform:none;letter-spacing:.06em}
.mark::before{content:"";display:inline-block;width:6px;height:6px;background:var(--red);margin-right:6px;vertical-align:middle}
.crs{color:var(--red);margin-left:10px}
@media (max-width:760px){.grid{grid-template-columns:minmax(0,1fr)}.aside{order:2}.pill{padding:4px 7px;font-size:10px}footer .m{display:none}}
@media (prefers-reduced-motion:reduce){*{transition:none!important;animation:none!important}}
</style>
</head>
<body>
<header>
  <div>
    <div class="kicker">LegalPlace MCP · Reconnect</div>
    <h1>Reconnect<span class="dot">.</span></h1>
    <div class="sub">Sign in to LegalPlace once. Your server keeps the connection alive from there. Your password is used for this sign-in only and never stored.</div>
  </div>
  <div class="pill"><span class="led" id="led"></span><span id="pill">Sign in</span></div>
</header>
<main>
  <div class="grid">
    <div>
      <form class="card" id="fLogin" autocomplete="on" ${state === "expired" ? "hidden" : ""}>
        <span class="mono">Step 1 of 2</span>
        <h2>Your LegalPlace account</h2>
        <div class="field"><label for="email">Email</label><input id="email" type="email" autocomplete="username" required></div>
        <div class="field"><label for="pw">Password</label><input id="pw" type="password" autocomplete="current-password" required></div>
        <button type="button" class="chk" id="trust" aria-pressed="true"><span class="bx"></span><span><b>Trust this server</b><small>Same as "trust this browser" on LegalPlace: fewer codes for the next 90 days.</small></span></button>
        <div class="err" id="e1" role="alert"></div>
        <button class="btn primary" id="b1" type="submit">Sign in</button>
      </form>
      <form class="card" id="fCode" hidden>
        <span class="mono">Step 2 of 2</span>
        <h2>The code LegalPlace sent you</h2>
        <p id="where" style="font-size:16px"></p>
        <div class="field"><label for="code">6-digit code</label><input id="code" inputmode="numeric" autocomplete="one-time-code" maxlength="8" required></div>
        <div class="err" id="e2" role="alert"></div>
        <button class="btn primary" id="b2" type="submit">Confirm</button>
        <button class="btn link" type="button" id="again">Start again</button>
      </form>
      <div class="card done" id="fDone" hidden>
        <span class="mono">Connected</span>
        <p class="big">Done<span class="dot">.</span></p>
        <p style="font-size:17px">LegalPlace is connected. You can close this page.</p>
        <p class="mono">Back in Claude, just say</p>
        <p class="say">done</p>
      </div>
      <div class="card expired" id="fExp" ${state === "expired" ? "" : "hidden"}>
        <span class="mono" style="color:var(--red)">Link expired</span>
        <h2>This link no longer works</h2>
        <p style="font-size:16px">Reconnect links work once, for 15 minutes. Ask Claude for a new one:</p>
        <p class="say">reconnect LegalPlace</p>
      </div>
    </div>
    <div class="aside">
      <div class="steps">
        <div class="st cur" id="s1"><span class="sq">1</span><span><b>Email and password</b><span class="d">Sent to LegalPlace, as on their website.</span></span></div>
        <div class="st" id="s2"><span class="sq">2</span><span><b>Code</b><span class="d">By SMS or email, from LegalPlace.</span></span></div>
        <div class="st" id="s3"><span class="sq">3</span><span><b>Back to Claude</b><span class="d">It can read your LegalPlace again.</span></span></div>
      </div>
      <div class="box"><h4>What happens to your password</h4><ul>
        <li>It goes to LegalPlace in one request, then this server forgets it.</li>
        <li>The server keeps only LegalPlace's session tokens, encrypted.</li>
        <li>Claude never sees your password, your code or the tokens.</li>
      </ul></div>
    </div>
  </div>
</main>
<footer><span class="m">Your password is used once, then forgotten.</span><span><span class="mark">by Nabil Alouani</span><span class="crs">LegalPlace MCP</span></span></footer>
<script>{
const RM = matchMedia("(prefers-reduced-motion:reduce)").matches;
const $ = s => document.querySelector(s);
const k = new URLSearchParams(location.search).get("k") || "";
const an = (el, kf, d = 420) => el.animate(kf, { duration: RM ? 1 : d, easing: "cubic-bezier(.45,0,.18,1)", fill: "both" });
history.replaceState(null, "", location.pathname);
const set = (pill, led) => { $("#pill").textContent = pill; $("#led").style.background = led; };
const stepTo = n => [1, 2, 3].forEach(i => { const s = $("#s" + i); s.classList.toggle("ok", i < n); s.classList.toggle("cur", i === n); });
const show = id => { ["#fLogin", "#fCode", "#fDone", "#fExp"].forEach(x => $(x).hidden = x !== id); an($(id), [{ opacity: 0, transform: "translateY(12px)" }, { opacity: 1, transform: "none" }]); };
const err = (id, msg) => { const e = $(id); e.textContent = msg || ""; e.classList.toggle("on", !!msg); if (msg) an(e, [{ transform: "translateX(-6px)" }, { transform: "translateX(6px)" }, { transform: "none" }], 260); };
async function call(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ k, ...body }) });
  const j = await r.json().catch(() => ({ error: "The server did not answer properly." }));
  if (r.status === 410) { expired(); throw new Error(""); }
  if (!r.ok) throw new Error(j.error || "Something went wrong.");
  return j;
}
function expired() { set("Expired", "var(--red)"); show("#fExp"); }
function done() { set("Connected", "var(--green)"); stepTo(4); show("#fDone"); }
if (${JSON.stringify(state)} === "expired") expired(); else set("Sign in", "var(--ink-3)");
$("#trust").onclick = e => { const b = e.currentTarget; b.setAttribute("aria-pressed", b.getAttribute("aria-pressed") !== "true"); };
$("#fLogin").onsubmit = async e => {
  e.preventDefault(); err("#e1"); const b = $("#b1"); b.disabled = true; b.textContent = "Signing in…"; set("Signing in", "var(--yellow)");
  try {
    const r = await call("/connect/login", { email: $("#email").value.trim(), password: $("#pw").value, trusted: $("#trust").getAttribute("aria-pressed") === "true" });
    $("#pw").value = "";
    if (r.done) return done();
    const c = String(r.channel || ""), how = !c ? "SMS or email" : /^sms$/i.test(c) ? "SMS" : c.toLowerCase();
    $("#where").textContent = r.target ? "Sent by " + how + " to " + r.target + "." : "Sent by " + how + ". Check your phone and your inbox.";
    set("Code", "var(--yellow)"); stepTo(2); show("#fCode"); $("#code").focus();
  } catch (x) { if (x.message) { err("#e1", x.message); set("Sign in", "var(--red)"); } }
  finally { b.disabled = false; b.textContent = "Sign in"; }
};
$("#fCode").onsubmit = async e => {
  e.preventDefault(); err("#e2"); const b = $("#b2"); b.disabled = true; b.textContent = "Checking…";
  try { await call("/connect/code", { code: $("#code").value.replace(/\\s/g, "") }); done(); }
  catch (x) { if (x.message) { err("#e2", x.message); $("#code").select(); } }
  finally { b.disabled = false; b.textContent = "Confirm"; }
};
$("#again").onclick = () => { err("#e1"); err("#e2"); $("#code").value = ""; set("Sign in", "var(--ink-3)"); stepTo(1); show("#fLogin"); };
}</script>
</body>
</html>`;
}
