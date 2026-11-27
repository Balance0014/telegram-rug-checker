// Offline tests: no Cloudflare, no Telegram, no network. KV, D1 and fetch are small fakes.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { extractCA, extractAllCA, normAddr, usd, safeEqual } from '../src/util.js';
import { renderCard } from '../src/card.js';
import { pickPair, dexBatch, breakerOpen } from '../src/sources.js';
import { judgeWatch, runWatchJob, MISS_CONFIRM, MAX_MESSAGES, WATCH_CAP } from '../src/watch.js';
import { acceptSummary } from '../src/ai.js';
import { takeQuota } from '../src/quota.js';
import worker, { WEBHOOK_PATH, handleUpdate } from '../src/index.js';

const EVM = '0x' + 'ab'.repeat(20);
const SOL = 'So11111111111111111111111111111111111111112';
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

// Like real KV, rejects an expiry under 60 seconds.
function fakeKV() {
  const m = new Map();
  return { m, get: async (k) => (m.has(k) ? m.get(k) : null), delete: async (k) => { m.delete(k); },
    put: async (k, v, opts = {}) => {
      if (opts.expirationTtl !== undefined && opts.expirationTtl < 60) throw new Error('KV PUT failed: 400 Invalid expiration_ttl');
      m.set(k, String(v));
    } };
}

// Just enough D1 for the statements the bot uses.
function fakeDB(rows = []) {
  const db = { rows, rugged: new Map(), lockUntil: 0, batches: 0, cursor: null };
  db.batch = async (stmts) => { db.batches++; for (const st of stmts) await st.run(); };
  db.prepare = (sql) => {
    let args = [];
    const stmt = {
      bind: (...a) => { args = a; return stmt; },
      all: async () => {
        if (sql.startsWith('SELECT * FROM watchlist')) return { results: [...db.rows] };
        if (sql.startsWith('SELECT id, chat_id, symbol, addr FROM watchlist WHERE added_at <')) return { results: db.rows.filter((r) => r.added_at < args[0]).slice(0, args[1]) };
        if (sql.startsWith('SELECT symbol, addr, base_liq FROM watchlist')) return { results: db.rows.filter((r) => r.chat_id === args[0]) };
        throw new Error('unexpected all: ' + sql);
      },
      first: async () => {
        if (sql.startsWith('SELECT first_seen FROM rugged')) return db.rugged.get(args[0]) || null;
        if (sql.startsWith('SELECT 1 FROM watchlist')) return db.rows.find((r) => r.chat_id === args[0] && r.addr === args[1]) ? { 1: 1 } : null;
        if (sql.startsWith('SELECT COUNT(*) n FROM watchlist')) return { n: db.rows.filter((r) => r.chat_id === args[0]).length };
        if (sql.startsWith('SELECT pos FROM cursor')) return db.cursor === null ? null : { pos: db.cursor };
        if (sql.startsWith('SELECT symbol, addr FROM watchlist')) return db.rows.find((r) => r.chat_id === args[0] && (r.addr === args[1] || r.addr.toLowerCase() === args[2])) || null;
        throw new Error('unexpected first: ' + sql);
      },
      run: async () => {
        const row = (id) => db.rows.find((r) => r.id === id);
        let changes = 0;
        if (sql.startsWith('INSERT INTO locks')) { if (db.lockUntil < args[1]) { db.lockUntil = args[0]; changes = 1; } }
        else if (sql.startsWith('UPDATE locks SET until=0')) { db.lockUntil = 0; changes = 1; }
        else if (sql.startsWith('INSERT INTO cursor')) { db.cursor = args[0]; changes = 1; }
        else if (sql.startsWith('UPDATE watchlist SET miss=? WHERE id=?')) { row(args[1]).miss = args[0]; changes = 1; }
        else if (sql.startsWith('UPDATE watchlist SET miss=0')) { row(args[0]).miss = 0; changes = 1; }
        else if (sql.startsWith('UPDATE watchlist SET peak_liq=?')) { row(args[1]).peak_liq = args[0]; changes = 1; }
        else if (sql.startsWith('INSERT OR IGNORE INTO rugged')) { if (!db.rugged.has(args[0])) db.rugged.set(args[0], { first_seen: args[2] }); changes = 1; }
        else if (sql.startsWith('DELETE FROM watchlist WHERE id=?')) { const n = db.rows.length; db.rows = db.rows.filter((r) => r.id !== args[0]); changes = n - db.rows.length; }
        else if (sql.startsWith('DELETE FROM watchlist WHERE chat_id=? AND')) { const n = db.rows.length; db.rows = db.rows.filter((r) => !(r.chat_id === args[0] && (r.addr === args[1] || (r.addr.startsWith('0x') && r.addr.toLowerCase() === args[2])))); changes = n - db.rows.length; }
        else if (sql.startsWith('DELETE FROM watchlist WHERE chat_id=?')) { const n = db.rows.length; db.rows = db.rows.filter((r) => r.chat_id !== args[0]); changes = n - db.rows.length; }
        else if (sql.startsWith('INSERT OR REPLACE INTO watchlist')) { db.rows.push({ id: db.rows.length + 100, chat_id: args[0], addr: args[1], chain: args[2], symbol: args[3], base_liq: args[4], base_price: args[5], peak_liq: args[6], miss: 0, added_at: args[7] }); changes = 1; }
        else throw new Error('unexpected run: ' + sql);
        return { meta: { changes } };
      },
    };
    return stmt;
  };
  return db;
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// Routes fake API responses by host; records Telegram calls.
function fakeNet({ dex = {}, goplus, rugcheck, honeypot } = {}) {
  const sent = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('api.telegram.org')) { const method = u.split('/').pop(); sent.push({ method, body: JSON.parse(opts.body || '{}') }); return json({ ok: true, result: { message_id: 7, username: 'testbot' } }); }
    if (u.includes('dexscreener.com/tokens/v1/')) { const [chain, list] = u.split('/tokens/v1/')[1].split('/'); return json(list.split(',').flatMap((a) => dex[a.toLowerCase()] && dex[a.toLowerCase()].chainId === chain ? [dex[a.toLowerCase()]] : [])); }
    if (u.includes('dexscreener.com/latest/dex/tokens/')) { const addrs = u.split('/tokens/')[1].split(','); return json({ pairs: addrs.flatMap((a) => dex[a.toLowerCase()] ? [dex[a.toLowerCase()]] : []) }); }
    if (u.includes('dexscreener.com/latest/dex/search')) return json({ pairs: [] });
    if (u.includes('gopluslabs.io')) return goplus ? json(goplus) : json({ code: 4029 });
    if (u.includes('rugcheck.xyz')) return rugcheck ? json(rugcheck) : json({}, 429);
    if (u.includes('honeypot.is')) return honeypot ? json(honeypot) : json({}, 500);
    throw new Error('unexpected fetch ' + u);
  };
  return sent;
}

