# vercel-ai-sdk-blockchainiq

[Vercel AI SDK](https://ai-sdk.dev) tools for the [Blockchain IQ](https://www.blockchainiq.co) x402 API: pay-per-call crypto market data, settled in **USDC on Base** via the [x402](https://www.x402.org) protocol. No API key, no subscription — your agent's wallet pays a few cents per call, only when the model actually needs the data.

Includes a composite **pre-trade market-context tool** that buys the market brief + event risk ($0.06 total) and distils them into a **GO / CAUTION / WAIT** verdict with the reasons behind it, so a model can say *"wait — FOMC in 6 hours and BTC is down 6%"* instead of dumping raw JSON on the user.

## Tools

| Tool | Endpoint | Price (USDC) | What it returns |
| --- | --- | --- | --- |
| `blockchainiqMarketBrief` | `GET /brief` | $0.01 | BTC/ETH/SOL/XRP prices, 24h/7d moves, events in the next 48h, risk flags |
| `blockchainiqEventRisk` | `GET /event-risk` | $0.05 | Market-moving events (CPI, jobs, FOMC, ECB, BoJ, auctions, crypto milestones) with importance + sources |
| `blockchainiqCoinResearch` | `GET /research/{coin}` | $0.05 | Research snapshot for one coin (`bitcoin`, `ethereum`, …) |
| `blockchainiqMarketContext` | brief + event-risk | $0.06 | **GO / CAUTION / WAIT** verdict + reasons (see [Verdict logic](#verdict-logic)) |

API base: `https://www.blockchainiq.co/api/x402/v1` — the full live catalogue is free at that URL.

## Quickstart: make a paid call (no LLM key needed)

Requires Node.js ≥ 22.

```bash
git clone https://github.com/peeranky-alt/vercel-ai-sdk-blockchainiq.git
cd vercel-ai-sdk-blockchainiq
npm install
```

Configure a wallet — pick **one**:

**Option A: private key.** Create a *dedicated* wallet (never your main wallet) and fund it with a little **USDC on Base** — $1 covers ~100 market briefs. No ETH is needed: x402 signs an off-chain USDC transfer authorization and the facilitator settles it on Base and pays gas.

```bash
export BLOCKCHAINIQ_PRIVATE_KEY=0x...   # dedicated wallet, USDC on Base
npm run demo                            # buys the $0.01 market brief
```

**Option B: Binance Agentic Wallet** (keys stay in Binance's MPC wallet). Install the `baw` CLI and sign in, then:

```bash
npm i -g @binance/agentic-wallet && baw auth signin
BLOCKCHAINIQ_SIGNER=binance npm run demo
```

`npm run demo` runs [`examples/paid-call.js`](examples/paid-call.js), which executes the market-brief tool directly (exactly as `generateText` would), prints the brief, and prints the settlement including a BaseScan link to the payment transaction:

```text
Paid $0.01 USDC via x402 for /brief
{ "asOf": "...", "coins": [ { "symbol": "BTC", ... } ], "flags": [...] }
settlement: { "success": true, "transaction": "0x...", "network": "eip155:8453", ... }
https://basescan.org/tx/0x...
```

## Use with `generateText`

Install any AI SDK provider alongside this package (e.g. `npm install @ai-sdk/openai`), set its API key plus the wallet env vars above, then:

```js
import { generateText, isStepCount } from "ai";
import { openai } from "@ai-sdk/openai";
import { blockchainIQTools } from "vercel-ai-sdk-blockchainiq";

const { text } = await generateText({
  model: openai("gpt-4o-mini"),
  tools: blockchainIQTools,
  stopWhen: isStepCount(5), // let the model call tools, then answer
  prompt:
    "I'm thinking of trading today. Check the market context first, " +
    "and give me the verdict with the reasons.",
});

console.log(text);
```

A runnable version is in [`examples/agent.js`](examples/agent.js) (`npm run agent`).

Need custom limits or a different wallet per agent? Build your own tool set — options override the environment:

```js
import { createBlockchainIQTools } from "vercel-ai-sdk-blockchainiq";

const tools = createBlockchainIQTools({
  privateKey: process.env.MY_AGENT_KEY,
  maxUsdPerCall: 0.06, // allows brief/event-risk/research/context, nothing pricier
  partnerTag: "",       // disable the Listing Partner tag
});
```

The underlying client is also exported for non-LLM use: `createBlockchainIQClient()` with `.marketBrief()`, `.eventRisk()`, `.coinResearch(coin)`, `.marketContext()` and the free `.catalogue()`.

## Configuration

| Env var | Default | Meaning |
| --- | --- | --- |
| `BLOCKCHAINIQ_PRIVATE_KEY` | — | Dedicated wallet private key (USDC on Base). `AGENT_PRIVATE_KEY` also accepted. |
| `BLOCKCHAINIQ_SIGNER` | `private-key` | Set to `binance` to pay via a Binance Agentic Wallet (`baw` CLI) instead. |
| `BLOCKCHAINIQ_MAX_USD_PER_CALL` | `0.10` | Per-call spend cap in USD. Calls above it are refused **before signing**. |
| `BLOCKCHAINIQ_PARTNER_TAG` | `peeranky` | Blockchain IQ Listing Partner tag attached as `?partner=…` + `x-biq-partner` header. Set empty to disable. |

No secrets are stored in this repo; keys are read from the environment at call time only, and no wallet is required until a tool actually executes (so models can list tools key-free).

## How payment works

1. The tool requests the resource. The API replies **HTTP 402** with x402 payment requirements.
2. Before anything is signed, the known listed price is checked against `BLOCKCHAINIQ_MAX_USD_PER_CALL`; the x402 client *also* enforces the cap against the server's actual demand (`spendControls.maxAmountPerPayment`). An over-cap call is refused with a clear error — the composite context tool pre-checks both legs, so a too-low cap refuses before the first cent, not after paying for the brief.
3. The wallet signs a USDC transfer authorization (EIP-3009, x402 "exact" EVM scheme) for Base (`eip155:8453`). Signing is off-chain; the facilitator settles and pays gas.
4. The request is replayed with the payment header. The `200` response's `payment-response` header is decoded and returned as `settlement` (including the transaction hash) alongside the data.

Errors never crash your agent loop: tool `execute` returns `{ ok: false, error, errorName }` for cap refusals, missing wallet, unpaid 402s (with a hint to check USDC balance/cap), non-JSON bodies, HTTP errors and network failures, so the model can explain the problem to the user.

## Verdict logic

`blockchainiqMarketContext` scores risk deterministically (same inputs → same verdict, fully unit-tested):

| Signal | Points |
| --- | --- |
| Each risk flag in the brief | +2 |
| BTC or ETH 24h move ≤ −5% (≤ −2%: +1) | +3 |
| BTC or ETH 24h move ≥ +8% (overheated / chasing) | +2 |
| All tracked coins red on 24h (majority red: +1) | +2 |
| Importance-3 event in window (importance-2: +1 each) | +3 |
| Brief or event data missing (never GO on no evidence) | +2 |

**Score ≥ 5 → WAIT · ≥ 2 → CAUTION · otherwise GO.** The result includes `verdict`, `score`, human-readable `reasons`, the raw `brief`/`eventRisk` payloads, `totalCostUsd` and both `settlements`. It is a market-context signal, not financial advice.

## Tests

```bash
npm test
```

14 offline tests (`node --test`, mocked fetch — no wallet, no network, no spend): partner-tag attachment/opt-out, config resolution, price parsing, cap refusal before any request, composite preflight, GO/CAUTION/WAIT verdict cases, error handling (HTTP 500, unpaid 402, non-JSON, network failure), coin-slug validation, and AI SDK tool shape/schema/execute behaviour.

## Project layout

```text
src/index.js          AI SDK tool() definitions + factory
src/client.js         x402 paying client (cap, settlement, errors)
src/core.js           pure helpers: tag, prices, config, verdict (no imports)
src/binance-signer.js Binance Agentic Wallet signer
examples/paid-call.js one real $0.01 paid call, no LLM key needed
examples/agent.js     full generateText agent loop
test/                 offline mocked tests
```

## License

[MIT](LICENSE)
