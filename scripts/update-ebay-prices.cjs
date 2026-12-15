#!/usr/bin/env node
const path = require("path");
const {
  loadEnv,
  ensureFileExists,
  readGames,
  readCache,
  writeCache,
  hoursSince,
  ensureFetch,
  normalizeRefreshHours,
} = require("./shared/ingestion.cjs");

const ROOT = path.resolve(__dirname, "..");
const CSV_PATH = path.join(ROOT, "games.csv");
const CACHE_PATH = path.join(ROOT, "data", "ebay-price-cache.json");
const DEFAULT_REFRESH_HOURS = 24;
const CACHE_HISTORY_LIMIT = 64;
const REQUEST_DELAY_MS = 850;
const SOURCE = "ebay";
// eBay decommissioned the Finding API (findCompletedItems) on 2025-02-05.
// Sold-item data now lives behind the Limited Release Marketplace Insights API,
// so this script uses the Browse API and records the median *asking* price of
// active fixed-price listings instead.
const EBAY_TOKEN_ENDPOINT = "https://api.ebay.com/identity/v1/oauth2/token";
const EBAY_BROWSE_ENDPOINT = "https://api.ebay.com/buy/browse/v1/item_summary/search";
const EBAY_OAUTH_SCOPE = "https://api.ebay.com/oauth/api_scope";
const EBAY_RESULT_LIMIT = 50;
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const PRICE_BASIS = "active_listing_median";

class SkipEbayPriceError extends Error {
  constructor(message) {
    super(message);
    this.name = "SkipEbayPriceError";
    this.isSkip = true;
  }
}

function parseArgs(argv) {
  const options = {
    limit: Infinity,
    filter: null,
    force: false,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--limit" && argv[i + 1]) {
      options.limit = Number.parseInt(argv[i + 1], 10);
      i += 1;
    } else if (arg === "--filter" && argv[i + 1]) {
      options.filter = argv[i + 1].toLowerCase();
      i += 1;
    } else if (arg === "--force") {
      options.force = true;
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    }
  }
  if (!Number.isFinite(options.limit) || options.limit <= 0) {
    options.limit = Infinity;
  }
  return options;
}

function resolvePrimaryRegion(game) {
  if (Array.isArray(game.regionCodes) && game.regionCodes.length) {
    if (game.regionCodes.includes("NTSC")) return "NTSC";
    if (game.regionCodes.includes("PAL")) return "PAL";
    if (game.regionCodes.includes("JPN")) return "JPN";
  }
  return "NTSC";
}

function buildSearchQuery(game) {
  return [game.name, game.platform].filter(Boolean).join(" ");
}

function toCents(value) {
  const numeric = Number.parseFloat(value);
  if (!Number.isFinite(numeric)) return null;
  return Math.round(numeric * 100);
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) {
    return Math.round((sorted[mid - 1] + sorted[mid]) / 2);
  }
  return sorted[mid];
}

/**
 * Map a legacy Finding API GLOBAL-ID (e.g. "EBAY-US") to a Browse API
 * marketplace ID (e.g. "EBAY_US"). EBAY_MARKETPLACE_ID overrides this.
 */
function resolveMarketplaceId(globalId) {
  const value = String(globalId || "EBAY-US")
    .trim()
    .toUpperCase();
  const LEGACY_MAP = {
    "EBAY-ENCA": "EBAY_CA",
    "EBAY-FRCA": "EBAY_CA",
    "EBAY-MOTOR": "EBAY_MOTORS",
  };
  if (LEGACY_MAP[value]) return LEGACY_MAP[value];
  return value.replace(/-/g, "_");
}

/**
 * Returns a function that yields a cached application access token
 * (OAuth client credentials grant), refreshing it shortly before expiry.
 */
function createTokenProvider(appId, certId, fetchImpl, now = () => Date.now()) {
  let cached = null;
  return async function getToken() {
    if (cached && cached.expiresAt - TOKEN_REFRESH_MARGIN_MS > now()) {
      return cached.token;
    }
    const basic = Buffer.from(`${appId}:${certId}`).toString("base64");
    const response = await fetchImpl(EBAY_TOKEN_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        scope: EBAY_OAUTH_SCOPE,
      }).toString(),
    });
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`eBay OAuth token request failed (${response.status}): ${text}`);
    }
    const payload = await response.json();
    if (!payload?.access_token) {
      throw new Error("eBay OAuth response did not include an access_token");
    }
    const ttlMs = Number(payload.expires_in || 0) * 1000;
    cached = { token: payload.access_token, expiresAt: now() + ttlMs };
    return cached.token;
  };
}

