import { useState } from "react";
import { openExternal, copyText } from "../utils/system";

export interface X402Bal {
  balance: string; // human-readable, e.g. "200"
  num: number;
  symbol: string;
}

interface Props {
  /** Pay-from account address (00 + 64-hex) — what you fund / copy. */
  address: string;
  /** Public key — the id cspr.live resolves (the 00+hash address 400s there). */
  publicKey: string | null;
  /** Live X402 balance, or null while loading. */
  balance: X402Bal | null;
  /** Price (token units) of the default session, or null while loading. */
  sessionPrice: number | null;
}

const short = (a: string) => (a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);

/**
 * Pre-connect account view (cloud mode): pay-from address with copy + explorer,
 * the live X402 balance, and a color-coded funding status.
 */
export default function AccountCard({ address, publicKey, balance, sessionPrice }: Props) {
  const [copied, setCopied] = useState(false);

  const doCopy = async () => {
    if (await copyText(address)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    }
  };
  // cspr.live resolves a public key or a bare account hash — never the 00+hash address.
  const explorerId = publicKey ?? address.replace(/^00/, "");
  const doExplorer = () => openExternal(`https://testnet.cspr.live/account/${explorerId}`);

  const symbol = balance?.symbol ?? "X402";
  const needsFunding =
    balance != null && sessionPrice != null && balance.num + 1e-9 < sessionPrice;

  return (
    <div className="acct-card">
      <div className="acct-top">
        <div className="acct-top-left">
          <span className="acct-label">{symbol} · PAY-FROM</span>
          <span className="wallet-addr">{short(address)}</span>
        </div>
        <div className="acct-ico-row">
          <span className="acct-ico" title={copied ? "Copied!" : "Copy address"} onClick={doCopy}>
            {copied ? "✓" : "⧉"}
          </span>
          <span className="acct-ico" title="View on cspr.live" onClick={doExplorer}>
            ↗
          </span>
        </div>
      </div>

      <div className="acct-bal-row">
        <span className="acct-label ink">BALANCE</span>
        <span className="acct-bal">
          {balance ? balance.balance : "…"}
          <span className="acct-bal-unit">{symbol}</span>
        </span>
      </div>

      {needsFunding && (
        <div className="acct-status warn">
          <span className="em">⚠</span>
          <div>
            <b>Funding needed.</b> Send {symbol} to this account to pay for sessions.
            <div>
              <span className="mini-btn sun" onClick={doCopy}>
                {copied ? "Copied!" : "Copy address"}
              </span>
              <span
                className="mini-btn"
                onClick={() => openExternal("https://testnet.cspr.live/tools/faucet")}
              >
                Testnet faucet ↗
              </span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