const pairFor = (addr, extra = {}) => ({ chainId: 'ethereum', pairAddress: '0x' + 'cd'.repeat(20), priceUsd: '1.0',
  baseToken: { address: addr, symbol: 'TEST' }, liquidity: { usd: 100000 }, volume: { h24: 5000 }, txns: { h24: { buys: 10, sells: 8 } },
  priceChange: { h24: 5 }, pairCreatedAt: Date.now() - 3 * 86400e3, marketCap: 2e6, ...extra });

// ── parsing

test('finds EVM and Solana addresses in message order, without matching inside an EVM address', () => {
  assert.deepEqual(extractCA(`check ${EVM} pls`), { addr: EVM, kind: 'evm' });
  assert.deepEqual(extractCA(`sol: ${SOL}`), { addr: SOL, kind: 'sol' });
  assert.deepEqual(extractAllCA(`${EVM} and ${SOL} and ${EVM}`), [EVM, SOL]);
  assert.deepEqual(extractAllCA(`${SOL} then ${EVM}`), [SOL, EVM]);
  assert.deepEqual(extractCA(`${SOL} then ${EVM}`), { addr: SOL, kind: 'sol' });
  assert.equal(extractCA('hello there'), null);
});

test('normAddr lowercases EVM only', () => {
  assert.equal(normAddr('0xABCDEF'), '0xabcdef');
  assert.equal(normAddr(SOL), SOL);
});

test('fmtNum and the 24h change format cleanly', async () => {
  const { fmtNum } = await import('../src/util.js');
  assert.equal(fmtNum(420_689_900_000_000), '420.7T');
  const r = renderCard({ addr: EVM, chain: 'ethereum', pair: pairFor(EVM, { priceChange: { h24: -0.3 } }), sec: { is_honeypot: '0' }, secSource: 'goplus' });
  assert.match(r.card, /24h 0%/);
});

test('usd formats large numbers', () => {
  assert.equal(usd(1234), '$1K');
  assert.equal(usd(2_500_000), '$2.5M');
  assert.equal(usd(1.8e12), '$1.80T');
  assert.equal(usd(null), '?');
});

test('safeEqual', () => {
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);
  assert.equal(safeEqual('', ''), false);
  assert.equal(safeEqual(null, 'x'), false);
});

// ── the card

test('a honeypot with a high tax is high risk', () => {
  const r = renderCard({ addr: EVM, chain: 'ethereum', pair: pairFor(EVM), secSource: 'goplus',
    sec: { is_honeypot: '1', buy_tax: '0.05', sell_tax: '0.99', is_open_source: '1' } });
  assert.match(r.verdict, /^🔴 High risk · 2 red flags/);
  assert.match(r.card, /Honeypot: buys go through, sells fail/);
  assert.match(r.card, /High tax: buy 5% \/ sell 99%/);
  assert.match(r.card, /Not a prediction/);
});

test('a clean token passes, and the LP pool is not counted as a whale', () => {
  const lp = '0x' + 'cd'.repeat(20);
  const r = renderCard({ addr: EVM, chain: 'ethereum', pair: pairFor(EVM), secSource: 'goplus', sec: {
    is_honeypot: '0', buy_tax: '0', sell_tax: '0', is_open_source: '1',
    holders: [{ address: lp, percent: '0.60' }, { address: '0x' + '11'.repeat(20), percent: '0.05' }],
    lp_holders: [{ address: '0x' + '22'.repeat(20), is_locked: 1, percent: '0.95' }, { address: '0x' + '33'.repeat(20), percent: '0.05' }] } });
  assert.equal(r.red, 0);
  assert.match(r.verdict, /^🟢 No alarms raised · 3 checks passed/);
  assert.match(r.card, /Liquidity 95% locked or burned/);
  assert.match(r.card, /Data from GoPlus and DexScreener\. Not a prediction/);
  assert.match(r.card, /Top holders own 5% \(pool, lockers and burn left out\)/);
});

test('no security data is never shown as safe', () => {
  const withPair = renderCard({ addr: EVM, chain: 'ethereum', pair: pairFor(EVM), sec: {}, secSource: null });
  assert.match(withPair.verdict, /contract checks are missing/);
  assert.match(withPair.card, /GoPlus has no data on this token yet/);
  const failed = renderCard({ addr: EVM, chain: 'ethereum', pair: pairFor(EVM), sec: {}, secSource: null, secFailed: true });
  assert.match(failed.card, /The GoPlus lookup failed/);
  const noPair = renderCard({ addr: EVM, chain: 'ethereum', pair: null, sec: {}, secSource: null });
  assert.match(noPair.verdict, /Token not found/);
  for (const r of [withPair, noPair]) assert.doesNotMatch(r.verdict, /🟢/);
});

// The same counting as the crypto-research-skills token-rug-check skill, so one rule set never gives
// two answers. Figures are BONK's from 2026-11-27.
test('a top-holder warning that counts unlabeled wallets says some may be exchange wallets', () => {
  const w = (n, percent, tag = '') => ({ address: '0x' + n.repeat(20), percent, tag });
  const card = (holders, extra = {}) => renderCard({ addr: EVM, chain: 'ethereum', pair: pairFor(EVM), secSource: 'goplus',
    sec: { is_honeypot: '0', holders, ...extra } });
  // PEPE on 2026-11-27: nine unlabeled wallets, the largest 11.9%, listed on two exchanges.
  const pepe = card([w('11', '0.119239'), w('12', '0.064770'), w('13', '0.037000'), w('14', '0.030906'), w('15', '0.028150'),
    w('16', '0.025220'), w('17', '0.019139'), w('18', '0.017277'), w('19', '0.016998'), { address: '0x' + '0'.repeat(36) + 'dead', percent: '0.016443', is_locked: 1 }],
    { is_in_cex: { listed: '1', cex_list: ['Binance', 'Coinbase'] } });
  assert.match(pepe.card, /🟡 Top holders own 36% \(pool, lockers and burn left out\)\nℹ️ May include exchange wallets: 9 of 9 have no label \(largest 11.9%\); GoPlus lists it on Binance and Coinbase\n/);
  assert.equal(pepe.yellow, 1, 'the note is a fact, not another warning');
  const tagged = card([w('11', '0.30'), w('12', '0.10', 'Team multisig')]);
  assert.match(tagged.card, /ℹ️ May include exchange wallets: 1 of 2 have no label \(largest 30.0%\)\n/);
  assert.doesNotMatch(card([w('11', '0.20')]).card, /exchange wallets/);                  // ✅ line: no note
  assert.doesNotMatch(card([w('11', '0.30', 'Team'), w('12', '0.10', 'Dev')]).card, /exchange wallets/);
  const three = card([w('11', '0.40')], { is_in_cex: { listed: '1', cex_list: ['Binance', 'OKX', 'Bybit'] } });
  assert.match(three.card, /GoPlus lists it on Binance, OKX and Bybit\n/);
  assert.doesNotMatch(card([w('11', '0.40')], { is_in_cex: { listed: '0', cex_list: [] } }).card, /GoPlus lists/);
});

