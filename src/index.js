// Vercel AI SDK tools for the Blockchain IQ x402 API.
//
//   import { generateText, isStepCount } from "ai";
//   import { blockchainIQTools } from "vercel-ai-sdk-blockchainiq";
//
//   const { text } = await generateText({
//     model, // any AI SDK provider model
//     tools: blockchainIQTools,
//     stopWhen: isStepCount(5),
//     prompt: "Should I trade right now, or wait? Check the market context.",
//   });
//
// Each tool pays per call in USDC on Base via x402 (see src/client.js).
// Wallet + spend cap come from the environment:
//   BLOCKCHAINIQ_PRIVATE_KEY     dedicated wallet with a little USDC on Base
//   BLOCKCHAINIQ_SIGNER=binance  ...or pay from a Binance Agentic Wallet
//   BLOCKCHAINIQ_MAX_USD_PER_CALL  per-call cap, default 0.10
//   BLOCKCHAINIQ_PARTNER_TAG     Listing Partner tag, default "peeranky" ("" disables)
import { tool } from "ai";
import { z } from "zod";
import { createBlockchainIQClient } from "./client.js";
import { PRICES_USD } from "./core.js";

export { createBlockchainIQClient, BlockchainIQError } from "./client.js";
export {
  API_BASE,
  DEFAULT_MAX_USD_PER_CALL,
  DEFAULT_PARTNER_TAG,
  PRICES_USD,
  SpendCapError,
  assessMarketContext,
  parsePrice,
  resolveConfig,
} from "./core.js";

// Tool failures return a structured { ok: false, error } instead of throwing,
// so the model can explain the problem (missing wallet, cap refusal, API
// error) to the user rather than the whole generateText call crashing.
async function run(fn) {
  try {
    return { ok: true, ...(await fn()) };
  } catch (err) {
    return { ok: false, error: err.message, errorName: err.name ?? "Error" };
  }
}

/**
 * Build the tool set. Options are forwarded to createBlockchainIQClient
 * (privateKey, signer, maxUsdPerCall, partnerTag, baseUrl, fetchImpl);
 * anything omitted falls back to the BLOCKCHAINIQ_* environment variables.
 * No wallet is needed until a tool actually executes.
 */
export function createBlockchainIQTools(options = {}) {
  let client = null;
  const getClient = () => (client ??= createBlockchainIQClient(options));

  return {
    blockchainiqMarketBrief: tool({
      description:
        `Buy the Blockchain IQ market brief ($${PRICES_USD.marketBrief} USDC via x402 on Base): ` +
        "BTC, ETH, SOL and XRP prices with 24h/7d moves, events in the next 48h, and risk flags. " +
        "Use for 'what is the market doing right now?' questions.",
      inputSchema: z.object({}),
      execute: async () => run(() => getClient().marketBrief()),
    }),

    blockchainiqEventRisk: tool({
      description:
        `Buy Blockchain IQ event risk ($${PRICES_USD.eventRisk} USDC via x402 on Base): ` +
        "upcoming market-moving events (CPI, jobs, FOMC, ECB, BoJ, auctions, crypto milestones) " +
        "with dates, importance and sources. Use before trading or when asked what could move the market.",
      inputSchema: z.object({
        days: z.number().int().min(1).max(30).default(7)
          .describe("How many days ahead to look (1-30, default 7)"),
        minImportance: z.number().int().min(1).max(3).default(2)
          .describe("Minimum event importance, 1 (minor) to 3 (market-moving); default 2"),
      }),
      execute: async ({ days, minImportance }) =>
        run(() => getClient().eventRisk({ days, minImportance })),
    }),

    blockchainiqCoinResearch: tool({
      description:
        `Buy a Blockchain IQ research snapshot for one coin ($${PRICES_USD.coinResearch} USDC via x402 on Base). ` +
        "Use when the user asks about a specific coin's outlook, fundamentals or recent developments.",
      inputSchema: z.object({
        coin: z.string().min(1).max(40)
          .describe('Coin slug or symbol, e.g. "bitcoin", "ethereum", "solana"'),
      }),
      execute: async ({ coin }) => run(() => getClient().coinResearch(coin)),
    }),

    blockchainiqMarketContext: tool({
      description:
        "Pre-trade market-context check ($0.06 USDC total via x402 on Base: market brief + event risk). " +
        "Returns a GO / CAUTION / WAIT verdict with the reasons behind it — risk flags, sharp BTC/ETH " +
        "moves, market breadth, and high-importance events ahead. Use when the user asks whether now " +
        "is a good time to trade, or wants a second opinion before acting. It is a context signal, " +
        "not financial advice; relay the reasons, not just the verdict.",
      inputSchema: z.object({
        days: z.number().int().min(1).max(30).default(7)
          .describe("Event-risk horizon in days (1-30, default 7)"),
        minImportance: z.number().int().min(1).max(3).default(2)
          .describe("Minimum event importance to count against trading (1-3, default 2)"),
      }),
      execute: async ({ days, minImportance }) =>
        run(() => getClient().marketContext({ days, minImportance })),
    }),
  };
}

/** Ready-made tools configured from the environment. */
export const blockchainIQTools = createBlockchainIQTools();

export default blockchainIQTools;
