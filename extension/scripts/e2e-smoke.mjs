// Smoke test: load the built extension in Playwright Chromium, prove the
// service worker runs casper-js-sdk + the x402 Casper exact scheme, screenshot
// the popup + options page, and (if the Xelt server is up) check /proxy/connect
// reaches the 402 stage. Never pays.
//
//   npm run build && npm run test:smoke          (HEADED=1 to watch)
import { chromium } from 'playwright';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const out = join(root, 'test-artifacts');
mkdirSync(out, { recursive: true });
const SERVER = process.env.XELT_SERVER || 'http://localhost:4021';

const results = {};
const fail = (m) => {
  console.error('FAIL:', m);
  process.exitCode = 1;
};

const userDataDir = mkdtempSync(join(tmpdir(), 'xelt-smoke-'));
const context = await chromium.launchPersistentContext(userDataDir, {
  channel: 'chromium',
  headless: !process.env.HEADED,
  args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`],
});

try {
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
  const extId = new URL(sw.url()).host;
  results.extensionId = extId;
  console.log('extension id:', extId);

  // 1) crypto in the SW
  await sw.evaluate(() => new Promise((r) => setTimeout(r, 300)));
  const self = await sw.evaluate(() => globalThis.__xelt.selfTest());
  results.selfTest = self;
  console.log('wallet:', self.wallet.accountAddress);
  console.log('publicKey:', self.wallet.publicKey);
  console.log('raw EIP-712 signature bytes:', self.rawSignatureBytes, 'algo byte:', self.rawSignatureAlgoByte);
  console.log('x402 payload signature:', self.x402Signature.slice(0, 32) + '…', `(${self.x402SignatureHexLen} hex)`);
  if (!/^00[0-9a-f]{64}$/.test(self.wallet.accountAddress)) fail('bad account address');
  if (self.rawSignatureBytes !== 65) fail('signature should be 65 bytes');
  if (self.x402SignatureHexLen !== 130) fail('x402 signature should be 130 hex chars');
  if (self.x402From !== self.wallet.accountAddress) fail('x402 payload from != wallet');

  // wallet persists across calls (same key)
  const again = await sw.evaluate(() => globalThis.__xelt.getWallet());
  if (again.accountAddress !== self.wallet.accountAddress) fail('wallet not stable');

  // 2) server probe (optional)
  let serverUp = false;
  try {
    const h = await fetch(`${SERVER}/health`, { signal: AbortSignal.timeout(2500) });
    serverUp = h.ok;
    results.health = await h.json();
  } catch {
    /* down */
  }
  console.log('server up:', serverUp);
  if (serverUp) {
    const probe = await sw.evaluate(() => globalThis.__xelt.probe402());
    results.probe402 = probe;
    console.log('POST /proxy/connect unpaid →', probe.status, 'PAYMENT-REQUIRED:', probe.hasPaymentRequired);
    console.log('signed against real requirements:', JSON.stringify(probe.signedPayload));
    if (probe.status !== 402) fail(`expected 402, got ${probe.status}`);
  }

  // 3) popup UI
  const popup = await context.newPage();
  await popup.setViewportSize({ width: 380, height: 600 });
  await popup.goto(`chrome-extension://${extId}/popup.html`);
  await popup.waitForSelector('.app');
  await popup.waitForTimeout(1000);
  if (serverUp) {
    // wait for the on-chain balance lookup
    await popup
      .waitForFunction(() => !document.querySelector('.bal')?.textContent?.startsWith('…'), null, { timeout: 15000 })
      .catch(() => {});
  }
  await popup.screenshot({ path: join(out, 'popup-idle.png') });
  console.log('screenshot:', join(out, 'popup-idle.png'));
  await popup.evaluate(() => (document.querySelector('.app').scrollTop = 9999));
  await popup.waitForTimeout(200);
  await popup.screenshot({ path: join(out, 'popup-idle-scrolled.png') });

  if (serverUp) {
    // Click connect: with an unfunded wallet the pre-flight blocks before paying.
    const btn = popup.locator('.btn-action');
    if (await btn.isEnabled()) {
      await btn.click();
      await popup.waitForTimeout(4000);
    }
    await popup.screenshot({ path: join(out, 'popup-after-connect.png') });
    const st = await sw.evaluate(() => globalThis.__xelt.getState());
    results.afterConnect = { phase: st.phase, error: st.error };
    console.log('after connect click:', st.phase, '|', st.error);
    if (st.phase === 'protected') fail('unexpected: connected (wallet was funded?)');
  }

  await popup.close();

  // 3b) protected-state UI preview (fake session, no payment, proxy untouched)
  {
    const now = Date.now();
    await sw.evaluate(
      ([now]) =>
        globalThis.__xelt.previewState({
          phase: 'protected',
          error: null,
          notice: 'Protected for 15 min.',
          session: {
            sessionId: 'preview' + 'x'.repeat(20),
            password: 'preview',
            proxy: { scheme: 'http', host: 'localhost', port: 8899 },
            expiresAt: new Date(now + 9 * 60_000 + 42_000).toISOString(),
            durationMinutes: 15,
            renewedCount: 0,
            startedAt: new Date(now - 5 * 60_000).toISOString(),
            segmentStart: new Date(now - 5 * 60_000).toISOString(),
            serverUrl: 'http://localhost:4021',
          },
          lastReceipt: {
            action: 'connect',
            minutes: 15,
            txHash: 'a'.repeat(64),
            description: '37.5 X402 for 15 minute VPN session',
            at: new Date(now - 5 * 60_000).toISOString(),
          },
        }),
      [now]
    );
    const p2 = await context.newPage();
    await p2.setViewportSize({ width: 380, height: 600 });
    await p2.goto(`chrome-extension://${extId}/popup.html`);
    await p2.waitForTimeout(1500);
    await p2.waitForSelector('.ring', { timeout: 5000 });
    await p2.waitForTimeout(1500);
    await p2.screenshot({ path: join(out, 'popup-protected-preview.png') });
    console.log('screenshot:', join(out, 'popup-protected-preview.png'));
    await p2.close();
    await sw.evaluate(() =>
      globalThis.__xelt.previewState({ phase: 'idle', session: null, notice: null, lastReceipt: null })
    );
  }

  // 4) options page
  const opts = await context.newPage();
  await opts.setViewportSize({ width: 900, height: 820 });
  await opts.goto(`chrome-extension://${extId}/options.html`);
  await opts.waitForSelector('.opt-wrap');
  await opts.waitForTimeout(800);
  await opts.screenshot({ path: join(out, 'options.png'), fullPage: true });
  console.log('screenshot:', join(out, 'options.png'));

  console.log(process.exitCode ? '\nSMOKE: FAILED' : '\nSMOKE: OK');
} catch (e) {
  fail(e?.stack || String(e));
} finally {
  await context.close();
  rmSync(userDataDir, { recursive: true, force: true });
}
