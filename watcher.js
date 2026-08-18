// o1 Launchpad watcher → Telegram
// Ported from ponsLaunch. Same pipeline: poll → normalize → enrich → gate →
// broadcast. Only the data source changed.
//
//   🚀 $MEW 🌱 2m · 🤖 o1 · Robinhood
//   📈 MC: $16.6k · $0.0000166 💧 Liq: $4.2k
//   📊 1h: $2.4k vol · 12 trades
//   🤑 dev: 0x4476…Fd9e · 0.0500 ETH
//   🤝 funder: 0x1111…2222
//   ⏳ wallet 60d: No
//   🔁 REPEAT DEV — 2nd launch from this wallet: $OLD
//
//   Mastering Elite Wealth
//   CA: 0x5dF0…b1C8
//   explorer | o1 | gmgn
//   [🔵 Buy Fast on Based Bot 🔵]
//
// Source: o1's documented public API (https://docs.o1.exchange/launchpad/api).
//   GET https://api.launch.o1.exchange/v1/tokens?chain_id=4663&sort=newest&limit=50
//   header: x-api-key: o1_launch_<prefix>_<secret>
// Unlike pons there is no socials() contract call — the launchpad is not a pons
// deployment. The list response carries market data instead (market cap,
// liquidity, volume, trade counts, and a data_status freshness flag).
//
// Dedup is by token address. No npm dependencies — plain fetch, Node 18+.

import { readFileSync, writeFileSync, existsSync, realpathSync } from "fs";
import { fileURLToPath } from "url";

const config = JSON.parse(readFileSync(new URL("./config.json", import.meta.url), "utf8"));

const log = (...a) => console.log(new Date().toISOString(), ...a);
const X_RESERVED = new Set(["intent","i","home","search","share","hashtag","explore","notifications","messages"]);

// ─── Chain profiles ────────────────────────────────────────────
// o1 runs on Robinhood Chain (4663) and Base (8453). The bot can watch either or
// both: set config.chainIds to a list. config.chainId (singular) still works.
// Per-chain overrides go in config.chains, keyed by id, e.g.
//   "chains": { "8453": { "blockscoutUrl": "https://base.blockscout.com" } }
const CHAIN_DEFAULTS = {
  4663: { label: "Robinhood", blockscoutUrl: "https://robinhoodchain.blockscout.com", gmgnChain: "robinhood", nativeSymbol: "ETH" },
  8453: { label: "Base",      blockscoutUrl: "https://base.blockscout.com",           gmgnChain: "base",      nativeSymbol: "ETH" },
};
const CHAIN_IDS = (
  Array.isArray(config.chainIds) && config.chainIds.length
    ? config.chainIds
    : [config.chainId ?? 4663]
).map(Number).filter((n) => Number.isFinite(n));

export function chainProfile(chainId) {
  const id = Number(chainId);
  const base = CHAIN_DEFAULTS[id] || CHAIN_DEFAULTS[CHAIN_IDS[0]] || CHAIN_DEFAULTS[4663];
  // config.chain applies to every chain (legacy single-chain override);
  // config.chains[id] is per-chain and wins.
  return { ...base, ...(config.chain || {}), ...((config.chains || {})[String(id)] || {}) };
}
const PRIMARY_CHAIN_ID = CHAIN_IDS[0];
const O1_APP = (config.o1AppUrl || "https://launch.o1.exchange").replace(/\/+$/, "");

// ─── State (seen launch token addresses) ───────────────────────
function loadState() {
  if (existsSync(config.stateFile)) {
    try {
      const s = JSON.parse(readFileSync(config.stateFile, "utf8"));
      if (!Array.isArray(s.seenTokens)) s.seenTokens = [];
      return s;
    } catch {}
  }
  return { seenTokens: [], initialized: false };
}
function saveState(state) {
  state.seenTokens = state.seenTokens.slice(-4000);
  writeFileSync(config.stateFile, JSON.stringify(state));
}
const state = loadState();
const seen = new Set(state.seenTokens.map((t) => String(t).toLowerCase()));
function markSeen(token) {
  const k = String(token).toLowerCase();
  if (!seen.has(k)) { seen.add(k); state.seenTokens.push(k); }
}

// ─── Subscribers (any Telegram user who /start-ed) ─────────────
const subsFile = new URL("./subscribers.json", import.meta.url);
function loadSubs() {
  try { return new Set(JSON.parse(readFileSync(subsFile, "utf8"))); }
  catch { return new Set(); }
}
function saveSubs() { writeFileSync(subsFile, JSON.stringify([...subscribers])); }
const subscribers = loadSubs();
if (config.telegramChatId) subscribers.add(String(config.telegramChatId));
saveSubs();

