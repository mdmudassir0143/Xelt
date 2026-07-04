// Read-only payment receipt shown in the system browser after a cloud-mode
// connect/renew (which signs in-app, so there's no pay.html signing flow). Renders
// the settled payment + session details from query params, in the pay.html style.

const params = new URLSearchParams(window.location.search);
const get = (k: string) => params.get(k) ?? '';

const route = get('route') === 'renew' ? 'renew' : 'connect';
const amount = get('amount'); // e.g. "12.5 X402"
const duration = get('duration');
const expires = get('expires');
const tunnelIp = get('tunnelIp');
const payee = get('payee');
const txHash = get('txHash');

const root = document.getElementById('receipt-root')!;

function injectStyles() {
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href =
    'https://fonts.googleapis.com/css2?family=Bebas+Neue&family=Space+Grotesk:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;700&display=swap';
  document.head.appendChild(link);

  const style = document.createElement('style');
  style.textContent = `
    :root{--paper:#fafaf8;--ink:#0a0a0a;--indigo:#5b5bff;--pink:#ff4fcb;--sun:#ffe600;--green:#1bbf73;--mute:#8a8a85}
    *{margin:0;padding:0;box-sizing:border-box}
    body{min-height:100vh;display:flex;align-items:center;justify-content:center;
      background:var(--paper);color:var(--ink);font-family:"Space Grotesk",system-ui,sans-serif;padding:24px;
      background-image:radial-gradient(var(--ink) 0.5px,transparent 0.5px);background-size:6px 6px}
    .card{width:100%;max-width:440px;background:var(--paper);border:2px solid var(--ink);border-radius:18px;
      box-shadow:8px 8px 0 var(--ink);padding:28px}
    .brand{display:flex;align-items:center;gap:12px;margin-bottom:4px}
    .logo-badge{position:relative;width:36px;height:36px;border-radius:50%;background:var(--ink);display:grid;place-items:center;flex-shrink:0}
    .logo-badge .sun{width:11px;height:11px;border-radius:50%;background:var(--sun)}
    .logo-badge .pink{position:absolute;top:-2px;right:-2px;width:11px;height:11px;border-radius:50%;background:var(--pink)}
    .brand-text{display:flex;flex-direction:column}
    .wm{font-family:"Bebas Neue",Impact,sans-serif;font-size:34px;line-height:0.9;letter-spacing:.05em}
    .eyebrow{font-family:"JetBrains Mono",monospace;font-size:10px;letter-spacing:.18em;text-transform:uppercase;color:var(--mute)}
    .step{display:flex;align-items:center;gap:10px;margin-top:20px;font-size:15px;font-weight:500}
    .dot{width:12px;height:12px;border-radius:50%;border:2px solid var(--ink);flex-shrink:0;background:var(--green)}
    .badge{display:inline-block;margin-top:16px;padding:6px 12px;border:2px solid var(--ink);border-radius:999px;
      font-family:"JetBrains Mono",monospace;font-weight:700;font-size:13px;background:var(--sun)}
    table{margin-top:18px;border-collapse:collapse;width:100%;font-family:"JetBrains Mono",monospace;font-size:12px}
    td{padding:7px 0;border-bottom:1px solid #e5e5e0;vertical-align:top}
    td.k{color:var(--mute);text-transform:uppercase;font-size:10px;letter-spacing:.08em;width:34%;white-space:nowrap}
    td.v{word-break:break-all;text-align:right}
    a{color:var(--indigo);text-decoration:none;font-weight:700}
    a:hover{text-decoration:underline}
    .hint{margin-top:18px;font-size:12px;color:var(--mute);line-height:1.5}
  `;
  document.head.appendChild(style);
}

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
}

function fmtExpires(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

function render() {
  injectStyles();

  const rows: Array<[string, string]> = [];
  if (duration) rows.push(['Session', `${duration} min`]);
  if (expires) rows.push(['Expires', fmtExpires(expires)]);
  if (tunnelIp) rows.push(['Tunnel IP', tunnelIp]);
  if (payee) rows.push(['To', payee]);

  const body = rows
    .map(([k, v]) => `<tr><td class="k">${esc(k)}</td><td class="v">${esc(v)}</td></tr>`)
    .join('');

  const txRow = txHash
    ? `<tr><td class="k">Deploy</td><td class="v"><a href="https://testnet.cspr.live/transaction/${esc(
        txHash
      )}" target="_blank" rel="noopener">${esc(txHash.slice(0, 10))}…${esc(
        txHash.slice(-8)
      )} ↗</a></td></tr>`
    : '';

  const amountBadge = amount ? `<div class="badge">${esc(amount)}</div>` : '';
  const title = route === 'renew' ? 'Session renewed' : 'Payment confirmed';

  root.innerHTML = `<div class="card">
    <div class="brand">
      <span class="logo-badge"><span class="sun"></span><span class="pink"></span></span>
      <span class="brand-text"><span class="wm">Xelt</span><span class="eyebrow">Casper payment · X402</span></span>
    </div>
    <div class="step"><span class="dot"></span><span>${esc(title)}</span></div>
    ${amountBadge}
    <table>${body}${txRow}</table>
    <p class="hint">Settled on Casper via the CSPR.cloud x402 facilitator. Your VPN tunnel is ${
      route === 'renew' ? 'extended' : 'running'
    } — you can return to the Xelt app.</p>
  </div>`;
}

render();
