// Data sources. All free, no API keys:
//   GoPlus      contract security (honeypot, taxes, owner powers, holders, LP lock)
//   RugCheck    Solana: insider wallets, LP lock, "already rugged", creator history
//   honeypot.is fallback on Ethereum, BSC and Base when GoPlus doesn't answer or has no data
//   DexScreener price, liquidity, pair age, links
// A failed lookup must never read as "no risk found", so every source reports failure explicitly.
import { normAddr, firstVal } from './util.js';

export const CHAINID = { ethereum: 1, bsc: 56, base: 8453, polygon: 137, arbitrum: 42161, optimism: 10, avalanche: 43114 };
export const SUPPORTED_CHAINS = new Set(['solana', ...Object.keys(CHAINID)]);
const UA = 'telegram-rug-checker (+https://github.com/Balance0014/telegram-rug-checker)';

export async function fetchJSON(url, opts = {}, ms = 8000) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  try {
    const r = await fetch(url, { ...opts, headers: { 'user-agent': UA, ...(opts.headers || {}) }, signal: c.signal });
    return await r.json();
  } finally { clearTimeout(t); }
}

const kvGet = (env, k) => env.KV.get(k).catch(() => null);
const kvPut = (env, k, v, ttl) => env.KV.put(k, v, { expirationTtl: ttl }).catch(() => {});

// Breakers. KV won't store anything for less than 60 seconds, so the end time lives in the value
// and the key just expires a little later.
export async function breakerOpen(env, name, now = Date.now()) {
  const v = await kvGet(env, 'cb:' + name);
  return !!v && +v > now;
}
const openBreaker = (env, name, ms) => kvPut(env, 'cb:' + name, String(Date.now() + ms), 60);

// Timeouts are kept short because the whole check (DexScreener, then GoPlus and RugCheck, then
// honeypot.is) has to finish inside the 30 seconds a Worker gets after answering the webhook:
// at most 6 + 6 + 8 + 5 = 25 seconds, leaving time to send the card.
//
// GoPlus rate-limits calls without a key. When it times out, rate-limits (code 4029) or has a server
// error (5000), a 30-second breaker stops further calls, and the caller falls back to honeypot.is.
// Codes 2 (data still syncing) and 2021 (contract not found) mean "no data yet", like an empty result.
// Any other error code fails this lookup only.
// Only complete answers are cached (10 minutes); a failure is never cached as "no data".
const GOPLUS_BUSY = new Set([4029, 5000]);
const GOPLUS_NO_DATA = new Set([2, 2021]);
export async function goPlusSec(env, token, chain, isSol) {
  if (!isSol && !CHAINID[chain]) return { result: null, failed: false };
  const ckey = `gp:${chain}:${normAddr(token)}`;
  const cached = await kvGet(env, ckey);
  if (cached) { try { return { result: JSON.parse(cached), failed: false }; } catch {} }
  if (await breakerOpen(env, 'goplus')) return { result: null, failed: true };

  const url = isSol
    ? `https://api.gopluslabs.io/api/v1/solana/token_security?contract_addresses=${token}`
    : `https://api.gopluslabs.io/api/v1/token_security/${CHAINID[chain]}?contract_addresses=${token.toLowerCase()}`;
  const start = Date.now();
  for (let i = 0; i < 2; i++) {
    const r = await fetchJSON(url, {}, i ? 4000 : 8000).catch(() => null);
    if (r === null || GOPLUS_BUSY.has(r.code)) {
      await openBreaker(env, 'goplus', 30000);
      return { result: null, failed: true };
    }
    if (r.code !== undefined && r.code !== 1 && !GOPLUS_NO_DATA.has(r.code)) return { result: null, failed: true };
    const v = GOPLUS_NO_DATA.has(r.code) ? null : firstVal(r.result);
    if (v && Object.keys(v).length) { await kvPut(env, ckey, JSON.stringify(v), 600); return { result: v, failed: false }; }
    // Healthy answer but the token isn't indexed yet: if it came back fast, try once more (with a
    // shorter timeout, so GoPlus never takes more than 8 seconds in all), then report "no data".
    if (i > 0 || Date.now() - start > 3000) break;
    await new Promise((s) => setTimeout(s, 700));
  }
  return { result: null, failed: false };
}

// RugCheck (Solana only). Any answer other than a 2xx with a JSON body is a failed lookup. The
// 60-second breaker opens only when RugCheck itself is struggling: a timeout, a rate limit or a 5xx.
export async function rugCheckReport(env, addr) {
  if (await breakerOpen(env, 'rugcheck')) return { report: null, failed: true };
  let status = null, r = null;
  const c = new AbortController(); const t = setTimeout(() => c.abort(), 8000);
  try {
    const resp = await fetch(`https://api.rugcheck.xyz/v1/tokens/${addr}/report`, { headers: { 'user-agent': UA }, signal: c.signal });
    status = resp.status;
    r = await resp.json().catch(() => null);
  } catch { /* timeout or network */ } finally { clearTimeout(t); }
  if (status === null || status === 429 || status >= 500) await openBreaker(env, 'rugcheck', 60000);
  if (r === null || !(status >= 200 && status < 300)) return { report: null, failed: true };
  return { report: r, failed: false };
}