// Who may run /announce and /subs. Defaults to the owner chat in config.
const ADMIN_IDS = new Set(
  (Array.isArray(config.adminChatIds) && config.adminChatIds.length
    ? config.adminChatIds
    : [config.telegramChatId]
  ).filter(Boolean).map(String)
);
function isAdmin(chatId) { return ADMIN_IDS.has(String(chatId)); }

// ─── Launch history (repeat dev / funder / social detection) ───
const fundersFile = new URL("./funders.json", import.meta.url);
const HISTORY_MAX_PER_KEY = 10;
const HISTORY_MAX_AGE_DAYS = 30;

function loadHistory() {
  try {
    const h = JSON.parse(readFileSync(fundersFile, "utf8"));
    return h && typeof h === "object" && !Array.isArray(h) ? h : {};
  } catch { return {}; }
}
const launchHistory = loadHistory();

function saveHistory() {
  const cutoff = Date.now() - HISTORY_MAX_AGE_DAYS * 86400_000;
  for (const [k, list] of Object.entries(launchHistory)) {
    const kept = Array.isArray(list)
      ? list.filter((r) => r && Number(r.at) >= cutoff).slice(-HISTORY_MAX_PER_KEY)
      : [];
    if (kept.length) launchHistory[k] = kept;
    else delete launchHistory[k];
  }
  writeFileSync(fundersFile, JSON.stringify(launchHistory));
}

function priorLaunches(addr) {
  if (!addr) return [];
  const list = launchHistory[String(addr).toLowerCase()];
  // Copy: recordLaunch pushes into the stored array, which would otherwise
  // mutate this snapshot and make a launch count itself as a prior launch.
  return Array.isArray(list) ? list.slice() : [];
}

// ─── Social reuse keys (FLAG ONLY — never suppresses a launch) ──
// Namespaced so they can never collide with a 0x address key.
// Websites key on host + path, NOT host alone: a lot of these tokens point at
// x.com/i/communities/<id>, and keying on the bare domain would flag every one
// of them as a repeat of every other.
export function xKey(handle) {
  const h = String(handle ?? "").trim().replace(/^@/, "").toLowerCase();
  return /^[a-z0-9_]{1,15}$/.test(h) ? `x:${h}` : null;
}