test('Solana LP lock covers all pools, weighted by dollar value, and says so', () => {
  const card = (markets, totalLPProviders) => renderCard({ addr: SOL, chain: 'solana', pair: pairFor(SOL, { chainId: 'solana' }),
    secSource: 'goplus', sec: { mintable: { status: '0' } }, rc: { markets, totalLPProviders } });
  // The deepest pool is unlocked, but a smaller one is fully locked: 100 of 400 dollars = 25%.
  const mixed = card([{ lp: { lpLockedPct: 0, quoteUSD: 150, baseUSD: 150 } }, { lp: { lpLockedPct: 100, quoteUSD: 50, baseUSD: 50 } }]);
  assert.match(mixed.card, /🟡 Only 25% of the liquidity is locked or burned · all pools, by value \(RugCheck\)/);
  // Pools with no dollar value or no percentage don't count either way.
  const empty = card([{ lp: { lpLockedPct: 0, quoteUSD: 0, baseUSD: 0 } }, { lp: { quoteUSD: 900, baseUSD: 900 } }, { lp: { lpLockedPct: 95, quoteUSD: 5, baseUSD: 5 } }]);
  assert.match(empty.card, /✅ Liquidity 95% locked or burned · all pools, by value \(RugCheck\)/);
  assert.doesNotMatch(card([]).card, /locked or burned/);
  const spread = card([{ lp: { lpLockedPct: 0, quoteUSD: 218821, baseUSD: 0 } }, { lp: { lpLockedPct: 100, quoteUSD: 82500, baseUSD: 0 } }], 94);
  assert.match(spread.card, /🔓 Liquidity 27% locked or burned · all pools, by value \(RugCheck\); LP spread across 94 wallets/);
  const evm = renderCard({ addr: EVM, chain: 'ethereum', pair: pairFor(EVM), secSource: 'goplus',
    sec: { is_honeypot: '0', lp_holders: [{ address: '0x' + '22'.repeat(20), is_locked: 1, percent: '0.4' }, { address: '0x' + '33'.repeat(20), percent: '0.3' }, { address: '0x' + '44'.repeat(20), percent: '0.3' }] } });
  assert.match(evm.card, /🟡 Only 40% of the liquidity is locked or burned · LP-token pools \(GoPlus\)/);
});

test('holder count comes from GoPlus only, and the card says so', () => {
  const card = (sec) => renderCard({ addr: SOL, chain: 'solana', pair: pairFor(SOL, { chainId: 'solana' }), secSource: 'goplus',
    sec: { mintable: { status: '0' }, ...sec }, rc: { markets: [], totalHolders: 2118440 } });
  assert.match(card({ holder_count: '1020041' }).card, /👥 1,020,041 holders \(GoPlus\)/);
  assert.doesNotMatch(card({ holder_count: '1020041' }).card, /2,118,440/);
  assert.doesNotMatch(card({}).card, /👥/);
});

test('a creator dust balance under 0.1% of supply is not a warning', () => {
  const card = (creatorBalance, supply) => renderCard({ addr: SOL, chain: 'solana', pair: pairFor(SOL, { chainId: 'solana' }), secSource: 'goplus',
    sec: { mintable: { status: '0' } }, rc: { markets: [], creatorBalance, token: supply === undefined ? {} : { supply } } });
  const dust = card(14608202508, 8799428570775074295);
  assert.doesNotMatch(dust.card, /Creator still holds/);
  assert.ok(!dust.flags.some((f) => /creator/i.test(f)));
  assert.doesNotMatch(card(4, 10000).card, /Creator still holds/);            // 0.04% rounds to 0.0
  assert.match(card(5, 10000).card, /🟡 Creator still holds 0.1% of supply/); // 0.05% rounds to 0.1
  assert.match(card(1234, 10000).card, /🟡 Creator still holds 12.3% of supply/);
  assert.match(card(5, undefined).card, /🟡 Creator still holds tokens$/m);    // no supply: still reported
  assert.doesNotMatch(card(0, 10000).card, /Creator/);
});

test('Solana: RugCheck LP lock and insider overlap above 100%', () => {
  const r = renderCard({ addr: SOL, chain: 'solana', pair: { ...pairFor(SOL), chainId: 'solana' }, secSource: 'goplus',
    sec: { mintable: { status: '0' }, freezable: { status: '0' } },
    rc: { markets: [{ lp: { lpLockedPct: 99.5, quoteUSD: 1000, baseUSD: 1000 } }], token: { supply: 1000 },
          insiderNetworks: [{ tokenAmount: 800 }, { tokenAmount: 700 }], graphInsidersDetected: 4 } });
  assert.match(r.card, /Liquidity 100% locked or burned|Liquidity 99% locked or burned/);
  assert.match(r.card, /🟡 Linked insider networks \(4 wallets\) overlap/);
  assert.doesNotMatch(r.card, /150%/);
});

test('Solana: a live Token-2022 transfer fee is shown, and so is a scheduled rise', () => {
  const card = (transfer_fee) => renderCard({ addr: SOL, chain: 'solana', pair: { ...pairFor(SOL), chainId: 'solana' }, secSource: 'goplus',
    sec: { mintable: { status: '0' }, transfer_fee } });
  const high = card({ current_fee_rate: { fee_rate: '0.99', maximum_fee: '1000' } });
  assert.match(high.card, /🔴 High transfer fee: 99% on every transfer, sells included/);
  assert.doesNotMatch(high.verdict, /No red flags/);
  const low = card({ current_fee_rate: { fee_rate: '0.005' }, scheduled_fee_rate: [{ epoch: '900', fee_rate: '0.25' }] });
  assert.match(low.card, /🟡 Transfer fee: 0.5% on every transfer/);
  assert.match(low.card, /🔴 Transfer fee is scheduled to rise to 25%/);
  assert.doesNotMatch(card({ current_fee_rate: { fee_rate: '0' } }).card, /Transfer fee/);
});

test('small counts read naturally: one holder, one buy, no locked liquidity', () => {
  const r = renderCard({ addr: EVM, chain: 'ethereum', pair: pairFor(EVM, { txns: { h24: { buys: 1, sells: 0 } } }), secSource: 'goplus',
    sec: { is_honeypot: '0', holder_count: '1', lp_holders: [{ address: '0x' + '33'.repeat(20), percent: '0.3' }, { address: '0x' + '44'.repeat(20), percent: '0.3' }] } });
  assert.match(r.card, /👥 1 holder \(GoPlus\)\n/);
  assert.match(r.card, /1 buy \/ 0 sells/);
  assert.match(r.card, /None of the liquidity is locked or burned/);
});

test('only an X or Twitter link is shown as X', () => {
  const r = renderCard({ addr: EVM, chain: 'ethereum', pair: pairFor(EVM, { info: { socials: [
    { type: 'telegram', url: 'https://t.me/example_x' }, { type: 'twitter', url: 'https://x.com/example' }] } }), secSource: 'goplus', sec: { is_honeypot: '0' } });
  assert.match(r.card, /X https:\/\/x\.com\/example/);
});

