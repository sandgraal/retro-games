import { describe, it, expect, vi } from "vitest";
import {
  resolveMarketplaceId,
  createTokenProvider,
  buildBrowseUrl,
  extractPriceCents,
  fetchEbayPrice,
  buildSnapshot,
  median,
  SkipEbayPriceError,
} from "../scripts/update-ebay-prices.cjs";

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

const game = {
  key: "chrono trigger___snes",
  name: "Chrono Trigger",
  platform: "SNES",
  regionCodes: ["NTSC"],
};

describe("update-ebay-prices (Browse API)", () => {
  it("maps legacy GLOBAL-IDs to Browse marketplace IDs", () => {
    expect(resolveMarketplaceId("EBAY-US")).toBe("EBAY_US");
    expect(resolveMarketplaceId("EBAY-GB")).toBe("EBAY_GB");
    expect(resolveMarketplaceId("EBAY-ENCA")).toBe("EBAY_CA");
    expect(resolveMarketplaceId(undefined)).toBe("EBAY_US");
  });

  it("builds a Browse search URL for fixed-price USD listings", () => {
    const url = new URL(buildBrowseUrl(game));
    expect(url.origin + url.pathname).toBe(
      "https://api.ebay.com/buy/browse/v1/item_summary/search"
    );
    expect(url.searchParams.get("q")).toBe("Chrono Trigger SNES");
    expect(url.searchParams.get("filter")).toBe(
      "buyingOptions:{FIXED_PRICE},priceCurrency:USD"
    );
    expect(url.searchParams.get("limit")).toBe("50");
  });

  it("extracts USD prices in cents and ignores other currencies", () => {
    const cents = extractPriceCents({
      itemSummaries: [
        { price: { value: "49.99", currency: "USD" } },
        { price: { value: "30.00", currency: "GBP" } },
        { price: { value: "60.01", currency: "USD" } },
        {},
      ],
    });
    expect(cents).toEqual([4999, 6001]);
    expect(median(cents)).toBe(5500);
  });

  it("requests a client-credentials token once and reuses it", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ access_token: "tok-1", expires_in: 7200 })
    );
    let clock = 0;
    const getToken = createTokenProvider("app", "cert", fetchImpl, () => clock);

    expect(await getToken()).toBe("tok-1");
    expect(await getToken()).toBe("tok-1");
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("https://api.ebay.com/identity/v1/oauth2/token");
    expect(init.headers.Authorization).toBe(
      `Basic ${Buffer.from("app:cert").toString("base64")}`
    );
    const body = new URLSearchParams(init.body);
    expect(body.get("grant_type")).toBe("client_credentials");
    expect(body.get("scope")).toBe("https://api.ebay.com/oauth/api_scope");

    clock = 7200 * 1000; // past expiry -> refresh
    await getToken();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("surfaces OAuth failures", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ error: "invalid_client" }, 401));
    const getToken = createTokenProvider("app", "bad", fetchImpl);
    await expect(getToken()).rejects.toThrow(/OAuth token request failed \(401\)/);
  });

  it("fetches a median asking price with bearer token and marketplace header", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        itemSummaries: [
          { price: { value: "40.00", currency: "USD" } },
          { price: { value: "50.00", currency: "USD" } },
          { price: { value: "90.00", currency: "USD" } },
        ],
      })
    );
    const result = await fetchEbayPrice(game, {
      getToken: async () => "tok-1",
      marketplaceId: "EBAY_US",
      fetchImpl,
    });
    expect(result).toEqual({ price_cents: 5000, sampleSize: 3 });
    const [, init] = fetchImpl.mock.calls[0];
    expect(init.headers.Authorization).toBe("Bearer tok-1");
    expect(init.headers["X-EBAY-C-MARKETPLACE-ID"]).toBe("EBAY_US");
  });

  it("skips games with no listings", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ total: 0 }));
    await expect(
      fetchEbayPrice(game, {
        getToken: async () => "t",
        marketplaceId: "EBAY_US",
        fetchImpl,
      })
    ).rejects.toBeInstanceOf(SkipEbayPriceError);
  });

  it("throws on Browse API errors", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ errors: [{ errorId: 1001 }] }, 401)
    );
    await expect(
      fetchEbayPrice(game, {
        getToken: async () => "t",
        marketplaceId: "EBAY_US",
        fetchImpl,
      })
    ).rejects.toThrow(/Browse request failed \(401\)/);
  });

  it("labels snapshots as active-listing prices", () => {
    const snapshot = buildSnapshot(game, 5000, 3);
    expect(snapshot.source).toBe("ebay");
    expect(snapshot.loose_price_cents).toBe(5000);
    expect(snapshot.metadata.ebay_price_basis).toBe("active_listing_median");
  });
});
