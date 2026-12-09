// Offline tests: every network call is a mocked fetch, no wallet, no spend.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SpendCapError,
  assertWithinCap,
  assessMarketContext,
  parsePrice,
  partnerHeaders,
  resolveConfig,
  withPartner,
} from "../src/core.js";
import { createBlockchainIQClient } from "../src/client.js";

const jsonResponse = (body, { status = 200, headers = {} } = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

test("partner tag attaches as query param and header, and can be disabled", () => {
  assert.equal(withPartner("/brief"), "/brief?partner=peeranky");
  assert.equal(withPartner("/event-risk?days=7"), "/event-risk?days=7&partner=peeranky");
  assert.equal(withPartner("/brief", ""), "/brief");
  assert.equal(withPartner("/brief", null), "/brief");
  assert.deepEqual(partnerHeaders(), { "x-biq-partner": "peeranky" });
  assert.deepEqual(partnerHeaders(""), {});
});

test("config resolves from env with defaults, overrides, and validation", () => {
  const dflt = resolveConfig({}, {});
  assert.equal(dflt.maxUsdPerCall, 0.1);
  assert.equal(dflt.partnerTag, "peeranky");
  assert.equal(dflt.signer, "private-key");

  const fromEnv = resolveConfig(
    {},
    { BLOCKCHAINIQ_MAX_USD_PER_CALL: "0.05", BLOCKCHAINIQ_PARTNER_TAG: "", BLOCKCHAINIQ_SIGNER: "binance" },
  );
  assert.equal(fromEnv.maxUsdPerCall, 0.05);
  assert.equal(fromEnv.partnerTag, ""); // empty env value disables the tag
  assert.equal(fromEnv.signer, "binance");

  assert.equal(resolveConfig({ maxUsdPerCall: 1 }, { BLOCKCHAINIQ_MAX_USD_PER_CALL: "0.05" }).maxUsdPerCall, 1);
  assert.throws(() => resolveConfig({}, { BLOCKCHAINIQ_MAX_USD_PER_CALL: "lots" }), /non-negative number/);
  assert.throws(() => resolveConfig({}, { BLOCKCHAINIQ_SIGNER: "metamask" }), /must be "binance"/);
});

test("prices parse exactly; unpriced or over-cap calls are refused", () => {
  assert.equal(parsePrice("$0.01"), 0.01);
  assert.equal(parsePrice("$0.05"), 0.05);
  assert.equal(parsePrice("free"), 0);
  assert.equal(parsePrice("0.05 USDC"), null);
  assert.equal(parsePrice(undefined), null);

  assert.equal(assertWithinCap(0.05, 0.1), 0.05);
  assert.throws(() => assertWithinCap(0.5, 0.1), SpendCapError);
  assert.throws(() => assertWithinCap(null, 0.1), /Unknown price/);
});

test("cap refusal happens before any request is made", async () => {
  let calls = 0;
  const client = createBlockchainIQClient({
    maxUsdPerCall: 0.02, // brief ($0.01) fits, event risk ($0.05) does not
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({ data: {} });
    },
  });
  await assert.rejects(() => client.eventRisk(), SpendCapError);
  assert.equal(calls, 0); // nothing requested, nothing signed
});

test("market-context preflight refuses before spending on the brief", async () => {
  let calls = 0;
  const client = createBlockchainIQClient({
    maxUsdPerCall: 0.03, // brief fits alone, but the composite needs $0.05 too
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({ data: {} });
    },
  });
  await assert.rejects(() => client.marketContext(), SpendCapError);
  assert.equal(calls, 0);
});

const calmBrief = {
  asOf: "2026-12-09T00:00:00Z",
  coins: [
    { symbol: "BTC", price: 100000, change24h: 1.2, change7d: 3 },
    { symbol: "ETH", price: 4000, change24h: 0.8, change7d: 2 },
    { symbol: "SOL", price: 200, change24h: -0.4, change7d: 1 },
    { symbol: "XRP", price: 2, change24h: 0.1, change7d: 0 },
  ],
  flags: [],
};

test("verdict: calm market with no important events is GO", () => {
  const v = assessMarketContext(calmBrief, { events: [] });
  assert.equal(v.verdict, "GO");
  assert.equal(v.score, 0);
  assert.match(v.reasons[0], /No risk flags/);
});

test("verdict: a high-importance event plus a flag is WAIT, with reasons", () => {
  const v = assessMarketContext(
    { ...calmBrief, flags: ["BTC dominance spiking"] },
    { events: [{ title: "FOMC rate decision", date: "2026-12-10", time: "14:00", importance: 3 }] },
  );
  assert.equal(v.verdict, "WAIT"); // 2 (flag) + 3 (event) = 5
  assert.equal(v.score, 5);
  assert.ok(v.reasons.some((r) => r.includes("FOMC")));
  assert.ok(v.reasons.some((r) => r.includes("Risk flag")));
});

