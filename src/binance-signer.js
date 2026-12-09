// Alternative signer: pay x402 challenges through a Binance Agentic Wallet,
// so keys stay inside Binance's MPC wallet instead of a raw private key.
// Requires the `baw` CLI signed in:
//   npm i -g @binance/agentic-wallet && baw auth signin
// Select it with BLOCKCHAINIQ_SIGNER=binance.
import { execFileSync } from "node:child_process";

function bawJson(args, execFile = execFileSync) {
  const out = execFile(process.env.BAW_BIN || "baw", [...args, "--json"], {
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });
  const json = JSON.parse(out);
  if (!json.success) throw new Error(`baw ${args.join(" ")} failed: ${out.slice(0, 500)}`);
  return json.data;
}

/**
 * Wrap fetch so an HTTP 402 is previewed, checked against the spend cap,
 * signed by the Agentic Wallet, and replayed once with the payment header.
 * Only Base (eip155:8453) options at or under the cap are ever signed.
 */
export function createBinanceAgenticFetch({
  network = "eip155:8453",
  maxUsdPerCall = 0.1,
  fetchImpl = fetch,
  execFile = execFileSync,
  log = () => {},
} = {}) {
  return async function binancePayFetch(url, init = {}) {
    const first = await fetchImpl(url, init);
    if (first.status !== 402) return first;

    const required = first.headers.get("payment-required");
    if (!required) return first; // a 402 we cannot pay; let the caller report it

    const preview = bawJson(["x402-payment", "preview", "--paymentRequirements", required], execFile);
    const option = (preview.options ?? []).find(
      (o) =>
        o.status === "READY_TO_SIGN" &&
        o.originalAccept?.network === network &&
        Number(o.amountUsd) <= maxUsdPerCall,
    );
    if (!option) {
      const seen = (preview.options ?? []).map((o) => [o.index, o.status, o.amountUsd, o.reasons]);
      throw new Error(
        `No signable Binance option on ${network} at or under $${maxUsdPerCall}: ${JSON.stringify(seen)}`,
      );
    }

    log(`Paying ${option.amount} ${option.tokenSymbol} from ${option.userWalletAddress}`);
    const signed = bawJson(
      ["x402-payment", "sign", "--paymentId", preview.paymentId, "--selectedIndex", String(option.index)],
      execFile,
    );

    // The authorization may carry a validAfter a few seconds out; replaying
    // before it is valid makes the facilitator's simulation revert.
    try {
      const auth = JSON.parse(Buffer.from(signed.paymentHeaderValue, "base64").toString("utf8"))
        ?.payload?.authorization;
      const waitMs = (Number(auth?.validAfter ?? 0) + 3) * 1000 - Date.now();
      if (waitMs > 0 && waitMs < 120_000) await new Promise((r) => setTimeout(r, waitMs));
    } catch {
      // Header shape changed; replay immediately and surface any 402.
    }

    const headers = new Headers(init.headers || {});
    headers.set(signed.paymentHeaderName, signed.paymentHeaderValue);
    return fetchImpl(url, { ...init, headers });
  };
}