function buildBrowseUrl(game, currency = "USD") {
  const params = new URLSearchParams({
    q: buildSearchQuery(game),
    limit: String(EBAY_RESULT_LIMIT),
    filter: `buyingOptions:{FIXED_PRICE},priceCurrency:${currency}`,
  });
  return `${EBAY_BROWSE_ENDPOINT}?${params.toString()}`;
}

function extractPriceCents(payload, currency = "USD") {
  const items = Array.isArray(payload?.itemSummaries) ? payload.itemSummaries : [];
  return items
    .map((item) => item?.price)
    .filter((price) => price && price.currency === currency)
    .map((price) => toCents(price.value))
    .filter((value) => Number.isFinite(value));
}

async function fetchEbayPrice(game, { getToken, marketplaceId, fetchImpl }) {
  const token = await getToken();
  const response = await fetchImpl(buildBrowseUrl(game), {
    headers: {
      accept: "application/json",
      Authorization: `Bearer ${token}`,
      "X-EBAY-C-MARKETPLACE-ID": marketplaceId,
    },
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`eBay Browse request failed (${response.status}): ${text}`);
  }
  const payload = await response.json();
  const cents = extractPriceCents(payload);
  const selected = median(cents);
  if (!Number.isFinite(selected)) {
    throw new SkipEbayPriceError(
      `No active USD listings found (marketplace=${marketplaceId}); skipping`
    );
  }
  return { price_cents: selected, sampleSize: cents.length };
}

function updateCacheRecord(cache, snapshot) {
  const key = snapshot.game_key;
  const entry = cache[key] || {
    key,
    name: snapshot.game_name,
    platform: snapshot.platform,
  };
  const history = Array.isArray(entry.snapshots) ? entry.snapshots : [];
  history.push({
    snapshot_date: snapshot.snapshot_date,
    loose_price_cents: snapshot.loose_price_cents,
    cib_price_cents: snapshot.cib_price_cents,
    new_price_cents: snapshot.new_price_cents,
  });
  entry.snapshots = history.slice(-CACHE_HISTORY_LIMIT);
  entry.lastFetched = snapshot.fetched_at;
  entry.source = snapshot.source;
  cache[key] = entry;
}

async function persistSnapshotSupabase(snapshot, endpoint, serviceKey) {
  if (!endpoint || !serviceKey) return false;
  const fetchImpl = await ensureFetch();
  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      "Content-Type": "application/json",
      Prefer: "resolution=ignore-duplicates",
    },
    body: JSON.stringify(snapshot),
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Supabase insert failed (${response.status}): ${text}`);
  }
  return true;
}

function multiplyPrice(value, factor) {
  if (!Number.isFinite(value) || !Number.isFinite(factor)) return null;
  return Math.round(value * factor);
}

async function persistVariantPricesSupabase(game, snapshot, endpoint, serviceKey) {
  if (!endpoint || !serviceKey) return false;
  const fetchImpl = await ensureFetch();
  const regions = Array.isArray(game.regionCodes) ? game.regionCodes : [];
  const baseRegion = snapshot.region_code || resolvePrimaryRegion(game);
  const variants = regions.filter((code) => code && code !== baseRegion);
  if (!variants.length) return false;
  const REGION_FACTORS = {
    NTSC: { loose: 1, cib: 1, new: 1 },
    PAL: { loose: 1.12, cib: 1.1, new: 1.15 },
    JPN: { loose: 0.85, cib: 0.88, new: 0.92 },
  };
  const payload = variants.map((code) => {
    const factors = REGION_FACTORS[code] || REGION_FACTORS.NTSC;
    return {
      game_key: game.key,
      region_code: code,
      currency: snapshot.currency,
      loose_price_cents: multiplyPrice(snapshot.loose_price_cents, factors.loose),
      cib_price_cents: multiplyPrice(snapshot.cib_price_cents, factors.cib),
      new_price_cents: multiplyPrice(snapshot.new_price_cents, factors.new),
      source: snapshot.source,
      snapshot_date: snapshot.snapshot_date,
    };
  });
  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      "Content-Type": "application/json",
      Prefer: "resolution=merge-duplicates",
    },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Variant upsert failed (${response.status}): ${text}`);
  }
  return true;
}

function selectGames(games, cache, options, refreshHours) {
  const decorated = games.map((game) => {
    const cached = cache[game.key];
    return {
      ...game,
      lastFetched: cached?.lastFetched || null,
      ageHours: hoursSince(cached?.lastFetched || 0),
    };
  });
  const candidates = decorated
    .filter((entry) => options.force || entry.ageHours >= refreshHours)
    .sort((a, b) => {
      if (!a.lastFetched && b.lastFetched) return -1;
      if (!b.lastFetched && a.lastFetched) return 1;
      return a.ageHours - b.ageHours;
    });
  if (!candidates.length && !options.force) {
    console.log(
      `All tracked games were refreshed in the last ${refreshHours}h. Pass --force to override.`
    );
  }
  return candidates.slice(0, options.limit === Infinity ? undefined : options.limit);
}

