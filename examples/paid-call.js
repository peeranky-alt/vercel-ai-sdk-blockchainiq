// Make one real paid call ($0.01 market brief) through the AI SDK tool and
// print the result plus the on-chain settlement. No LLM key needed — this
// executes the tool directly, exactly as generateText would.
//
//   1. Fund a dedicated wallet with a little USDC on Base (no ETH needed;
//      the x402 facilitator pays gas). $1 covers ~100 briefs.
//   2. BLOCKCHAINIQ_PRIVATE_KEY=0x... node examples/paid-call.js
//      ...or pay from a Binance Agentic Wallet:
//      BLOCKCHAINIQ_SIGNER=binance node examples/paid-call.js
import { blockchainIQTools } from "../src/index.js";

const result = await blockchainIQTools.blockchainiqMarketBrief.execute({}, {});

if (!result.ok) {
  console.error("Paid call failed:", result.error);
  process.exit(1);
}

console.log(`Paid $${result.priceUsd} USDC via x402 for ${result.path}`);
console.log(JSON.stringify(result.data, null, 2));
console.log("settlement:", JSON.stringify(result.settlement, null, 2));
if (result.settlement?.transaction) {
  console.log(`https://basescan.org/tx/${result.settlement.transaction}`);
}
