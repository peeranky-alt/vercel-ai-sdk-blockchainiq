// Pure helpers: partner tag, prices, spend cap, config, and the
// pre-trade verdict. No imports, so everything here is unit-testable
// offline without a wallet, the network, or the AI SDK.

export const API_BASE = "https://www.blockchainiq.co/api/x402/v1";
export const DEFAULT_PARTNER_TAG = "peeranky";
export const DEFAULT_MAX_USD_PER_CALL = 0.1;

// Listed per-call prices (USDC) for the endpoints this package wraps.
// The live catalogue is free at API_BASE; these constants let us refuse
// an over-cap call *before* anything is signed or even requested.
export const PRICES_USD = Object.freeze({
  marketBrief: 0.01, // GET /brief
  eventRisk: 0.05, // GET /event-risk
  coinResearch: 0.05, // GET /research/{coin}
});

/** Append ?partner=<tag> to a path. Empty/null tag disables it. */
export function withPartner(path, tag = DEFAULT_PARTNER_TAG) {
  if (!tag) return path;
  const sep = path.includes("?") ? "&" : "?";
  return `${path}${sep}partner=${encodeURIComponent(tag)}`;
}

/** Partner tag also rides as a header, for servers that read it there. */
export function partnerHeaders(tag = DEFAULT_PARTNER_TAG) {
  return tag ? { "x-biq-partner": tag } : {};
}

/** "$0.05" -> 0.05 ; "free" -> 0 ; anything else -> null (never guess a price). */
export function parsePrice(price) {
  if (price === "free") return 0;
  const m = /^\$([0-9]+(?:\.[0-9]+)?)$/.exec(String(price ?? "").trim());
  return m ? Number(m[1]) : null;
}

export class SpendCapError extends Error {
  constructor(priceUsd, maxUsdPerCall) {
    super(
      `Refusing to pay $${priceUsd}: exceeds BLOCKCHAINIQ_MAX_USD_PER_CALL=$${maxUsdPerCall}. ` +
        `Raise the cap explicitly if this call is intended.`,
    );
    this.name = "SpendCapError";
    this.priceUsd = priceUsd;
    this.maxUsdPerCall = maxUsdPerCall;
  }
}

/** Throw SpendCapError when a known price is above the cap. Returns the price. */
export function assertWithinCap(priceUsd, maxUsdPerCall) {
  if (typeof priceUsd !== "number" || !Number.isFinite(priceUsd) || priceUsd < 0) {
    throw new Error(`Unknown price (${priceUsd}); refusing to sign for an unpriced call.`);
  }
  if (priceUsd > maxUsdPerCall) throw new SpendCapError(priceUsd, maxUsdPerCall);
  return priceUsd;
}

/**
 * Resolve configuration from explicit options, falling back to env vars.
 * Options win over env. `partnerTag: ""` (or env set to "") disables the tag;
 * leaving both unset keeps the default Listing Partner tag.
 */
export function resolveConfig(options = {}, env = process.env) {
  const pick = (opt, key) => (opt !== undefined ? opt : env[key]);

  const rawCap = pick(options.maxUsdPerCall, "BLOCKCHAINIQ_MAX_USD_PER_CALL");
  const maxUsdPerCall = rawCap === undefined || rawCap === "" ? DEFAULT_MAX_USD_PER_CALL : Number(rawCap);
  if (!Number.isFinite(maxUsdPerCall) || maxUsdPerCall < 0) {
    throw new Error(`BLOCKCHAINIQ_MAX_USD_PER_CALL must be a non-negative number (got: ${rawCap}).`);
  }

  const rawTag = pick(options.partnerTag, "BLOCKCHAINIQ_PARTNER_TAG");
  const partnerTag = rawTag === undefined ? DEFAULT_PARTNER_TAG : String(rawTag);

  const signer = String(pick(options.signer, "BLOCKCHAINIQ_SIGNER") ?? "").toLowerCase();
  if (signer && signer !== "binance" && signer !== "private-key") {
    throw new Error(`BLOCKCHAINIQ_SIGNER must be "binance" or "private-key" (got: ${signer}).`);
  }

  return {
    baseUrl: String(options.baseUrl ?? API_BASE).replace(/\/+$/, ""),
    maxUsdPerCall,
    partnerTag,
    signer: signer || "private-key",
    privateKey: pick(options.privateKey, "BLOCKCHAINIQ_PRIVATE_KEY") ?? env.AGENT_PRIVATE_KEY,
  };
}

