// Offline test — exercises the adapter and renderer against a mock o1 payload
// built from the documented OpenAPI schema. No API key, no network, no Telegram.
//
//   node test.mjs
//
// Once you have a real key, replace MOCK with a live response:
//   curl -s "https://api.launch.o1.exchange/v1/tokens?chain_id=4663&sort=newest&limit=3" \
//     -H "x-api-key: $O1_KEY" > sample.json
//   then: node test.mjs sample.json

import { readFileSync } from "fs";
import { extractLaunches, normalizeEntry, buildMessage, socialsFromDetail, xKey, webKey } from "./watcher.js";

const MOCK = {
  data: [
    {
      chain_id: 4663,
      market: "standard",
      token: {
        address: "0x1EAe2a427c550F0CA459C3d3e99A7738d931A33c",
        name: "Mastering Elite Wealth",
        symbol: "MEW",
        decimals: 18,
        image_url: "https://example.com/mew.png",
      },
      launch: {
        creator_address: "0xde62B6580898EeD65D6765DF7BA8EdEA8621cA5d",
        suite: { id: "robinhood-standard", version: "1" },
        pool_id: "0x" + "1".repeat(64),
        quote: { address: "0x" + "2".repeat(40), symbol: "WETH", decimals: 18 },
        features: { allocations: false, vesting: false, editable_metadata: true },
        onchain: { transaction_hash: "0x" + "3".repeat(64), block_number: 123, finality: "confirmed" },
        created_at: new Date(Date.now() - 24_000).toISOString(),
      },
      market_data: {
        price: { quote: 5.4e-9, usd: 0.0000166 },
        market_cap: { quote: null, usd: 16600 },
        liquidity: { quote: null, usd: 4200 },
        activity: {
          "1h": { trades: 12, volume_quote_raw: "1000", volume_usd: 2400 },
          "6h": { trades: 12, volume_quote_raw: "1000", volume_usd: 2400 },
          "24h": { trades: 12, volume_quote_raw: "1000", volume_usd: 2400 },
          lifetime: { trades: 12, volume_quote_raw: "1000" },
        },
        last_trade_at: new Date().toISOString(),
        quote_price: { usd: 3100, updated_at: new Date().toISOString() },
        data_status: "fresh",
        observed_block: 123,
        confirmed_block: 123,
        updated_at: new Date().toISOString(),
      },
    },
    {
      // Minimal item: no market_data at all (brand new launch, nothing indexed yet)
      chain_id: 4663,
      market: "standard",
      token: { address: "0x" + "a".repeat(40), name: "Fresh Mint", symbol: "FRESH", decimals: 18 },
      launch: {
        creator_address: "0x" + "b".repeat(40),
        suite: { id: "robinhood-standard" },
        pool_id: "0x" + "4".repeat(64),
        quote: { address: "0x" + "2".repeat(40), symbol: "USDG", decimals: 6 },
        features: { allocations: false, vesting: false, editable_metadata: true },
        onchain: { finality: "observed" },
        created_at: new Date(Date.now() - 5_000).toISOString(),
      },
      market_data: null,
    },
    {
      // Stale/syncing market data — should surface the 🕑 line
      chain_id: 4663,
      market: "rwa",
      token: { address: "0x" + "c".repeat(40), name: "Stock Paired Thing", symbol: "SPT", decimals: 18 },
      launch: {
        creator_address: "0x" + "b".repeat(40),
        suite: { id: "robinhood-stock" },
        pool_id: "0x" + "5".repeat(64),
        quote: { address: "0x" + "6".repeat(40), symbol: "AAPLx", decimals: 18 },
        features: { allocations: true, vesting: true, editable_metadata: false },
        onchain: { finality: "observed" },
        created_at: new Date(Date.now() - 3_600_000).toISOString(),
      },
      market_data: {
        price: { quote: null, usd: null },
        market_cap: { quote: null, usd: null },
        liquidity: { quote: null, usd: 900 },
        activity: { "1h": { trades: 0, volume_quote_raw: "0", volume_usd: 0 }, "6h": {}, "24h": {}, lifetime: {} },
        last_trade_at: null,
        quote_price: { usd: null, updated_at: null },
        data_status: "syncing",
        observed_block: null,
        confirmed_block: null,
        updated_at: null,
      },
    },
    { token: { address: "not-an-address" }, launch: {} },   // must be rejected
    null,                                                    // must be rejected
  ],
  pagination: { next_cursor: null, has_more: false, limit: 25 },
  meta: { request_id: "req_test", generated_at: new Date().toISOString(), warnings: [] },
};

const payload = process.argv[2] ? JSON.parse(readFileSync(process.argv[2], "utf8")) : MOCK;

console.log("=== extractLaunches ===");
const items = extractLaunches(payload);
console.log(`  ${items.length} raw items`);

console.log("\n=== normalizeEntry ===");
const entries = [];
for (const raw of items) {
  const e = normalizeEntry(raw);
  if (!e) { console.log("  rejected (bad/missing address) — correct"); continue; }
  entries.push(e);
  console.log(`  $${e.symbol}  dev=${e.walletAddress?.slice(0, 10)}…  mc=${e.mcapUsd}  liq=${e.liquidityUsd}  quote=${e.quoteSymbol}  status=${e.dataStatus}`);
}

console.log("\n=== social key helpers ===");
console.log("  xKey('@Handle')            ->", xKey("@Handle"));
console.log("  webKey('https://WWW.a.io/') ->", webKey("https://WWW.a.io/"));
console.log("  x.com community ids differ ->",
  webKey("x.com/i/communities/111") !== webKey("x.com/i/communities/222") ? "OK" : "COLLISION (bad)");

console.log("\n=== socialsFromDetail (shape is UNVERIFIED — check against a real response) ===");
console.log(" ", JSON.stringify(socialsFromDetail({ data: { metadata: { x: "someone", website: "site.xyz", telegram: "https://t.me/chan" } } })));

console.log("\n=== rendered messages ===");
const info = { balanceEth: 0.05, funder: "0x" + "9".repeat(40), oldWallet: "No" };
const tw = { kolCount: 3, verified: true, followers: 1200, kolNames: ["alice", "bob"] };

console.log("\n--- full data + repeat flags ---");
console.log(buildMessage(entries[0], info, tw, {
  byDeployer: [{ sym: "OLD1", tok: "0xaaa" }],
  byFunder: [{ sym: "OLD2", tok: "0xbbb" }],
  byTwitter: [{ sym: "OLD3", tok: "0xccc" }],
  byWebsite: [],
  websiteShown: null,
}).text);

console.log("\n--- no market data, no enrichment, no flags ---");
console.log(buildMessage(entries[1], {}, {}, {}).text);

console.log("\n--- syncing market data ---");
console.log(buildMessage(entries[2], {}, {}, {}).text);
