import { useEffect, useState } from 'react';
import { DEFAULT_SERVER_URL, EXPLORER, send, type ExtState, type Settings, type WalletInfo } from '../shared/types';

export default function Options() {
  const [serverUrl, setServerUrl] = useState('');
  const [saved, setSaved] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [wallet, setWallet] = useState<WalletInfo | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [active, setActive] = useState(false);

  useEffect(() => {
    send<Settings>({ type: 'getSettings' }).then((s) => setServerUrl(s.serverUrl)).catch((e) => setErr(String(e)));
    send<WalletInfo>({ type: 'getWallet' }).then(setWallet).catch((e) => setErr(String(e)));
    send<ExtState>({ type: 'getState' })
      .then((s) => setActive(!!s.session || s.phase === 'paying'))
      .catch(() => {});
  }, []);

  const save = async (url = serverUrl) => {
    setErr(null);
    setSaved(null);
    try {
      const s = await send<Settings>({ type: 'setSettings', settings: { serverUrl: url } });
      setServerUrl(s.serverUrl);
      try {
        await send({ type: 'health' });
        setSaved(`Saved. Server at ${s.serverUrl} is reachable.`);
      } catch (e) {
        setSaved(`Saved, but the server isn't reachable yet: ${e instanceof Error ? e.message : e}`);
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  const copy = async (label: string, text: string) => {
    await navigator.clipboard.writeText(text);
    setCopied(label);
    setTimeout(() => setCopied(null), 1400);
  };

  const exportKey = () => {
    if (!wallet) return;
    const text = `Xelt pay-from wallet (Casper testnet)\npublicKey: ${wallet.publicKey}\naccountAddress: ${wallet.accountAddress}\naccountHash: ${wallet.accountHash}\n`;
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'xelt-public-key.txt';
    a.click();
    URL.revokeObjectURL(url);
  };

  const doReset = async () => {
    setErr(null);
    try {
      setWallet(await send<WalletInfo>({ type: 'resetWallet' }));
      setConfirmReset(false);
      setSaved('New wallet created. Fund it with WCSPR before connecting.');
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setConfirmReset(false);
    }
  };

  return (
    <div className="opt-wrap">
      <div className="logo">
        <div className="logo-badge" aria-hidden>
          <div className="logo-dot-sun" />
          <div className="logo-dot-pink" />
        </div>
        <h1>XELT SETTINGS</h1>
      </div>

      {err && <div className="banner error">{err}</div>}
      {saved && <div className="banner ok">{saved}</div>}

      <section className="card opt-section">
        <h2>Server</h2>
        <p>The Xelt x402 server this extension pays and connects through. Testnet default: {DEFAULT_SERVER_URL}.</p>
        <label className="field">
          <span>Server URL</span>
          <input
            value={serverUrl}
            onChange={(e) => setServerUrl(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && save()}
            placeholder={DEFAULT_SERVER_URL}
            spellCheck={false}
          />
        </label>
        <div className="opt-actions">
          <button className="btn accent" onClick={() => save()}>
            Save
          </button>
          <button
            className="btn"
            onClick={() => {
              setServerUrl(DEFAULT_SERVER_URL);
              void save(DEFAULT_SERVER_URL);
            }}
          >
            Reset to default
          </button>
        </div>
      </section>

      <section className="card opt-section">
        <h2>Pay-from wallet</h2>
        <p>
          A Casper testnet key generated and stored inside this extension. Fund the account address with WCSPR (testnet Wrapped CSPR)
          to pay for minutes. It's a hot wallet — keep only small testnet balances here.
        </p>
        {wallet ? (
          <div className="kv">
            <span className="k">Account address</span>
            <span className="v">{wallet.accountAddress}</span>
            <button className="mini-btn" onClick={() => copy('addr', wallet.accountAddress)}>
              {copied === 'addr' ? 'Copied!' : 'Copy'}
            </button>
            <span className="k">Public key</span>
            <span className="v">{wallet.publicKey}</span>
            <button className="mini-btn" onClick={() => copy('pk', wallet.publicKey)}>
              {copied === 'pk' ? 'Copied!' : 'Copy'}
            </button>
          </div>
        ) : (
          <p>Loading wallet…</p>
        )}
        <div className="opt-actions">
          <button className="btn" onClick={exportKey} disabled={!wallet}>
            Export public key
          </button>
          {wallet && (
            <a className="btn" style={{ textAlign: 'center', textDecoration: 'none' }} href={`${EXPLORER}/account/${wallet.publicKey}`} target="_blank" rel="noreferrer">
              View on cspr.live ↗
            </a>
          )}
          <button className="btn danger" onClick={() => setConfirmReset(true)} disabled={active || confirmReset}>
            Reset wallet…
          </button>
        </div>
        {active && <p className="mute">Disconnect your session before resetting the wallet.</p>}
        {confirmReset && (
          <div className="confirm-box" role="alertdialog" aria-label="Confirm wallet reset">
            <span>
              <b>Delete this wallet?</b> The private key is erased and a new one is generated. Any WCSPR still in the
              current account becomes unreachable from this extension.
            </span>
            <div className="opt-actions">
              <button className="btn danger" onClick={doReset}>
                Yes, delete and create new
              </button>
              <button className="btn" onClick={() => setConfirmReset(false)}>
                Cancel
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