/** Validate a coin id/symbol for /research/{coin}; returns it lower-cased. */
export function normalizeCoin(coin) {
  const c = String(coin ?? "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(c)) {
    throw new Error(`coin must be a slug like "bitcoin" or "btc" (got: ${JSON.stringify(coin)}).`);
  }
  return c;
}

// ---------------------------------------------------------------------------
// Pre-trade / market-context verdict
// ---------------------------------------------------------------------------

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const fmtPct = (v) => `${v > 0 ? "+" : ""}${v}%`;

/**
 * Combine a market brief and an event-risk payload into a GO / CAUTION / WAIT
 * verdict with human-readable reasons. Deterministic and side-effect free:
 * the same inputs always produce the same verdict, which is what makes it
 * testable and safe to show a model.
 *
 * Risk points (higher = more reason to wait):
 *   brief risk flag .................... +2 each
 *   BTC or ETH 24h move <= -5% ......... +3   (<= -2%: +1)
 *   BTC or ETH 24h move >= +8% ......... +2   (overheated / chase risk)
 *   every tracked coin red on 24h ...... +2   (majority red: +1)
 *   importance >= 3 event in window .... +3 each
 *   importance == 2 event in window .... +1 each
 * Verdict: score >= 5 -> WAIT, score >= 2 -> CAUTION, otherwise GO.
 * Missing data is itself a caution: an empty brief or event list scores +2,
 * so the tool never says GO on no evidence.
 */
export function assessMarketContext(brief, eventRisk) {
  const reasons = [];
  let score = 0;
  const add = (points, reason) => {
    score += points;
    reasons.push(reason);
  };

  const coins = Array.isArray(brief?.coins) ? brief.coins : [];
  const flags = Array.isArray(brief?.flags) ? brief.flags : [];
  const events = Array.isArray(eventRisk?.events) ? eventRisk.events : [];

  if (coins.length === 0) add(2, "Market brief returned no coin data; treating missing data as a caution.");
  if (!eventRisk || !Array.isArray(eventRisk.events)) {
    add(2, "Event-risk data unavailable; cannot rule out a market-moving event.");
  }

  for (const flag of flags) add(2, `Risk flag from brief: ${flag}`);

  for (const symbol of ["BTC", "ETH"]) {
    const coin = coins.find((c) => String(c?.symbol ?? "").toUpperCase() === symbol);
    const move = num(coin?.change24h);
    if (move === null) continue;
    if (move <= -5) add(3, `${symbol} is down ${fmtPct(move)} in 24h (sharp sell-off).`);
    else if (move <= -2) add(1, `${symbol} is down ${fmtPct(move)} in 24h.`);
    else if (move >= 8) add(2, `${symbol} is up ${fmtPct(move)} in 24h (overheated; chasing risk).`);
  }

  const moves = coins.map((c) => num(c?.change24h)).filter((v) => v !== null);
  if (moves.length >= 2) {
    const red = moves.filter((v) => v < 0).length;
    if (red === moves.length) add(2, `All ${moves.length} tracked coins are red on 24h (broad risk-off).`);
    else if (red > moves.length / 2) add(1, `${red}/${moves.length} tracked coins are red on 24h.`);
  }

  for (const event of events) {
    const importance = num(event?.importance) ?? 0;
    const when = [event?.date, event?.time ? `${event.time} ET` : null].filter(Boolean).join(" ");
    const label = `${event?.title ?? "Untitled event"}${when ? ` (${when})` : ""}`;
    if (importance >= 3) add(3, `High-importance event ahead: ${label}.`);
    else if (importance === 2) add(1, `Market event ahead: ${label}.`);
  }

  const verdict = score >= 5 ? "WAIT" : score >= 2 ? "CAUTION" : "GO";
  if (reasons.length === 0) {
    reasons.push("No risk flags, no sharp BTC/ETH move, breadth is not risk-off, and no important events in the window.");
  }

  return {
    verdict,
    score,
    reasons,
    asOf: brief?.asOf ?? null,
    coinsChecked: coins.map((c) => String(c?.symbol ?? "").toUpperCase()).filter(Boolean),
    eventsConsidered: events.length,
    disclaimer: "Market-context signal from paid data, not financial advice.",
  };
}
