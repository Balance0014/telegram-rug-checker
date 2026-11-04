// The watch job: after you buy, /watch a token and the cron checks its liquidity and price every
// 2 minutes. Liquidity gone, liquidity down 50% from its peak, or price down 50% from when you
// started watching: you get a message, and the watch stops.
import { normAddr, cleanSym, symLabel, usd, priceStr, extractCA, chainName, plural } from './util.js';
import { dexLookup, dexBatch, SUPPORTED_CHAINS } from './sources.js';
import { send, tg } from './telegram.js';

export const MISS_CONFIRM = 3;              // 3 misses in a row (4 to 6 min after DexScreener drops the pair) before calling it a rug
export const DROP = 0.5;                    // -50%
export const WATCH_TTL = 7 * 86400e3;       // watches expire after 7 days
export const WATCH_CAP = 240;               // tokens per run; above this the list is checked in a rotating window
export const MAX_MESSAGES = 20;             // Telegram messages per run; the rest go out on the next run

export const PEAK_STEP = 1.05;              // record a new liquidity peak only 5% above the stored one

// Budget per run on the Workers Free plan: 50 fetch subrequests and, separately, 50 D1 queries
// (a batch counts as one). Fetches: up to 15 DexScreener calls (240 tokens over 8 chains, e.g. 233 on
// one chain and 1 on each of the others) + 20 messages = 35. Messages are sent without retries, so
// each one is exactly one fetch. D1: 1 watchlist read + 1 lock + 1 expiry read + 1 write batch +
// 1 unlock = 5, plus 1 for the rotating window's position above 240 tokens.

const watchLimit = (env) => Math.max(1, +env.WATCH_LIMIT || 5);

// Pure decision for one watch, given the latest pair (null = looked up and not found).
// Returns { action: 'miss' | 'rug' | 'stop' | 'none', ... }.
export function judgeWatch(w, pair) {
  // DexScreener lists the pair but gives no liquidity figure (the field can be null): no data this run.
  if (pair && !Number.isFinite(+(pair.liquidity?.usd ?? NaN))) return { action: 'none', newPeak: null, clearMiss: false };
  if (!pair || pair.liquidity.usd <= 0) {
    const miss = (w.miss || 0) + 1;
    if (miss < MISS_CONFIRM) return { action: 'miss', miss };
    return { action: 'rug', alerts: [`💧 No liquidity found in ${MISS_CONFIRM} checks in a row. The pool may have been pulled, or DexScreener may have dropped the pair.`] };
  }
  const liq = pair.liquidity.usd, price = +pair.priceUsd || 0;
  const peak = Math.max(w.peak_liq || 0, w.base_liq || 0, liq);
  const alerts = [];
  if (peak > 0 && liq < peak * DROP) alerts.push(`💧 Liquidity down ${Math.floor((1 - liq / peak) * 100)}% from its peak: ${usd(peak)} → ${usd(liq)}`);
  if (w.base_price > 0 && price > 0 && price < w.base_price * DROP) alerts.push(`📉 Price down ${Math.floor((1 - price / w.base_price) * 100)}% since you started watching`);
  // D1's free plan allows 100,000 row writes a day, so small new highs aren't written.
  const newPeak = liq > (w.peak_liq || 0) * PEAK_STEP ? liq : null;
  const clearMiss = !!w.miss;
  // An alert is a one-off: report it once, then stop watching. Re-alerting against an old peak forever helps nobody.
  if (alerts.length) return { action: 'stop', alerts, clearMiss };
  return { action: 'none', newPeak, clearMiss };
}

// Collects the run's D1 writes so they go out as one batch (one query against the Free plan's 50),
// and counts Telegram messages against MAX_MESSAGES.
function runState(env) {
  const st = { writes: [], messages: 0 };
  st.q = (sql, ...args) => st.writes.push(env.DB.prepare(sql).bind(...args));
  st.canSend = () => st.messages < MAX_MESSAGES;
  st.send = async (chatId, text) => {
    st.messages++;
    const r = await send(env, chatId, text, {}, 0);
    if (r?.error_code === 429) st.messages = MAX_MESSAGES;   // rate-limited: the rest wait for the next run
    return r;
  };
  // Didn't go out (network error or rate limit): keep the watch, and the next run sends it again.
  st.unsent = (r) => !r || r.error_code === 429;
  // The bot was blocked by the user (403): drop all of that chat's watches.
  st.drop = (w, r) => (r && r.ok === false && r.error_code === 403
    ? st.q('DELETE FROM watchlist WHERE chat_id=?', String(w.chat_id))
    : st.q('DELETE FROM watchlist WHERE id=?', w.id));
  return st;
}

const footerLine = 'Data from DexScreener. Check the chart yourself.';

