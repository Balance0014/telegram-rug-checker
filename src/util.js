// Small pure helpers shared by the card, the watch job and the router.

// EVM addresses are case-insensitive, so store them lowercase. Solana base58 is case-sensitive:
// lowercasing a mint would turn it into a different (invalid) address.
export function normAddr(a) { return (a || '').startsWith('0x') ? a.toLowerCase() : (a || ''); }

// Strip EVM addresses first so a Solana match can't land inside one. A Solana address can be 32 to 44
// base58 characters, but token mints and pools are almost always 43 or 44 (a shorter one needs leading
// zero bytes). Requiring 40 keeps TRON and legacy Bitcoin addresses (34) from being read as Solana.
// Addresses come back in the order they appear in the message.
export function extractAllCA(text) {
  const found = []; let rest = String(text || '');
  for (const m of rest.matchAll(/\b0x[a-fA-F0-9]{40}\b/g)) found.push([m.index, m[0]]);
  rest = rest.replace(/\b0x[a-fA-F0-9]{40}\b/g, (m) => ' '.repeat(m.length));   // same length, so positions hold
  for (const m of rest.matchAll(/\b[1-9A-HJ-NP-Za-km-z]{40,44}\b/g)) found.push([m.index, m[0]]);
  const out = [];
  for (const [, a] of found.sort((x, y) => x[0] - y[0])) if (!out.includes(a)) out.push(a);
  return out;
}

export function extractCA(text) {
  const [addr] = extractAllCA(text);
  if (!addr) return null;
  return { addr, kind: addr.startsWith('0x') ? 'evm' : 'sol' };
}

// Some tokens carry a "$" in their own metadata ("$WIF"); we add our own.
export function cleanSym(s) { return (s || '').replace(/^\$+/, '').trim(); }
export function symLabel(sym, addr) { const s = cleanSym(sym); return s ? '$' + s : (addr || '').slice(0, 6) + '…'; }

// units: [size, suffix, decimals], largest first. A value that rounds up to 1000 of one unit moves up a
// unit, so 999.6 is "1K", not "1000".
function compact(x, units, trimZero) {
  for (let i = 0; i < units.length; i++) {
    const [size, suffix, dec] = units[i];
    if (x < size && i < units.length - 1) continue;
    let s = (x / size).toFixed(dec);
    if (+s >= 1000 && i > 0) { const [size2, suffix2, dec2] = units[i - 1]; s = (x / size2).toFixed(dec2) + suffix2; }
    else s += suffix;
    return trimZero ? s.replace(/\.0(?=\D*$)/, '') : s;
  }
}

export function usd(x) {
  if (x == null || x === '') return '?';
  x = +x;
  if (!Number.isFinite(x)) return '?';
  return '$' + compact(x, [[1e12, 'T', 2], [1e9, 'B', 2], [1e6, 'M', 1], [1e3, 'K', 0], [1, '', 0]]);
}

export function fmtNum(x) {
  x = +x;
  if (!x) return '?';
  return compact(x, [[1e12, 'T', 1], [1e9, 'B', 1], [1e6, 'M', 0], [1e3, 'K', 0], [1, '', 0]], true);
}

// Small prices without scientific notation: 0.0000000120, not 1.20e-8.
export function priceStr(p) {
  p = +p;
  if (!(p > 0)) return '$?';
  if (p >= 1) return '$' + p.toLocaleString('en-US', { maximumFractionDigits: 2 });
  return '$' + p.toFixed(Math.min(20, 2 - Math.floor(Math.log10(p))));
}

export const plural = (n, word) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;

// The supported chains, plus DexScreener chain ids that plain capitalizing gets wrong.
export const CHAIN_NAMES = { solana: 'Solana', ethereum: 'Ethereum', base: 'Base', bsc: 'BSC', polygon: 'Polygon',
  arbitrum: 'Arbitrum', optimism: 'Optimism', avalanche: 'Avalanche',
  zksync: 'zkSync', hyperevm: 'HyperEVM', ton: 'TON', seiv2: 'Sei', pulsechain: 'PulseChain', apechain: 'ApeChain' };
export const chainName = (c) => CHAIN_NAMES[c] || (c ? c[0].toUpperCase() + c.slice(1) : 'an unknown chain');

// Cut at a word boundary and say so.
export function short(s, n) {
  s = String(s || '');
  if (s.length <= n) return s;
  const cut = s.slice(0, n - 1);
  return (cut.includes(' ') ? cut.slice(0, cut.lastIndexOf(' ')) : cut) + '…';
}

export function ageStr(ts, now = Date.now()) {
  if (!ts) return null;
  const h = Math.floor((now - ts) / 3600000);
  return h >= 24 ? `${Math.floor(h / 24)}d` : h >= 1 ? `${h}h` : '<1h';
}

export function firstVal(o) { if (!o) return null; const k = Object.keys(o); return k.length ? o[k[0]] : null; }
// GoPlus returns "1" on EVM and { status: "1" } on Solana.
export function flag(v) { return v && (typeof v === 'object' ? v.status : v); }
export function yes(v) { const f = flag(v); return f === 1 || f === '1'; }

export function utcDay(now = Date.now()) { return new Date(now).toISOString().slice(0, 10); }

// Constant-time string compare for the webhook secret.
export function safeEqual(a, b) {
  a = String(a || ''); b = String(b || '');
  if (!a || !b || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