async function sleep(ms) {
  if (!ms) return;
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function buildSnapshot(game, cents, sampleSize) {
  const now = new Date();
  return {
    game_key: game.key,
    game_name: game.name,
    platform: game.platform,
    currency: "USD",
    loose_price_cents: cents,
    cib_price_cents: null,
    new_price_cents: null,
    source: SOURCE,
    snapshot_date: now.toISOString().slice(0, 10),
    fetched_at: now.toISOString(),
    region_code: resolvePrimaryRegion(game),
    metadata: {
      ebay_sample_size: sampleSize,
      ebay_price_basis: PRICE_BASIS,
      region_inferred: resolvePrimaryRegion(game),
    },
  };
}

async function main() {
  loadEnv(ROOT);
  const options = parseArgs(process.argv.slice(2));
  ensureFileExists(CSV_PATH, "games.csv");
  const ebayAppId = (process.env.EBAY_APP_ID || "").trim();
  if (!ebayAppId) {
    console.error("❌ EBAY_APP_ID missing. Update your .env file.");
    process.exit(1);
  }
  const ebayCertId = (process.env.EBAY_CERT_ID || "").trim();
  if (!ebayCertId) {
    console.error(
      "❌ EBAY_CERT_ID missing. The Browse API needs it for OAuth. Update your .env file."
    );
    process.exit(1);
  }
  const marketplaceId = (
    process.env.EBAY_MARKETPLACE_ID || resolveMarketplaceId(process.env.EBAY_GLOBAL_ID)
  ).trim();
  const fetchImpl = await ensureFetch();
  const getToken = createTokenProvider(ebayAppId, ebayCertId, fetchImpl);
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  const supabaseUrl = (process.env.SUPABASE_URL || "").trim();
  const supabaseEndpoint = supabaseUrl
    ? `${supabaseUrl.replace(/\/$/, "")}/rest/v1/game_price_snapshots`
    : null;
  const variantEndpoint = supabaseUrl
    ? `${supabaseUrl.replace(/\/$/, "")}/rest/v1/game_variant_prices`
    : null;
  const refreshHours = normalizeRefreshHours(
    process.env.EBAY_REFRESH_HOURS,
    DEFAULT_REFRESH_HOURS
  );

  const games = readGames(CSV_PATH, options.filter);
  const cache = readCache(CACHE_PATH);
  const targets = selectGames(games, cache, options, refreshHours);
  if (!targets.length) {
    console.log("No games selected for refresh.");
    return;
  }

  console.log(
    `Fetching eBay active listings for ${targets.length} game(s).${options.dryRun ? " (dry run)" : ""}`
  );
  let success = 0;
  let failures = 0;
  let skipped = 0;
  for (const game of targets) {
    try {
      const { price_cents: cents, sampleSize } = await fetchEbayPrice(game, {
        getToken,
        marketplaceId,
        fetchImpl,
      });
      const snapshot = buildSnapshot(game, cents, sampleSize);
      updateCacheRecord(cache, snapshot);
      if (!options.dryRun) {
        await persistSnapshotSupabase(snapshot, supabaseEndpoint, serviceKey);
        await persistVariantPricesSupabase(game, snapshot, variantEndpoint, serviceKey);
      }
      success += 1;
      console.log(
        `✅ ${game.name} [${game.platform}] – Median asking $${(cents / 100).toFixed(2)} (${sampleSize})`
      );
    } catch (err) {
      if (err instanceof SkipEbayPriceError || err?.isSkip) {
        skipped += 1;
        console.info(`ℹ️  ${game.name} [${game.platform}] skipped: ${err.message}`);
      } else {
        failures += 1;
        console.warn(`⚠️  ${game.name} [${game.platform}] failed: ${err.message}`);
      }
    }
    await sleep(REQUEST_DELAY_MS);
  }

  if (!options.dryRun) {
    writeCache(CACHE_PATH, cache);
  }
  console.log(`Done. ${success} succeeded, ${failures} failed, ${skipped} skipped.`);
  if (failures > 0 && success === 0) {
    // Every request errored (bad credentials, API outage, retired endpoint).
    // Fail the job so the workflow opens an issue instead of reporting green.
    console.error("❌ Every eBay request failed; exiting with an error.");
    process.exitCode = 1;
  }
}

module.exports = {
  parseArgs,
  buildSearchQuery,
  median,
  resolveMarketplaceId,
  createTokenProvider,
  buildBrowseUrl,
  extractPriceCents,
  fetchEbayPrice,
  buildSnapshot,
  SkipEbayPriceError,
};

if (require.main === module) {
  main().catch((err) => {
    console.error("❌ Unexpected error", err);
    process.exit(1);
  });
}