test("verdict: sharp sell-off and red breadth escalate; missing data never says GO", () => {
  const crash = assessMarketContext(
    {
      coins: [
        { symbol: "BTC", change24h: -6 },
        { symbol: "ETH", change24h: -7 },
        { symbol: "SOL", change24h: -9 },
      ],
      flags: [],
    },
    { events: [{ title: "CPI release", date: "2026-12-10", importance: 2 }] },
  );
  assert.equal(crash.verdict, "WAIT"); // 3 + 3 + 2 (all red) + 1 (event)

  const empty = assessMarketContext({}, null);
  assert.notEqual(empty.verdict, "GO");
  assert.ok(empty.reasons.some((r) => r.includes("no coin data")));
});

test("paid call attaches the partner tag and returns data + price", async () => {
  const seen = [];
  const client = createBlockchainIQClient({
    fetchImpl: async (url, init) => {
      seen.push({ url, headers: init.headers });
      return jsonResponse({ data: calmBrief });
    },
  });
  const { data, priceUsd } = await client.marketBrief();
  assert.equal(priceUsd, 0.01);
  assert.equal(data.coins[0].symbol, "BTC");
  assert.match(seen[0].url, /\/brief\?partner=peeranky$/);
  assert.equal(seen[0].headers["x-biq-partner"], "peeranky");
});

test("coin research validates and encodes the coin slug", async () => {
  const seen = [];
  const client = createBlockchainIQClient({
    partnerTag: "",
    fetchImpl: async (url) => {
      seen.push(url);
      return jsonResponse({ data: { coin: "bitcoin" } });
    },
  });
  await client.coinResearch("Bitcoin");
  assert.match(seen[0], /\/research\/bitcoin$/); // tag disabled, slug lower-cased
  await assert.rejects(() => client.coinResearch("../brief"), /coin must be a slug/);
  await assert.rejects(() => client.coinResearch(""), /coin must be a slug/);
});

test("HTTP errors, unpaid 402s and non-JSON bodies become clear errors", async () => {
  const mk = (fetchImpl) => createBlockchainIQClient({ fetchImpl });

  await assert.rejects(
    () => mk(async () => jsonResponse({ error: "boom" }, { status: 500 })).marketBrief(),
    /HTTP 500/,
  );
  await assert.rejects(
    () => mk(async () => jsonResponse({ error: "pay up" }, { status: 402 })).marketBrief(),
    /payment was not accepted.*USDC on Base/,
  );
  await assert.rejects(
    () => mk(async () => new Response("<html>oops</html>", { status: 502 })).marketBrief(),
    /non-JSON body/,
  );
  await assert.rejects(
    () =>
      mk(async () => {
        throw new Error("socket hang up");
      }).marketBrief(),
    /request failed: socket hang up/,
  );
});

test("composite market context combines both paid calls into a verdict", async () => {
  const client = createBlockchainIQClient({
    fetchImpl: async (url) =>
      url.includes("/brief")
        ? jsonResponse({ data: calmBrief })
        : jsonResponse({
            data: { events: [{ title: "ECB decision", date: "2026-12-11", importance: 2 }] },
          }),
  });
  const ctx = await client.marketContext();
  assert.equal(ctx.verdict, "GO"); // one importance-2 event = 1 point
  assert.equal(ctx.totalCostUsd, 0.06);
  assert.equal(ctx.eventsConsidered, 1);
  assert.ok(ctx.reasons.some((r) => r.includes("ECB")));
});

test("AI SDK tools expose schemas and execute against a mocked fetch", async () => {
  const { createBlockchainIQTools } = await import("../src/index.js");
  const tools = createBlockchainIQTools({
    fetchImpl: async () => jsonResponse({ data: calmBrief }),
  });
  assert.deepEqual(Object.keys(tools).sort(), [
    "blockchainiqCoinResearch",
    "blockchainiqEventRisk",
    "blockchainiqMarketBrief",
    "blockchainiqMarketContext",
  ]);
  for (const t of Object.values(tools)) {
    assert.equal(typeof t.description, "string");
    assert.ok(t.inputSchema, "tool has an inputSchema");
    assert.equal(typeof t.execute, "function");
  }
  // zod defaults fill in when the model omits optional inputs
  assert.deepEqual(tools.blockchainiqEventRisk.inputSchema.parse({}), { days: 7, minImportance: 2 });
  assert.throws(() => tools.blockchainiqCoinResearch.inputSchema.parse({ coin: "" }));

  const result = await tools.blockchainiqMarketBrief.execute({}, {});
  assert.equal(result.ok, true);
  assert.equal(result.data.coins[0].symbol, "BTC");
});

test("tool execute returns structured errors instead of throwing", async () => {
  const { createBlockchainIQTools } = await import("../src/index.js");
  const tools = createBlockchainIQTools({ maxUsdPerCall: 0.001, fetchImpl: async () => jsonResponse({}) });
  const result = await tools.blockchainiqMarketBrief.execute({}, {});
  assert.equal(result.ok, false);
  assert.match(result.error, /exceeds BLOCKCHAINIQ_MAX_USD_PER_CALL/);
});
