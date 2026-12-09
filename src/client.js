// Blockchain IQ x402 client: pays per call in USDC on Base.
//
// Payment flow (x402 "exact" EVM scheme):
//   1. GET the resource. The API replies 402 with payment requirements.
//   2. The x402 client checks the amount against the spend cap, then signs
//      a USDC transfer authorization (EIP-3009) with the configured wallet.
//      Signing is off-chain; the facilitator settles on Base and pays gas,
//      so the wallet needs USDC on Base but no ETH.
//   3. The request is replayed with the payment header; the 200 response
//      carries a `payment-response` header with the settlement (tx hash).
//
// The spend cap is enforced twice: here, against the known listed price
// before any request is made, and inside the x402 client
// (spendControls.maxAmountPerPayment) against the server's actual demand.
import {
  PRICES_USD,
  assertWithinCap,
  assessMarketContext,
  normalizeCoin,
  partnerHeaders,
  resolveConfig,
  withPartner,
} from "./core.js";

export class BlockchainIQError extends Error {
  constructor(message, { status = null, path = null } = {}) {
    super(message);
    this.name = "BlockchainIQError";
    this.status = status;
    this.path = path;
  }
}

async function readJson(res, path) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new BlockchainIQError(
      `Blockchain IQ ${path}: HTTP ${res.status} with non-JSON body: ${text.slice(0, 200)}`,
      { status: res.status, path },
    );
  }
}

export function createBlockchainIQClient(options = {}) {
  const config = resolveConfig(options, options.env ?? process.env);
  let payFetchPromise = null;

  // Build the paying fetch lazily: importing this package (or listing tools
  // for a model) must not require a wallet. Tests inject `fetchImpl` to run
  // fully offline; production builds the real x402 fetch on first paid call.
  async function payFetch() {
    if (options.fetchImpl) return options.fetchImpl;
    payFetchPromise ??= (async () => {
      if (config.signer === "binance") {
        const { createBinanceAgenticFetch } = await import("./binance-signer.js");
        return createBinanceAgenticFetch({ maxUsdPerCall: config.maxUsdPerCall });
      }
      if (!config.privateKey) {
        throw new BlockchainIQError(
          "No wallet configured. Set BLOCKCHAINIQ_PRIVATE_KEY to a dedicated wallet holding a " +
            "little USDC on Base, or set BLOCKCHAINIQ_SIGNER=binance to pay from a Binance Agentic Wallet.",
        );
      }
      const [{ privateKeyToAccount }, { wrapFetchWithPayment, x402Client }, { ExactEvmScheme }] =
        await Promise.all([
          import("viem/accounts"),
          import("@x402/fetch"),
          import("@x402/evm/exact/client"),
        ]);
      const key = config.privateKey.startsWith("0x") ? config.privateKey : `0x${config.privateKey}`;
      const client = x402Client.fromConfig({
        schemes: [{ network: "eip155:*", client: new ExactEvmScheme(privateKeyToAccount(key)) }],
        spendControls: { maxAmountPerPayment: config.maxUsdPerCall },
      });
      return wrapFetchWithPayment(fetch, client);
    })();
    return payFetchPromise;
  }

  async function request(path, { priceUsd = 0 } = {}) {
    // Refuse over-cap calls before signing — before even requesting.
    if (priceUsd > 0) assertWithinCap(priceUsd, config.maxUsdPerCall);

    const url = `${config.baseUrl}${withPartner(path, config.partnerTag)}`;
    const doFetch = priceUsd > 0 ? await payFetch() : (options.fetchImpl ?? fetch);

    let res;
    try {
      res = await doFetch(url, { headers: { accept: "application/json", ...partnerHeaders(config.partnerTag) } });
    } catch (err) {
      if (err instanceof BlockchainIQError) throw err;
      throw new BlockchainIQError(`Blockchain IQ ${path}: request failed: ${err.message}`, { path });
    }

    const body = await readJson(res, path);
    if (res.status === 402) {
      throw new BlockchainIQError(
        `Blockchain IQ ${path}: payment was not accepted (HTTP 402). Check the wallet holds ` +
          `at least $${priceUsd} USDC on Base and BLOCKCHAINIQ_MAX_USD_PER_CALL ($${config.maxUsdPerCall}) covers it.`,
        { status: 402, path },
      );
    }
    if (!res.ok) {
      throw new BlockchainIQError(
        `Blockchain IQ ${path}: HTTP ${res.status} ${JSON.stringify(body).slice(0, 300)}`,
        { status: res.status, path },
      );
    }

    let settlement = null;
    const header = res.headers?.get?.("payment-response");
    if (header) {
      try {
        const { decodePaymentResponseHeader } = await import("@x402/fetch");
        settlement = decodePaymentResponseHeader(header);
      } catch {
        settlement = { raw: header }; // never lose a paid result over header parsing
      }
    }
    return { data: body?.data ?? body, settlement, priceUsd, path };
  }

  const client = {
    config,
    /** Free live catalogue: every resource id, path and price. */
    catalogue: () => request("", { priceUsd: 0 }),
    /** $0.01 — BTC/ETH/SOL/XRP prices and moves, near-term events, risk flags. */
    marketBrief: () => request("/brief", { priceUsd: PRICES_USD.marketBrief }),
    /** $0.05 — market-moving events for the next `days` days. */
    eventRisk: ({ days = 7, minImportance = 2 } = {}) =>
      request(`/event-risk?days=${days}&minImportance=${minImportance}`, {
        priceUsd: PRICES_USD.eventRisk,
      }),
    /** $0.05 — research snapshot for one coin, e.g. "bitcoin". */
    coinResearch: async (coin) =>
      request(`/research/${normalizeCoin(coin)}`, { priceUsd: PRICES_USD.coinResearch }),

    /**
     * Creative composite ($0.06 total): brief + event risk, distilled into a
     * GO / CAUTION / WAIT pre-trade verdict with reasons. Both prices are
     * checked against the cap up front, so a too-low cap refuses before the
     * first cent is spent rather than after paying for the brief.
     */
    async marketContext({ days = 7, minImportance = 2 } = {}) {
      assertWithinCap(PRICES_USD.marketBrief, config.maxUsdPerCall);
      assertWithinCap(PRICES_USD.eventRisk, config.maxUsdPerCall);
      const [brief, risk] = await Promise.all([
        client.marketBrief(),
        client.eventRisk({ days, minImportance }),
      ]);
      return {
        ...assessMarketContext(brief.data, risk.data),
        brief: brief.data,
        eventRisk: risk.data,
        totalCostUsd: Math.round((PRICES_USD.marketBrief + PRICES_USD.eventRisk) * 100) / 100,
        settlements: [brief.settlement, risk.settlement].filter(Boolean),
      };
    },
  };
  return client;
}