async function checkOne(st, w, pair, now) {
  const sym = symLabel(w.symbol, w.addr);
  const d = judgeWatch(w, pair);
  if (d.action === 'miss') return void st.q('UPDATE watchlist SET miss=? WHERE id=?', d.miss, w.id);
  if (d.action === 'rug' || d.action === 'stop') {
    if (!st.canSend()) return;               // over this run's message budget: same verdict next run
    if (d.action === 'rug') st.q('INSERT OR IGNORE INTO rugged (addr, sym, first_seen) VALUES (?,?,?)', normAddr(w.addr), w.symbol || '', now);
    const again = d.action === 'stop' ? `\nTo watch it again: /watch ${w.addr}` : '';
    const r = await st.send(w.chat_id, `🚨 Watch alert · ${sym}\n\n${d.alerts.join('\n')}\n\nWatch stopped.${again}\n${footerLine}`);
    if (st.unsent(r)) return;
    return void st.drop(w, r);
  }
  if (d.clearMiss) st.q('UPDATE watchlist SET miss=0 WHERE id=?', w.id);
  if (d.newPeak) st.q('UPDATE watchlist SET peak_liq=? WHERE id=?', d.newPeak, w.id);
}

async function expireOldWatches(env, st, now) {
  if (!st.canSend()) return;
  const old = (await env.DB.prepare('SELECT id, chat_id, symbol, addr FROM watchlist WHERE added_at < ? LIMIT ?')
    .bind(now - WATCH_TTL, MAX_MESSAGES - st.messages).all().catch(() => ({}))).results || [];
  for (const w of old) {
    if (!st.canSend()) break;
    const r = await st.send(w.chat_id, `⏰ Your 7-day watch on ${symLabel(w.symbol, w.addr)} has ended with no alerts. To keep watching: /watch ${w.addr}`);
    if (st.unsent(r)) break;
    st.q('DELETE FROM watchlist WHERE id=?', w.id);
  }
}

// The run lock and the window position live in D1, not KV: a KV write every 2 minutes is 720 a day
// against the Free plan's 1,000, which fresh checks need. Taking the lock only succeeds if it has expired.
async function takeLock(env, now) {
  const r = await env.DB.prepare("INSERT INTO locks (name, until) VALUES ('watch', ?) ON CONFLICT(name) DO UPDATE SET until=excluded.until WHERE locks.until < ?")
    .bind(now + 110000, now).run().catch(() => null);
  return r?.meta?.changes > 0;
}
const releaseLock = (env) => env.DB.prepare("UPDATE locks SET until=0 WHERE name='watch'").run().catch(() => {});

export async function runWatchJob(env, now = Date.now()) {
  const { results } = await env.DB.prepare('SELECT * FROM watchlist ORDER BY id').all();
  if (!results?.length) return;
  // Skip this run if the last one is still going (the lock expires on its own after 110 s).
  if (!(await takeLock(env, now))) return;
  const st = runState(env);
  try {
    const byAddr = new Map();
    for (const w of results) { if (!byAddr.has(w.addr)) byAddr.set(w.addr, []); byAddr.get(w.addr).push(w); }
    let addrs = [...byAddr.keys()];
    if (addrs.length > WATCH_CAP) {
      const row = await env.DB.prepare("SELECT pos FROM cursor WHERE name='watch'").first().catch(() => null);
      const pos = (+row?.pos || 0) % addrs.length;
      st.q("INSERT INTO cursor (name, pos) VALUES ('watch', ?) ON CONFLICT(name) DO UPDATE SET pos=excluded.pos",
        (pos + WATCH_CAP) % addrs.length);
      addrs = [...addrs.slice(pos), ...addrs.slice(0, pos)].slice(0, WATCH_CAP);
    }
    const best = await dexBatch(addrs.map((a) => ({ addr: a, chain: byAddr.get(a)[0].chain })));
    for (const addr of addrs) {
      const k = addr.toLowerCase();
      if (!best.has(k)) continue;          // that batch's request failed: skip, don't count it as a miss
      for (const w of byAddr.get(addr)) await checkOne(st, w, best.get(k), now);
    }
    await expireOldWatches(env, st, now).catch((e) => console.error('expire', e));
  } finally {
    if (st.writes.length) await env.DB.batch(st.writes).catch((e) => console.error('watch writes', e));
    await releaseLock(env);
  }
}

// ── commands

export const WATCH_HOW = "I check the token's liquidity and price every 2 minutes for 7 days and message this chat if the liquidity is pulled or drops to half its peak, or the price falls to half of what it was when you started watching.";

