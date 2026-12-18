// Funded end-to-end test on Casper testnet — REAL x402 payments.
//
//   node scripts/e2e-paid.mjs address      # print the extension wallet address (fund it)
//   node scripts/e2e-paid.mjs pay          # connect 1 min → browse via proxy → renew +1 → disconnect
//   node scripts/e2e-paid.mjs expire       # connect 1 min → wait it out → proxy auto-cleared, server closed
//
// Uses a persistent profile (XELT_E2E_PROFILE) so the wallet survives between phases.
import { chromium } from 'playwright';
import { mkdirSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const out = join(root, 'test-artifacts');
mkdirSync(out, { recursive: true });
const profile = process.env.XELT_E2E_PROFILE || join(root, 'test-artifacts', 'e2e-profile');
const phase = process.argv[2] || 'address';

const context = await chromium.launchPersistentContext(profile, {
  channel: 'chromium',
  headless: !process.env.HEADED,
  args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`],
});

const send = (sw, msg) =>
  sw.evaluate((m) => new Promise((r) => chrome.runtime.sendMessage(m, r)), msg);

try {
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
  const extId = new URL(sw.url()).host;
  await sw.evaluate(() => new Promise((r) => setTimeout(r, 300)));
  const wallet = await sw.evaluate(() => globalThis.__xelt.getWallet());
  console.log('wallet accountAddress:', wallet.accountAddress);
  console.log('wallet publicKey:', wallet.publicKey);

  if (phase === 'pay') {
    const popup = await context.newPage();
    await popup.setViewportSize({ width: 380, height: 600 });
    await popup.goto(`chrome-extension://${extId}/popup.html`);
    await popup.waitForSelector('.app');
    await popup.waitForTimeout(1500);

    // Start clean: end any leftover session from an earlier run.
    const prev = await sw.evaluate(() => globalThis.__xelt.getState());
    if (await popup.getByRole('button', { name: /disconnect/i }).count()) {
      await popup.getByRole('button', { name: /disconnect/i }).click();
    }
    await popup.waitForFunction(() => /disconnected/i.test(document.body.innerText), null, { timeout: 30000 });
    const prevId = prev.session?.sessionId;

    // 1 minute = cheapest session
    await popup.getByRole('radio', { name: /^1\s*min/i }).first().click();
    await popup.waitForTimeout(500);
    await popup.screenshot({ path: join(out, 'paid-1-before.png') });
    const t0 = Date.now();
    await popup.getByRole('button', { name: /connect$/i }).click();
    console.log('clicked Connect — paying…');
    await sw.evaluate(
      (prevId) =>
        new Promise((res, rej) => {
          const t = setTimeout(() => rej(new Error('connect timeout')), 180000);
          const tick = async () => {
            const s = await globalThis.__xelt.getState();
            if (s.error) { clearTimeout(t); rej(new Error(s.error)); return; }
            if (s.phase === 'protected' && s.session && s.session.sessionId !== prevId) { clearTimeout(t); res(); }
            else setTimeout(tick, 500);
          };
          tick();
        }),
      prevId
    );
    console.log(`PROTECTED after ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    let st = await sw.evaluate(() => globalThis.__xelt.getState());
    console.log('session:', JSON.stringify({ ...st.session, password: st.session?.password ? '<hidden>' : undefined }));

    // Browse through the proxy
    const page = await context.newPage();
    const r1 = await page.goto('https://example.com', { timeout: 30000 });
    console.log('example.com via proxy →', r1?.status(), await page.title());
    const r2 = await page.goto('https://api.ipify.org?format=json', { timeout: 30000 });
    console.log('exit IP page →', r2?.status(), (await page.textContent('body'))?.trim());
    const r3 = await page.goto('http://neverssl.com', { timeout: 30000 });
    console.log('plain http via proxy →', r3?.status());

    await popup.bringToFront();
    await popup.waitForTimeout(6000);
    await popup.screenshot({ path: join(out, 'paid-2-protected.png') });
    // Prove traffic went through Xelt: the server's byte counters for THIS session.
    const sess = (await sw.evaluate(() => globalThis.__xelt.getState())).session;
    const statsRes = await fetch(`${sess.serverUrl}/proxy/session/${sess.sessionId}`, {
      headers: { Authorization: `Bearer ${sess.password}` },
    });
    const stats = await statsRes.json();
    console.log('server-side session stats:', JSON.stringify(stats));
    if (!stats.active || !(stats.bytesDown > 1000)) throw new Error('traffic did not go through the Xelt proxy');

    // Renew +1 min
    const before = st.session?.expiresAt;
    await popup.getByRole('radio', { name: /^1\s*min/i }).first().click();
    await popup.getByRole('button', { name: /renew/i }).click();
    console.log('clicked Renew — paying…');
    await sw.evaluate(
      (b) =>
        new Promise((res, rej) => {
          const t = setTimeout(() => rej(new Error('renew timeout')), 180000);
          const tick = async () => {
            const s = await globalThis.__xelt.getState();
            if (s.session && s.session.expiresAt !== b) { clearTimeout(t); res(); } else setTimeout(tick, 1000);
          };
          tick();
        }),
      before
    );
    st = await sw.evaluate(() => globalThis.__xelt.getState());
    console.log('renewed: expiresAt', before, '→', st.session?.expiresAt, 'lastTx', st.lastTxHash ?? st.session?.txHash);
    await popup.waitForTimeout(1500);
    await popup.screenshot({ path: join(out, 'paid-3-renewed.png') });

    // Disconnect
    await popup.getByRole('button', { name: /disconnect/i }).click();
    await popup.waitForFunction(() => /disconnected/i.test(document.body.innerText), null, { timeout: 20000 });
    console.log('disconnected');
    await popup.screenshot({ path: join(out, 'paid-4-disconnected.png') });
    const proxyCfg = await sw.evaluate(() => new Promise((r) => chrome.proxy.settings.get({}, r)));
    console.log('proxy after disconnect:', JSON.stringify(proxyCfg.value));
  }

  if (phase === 'expire') {
    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${extId}/popup.html`);
    await popup.waitForSelector('.app');
    await popup.waitForTimeout(1500);
    await popup.getByRole('radio', { name: /^1\s*min/i }).first().click();
    await popup.getByRole('button', { name: /connect$/i }).click();
    await sw.evaluate(
      () =>
        new Promise((res, rej) => {
          const t = setTimeout(() => rej(new Error('connect timeout')), 180000);
          const tick = async () => {
            const s = await globalThis.__xelt.getState();
            if (s.error) { clearTimeout(t); rej(new Error(s.error)); }
            else if (s.phase === 'protected') { clearTimeout(t); res(); } else setTimeout(tick, 500);
          };
          tick();
        })
    );
    const sess = (await sw.evaluate(() => globalThis.__xelt.getState())).session;
    console.log('connected; expiresAt', sess.expiresAt);
    const waitMs = Date.parse(sess.expiresAt) - Date.now() + 15000;
    console.log(`waiting ${Math.round(waitMs / 1000)}s for expiry…`);
    // keep the SW busy-ish like a real browser: alarms must still fire
    await popup.waitForTimeout(waitMs);
    const st = await sw.evaluate(() => globalThis.__xelt.getState());
    const proxyCfg = await sw.evaluate(() => new Promise((r) => chrome.proxy.settings.get({}, r)));
    const srv = await (await fetch(`${sess.serverUrl}/proxy/session/${sess.sessionId}`, { headers: { Authorization: `Bearer ${sess.password}` } })).json();
    console.log('after expiry → phase:', st.phase, '| proxy mode:', proxyCfg.value?.mode, '| server active:', srv.active, '| notice:', st.notice);
    await popup.screenshot({ path: join(out, 'paid-5-expired.png') });
    if (st.phase === 'protected' || proxyCfg.value?.mode === 'fixed_servers' || srv.active) throw new Error('session did not expire cleanly');
    console.log('EXPIRY OK');
  }
} catch (e) {
  console.error('FAIL:', e?.message || e);
  process.exitCode = 1;
} finally {
  await context.close();
}