test('honeypot.is is asked only on the chains it supports, with the chain named', async () => {
  const { honeypotIs } = await import('../src/sources.js');
  const urls = [];
  globalThis.fetch = async (url) => { urls.push(String(url)); return json({ chain: { id: 56 }, simulationSuccess: true, honeypotResult: { isHoneypot: false } }); };
  assert.equal(await honeypotIs(EVM, 'polygon'), null);
  assert.equal(urls.length, 0);
  assert.equal((await honeypotIs(EVM, 'bsc')).is_honeypot, '0');
  assert.match(urls[0], /chainID=56/);
});

test('renounced ownership turns owner-switch warnings into one passed check that names them, unless the contract is a proxy', () => {
  const sec = { is_honeypot: '0', is_open_source: '1', owner_address: '0x' + '0'.repeat(40), transfer_pausable: '1', is_blacklisted: '1', is_mintable: '1' };
  const r = renderCard({ addr: EVM, chain: 'ethereum', pair: pairFor(EVM), secSource: 'goplus', sec });
  assert.match(r.card, /✅ Ownership renounced, so nobody can use these owner switches: mint more tokens, pause transfers, blacklist wallets\n/);
  assert.equal(r.red + r.yellow, 0, 'switches nobody can use are not warnings');
  assert.doesNotMatch(r.card, /can be paused|Owner can/);
  const none = renderCard({ addr: EVM, chain: 'ethereum', pair: pairFor(EVM), secSource: 'goplus', sec: { is_honeypot: '0', owner_address: '0x' + '0'.repeat(40) } });
  assert.match(none.card, /✅ Ownership renounced, so owner-only functions can't be called\n/);
  const proxy = renderCard({ addr: EVM, chain: 'ethereum', pair: pairFor(EVM), secSource: 'goplus', sec: { ...sec, is_proxy: '1' } });
  assert.doesNotMatch(proxy.card, /Ownership renounced/);
  assert.match(proxy.card, /Upgradeable proxy/);
  assert.match(proxy.card, /Transfers can be paused/);
  assert.match(proxy.card, /blacklist/);
});

test('LP held by the token contract counts as burned once ownership is renounced; one big unlocked LP wallet is red', () => {
  const renounced = { is_honeypot: '0', owner_address: '0x' + '0'.repeat(40) };
  const own = renderCard({ addr: EVM, chain: 'ethereum', pair: pairFor(EVM), secSource: 'goplus',
    sec: { ...renounced, lp_holders: [{ address: EVM, percent: '0.99', is_locked: 0 }, { address: '0x' + '0'.repeat(40), percent: '0.001', is_locked: 1 }] } });
  assert.match(own.card, /Liquidity 99% locked or burned/);
  const pullable = renderCard({ addr: EVM, chain: 'ethereum', pair: pairFor(EVM), secSource: 'goplus',
    sec: { is_honeypot: '0', lp_holders: [{ address: '0x' + '44'.repeat(20), percent: '0.8' }, { address: '0x' + '55'.repeat(20), percent: '0.2', is_locked: 1 }] } });
  assert.match(pullable.card, /🔴 80% of liquidity is in one unlocked wallet/);
});

test('Solana: a transfer hook is red; missing GoPlus data is stated and never gets the green verdict', () => {
  const pair = { ...pairFor(SOL), chainId: 'solana' };
  const hook = renderCard({ addr: SOL, chain: 'solana', pair, secSource: 'goplus', sec: { mintable: { status: '0' }, transfer_hook: [{ address: 'x' }] } });
  assert.match(hook.card, /🔴 Transfer hook set/);
  const noGp = renderCard({ addr: SOL, chain: 'solana', pair, sec: {}, secSource: null, secFailed: true,
    rc: { markets: [{ lp: { lpLockedPct: 99, quoteUSD: 1, baseUSD: 1 } }], totalHolders: 5000 } });
  assert.match(noGp.card, /The GoPlus lookup failed/);
  assert.doesNotMatch(noGp.verdict, /🟢/);
});

test('a token this bot saw rugged minutes ago says "within the last hour", not "0h ago"', () => {
  const r = renderCard({ addr: EVM, chain: 'ethereum', pair: pairFor(EVM, { liquidity: { usd: 0 } }), secSource: 'goplus', sec: { is_honeypot: '0' }, knownRug: { first_seen: Date.now() - 5 * 60e3 } });
  assert.match(r.card, /🔴 This bot's watch saw the liquidity disappear within the last hour/);
});

test('a rugged token whose liquidity is back is a warning, since a DexScreener glitch can look like a rug', () => {
  const r = renderCard({ addr: EVM, chain: 'ethereum', pair: pairFor(EVM), secSource: 'goplus', sec: { is_honeypot: '0' }, knownRug: { first_seen: Date.now() - 2 * 86400e3 } });
  assert.match(r.card, /🟡 This bot's watch found no liquidity for this token 2d ago; it has liquidity again now/);
  assert.match(r.verdict, /^🟡/);
});

test('a rugged token whose pair is gone says so instead of "token not found"', async () => {
  const env = { KV: fakeKV(), DB: fakeDB(), TELEGRAM_BOT_TOKEN: 't' };
  env.DB.rugged.set(normAddr(SOL), { first_seen: Date.now() - 3 * 3600e3 });
  const sent = fakeNet();
  await handleUpdate({ message: { text: SOL, chat: { id: 42, type: 'private' }, from: { id: 42 } } }, env);
  const text = sent.find((s) => s.method === 'sendMessage').body.text;
  assert.match(text, /🔴 This bot's watch saw this token's liquidity disappear 3h ago, and DexScreener no longer lists a trading pair for it/);
  assert.doesNotMatch(text, /Token not found/);
});

test('a command addressed to another bot is ignored', async () => {
  const env = { KV: fakeKV(), DB: fakeDB(), TELEGRAM_BOT_TOKEN: 't' };
  const sent = fakeNet();
  await handleUpdate({ message: { text: `/watch@otherbot ${EVM}`, chat: { id: -5, type: 'group' }, from: { id: 42 } } }, env);
  await handleUpdate({ message: { text: '/help@OtherBot', chat: { id: -5, type: 'group' }, from: { id: 42 } } }, env);
  assert.equal(sent.filter((s) => s.method === 'sendMessage').length, 0);
  await handleUpdate({ message: { text: '/help@testbot', chat: { id: -5, type: 'group' }, from: { id: 42 } } }, env);
  assert.equal(sent.filter((s) => s.method === 'sendMessage').length, 1);
});

test('an absurd 24h change from a stale pool is hidden', () => {
  const r = renderCard({ addr: EVM, chain: 'ethereum', pair: pairFor(EVM, { priceChange: { h24: 473872 } }), sec: { is_honeypot: '0' }, secSource: 'goplus' });
  assert.doesNotMatch(r.card, /473872/);
});

test('pickPair drops a pool priced far from the others', () => {
  const p = (price, liq, chainId = 'ethereum') => ({ priceUsd: String(price), liquidity: { usd: liq }, chainId });
  assert.equal(pickPair([p(1, 10), p(1.1, 20), p(0.9, 30), p(500, 9999)]).liquidity.usd, 30);
  assert.equal(pickPair([p(1, 10, 'pulsechain'), p(1, 5)]).chainId, 'ethereum');
});

test('pickPair: fork copies of an Ethereum address can\'t outvote the real pools', () => {
  // PEPE's address on 2026-11-27: DexScreener returned 16 PulseChain pairs priced around 1.6e-9 and
  // 14 Ethereum pairs around 3.6e-6. A median over all 30 landed on the fork and dropped every Ethereum pool.
  const p = (price, liq, chainId) => ({ priceUsd: String(price), liquidity: { usd: liq }, chainId });
  const pairs = [
    ...Array.from({ length: 16 }, (_, i) => p(1.6e-9, 5000 - i * 100, 'pulsechain')),
    ...Array.from({ length: 13 }, (_, i) => p(3.6e-6, 40000 - i * 1000, 'ethereum')),
    p(3.62e-6, 23_800_000, 'ethereum'),
  ];
  const pick = pickPair(pairs);
  assert.equal(pick.chainId, 'ethereum');
  assert.equal(pick.liquidity.usd, 23_800_000);
  // Only unsupported chains: still return the deepest pool, so the card can say the chain isn't supported.
  assert.equal(pickPair([p(1, 10, 'pulsechain'), p(1, 50, 'pulsechain')]).liquidity.usd, 50);
});

// ── watch job

test('watch: a missing pair needs 3 misses in a row before it counts as a rug', () => {
  const w = { miss: 0, base_liq: 1000, peak_liq: 1000, base_price: 1 };
  assert.deepEqual(judgeWatch(w, null), { action: 'miss', miss: 1 });
  assert.equal(judgeWatch({ ...w, miss: MISS_CONFIRM - 1 }, null).action, 'rug');
});

test('watch: liquidity or price halving stops the watch once; small moves do nothing', () => {
  const w = { miss: 0, base_liq: 1000, peak_liq: 2000, base_price: 1 };
  const half = judgeWatch(w, { liquidity: { usd: 900 }, priceUsd: '1' });
  assert.equal(half.action, 'stop');
  assert.match(half.alerts[0], /\$2K → \$900/);
  assert.equal(judgeWatch(w, { liquidity: { usd: 1500 }, priceUsd: '0.4' }).action, 'stop');
  // A drained pool that's still listed: "down 99%", never a rounded "down 100%" next to a dollar amount.
  assert.match(judgeWatch(w, { liquidity: { usd: 0.12 }, priceUsd: '1' }).alerts[0], /down 99%/);
  const fine = judgeWatch(w, { liquidity: { usd: 2500 }, priceUsd: '0.9' });
  assert.equal(fine.action, 'none');
  assert.equal(fine.newPeak, 2500);
});

test('watch job: a failed DexScreener request is skipped, not counted as a miss', async () => {
  const env = { KV: fakeKV(), DB: fakeDB([{ id: 1, chat_id: '42', addr: EVM, chain: 'ethereum', symbol: 'TEST', base_liq: 1000, peak_liq: 1000, base_price: 1, miss: 0, added_at: Date.now() },
    { id: 2, chat_id: '42', addr: SOL, chain: '', symbol: 'OLD', base_liq: 1000, peak_liq: 1000, base_price: 1, miss: 0, added_at: Date.now() }]) };
  globalThis.fetch = async () => { throw new Error('network down'); };
  await runWatchJob(env);
  assert.equal(env.DB.rows[0].miss, 0);
  assert.equal(env.DB.rows[1].miss, 0, 'unknown chain: still not a miss');
  assert.equal(env.DB.lockUntil, 0, 'lock released');
});

test('watch job: three runs without a pair → alert, row deleted, token remembered as rugged', async () => {
  const env = { KV: fakeKV(), DB: fakeDB([{ id: 1, chat_id: '42', addr: EVM, symbol: 'TEST', base_liq: 1000, peak_liq: 1000, base_price: 1, miss: 0, added_at: Date.now() }]),
                TELEGRAM_BOT_TOKEN: 't' };
  const sent = fakeNet({ dex: {} });
  for (let i = 0; i < MISS_CONFIRM; i++) await runWatchJob(env);
  assert.equal(env.DB.rows.length, 0);
  assert.ok(env.DB.rugged.has(EVM));
  const alert = sent.find((s) => s.method === 'sendMessage');
  assert.match(alert.body.text, /Watch alert · \$TEST/);
  assert.match(alert.body.text, /pool may have been pulled/);
  assert.equal(env.DB.batches, MISS_CONFIRM, 'one write batch per run');
});

test('watch job: a run that is still holding the lock makes the next one skip', async () => {
  const env = { KV: fakeKV(), DB: fakeDB([{ id: 1, chat_id: '42', addr: EVM, symbol: 'TEST', base_liq: 1000, peak_liq: 1000, base_price: 1, miss: 0, added_at: Date.now() }]) };
  env.DB.lockUntil = Date.now() + 60000;
  let fetched = false;
  globalThis.fetch = async () => { fetched = true; return json({ pairs: [] }); };
  await runWatchJob(env);
  assert.equal(fetched, false);
  assert.equal(env.DB.rows[0].miss, 0);
});

test('watch job: watches older than 7 days expire with a message', async () => {
  const env = { KV: fakeKV(), DB: fakeDB([{ id: 1, chat_id: '42', addr: EVM, symbol: 'TEST', base_liq: 1000, peak_liq: 1000, base_price: 1, miss: 0, added_at: Date.now() - 8 * 86400e3 }]),
                TELEGRAM_BOT_TOKEN: 't' };
  const sent = fakeNet({ dex: { [EVM]: pairFor(EVM) } });
  await runWatchJob(env);
  assert.equal(env.DB.rows.length, 0);
  assert.match(sent.find((s) => s.method === 'sendMessage').body.text, /7-day watch/);
});

test('watch job: at most MAX_MESSAGES alerts per run; the rest wait for the next run', async () => {
  const rows = Array.from({ length: MAX_MESSAGES + 5 }, (_, i) => ({ id: i + 1, chat_id: '42', addr: '0x' + String(i).padStart(40, '0'), chain: 'ethereum',
    symbol: 'T' + i, base_liq: 1000, peak_liq: 1000, base_price: 1, miss: MISS_CONFIRM - 1, added_at: Date.now() }));
  const env = { KV: fakeKV(), DB: fakeDB(rows), TELEGRAM_BOT_TOKEN: 't' };
  const sent = fakeNet({ dex: {} });
  await runWatchJob(env);
  assert.equal(sent.filter((s) => s.method === 'sendMessage').length, MAX_MESSAGES);
  assert.equal(env.DB.rows.length, 5);
  await runWatchJob(env);
  assert.equal(env.DB.rows.length, 0);
});

test('watch job: a rate-limited alert is kept for the next run, and nothing else is sent this run', async () => {
  const rows = [1, 2, 3].map((i) => ({ id: i, chat_id: '42', addr: '0x' + String(i).padStart(40, '0'), chain: 'ethereum',
    symbol: 'T' + i, base_liq: 1000, peak_liq: 1000, base_price: 1, miss: MISS_CONFIRM - 1, added_at: Date.now() }));
  const env = { KV: fakeKV(), DB: fakeDB(rows), TELEGRAM_BOT_TOKEN: 't' };
  let tgCalls = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('api.telegram.org')) { tgCalls++; return json({ ok: false, error_code: 429, parameters: { retry_after: 3 } }, 429); }
    return json([]);
  };
  await runWatchJob(env);
  assert.equal(tgCalls, 1, 'no retries and no more sends after a 429');
  assert.equal(env.DB.rows.length, 3, 'all three watches kept');
  const sent = fakeNet({ dex: {} });
  await runWatchJob(env);
  assert.equal(sent.filter((s) => s.method === 'sendMessage').length, 3);
  assert.equal(env.DB.rows.length, 0);
});

test('watch job: small new highs in liquidity are not written', () => {
  const w = { miss: 0, base_liq: 1000, peak_liq: 1000, base_price: 1 };
  assert.equal(judgeWatch(w, { liquidity: { usd: 1040 }, priceUsd: '1' }).newPeak, null);
  assert.equal(judgeWatch(w, { liquidity: { usd: 1060 }, priceUsd: '1' }).newPeak, 1060);
});

test('watch job: above WATCH_CAP tokens it rotates through them, keeping its place in D1, not KV', async () => {
  const rows = Array.from({ length: WATCH_CAP + 10 }, (_, i) => ({ id: i + 1, chat_id: '42', addr: '0x' + String(i).padStart(40, '0'), chain: 'ethereum',
    symbol: 'T' + i, base_liq: 1000, peak_liq: 1000, base_price: 1, miss: 0, added_at: Date.now() }));
  const env = { KV: fakeKV(), DB: fakeDB(rows), TELEGRAM_BOT_TOKEN: 't' };
  const asked = [];
  globalThis.fetch = async (url) => { const u = String(url); asked.push(...u.split('/ethereum/')[1].split(',')); return json([]); };
  await runWatchJob(env);
  assert.equal(asked.length, WATCH_CAP);
  assert.equal(env.DB.cursor, WATCH_CAP);
  assert.equal(env.KV.m.size, 0, 'no KV writes');
  asked.length = 0;
  await runWatchJob(env);
  assert.equal(asked[0], rows[WATCH_CAP].addr, 'second run starts where the first stopped');
});

test('/watch refuses a token on a chain the bot does not support', async () => {
  const env = { KV: fakeKV(), DB: fakeDB(), TELEGRAM_BOT_TOKEN: 't' };
  const sent = fakeNet({ dex: { [EVM]: pairFor(EVM, { chainId: 'pulsechain' }) } });
  const { cmdWatch } = await import('../src/watch.js');
  await cmdWatch(env, 42, `/watch ${EVM}`);
  assert.equal(env.DB.rows.length, 0);
  assert.match(sent.find((s) => s.method === 'sendMessage').body.text, /on PulseChain, which the bot doesn't support/);
});

test('dexBatch asks per chain, 30 tokens a request, and leaves out tokens whose request failed', async () => {
  const eth = Array.from({ length: 31 }, (_, i) => '0x' + String(i).padStart(40, 'a'));
  const urls = [];
  globalThis.fetch = async (url) => {
    const u = String(url); urls.push(u);
    if (u.includes('/solana/')) throw new Error('down');
    const list = u.split('/ethereum/')[1].split(',');
    return json(list.map((a) => ({ chainId: 'ethereum', baseToken: { address: a }, liquidity: { usd: 1 } })));
  };
  const best = await dexBatch([...eth.map((addr) => ({ addr, chain: 'ethereum' })), { addr: SOL, chain: 'solana' }]);
  assert.equal(urls.filter((u) => u.includes('/tokens/v1/ethereum/')).length, 2);
  assert.equal(eth.every((a) => best.get(a.toLowerCase())), true);
  assert.equal(best.has(SOL.toLowerCase()), false, 'failed request: not a miss');
});

test('the GoPlus breaker survives real KV rules (60-second minimum expiry) and closes after 30 seconds', async () => {
  const env = { KV: fakeKV() };
  globalThis.fetch = async () => json({ code: 4029 });
  const { goPlusSec } = await import('../src/sources.js');
  assert.equal((await goPlusSec(env, EVM, 'ethereum', false)).failed, true);
  assert.equal(await breakerOpen(env, 'goplus'), true);
  assert.equal(await breakerOpen(env, 'goplus', Date.now() + 31000), false);
});

// ── AI and quota

test('AI summaries that sound like advice or predictions are rejected', () => {
  assert.equal(acceptSummary('Looks like a gem, could 10x soon.'), null);
  assert.equal(acceptSummary('Price will rise after launch.'), null);
  assert.equal(acceptSummary(''), null);
  assert.equal(acceptSummary('No red flags, so this token looks safe.'), null);
  assert.equal(acceptSummary('You can buy this token but not sell it.'), 'You can buy this token but not sell it.');
  assert.equal(acceptSummary('x'.repeat(201)), null);
  assert.equal(acceptSummary('The owner can still change the tax, so a low tax today may not stay low.'),
    'The owner can still change the tax, so a low tax today may not stay low.');
});

test('daily limit: off by default, enforced when set', async () => {
  const kv = fakeKV();
  assert.equal(await takeQuota({ KV: kv }, 'u1'), true);
  const env = { KV: kv, DAILY_LIMIT: '2' };
  assert.equal(await takeQuota(env, 'u2'), true);
  assert.equal(await takeQuota(env, 'u2'), true);
  assert.equal(await takeQuota(env, 'u2'), false);
});

// ── webhook and a full scan

test('webhook rejects requests without the right secret, including when none is configured', async () => {
  const req = (secret) => new Request('https://w.example' + WEBHOOK_PATH, { method: 'POST', body: '{}',
    headers: secret ? { 'x-telegram-bot-api-secret-token': secret } : {} });
  const ctx = { waitUntil: () => {} };
  assert.equal((await worker.fetch(req(), { TELEGRAM_WEBHOOK_SECRET: 's3cret' }, ctx)).status, 403);
  assert.equal((await worker.fetch(req('wrong'), { TELEGRAM_WEBHOOK_SECRET: 's3cret' }, ctx)).status, 403);
  assert.equal((await worker.fetch(req('s3cret'), {}, ctx)).status, 403);
  assert.equal((await worker.fetch(req('s3cret'), { TELEGRAM_WEBHOOK_SECRET: 's3cret' }, ctx)).status, 200);
});

test('a pasted address gets a card in a private chat, with a Watch button, and is cached', async () => {
  const env = { KV: fakeKV(), DB: fakeDB(), TELEGRAM_BOT_TOKEN: 't' };
  const sent = fakeNet({ dex: { [EVM]: pairFor(EVM) },
    goplus: { code: 1, result: { [EVM]: { is_honeypot: '0', buy_tax: '0', sell_tax: '0', is_open_source: '1' } } } });
  await handleUpdate({ message: { text: `is this safe ${EVM}`, chat: { id: 42, type: 'private' }, from: { id: 42 } } }, env);
  const card = sent.find((s) => s.method === 'sendMessage');
  assert.match(card.body.text, /\$TEST \(Ethereum\)/);
  assert.match(card.body.text, /Not flagged as a honeypot/);
  assert.equal(card.body.reply_markup.inline_keyboard[0][0].callback_data, 'w:' + EVM);
  assert.ok(env.KV.m.has('chk:' + EVM), 'result cached');
});

test('GoPlus down: falls back to honeypot.is and says so; the half result is not cached', async () => {
  const env = { KV: fakeKV(), DB: fakeDB(), TELEGRAM_BOT_TOKEN: 't' };
  const sent = fakeNet({ dex: { [EVM]: pairFor(EVM) },
    honeypot: { chain: { id: 1 }, simulationSuccess: true, honeypotResult: { isHoneypot: false }, simulationResult: { buyTax: 0, sellTax: 0 }, contractCode: { openSource: true } } });
  await handleUpdate({ message: { text: EVM, chat: { id: 42, type: 'private' }, from: { id: 42 } } }, env);
  const card = sent.find((s) => s.method === 'sendMessage');
  assert.match(card.body.text, /Sell simulation passed/);
  assert.match(card.body.text, /backup source/);
  assert.match(card.body.text, /The GoPlus lookup failed/);
  assert.match(card.body.text, /Data from honeypot\.is and DexScreener/);
  assert.ok(await breakerOpen(env, 'goplus'), 'breaker opened');
  assert.ok(!env.KV.m.has('chk:' + EVM), 'partial result not cached');
});

test('/help names the real bot for inline use', async () => {
  const env = { KV: fakeKV(), DB: fakeDB(), TELEGRAM_BOT_TOKEN: 't' };
  const sent = fakeNet();
  await handleUpdate({ message: { text: '/help', chat: { id: 42, type: 'private' }, from: { id: 42 } } }, env);
  const help = sent.find((s) => s.method === 'sendMessage').body.text;
  assert.match(help, /@testbot <address>/);
  assert.doesNotMatch(help, /@botname/);
});

test('in a group, messages without an address get no reply', async () => {
  const env = { KV: fakeKV(), DB: fakeDB(), TELEGRAM_BOT_TOKEN: 't' };
  const sent = fakeNet();
  await handleUpdate({ message: { text: 'gm everyone', chat: { id: -100, type: 'supergroup' }, from: { id: 5 } } }, env);
  assert.equal(sent.length, 0);
});

// ── fixes from review

test('Solana: unlocked liquidity is never silent', () => {
  const solCard = (lp, totalLPProviders) => renderCard({ addr: SOL, chain: 'solana', pair: pairFor(SOL, { chainId: 'solana' }),
    sec: { mintable: { status: '0' } }, rc: { markets: [{ lp: { lpLockedPct: lp, quoteUSD: 1, baseUSD: 1 } }], totalLPProviders } });
  const none = solCard(0, 0);
  assert.match(none.card, /🟡 None of the liquidity is locked or burned/);
  assert.doesNotMatch(none.verdict, /🟢/);
  const spread = solCard(3, 500);
  assert.match(spread.card, /🔓 Liquidity 3% locked or burned · all pools, by value \(RugCheck\); LP spread across 500 wallets/);
  assert.match(solCard(0, 65).card, /🔓 No liquidity locked or burned · all pools, by value \(RugCheck\); LP spread across 65 wallets/);
  assert.ok(!spread.flags.some((f) => /liquidity/i.test(f)), 'spread-out LP is a fact, not a warning');
  assert.match(solCard(0, 3).card, /🔴 Most liquidity is unlocked and held by 3 wallets/);
});

test('Solana with RugCheck down never falls back to the EVM LP rules', () => {
  const r = renderCard({ addr: SOL, chain: 'solana', pair: pairFor(SOL, { chainId: 'solana' }), rcFailed: true,
    sec: { mintable: { status: '0' }, lp_holders: [{ token_account: 'x', percent: '0.99', is_locked: 0 }] } });
  assert.match(r.card, /The RugCheck lookup failed/);
  assert.doesNotMatch(r.card, /unlocked wallet|liquidity locked/i);
});

test('one insider wallet reads as singular', () => {
  const r = renderCard({ addr: SOL, chain: 'solana', pair: pairFor(SOL, { chainId: 'solana' }), sec: {},
    rc: { token: { supply: 1000 }, insiderNetworks: [{ tokenAmount: 250 }], graphInsidersDetected: 1 } });
  assert.match(r.card, /One linked insider wallet holds 25% of supply/);
  assert.doesNotMatch(r.card, /\(1 wallet\)/);
});

test('the card header says pool age, and a new pool is "<1h"', () => {
  const r = renderCard({ addr: EVM, chain: 'ethereum', pair: pairFor(EVM, { pairCreatedAt: Date.now() - 10 * 60e3 }), sec: {} });
  assert.match(r.card, /· pool age <1h ·/);
});

test('number formats: no "$1000", no trailing ".0", proper chain names', async () => {
  const { fmtNum, chainName, ageStr } = await import('../src/util.js');
  assert.equal(usd(999.6), '$1K');
  assert.equal(usd(999_960), '$1.0M');
  assert.equal(usd(31_400_000), '$31.4M');
  assert.equal(usd(5), '$5');
  assert.equal(fmtNum(88e12), '88T');
  assert.equal(fmtNum(420_689_900_000_000), '420.7T');
  assert.equal(fmtNum(999_600_000), '1B');
  assert.equal(chainName('zksync'), 'zkSync');
  assert.equal(chainName('hyperevm'), 'HyperEVM');
  assert.equal(ageStr(Date.now() - 5 * 60e3), '<1h');
  assert.equal(ageStr(Date.now() - 2 * 3600e3), '2h');
});

test('watch: a listed pair with no liquidity figure is no data, not a miss', () => {
  const w = { base_liq: 1000, peak_liq: 1000, base_price: 1, miss: 1 };
  assert.deepEqual(judgeWatch(w, { priceUsd: '1' }), { action: 'none', newPeak: null, clearMiss: false });
  assert.deepEqual(judgeWatch(w, { liquidity: { usd: null }, priceUsd: '1' }), { action: 'none', newPeak: null, clearMiss: false });
  assert.deepEqual(judgeWatch(w, { liquidity: { usd: 0 }, priceUsd: '1' }), { action: 'miss', miss: 2 });
});

test('/watch refuses a pair with zero or unknown liquidity', async () => {
  for (const liquidity of [{ usd: 0 }, undefined]) {
    const env = { KV: fakeKV(), DB: fakeDB(), TELEGRAM_BOT_TOKEN: 't' };
    const sent = fakeNet({ dex: { [EVM]: pairFor(EVM, { liquidity }) } });
    await handleUpdate({ message: { text: `/watch ${EVM}`, chat: { id: 42, type: 'private' }, from: { id: 42 } } }, env);
    assert.match(sent.find((s) => s.method === 'sendMessage').body.text, /shows no liquidity/);
    assert.equal(env.DB.rows.length, 0);
  }
});

test('GoPlus: "no data yet" codes and other errors do not open the breaker; 4029 and 5000 do', async () => {
  const { goPlusSec } = await import('../src/sources.js');
  for (const [code, failed, breaker] of [[2, false, false], [2021, false, false], [4012, true, false], [4029, true, true], [5000, true, true]]) {
    const env = { KV: fakeKV() };
    globalThis.fetch = async () => json({ code, message: 'x', result: {} });
    const r = await goPlusSec(env, EVM, 'ethereum', false);
    assert.equal(r.failed, failed, `code ${code} failed`);
    assert.equal(await breakerOpen(env, 'goplus'), breaker, `code ${code} breaker`);
  }
});

test('RugCheck: a 404 is a failed lookup without the breaker; a 429 opens it', async () => {
  const { rugCheckReport } = await import('../src/sources.js');
  for (const [status, breaker] of [[404, false], [429, true], [503, true]]) {
    const env = { KV: fakeKV() };
    globalThis.fetch = async () => json({ error: 'not found' }, status);
    const r = await rugCheckReport(env, SOL);
    assert.equal(r.failed, true, `status ${status}`);
    assert.equal(await breakerOpen(env, 'rugcheck'), breaker, `status ${status} breaker`);
  }
});

test('inline mode without a known username never prints a bare "@"', async () => {
  const env = { KV: fakeKV(), DB: fakeDB(), TELEGRAM_BOT_TOKEN: 't' };
  const sent = [];
  globalThis.fetch = async (url, opts = {}) => {
    const method = String(url).split('/').pop();
    sent.push({ method, body: JSON.parse(opts.body || '{}') });
    return method === 'getMe' ? json({ ok: false, error_code: 500 }) : json({ ok: true, result: true });
  };
  await handleUpdate({ inline_query: { id: '1', query: '' } }, env);
  await handleUpdate({ inline_query: { id: '2', query: EVM } }, env);
  const answers = sent.filter((s) => s.method === 'answerInlineQuery');
  assert.equal(answers.length, 2);
  assert.doesNotMatch(JSON.stringify(answers), /@ |@"|@<|t\.me\/\?/);
  assert.match(answers[0].body.results[0].input_message_content.message_text, /send its address to this bot/);
});

test('TRON and legacy Bitcoin addresses are not read as Solana', () => {
  assert.equal(extractCA('send to TQn9Y2khEsLJW1ChVWFMSMeRDow5KcbLSE'), null);
  assert.equal(extractCA('btc 1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa'), null);
  assert.deepEqual(extractCA('EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm'), { addr: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm', kind: 'sol' });
});

test('green needs a trading pair and a liquidity-lock reading, not just two passed checks', () => {
  const sec = { is_honeypot: '0', buy_tax: '0', sell_tax: '0', is_open_source: '1', owner_address: '0x' + '0'.repeat(40) };
  const noLp = renderCard({ addr: EVM, chain: 'ethereum', pair: pairFor(EVM), secSource: 'goplus', sec });
  assert.doesNotMatch(noLp.verdict, /🟢/);
  const noPair = renderCard({ addr: EVM, chain: 'ethereum', pair: null, secSource: 'goplus',
    sec: { ...sec, lp_holders: [{ address: '0x' + '22'.repeat(20), is_locked: 1, percent: '1' }] } });
  assert.doesNotMatch(noPair.verdict, /🟢/);
});

test('percentages are compared after rounding, so the card never contradicts its own colour', () => {
  const lp = (p) => renderCard({ addr: EVM, chain: 'ethereum', pair: pairFor(EVM), secSource: 'goplus', sec: {
    is_honeypot: '0', lp_holders: [{ address: '0x' + '22'.repeat(20), is_locked: 1, percent: String(p) }, { address: '0x' + '33'.repeat(20), percent: String(1 - p) }] } });
  assert.match(lp(0.896).card, /✅ Liquidity 90% locked or burned/);
  const top = (p) => renderCard({ addr: EVM, chain: 'ethereum', pair: pairFor(EVM), secSource: 'goplus', sec: {
    is_honeypot: '0', holders: [{ address: '0x' + '11'.repeat(20), percent: String(p) }] } });
  assert.match(top(0.304).card, /✅ Top holders own 30%/);
  assert.match(top(0.305).card, /🟡 Top holders own 31%/);
  assert.doesNotMatch(top(0.004).card, /Top holders own 0%/);
});

test('a fallback card explains the backup source once, in the body', () => {
  const r = renderCard({ addr: EVM, chain: 'ethereum', pair: pairFor(EVM), secSource: 'honeypot.is', secFailed: true,
    sec: { is_honeypot: '0', buy_tax: '0.05', sell_tax: '0.05', is_open_source: '1' } });
  assert.match(r.verdict, /^🟡 Caution · 1 warning$/);
  assert.match(r.card, /The GoPlus lookup failed, so only the honeypot\.is checks ran/);
});

test('an address with no trading pair stops before GoPlus and RugCheck, and the check is given back', async () => {
  const env = { KV: fakeKV(), DB: fakeDB(), TELEGRAM_BOT_TOKEN: 't', DAILY_LIMIT: '1' };
  const sent = fakeNet();
  const asked = [];
  const net = globalThis.fetch;
  globalThis.fetch = async (url, opts) => { asked.push(String(url)); return net(url, opts); };
  await handleUpdate({ message: { text: SOL, chat: { id: 42, type: 'private' }, from: { id: 42 } } }, env);
  assert.match(sent.find((s) => s.method === 'sendMessage').body.text, /Token not found/);
  assert.ok(!asked.some((u) => /gopluslabs|rugcheck/.test(u)), 'no security lookups');
  assert.ok(await takeQuota(env, 42), 'the daily check was given back');
});

test('DexScreener down reads as "didn\'t answer", not "token not found"', async () => {
  const env = { KV: fakeKV(), DB: fakeDB(), TELEGRAM_BOT_TOKEN: 't' };
  const sent = fakeNet();
  const net = globalThis.fetch;
  globalThis.fetch = async (url, opts) => { if (String(url).includes('dexscreener')) throw new Error('down'); return net(url, opts); };
  await handleUpdate({ message: { text: SOL, chat: { id: 42, type: 'private' }, from: { id: 42 } } }, env);
  const text = sent.find((s) => s.method === 'sendMessage').body.text;
  assert.match(text, /DexScreener didn't answer/);
  assert.doesNotMatch(text, /Token not found/);
});

test('/unwatch with nothing watched says so once', async () => {
  const env = { KV: fakeKV(), DB: fakeDB(), TELEGRAM_BOT_TOKEN: 't' };
  const sent = fakeNet();
  await handleUpdate({ message: { text: `/unwatch ${EVM}`, chat: { id: 42, type: 'private' }, from: { id: 42 } } }, env);
  const text = sent.find((s) => s.method === 'sendMessage').body.text;
  assert.doesNotMatch(text, /aren't watching that address/);
  assert.match(text, /^You aren't watching anything/);
});

test('an X link given as platform and handle is shown', () => {
  const r = renderCard({ addr: EVM, chain: 'ethereum', pair: pairFor(EVM, { info: { socials: [{ platform: 'twitter', handle: '@example' }] } }), sec: {} });
  assert.match(r.card, /X https:\/\/x\.com\/example/);
});