export async function cmdWatch(env, chatId, text) {
  const ca = extractCA(text.replace(/^\/watch(@\w+)?/, ''));
  if (!ca) return void await send(env, chatId, `Usage: /watch <token address>\n${WATCH_HOW}`);
  const cid = String(chatId);
  const { pair, failed } = await dexLookup(ca.addr);
  if (!pair) return void await send(env, chatId, failed
    ? "⚠️ DexScreener didn't answer, so I couldn't start the watch. Try again in a minute."
    : "⚠️ DexScreener has no trading pair for this token, so it can't be watched yet.");
  if (!SUPPORTED_CHAINS.has(pair.chainId)) return void await send(env, chatId, `⚠️ This token is on ${chainName(pair.chainId)}, which the bot doesn't support.`);
  const liq = +pair.liquidity?.usd || 0, price = +pair.priceUsd || 0;
  // With no liquidity to start from, a watch could only ever report "liquidity gone".
  if (!(liq > 0)) return void await send(env, chatId, "⚠️ DexScreener shows no liquidity for this token's pair, so there's nothing to watch yet.");
  // Store the token address, not the pair address someone pasted, so lookups and /unwatch match.
  const token = normAddr(pair.baseToken?.address || ca.addr);
  const exists = await env.DB.prepare('SELECT 1 FROM watchlist WHERE chat_id=? AND addr=?').bind(cid, token).first();
  if (!exists) {
    const c = await env.DB.prepare('SELECT COUNT(*) n FROM watchlist WHERE chat_id=?').bind(cid).first();
    if ((c?.n || 0) >= watchLimit(env)) return void await cmdList(env, chatId, `⚠️ You're already watching ${plural(watchLimit(env), 'token')}, the most allowed. Remove one below, then watch the new one.`);
  }
  const sym = cleanSym(pair.baseToken?.symbol);
  await env.DB.prepare('INSERT OR REPLACE INTO watchlist (chat_id, addr, chain, symbol, base_liq, base_price, peak_liq, miss, added_at) VALUES (?,?,?,?,?,?,?,0,?)')
    .bind(cid, token, pair.chainId || '', sym, liq, price, liq, Date.now()).run();
  await send(env, chatId, `✅ Watching ${symLabel(sym, token)}\nStarting point: liquidity ${usd(liq)} · price ${priceStr(price)}\n${WATCH_HOW}\n/list shows all your watches.`);
}

// Report success only if a row was actually deleted. EVM addresses compare case-insensitively;
// Solana addresses must match exactly.
export async function unwatchAddr(env, chatId, addr) {
  const match = "chat_id=? AND (addr=? OR (addr LIKE '0x%' AND lower(addr)=?))";
  const args = [String(chatId), String(addr || ''), normAddr(addr)];
  const row = await env.DB.prepare(`SELECT symbol, addr FROM watchlist WHERE ${match}`).bind(...args).first().catch(() => null);
  const r = await env.DB.prepare(`DELETE FROM watchlist WHERE ${match}`).bind(...args).run()
    .catch((e) => { console.error('unwatch', e?.message || e); return null; });
  if (!(r?.meta?.changes > 0)) {
    if (!r) return void await send(env, chatId, "⚠️ Couldn't remove it (the database didn't respond). It's still being watched; try /unwatch again in a moment.");
    return void await cmdList(env, chatId, "⚠️ You aren't watching that address. If you pasted a pair address, it was saved under the token address. Here's what you're watching:", '');
  }
  await send(env, chatId, `Stopped watching ${symLabel(row?.symbol, row?.addr || addr)}.`);
}

export async function cmdUnwatch(env, chatId, text) {
  const ca = extractCA(text.replace(/^\/unwatch(@\w+)?/, ''));
  if (!ca) return void await cmdList(env, chatId, 'Usage: /unwatch <token address>, or tap ✕ below.', 'Usage: /unwatch <token address>');
  await unwatchAddr(env, chatId, ca.addr);
}

// prefix: shown above the list. emptyPrefix: shown instead when the list is empty.
export async function cmdList(env, chatId, prefix, emptyPrefix = prefix) {
  const { results } = await env.DB.prepare('SELECT symbol, addr, base_liq FROM watchlist WHERE chat_id=? ORDER BY added_at DESC').bind(String(chatId)).all();
  if (!results?.length) {
    return void await send(env, chatId, `${emptyPrefix ? emptyPrefix + '\n\n' : ''}You aren't watching anything. Use /watch <address>, or send me an address in a private chat and tap "Watch it" under the result.`);
  }
  const lines = results.map((w) => `• ${symLabel(w.symbol, w.addr)} (liquidity at start ${usd(w.base_liq)})`);
  const kb = results.map((w) => [{ text: `✕ ${symLabel(w.symbol, w.addr)}`, callback_data: 'u:' + w.addr }]);
  await tg(env, 'sendMessage', { chat_id: chatId, text: `${prefix ? prefix + '\n\n' : ''}Watching ${results.length}/${watchLimit(env)}:\n${lines.join('\n')}`, reply_markup: { inline_keyboard: kb } });
}