export function webKey(url) {
  let u = String(url ?? "").trim().toLowerCase();
  if (!u) return null;
  u = u.replace(/^https?:\/\//, "").replace(/^www\./, "");
  u = u.split("#")[0].split("?")[0].replace(/\/+$/, "");
  return u.includes(".") ? `web:${u}` : null;
}

function socialHistoryKeys(entry) {
  const links = entry?.socials?.VERIFIED_LINKS ?? {};
  const site = links.WEBSITE ?? null;
  return { x: xKey(getTwitterHandle(entry)), web: webKey(site) };
}

function recordSocialKeys(entry, keys) {
  const rec = { sym: entry.symbol, tok: entry.preToken, at: Date.now() };
  for (const k of [keys?.x, keys?.web]) {
    if (!k) continue;
    if (!Array.isArray(launchHistory[k])) launchHistory[k] = [];
    if (!launchHistory[k].some((r) => r.tok === rec.tok)) launchHistory[k].push(rec);
  }
  saveHistory();
}

function recordLaunch(entry, funder) {
  const rec = { sym: entry.symbol, tok: entry.preToken, at: Date.now() };
  for (const addr of [funder, entry.walletAddress]) {
    if (!addr) continue;
    const k = String(addr).toLowerCase();
    if (!Array.isArray(launchHistory[k])) launchHistory[k] = [];
    if (!launchHistory[k].some((r) => r.tok === rec.tok)) launchHistory[k].push(rec);
  }
  saveHistory();
}

function ordinal(n) {
  const s = ["th", "st", "nd", "rd"];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

// ─── Helpers ───────────────────────────────────────────────────
function esc(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function shortAddr(a) {
  return a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "?";
}
function truncate(s, n) {
  s = String(s ?? "").trim();
  return s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s;
}

const SOCIAL_META = {
  TWITTER:   { emoji: "\u{1F426}", label: "twitter" },
  WEBSITE:   { emoji: "\u{1F310}", label: "website" },
  TELEGRAM:  { emoji: "\u2708\uFE0F", label: "telegram" },
  DISCORD:   { emoji: "\u{1F4AC}", label: "discord" },
  FARCASTER: { emoji: "\u{1F7EA}", label: "farcaster" },
  GITHUB:    { emoji: "\u{1F419}", label: "github" },
  YOUTUBE:   { emoji: "\u25B6\uFE0F", label: "youtube" },
  INSTAGRAM: { emoji: "\u{1F4F7}", label: "instagram" },
  TIKTOK:    { emoji: "\u{1F3B5}", label: "tiktok" },
};

function usernameToUrl(platform, username) {
  const u = String(username).replace(/^@/, "");
  switch (platform) {
    case "TWITTER":  return `https://x.com/${u}`;
    case "TELEGRAM": return `https://t.me/${u}`;
    case "GITHUB":   return `https://github.com/${u}`;
    case "INSTAGRAM":return `https://instagram.com/${u}`;
    case "TIKTOK":   return `https://tiktok.com/@${u}`;
    case "YOUTUBE":  return `https://youtube.com/@${u}`;
    case "FARCASTER":return `https://warpcast.com/${u}`;
    default:         return null;
  }
}

function socialDisplay(platform, url) {
  if (platform === "WEBSITE") {
    return esc(url.replace(/^https?:\/\//, "").replace(/\/+$/, ""));
  }
  const tail = url.replace(/\/+$/, "").split("/").pop().replace(/^@/, "");
  return `@${esc(tail)}`;
}

function buildSocialsLines(socials) {
  if (!socials || typeof socials !== "object") return "";
  const links = socials.VERIFIED_LINKS && typeof socials.VERIFIED_LINKS === "object" ? socials.VERIFIED_LINKS : {};
  const usernames = socials.VERIFIED_USERNAMES && typeof socials.VERIFIED_USERNAMES === "object" ? socials.VERIFIED_USERNAMES : {};

  const seenP = new Set();
  let out = "";
  for (const [platform, url] of Object.entries(links)) {
    if (!url) continue;
    seenP.add(platform);
    const meta = SOCIAL_META[platform] || { emoji: "\u{1F517}", label: platform.toLowerCase() };
    out += `\n${meta.emoji} ${meta.label}: <a href="${esc(url)}">${socialDisplay(platform, url)}</a>`;
  }
  for (const [platform, username] of Object.entries(usernames)) {
    if (!username || seenP.has(platform)) continue;
    const url = usernameToUrl(platform, username);
    const meta = SOCIAL_META[platform] || { emoji: "\u{1F517}", label: platform.toLowerCase() };
    const shown = `@${esc(String(username).replace(/^@/, ""))}`;
    out += url
      ? `\n${meta.emoji} ${meta.label}: <a href="${esc(url)}">${shown}</a>`
      : `\n${meta.emoji} ${meta.label}: ${shown}`;
  }
  return out;
}

function hasSocials(entry) {
  const s = entry?.socials;
  if (!s || typeof s !== "object") return false;
  const links = s.VERIFIED_LINKS && typeof s.VERIFIED_LINKS === "object" ? s.VERIFIED_LINKS : {};
  const usernames = s.VERIFIED_USERNAMES && typeof s.VERIFIED_USERNAMES === "object" ? s.VERIFIED_USERNAMES : {};
  const nonEmpty = (o) => Object.values(o).some((v) => v != null && String(v).trim() !== "");
  return nonEmpty(links) || nonEmpty(usernames);
}

function fmtUsd(n) {
  if (n == null) return "?";
  if (n >= 1e6) return `$${(n / 1e6).toFixed(1)}m`;
  if (n >= 1e3) return `$${(n / 1e3).toFixed(1)}k`;
  return `$${Number(n).toFixed(0)}`;
}
function fmtPrice(p) {
  if (p == null) return null;
  if (p >= 1) return `$${p.toFixed(4)}`;
  return `$${Number(p).toPrecision(3)}`;
}
function ageString(launchedAt) {
  const t = new Date(launchedAt).getTime();
  if (!Number.isFinite(t)) return "?";
  const sec = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  return `${Math.floor(sec / 3600)}h`;
}
function fmtNum(n) {
  if (n == null) return "?";
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}m`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}

// ─── Twitter analysis (6551 OpenTwitter REST) ───────────────────
function getTwitterHandle(entry) {
  const s = entry.socials;
  if (!s || typeof s !== "object") return null;
  const link = s.VERIFIED_LINKS?.TWITTER;
  if (link) {
    const m = String(link).match(/(?:x\.com|twitter\.com)\/@?([A-Za-z0-9_]{1,15})/i);
    if (m && !X_RESERVED.has(m[1].toLowerCase())) return m[1];
  }
  const uname = s.VERIFIED_USERNAMES?.TWITTER;
  if (uname) return String(uname).replace(/^@/, "");
  return null;
}

async function analyzeTwitter(handle) {
  const out = { verified: null, followers: null, kolCount: null, kolNames: [] };
  if (!config.twitterToken || !handle) return out;
  const base = config.twitterBase || "https://ai.6551.io";
  const headers = {
    Authorization: `Bearer ${config.twitterToken}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  const post = async (path, body) => {
    const res = await fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
    if (!res.ok) { log(`opentwitter ${path} HTTP ${res.status}`); return null; }
    const j = await res.json();
    return j?.data ?? j;
  };
  try {
    const [info, kols] = await Promise.all([
      post("/open/twitter_user_info", { username: handle }),
      post("/open/twitter_kol_followers", { username: handle }),
    ]);
    if (info) {
      out.verified = info.verified ?? info.isBlueVerified ?? null;
      const f = info.followersCount ?? info.followers_count;
      if (f != null) out.followers = Number(f);
    }
    const list = Array.isArray(kols) ? kols : (kols?.list || kols?.kols || kols?.followers || kols?.data);
    if (Array.isArray(list)) {
      out.kolCount = list.length;
      out.kolNames = list.slice(0, 3)
        .map((k) => String(k?.screenName || k?.username || "").replace(/^@/, ""))
        .filter((n) => /^[A-Za-z0-9_]{1,15}$/.test(n));
    } else if (kols?.count != null) {
      out.kolCount = Number(kols.count);
    }
  } catch (e) {
    log("opentwitter error:", e.message);
  }
  return out;
}

// ─── Blockscout (Etherscan-compatible API, no key) ─────────────
async function blockscoutGet(params, chainId) {
  const url = `${chainProfile(chainId).blockscoutUrl}/api?${params}`;
  try {
    const res = await fetch(url, { headers: { accept: "application/json" } });
    return await res.json();
  } catch (e) {
    log("blockscout error:", e.message);
    return null;
  }
}

async function getDeployerInfo(address, chainId) {
  const out = { balanceEth: null, funder: null, oldWallet: null };
  if (!address) return out;

  const bal = await blockscoutGet(`module=account&action=balance&address=${address}`, chainId);
  if (bal?.result != null && /^\d+$/.test(String(bal.result))) {
    out.balanceEth = Number(BigInt(bal.result) / 10n ** 12n) / 1e6;
  }

  const txs = await blockscoutGet(`module=account&action=txlist&address=${address}&sort=asc&page=1&offset=1`, chainId);
  const first = Array.isArray(txs?.result) ? txs.result[0] : null;
  if (first) {
    if (first.to && first.to.toLowerCase() === address.toLowerCase() && first.from) out.funder = first.from;
    const ageDays = (Date.now() / 1000 - Number(first.timeStamp)) / 86400;
    out.oldWallet = ageDays >= (config.walletAgeDays ?? 60) ? "Yes" : "No";
  }
  return out;
}

// ─── Telegram ──────────────────────────────────────────────────
function buildKeyboard(token) {
  const ref = config.refCode || "";
  return {
    inline_keyboard: [
      [{ text: "🔵 Buy Fast on Based Bot 🔵", url: `https://t.me/based_eth_bot?start=r_${ref}_b_${token}` }],
    ],
  };
}

async function sendTelegram(chatId, text, keyboard) {
  const url = `https://api.telegram.org/bot${config.telegramBotToken}/sendMessage`;
  const body = { chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true, reply_markup: keyboard };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await res.json();
      if (data.ok) return true;
      if (data.error_code === 429) {
        const wait = (data.parameters?.retry_after ?? 5) * 1000;
        log(`telegram 429 — waiting ${wait}ms`);
        await new Promise((r) => setTimeout(r, wait));
        continue;
      }
      if (data.error_code === 403) {
        if (subscribers.delete(String(chatId))) saveSubs();
        log(`telegram 403 — removed subscriber ${chatId}`);
        return false;
      }
      log("telegram error:", JSON.stringify(data));
      return false;
    } catch (e) {
      log("telegram fetch error:", e.message);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  return false;
}

async function broadcast(text, keyboard) {
  let ok = 0;
  for (const chatId of [...subscribers]) {
    if (await sendTelegram(chatId, text, keyboard)) ok++;
    await new Promise((r) => setTimeout(r, 40));
  }
  return ok;
}

// ─── Message building ──────────────────────────────────────────
export function buildMessage(entry, info, tw, repeat) {
  const token = entry.preToken;
  const deployer = entry.walletAddress;
  const CH = chainProfile(entry.chainId);
  const bs = CH.blockscoutUrl;

  const priceStr = fmtPrice(entry.priceUsd);
  const mcPart = entry.mcapUsd != null ? fmtUsd(entry.mcapUsd) : "?";
  const liqPart = entry.liquidityUsd != null ? fmtUsd(entry.liquidityUsd) : "v4";
  const mcLine = `${mcPart}` + (priceStr ? ` · ${priceStr}` : "");

  // Market activity — o1 gives this in the list response, unlike pons.
  let actLine = "";
  if (entry.vol1hUsd != null || entry.trades1h != null) {
    const bits = [];
    if (entry.vol1hUsd != null) bits.push(`${fmtUsd(entry.vol1hUsd)} vol`);
    if (entry.trades1h != null) bits.push(`${entry.trades1h} trade${entry.trades1h === 1 ? "" : "s"}`);
    if (bits.length) actLine = `\n\u{1F4CA} 1h: ${bits.join(" · ")}`;
  }

  const pairLine = entry.quoteSymbol ? `\n\u{1F517} paired: <b>${esc(entry.quoteSymbol)}</b>` : "";

  const balLine = info?.balanceEth != null ? ` · <b>${info.balanceEth.toFixed(4)} ${esc(CH.nativeSymbol)}</b>` : "";
  const socialsLines = buildSocialsLines(entry.socials);

  let twLine = "";
  if (tw && (tw.kolCount != null || tw.verified != null || tw.followers != null)) {
    const parts = [];
    if (tw.kolCount != null) parts.push(`\u{1F9E0} <b>${tw.kolCount}</b> KOL follower${tw.kolCount === 1 ? "" : "s"}`);
    if (tw.verified) parts.push("\u2714\uFE0F verified");
    if (tw.followers != null) parts.push(`${fmtNum(tw.followers)} followers`);
    if (parts.length) twLine = `\n${parts.join(" \u00B7 ")}`;
    if (tw.kolNames && tw.kolNames.length) {
      twLine += `\n\u{1F31F} KOLs: ${tw.kolNames.map((n) => `<a href="https://x.com/${esc(n)}">@${esc(n)}</a>`).join(", ")}`;
    }
  }

  const funderLine = info?.funder
    ? `\n🤝 funder: <a href="${bs}/address/${info.funder}">${shortAddr(info.funder)}</a>`
    : "";
  const walletLine = info?.oldWallet != null
    ? `\n⏳ wallet ${config.walletAgeDays ?? 60}d: <b>${info.oldWallet}</b>`
    : "";

  // Repeat marks. byDeployer = same wallet again; byFunder = same money, new
  // wallet; byTwitter/byWebsite = recycled socials. All FLAGS, never gates.
  let repeatLine = "";
  const fmtPrev = (list) =>
    list.slice(-3).reverse().map((r) => `<a href="${bs}/token/${r.tok}">$${esc(r.sym)}</a>`).join(", ");
  if (repeat?.byDeployer?.length) {
    const n = repeat.byDeployer.length + 1;
    repeatLine += `\n\u{1F501} <b>REPEAT DEV</b> — ${ordinal(n)} launch from this wallet: ${fmtPrev(repeat.byDeployer)}`;
  }
  if (repeat?.byFunder?.length) {
    const c = repeat.byFunder.length;
    repeatLine += `\n\u26A0\uFE0F <b>SAME FUNDER</b> — ${c} other launch${c === 1 ? "" : "es"} from this funder: ${fmtPrev(repeat.byFunder)}`;
  }
  if (repeat?.byTwitter?.length) {
    const c = repeat.byTwitter.length;
    repeatLine += `\n\u{1F440} <b>X REUSED</b> — this X account already launched ${c} other token${c === 1 ? "" : "s"}: ${fmtPrev(repeat.byTwitter)}`;
  }
  if (repeat?.byWebsite?.length) {
    const c = repeat.byWebsite.length;
    const shown = repeat.websiteShown ? ` (${esc(truncate(repeat.websiteShown, 40))})` : "";
    repeatLine += `\n\u{1F440} <b>WEBSITE REUSED</b>${shown} — already used by ${c} other token${c === 1 ? "" : "s"}: ${fmtPrev(repeat.byWebsite)}`;
  }

  // o1 tells us when its own numbers are behind the chain. Worth surfacing —
  // a "syncing" market cap is a number you should not trade on.
  const staleLine = entry.dataStatus && entry.dataStatus !== "fresh"
    ? `\n\u{1F551} market data: <b>${esc(entry.dataStatus)}</b>` : "";

  const descLine = entry.description && entry.description.trim()
    ? `\n${esc(truncate(entry.description, 140))}` : "";

  // Note the || not ?? — an empty string in config must fall back to the chain
  // default, otherwise the URL comes out as "gmgn.ai//token/0x…".
  const gmgnChain = String(config.gmgnChain || CH.gmgnChain || "").trim();
  const gmgnRef = String(config.gmgnRef ?? "").trim();
  const links = [
    `<a href="${bs}/token/${token}">explorer</a>`,
    `<a href="${O1_APP}/token/${token}">o1</a>`,
    `<a href="https://gmgn.ai/${gmgnChain}/token/${gmgnRef ? `${gmgnRef}_` : ""}${token}">gmgn</a>`,
  ];

  const text =
    `🚀 <b>$${esc(entry.symbol)}</b> 🌱 ${ageString(entry.launchedAt)} · 🤖 <b>o1</b> · ${esc(CH.label)}\n` +
    `📈 MC: <b>${mcLine}</b> 💧 Liq: ${liqPart}` +
    actLine +
    pairLine +
    `\n🤑 dev: <a href="${bs}/address/${deployer}">${shortAddr(deployer)}</a>${balLine}` +
    socialsLines +
    twLine +
    funderLine +
    walletLine +
    repeatLine +
    staleLine +
    `\n\n<b>${esc(entry.name)}</b>${descLine}\n` +
    `CA: <code>${token}</code>\n` +
    links.join(" | ");

  return { token, deployer, text };
}

// ─── o1 Launchpad API adapter ───────────────────────────────────
// Response shape (GET /v1/tokens):
//   { data: [ { chain_id, market, token: {...}, launch: {...}, market_data: {...} } ],
//     pagination: { next_cursor, has_more, limit },
//     meta: { request_id, generated_at, warnings } }
export function extractLaunches(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.data)) return payload.data;
  for (const k of ["results", "items", "tokens", "launches"]) {
    const v = payload?.[k];
    if (Array.isArray(v)) return v;
    if (Array.isArray(v?.items)) return v.items;
  }
  return [];
}

// The /tokens list response carries NO socials. If a detail call is enabled
// (config.fetchSocials), socialsFromDetail maps whatever it returns; otherwise
// entries simply have empty socials and the social-reuse flags stay quiet.
export function socialsFromDetail(detail) {
  const links = {};
  const usernames = {};
  const src = detail?.data ?? detail ?? {};
  const meta = src.metadata ?? src.token?.metadata ?? src.token ?? src;
  const put = (platform, raw) => {
    const v = String(raw ?? "").trim();
    if (!v) return;
    if (/^https?:\/\//i.test(v)) { links[platform] = v; return; }
    // A bare domain is a link with the scheme missing, not a username.
    if (platform === "WEBSITE") { links[platform] = `https://${v}`; return; }
    usernames[platform] = v.replace(/^@/, "");
  };
  put("TWITTER", meta.x ?? meta.twitter ?? meta.x_url ?? meta.twitter_url);
  put("WEBSITE", meta.website ?? meta.website_url ?? meta.url);
  put("TELEGRAM", meta.telegram ?? meta.telegram_url);
  return { VERIFIED_LINKS: links, VERIFIED_USERNAMES: usernames };
}

// Map a raw o1 list item → the internal entry shape used downstream.
export function normalizeEntry(raw) {
  if (!raw || typeof raw !== "object") return null;
  const t = raw.token ?? {};
  const l = raw.launch ?? {};
  const m = raw.market_data ?? null;
  const token = t.address ?? raw.address ?? raw.tokenAddress;
  if (!token || !/^0x[0-9a-fA-F]{40}$/.test(String(token))) return null;

  const act1h = m?.activity?.["1h"] ?? null;

  return {
    preToken: String(token),
    walletAddress: l.creator_address ?? raw.creator_address ?? null,
    symbol: t.symbol ?? null,
    name: t.name ?? null,
    description: t.description ?? "",
    imageUrl: t.image_url ?? null,
    launchedAt: l.created_at ?? raw.created_at ?? Date.now(),
    pool: l.pool_id ?? null,                 // 32-byte v4 pool id, not an address
    quoteSymbol: l.quote?.symbol ?? null,
    quoteAddress: l.quote?.address ?? null,
    market: raw.market ?? null,              // "standard" | "rwa"
    chainId: raw.chain_id ?? PRIMARY_CHAIN_ID,
    txHash: l.onchain?.transaction_hash ?? null,
    finality: l.onchain?.finality ?? null,
    mcapUsd: m?.market_cap?.usd ?? null,
    priceUsd: m?.price?.usd ?? null,
    liquidityUsd: m?.liquidity?.usd ?? null,
    vol1hUsd: act1h?.volume_usd ?? null,
    trades1h: act1h?.trades ?? null,
    dataStatus: m?.data_status ?? null,
    socials: { VERIFIED_LINKS: {}, VERIFIED_USERNAMES: {} },
  };
}

// ─── Per-launch pipeline ────────────────────────────────────────
async function processEntry(raw, chainId) {
  const entry = normalizeEntry(raw);
  if (!entry) return;
  // Trust the poll's chain over the payload's, so a missing chain_id can't send
  // Blockscout lookups to the wrong explorer.
  if (chainId != null) entry.chainId = Number(chainId);

  if (!entry.walletAddress) {
    log(`skip ${entry.preToken} — no creator_address in API item`);
    return;
  }

  // Optional: one extra API call per launch to pull socials. Off by default —
  // it doubles your request count and the detail response shape is unverified.
  if (config.fetchSocials) {
    const detail = await apiGet(`/tokens/${entry.preToken}?chain_id=${entry.chainId}`);
    if (detail) entry.socials = socialsFromDetail(detail);
  }

  // Optional gate: only post launches that have socials. Off by default.
  if (config.requireSocials && !hasSocials(entry)) {
    log(`skip $${entry.symbol} — no socials`);
    return;
  }

  const handle = getTwitterHandle(entry);
  const [info, tw] = await Promise.all([
    getDeployerInfo(entry.walletAddress, entry.chainId),
    analyzeTwitter(handle),
  ]);

  // Repeat detection — read history BEFORE recording, or a launch counts itself.
  // o1's list response exposes only creator_address (no fee recipient), so this
  // is deployer + funder rather than the dev/fee pair used on pools.fun.
  const funder = info?.funder || null;
  const byDeployer = priorLaunches(entry.walletAddress);
  const devToks = new Set(byDeployer.map((r) => r.tok));
  const byFunder = priorLaunches(funder).filter((r) => !devToks.has(r.tok) && r.tok !== entry.preToken);
  recordLaunch(entry, funder);
  const repeat = { byDeployer, byFunder };

  // Social reuse — read BEFORE recording. FLAGS ONLY, never part of the gate.
  const socialKeys = socialHistoryKeys(entry);
  repeat.byTwitter = socialKeys.x ? priorLaunches(socialKeys.x).filter((r) => r.tok !== entry.preToken) : [];
  repeat.byWebsite = socialKeys.web ? priorLaunches(socialKeys.web).filter((r) => r.tok !== entry.preToken) : [];
  repeat.websiteShown = socialKeys.web ? socialKeys.web.replace(/^web:/, "") : null;
  recordSocialKeys(entry, socialKeys);

  // Gate: hide serial launchers. Counting this launch, if the same deployer
  // wallet OR its funder has produced more than maxLaunchesPerWallet launches,
  // skip it. byDeployer/byFunder are the PRIOR counts, so ">2 total" == "prior >= 2".
  const maxPerWallet = config.maxLaunchesPerWallet ?? 2;
  if (byDeployer.length >= maxPerWallet || byFunder.length >= maxPerWallet) {
    log(`skip $${entry.symbol} — repeat wallet (dev=${byDeployer.length + 1}, funder=${byFunder.length + 1}) > ${maxPerWallet} launches`);
    return;
  }

  // Optional gate: skip low-signal launches. Set config.minKolFollowers > 0 to enable.
  if (config.minKolFollowers > 0 && tw.kolCount != null && tw.kolCount < config.minKolFollowers) {
    log(`skip $${entry.symbol} — ${tw.kolCount} KOL followers < ${config.minKolFollowers}`);
    return;
  }

  // Optional gate: ignore dust launches. Set config.minLiquidityUsd > 0 to enable.
  if (config.minLiquidityUsd > 0 && entry.liquidityUsd != null && entry.liquidityUsd < config.minLiquidityUsd) {
    log(`skip $${entry.symbol} — liquidity ${entry.liquidityUsd} < ${config.minLiquidityUsd}`);
    return;
  }

  const msg = buildMessage(entry, info, tw, repeat);
  const sent = await broadcast(msg.text, buildKeyboard(msg.token));
  const flag = byDeployer.length || byFunder.length
    ? ` [repeat: dev=${byDeployer.length} funder=${byFunder.length}]` : "";
  log(`posted $${entry.symbol} to ${sent}/${subscribers.size} subs (${entry.preToken})${flag}`);
}

// ─── API client ────────────────────────────────────────────────
const API_BASE = (config.apiBase || "https://api.launch.o1.exchange/v1").replace(/\/+$/, "");

async function apiGet(path) {
  if (!config.apiKey) throw new Error("config.apiKey is empty — create one at launch.o1.exchange/developers");
  const url = `${API_BASE}${path}`;
  const res = await fetch(url, {
    headers: { accept: "application/json", "x-api-key": config.apiKey },
  });
  if (res.status === 429) {
    const wait = Number(res.headers.get("retry-after") ?? 5) * 1000;
    log(`o1 API 429 — backing off ${wait}ms`);
    await new Promise((r) => setTimeout(r, wait));
    return null;
  }
  if (!res.ok) {
    // o1 returns application/problem+json with a stable `code` field.
    let detail = "";
    try { const p = await res.json(); detail = ` ${p.code || ""} ${p.detail || ""}`.trim(); } catch {}
    throw new Error(`o1 API ${res.status}${detail ? ` — ${detail}` : ""}`);
  }
  return res.json();
}

// ─── Poll loop ─────────────────────────────────────────────────
async function pollChain(chainId) {
  const limit = Math.min(100, Math.max(1, Number(config.pageLimit ?? 50)));
  const market = config.market ?? "all";
  const payload = await apiGet(`/tokens?chain_id=${chainId}&sort=newest&market=${market}&limit=${limit}`);
  if (!payload) return; // rate-limited this tick
  const launches = extractLaunches(payload);

  // Dedup key is chain-scoped: the same address can exist on both chains.
  const withTok = launches
    .map((raw) => {
      const addr = String(normalizeEntry(raw)?.preToken || "").toLowerCase();
      return { raw, tok: addr ? `${chainId}:${addr}` : "" };
    })
    .filter((x) => x.tok);

  if (!withTok.length) return;

  if (!state.initialized) {
    for (const x of withTok) markSeen(x.tok);
    log(`initialized chain ${chainId} — ${withTok.length} existing o1 launches marked as seen`);
    return;
  }

  // API is newest-first; post oldest of the fresh batch first.
  const fresh = withTok.filter((x) => !seen.has(x.tok)).reverse();
  for (const x of fresh) {
    markSeen(x.tok);
    saveState(state);
    try {
      await processEntry(x.raw, chainId);
    } catch (e) {
      log(`error processing ${x.tok}: ${e.message}`);
    }
  }
}

async function poll() {
  for (const chainId of CHAIN_IDS) {
    try {
      await pollChain(chainId);
    } catch (e) {
      log(`poll error (chain ${chainId}): ${e.message}`);
    }
  }
  // Only flip initialized once EVERY chain has had its first pass, or the
  // second chain would post its whole first page as "new".
  if (!state.initialized) state.initialized = true;
  saveState(state);
}

// ─── Command listener ──────────────────────────────────────────
let updateOffset = 0;
async function pollCommands() {
  const url = `https://api.telegram.org/bot${config.telegramBotToken}/getUpdates?timeout=30&offset=${updateOffset}`;
  let data;
  try {
    const res = await fetch(url);
    data = await res.json();
  } catch (e) {
    log("getUpdates error:", e.message);
    await new Promise((r) => setTimeout(r, 3000));
    return;
  }
  if (!data.ok || !Array.isArray(data.result)) {
    if (data && data.error_code === 409) {
      log("getUpdates 409 conflict — another instance is polling this bot token");
      await new Promise((r) => setTimeout(r, 5000));
    }
    return;
  }
  for (const upd of data.result) {
    updateOffset = upd.update_id + 1;
    const m = upd.message;
    if (!m || !m.text) continue;
    const chatId = String(m.chat.id);
    const raw = m.text.trim();
    const cmd = raw.toLowerCase().split(/\s+/)[0].split("@")[0];
    const sp = raw.search(/\s/);
    const arg = sp === -1 ? "" : raw.slice(sp + 1).trim();

    if (cmd === "/start") {
      if (!subscribers.has(chatId)) { subscribers.add(chatId); saveSubs(); log(`new subscriber ${chatId}`); }
      const note = String(config.welcomeMessage ?? "").trim();
      await sendTelegram(chatId,
        `\u2705 Subscribed. You'll get every new <b>o1 Launchpad</b> token on ${esc(CHAIN_IDS.map((c) => chainProfile(c).label).join(" + "))} here.\nSend /stop to unsubscribe.` +
        (note ? `\n\n${note}` : ""));
    } else if (cmd === "/stop") {
      if (subscribers.delete(chatId)) saveSubs();
      await sendTelegram(chatId, "\u{1F6D1} Unsubscribed. Send /start to resume.");
    } else if (cmd === "/announce") {
      if (!isAdmin(chatId)) { log(`ignored /announce from non-admin ${chatId}`); continue; }
      if (!arg) {
        await sendTelegram(chatId, "Usage: <code>/announce your message here</code>\nHTML tags like &lt;b&gt; are allowed.");
        continue;
      }
      const text = `\u{1F4E2} <b>Announcement</b>\n\n${arg}`;
      const sent = await broadcast(text, null);
      log(`announce sent to ${sent}/${subscribers.size} subs`);
      await sendTelegram(chatId, `\u2705 Announcement sent to <b>${sent}</b>/${subscribers.size} subscriber(s).`);
    } else if (cmd === "/subs") {
      if (!isAdmin(chatId)) continue;
      await sendTelegram(chatId, `\u{1F465} <b>${subscribers.size}</b> subscriber(s).`);
    }
  }
}

// ─── Main ──────────────────────────────────────────────────────
let runDirectly = false;
try {
  runDirectly = !!process.argv[1] &&
    realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
} catch { runDirectly = false; }
// pm2 runs the script through its own wrapper (ProcessContainerFork.js), so
// process.argv[1] is that wrapper — not watcher.js — and the check above is
// false. pm2 sets pm_id in the child, so treat a pm2 launch as "run directly".
if (process.env.pm_id !== undefined) runDirectly = true;
if (runDirectly) {
  if (!config.apiKey) {
    log("FATAL: config.apiKey is empty. Create a key at https://launch.o1.exchange/developers (scope: tokens:read) and put it in config.json.");
    process.exit(1);
  }
  log(`watcher started — o1 launches on ${CHAIN_IDS.map((c) => `${chainProfile(c).label} (${c})`).join(", ")}, poll=${config.pollSeconds}s, ${subscribers.size} subscriber(s)`);

  (async function feedLoop() {
    for (;;) {
      try {
        await poll();
      } catch (e) {
        log("poll error:", e.message);
      }
      await new Promise((r) => setTimeout(r, (config.pollSeconds ?? 10) * 1000));
    }
  })();

  (async function commandLoop() {
    for (;;) {
      await pollCommands();
    }
  })();
}