// honeypot.is runs a real buy/sell simulation. It supports only Ethereum, BSC and Base; on the other
// chains there is no fallback. Used only when GoPlus gave nothing, and only when the simulation
// succeeded on the chain we asked for.
export const HONEYPOT_CHAINS = new Set(['ethereum', 'bsc', 'base']);
export async function honeypotIs(token, chain) {
  const cid = CHAINID[chain];
  if (!cid || !HONEYPOT_CHAINS.has(chain)) return null;
  const r = await fetchJSON(`https://api.honeypot.is/v2/IsHoneypot?address=${token}&chainID=${cid}`, {}, 5000).catch(() => null);
  if (!r || String(r.chain?.id) !== String(cid) || r.simulationSuccess !== true) return null;
  return {
    is_honeypot: r.honeypotResult?.isHoneypot ? '1' : '0',
    buy_tax: String((+r.simulationResult?.buyTax || 0) / 100),
    sell_tax: String((+r.simulationResult?.sellTax || 0) / 100),
    is_open_source: r.contractCode?.openSource ? '1' : '0',
  };
}

// Pick the pair to report on: keep pools on supported chains, drop pools whose price is more than
// 10x off their median (one stale pool can make market cap wrong by orders of magnitude), then take
// the deepest. Supported chains go first because forks such as PulseChain copy Ethereum token
// addresses: on 2026-11-27 PEPE's address returned 16 PulseChain pairs and 14 Ethereum pairs, so a
// median over all of them landed on the fork's price and dropped every Ethereum pool.
// With no supported pair at all, the deepest pool is returned so the card can name its chain.
export function pickPair(pairs) {
  const all = (pairs || []).slice();
  const supported = all.filter((p) => SUPPORTED_CHAINS.has(p.chainId));
  let list = supported.length ? supported : all;
  const prices = list.map((p) => +p.priceUsd).filter((x) => x > 0).sort((a, b) => a - b);
  if (prices.length >= 3) {
    const med = prices[Math.floor(prices.length / 2)];
    const sane = list.filter((p) => { const pr = +p.priceUsd; return !(pr > 0) || (pr >= med / 10 && pr <= med * 10); });
    if (sane.length) list = sane;
  }
  list.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0));
  return list[0] || null;
}

// Look up by token address first. People often paste a pair address copied from a chart,
// so fall back to search. /latest/dex/tokens/ isn't in DexScreener's current API reference, but it
// still answers and it's the only lookup that doesn't need the chain; if it stops, search still works.
// Returns { pair, failed }: failed means no pair was found and a request errored, so "not found"
// may just be DexScreener being down.
export async function dexLookup(addr) {
  let failed = false;
  const get = (u) => fetchJSON(u, {}, 6000).catch(() => { failed = true; return {}; });
  let pairs = (await get(`https://api.dexscreener.com/latest/dex/tokens/${addr}`)).pairs || [];
  if (!pairs.length) pairs = (await get(`https://api.dexscreener.com/latest/dex/search?q=${addr}`)).pairs || [];
  const pair = pickPair(pairs);
  return { pair, failed: !pair && failed };
}

// Many tokens at once, for the watch job. items: [{ addr, chain }].
// Returns Map(lowercased token address → top pair, or null if DexScreener has none).
// A token whose request failed is left out, so the caller can tell "failed" from "gone".
// Don't use /latest/dex/tokens/<a,b,c> here: in testing it returned at most 30 pairs in total, so in
// a full batch, tokens with many pairs pushed others out and those looked delisted. /tokens/v1/<chain>/
// takes up to 30 tokens per request. In testing it returned one pair per token, but the docs don't
// promise that, so the deepest pair seen for each token wins.
export async function dexBatch(items) {
  const best = new Map();
  const byChain = new Map();
  for (const { addr, chain } of items) {
    if (!byChain.has(chain || '')) byChain.set(chain || '', []);
    byChain.get(chain || '').push(addr);
  }
  for (const [chain, addrs] of byChain) {
    if (!chain) {                                   // chain unknown: one at a time, and a failed request stays a failure
      for (const a of addrs) {
        try { best.set(a.toLowerCase(), pickPair((await fetchJSON(`https://api.dexscreener.com/latest/dex/tokens/${a}`)).pairs)); } catch {}
      }
      continue;
    }
    for (let i = 0; i < addrs.length; i += 30) {
      const batch = addrs.slice(i, i + 30);
      let pairs; try { pairs = await fetchJSON(`https://api.dexscreener.com/tokens/v1/${chain}/${batch.join(',')}`); } catch { continue; }
      if (!Array.isArray(pairs)) continue;
      for (const p of pairs) {
        const a = (p.baseToken?.address || '').toLowerCase();
        const cur = best.get(a);
        if (!cur || (p.liquidity?.usd || 0) > (cur.liquidity?.usd || 0)) best.set(a, p);
      }
      for (const a of batch) if (!best.has(a.toLowerCase())) best.set(a.toLowerCase(), null);
    }
  }
  return best;
}
