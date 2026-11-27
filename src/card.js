// The risk card. Pure function: data in, text out, so every rule can be unit-tested.
// Rules only state facts the sources return. No price predictions, no "buy"/"sell" advice.
import { yes, flag, usd, fmtNum, ageStr, cleanSym, plural, chainName } from './util.js';

export const DISCLAIMER = 'Not a prediction and not financial advice.';
const andList = (s) => (s.length === 1 ? s[0] : `${s.slice(0, -1).join(', ')} and ${s[s.length - 1]}`);
// The footer names only the sources this card actually used.
export function footer(sources) {
  const s = sources.filter(Boolean);
  if (!s.length) return DISCLAIMER;
  return `Data from ${andList(s)}. ${DISCLAIMER}`;
}

// Owner-only switches, in the order the card lists them, with the short name used once ownership is
// renounced. The card and the crypto-research-skills token-rug-check rules use the same wording.
const OWNER_SWITCHES = [
  ['is_mintable', 'mint more tokens'], ['transfer_pausable', 'pause transfers'], ['is_blacklisted', 'blacklist wallets'],
  ['slippage_modifiable', 'change the tax'], ['personal_slippage_modifiable', "set one wallet's tax"],
  ['owner_change_balance', 'change balances'], ['trading_cooldown', 'set a trade cooldown'],
];

const BURN = /^0x0{40}$|^0x0{24,}dead$/i;

// Addresses that can't dump on you: the pair's own LP, lockers, burn and zero addresses.
// Left in, the LP pool alone can make a normal token look 60% held by one wallet.
// Only remove addresses that certainly can't sell; never an unlabeled whale.
function nonDumpHolder(h, lpAddr) {
  const tag = (h.tag || '').toLowerCase(), addr = (h.address || '').toLowerCase();
  return h.is_locked === 1 || h.is_locked === '1'
    || (lpAddr && addr === lpAddr)
    || /pancake|uniswap|raydium|sushi|biswap|\bpool\b|\blp\b|(?<![bc])lock(er|ed)?\b|burn|null|dead/.test(tag)
    || BURN.test(addr);
}

export function rugWhen(knownRug, now = Date.now()) {
  const ago = ageStr(knownRug.first_seen, now);
  return ago && ago !== '<1h' ? ago + ' ago' : 'within the last hour';
}

export function renderCard({ addr, chain, pair, sec, rc, rcFailed, secSource, secFailed, knownRug, now = Date.now() }) {
  const isSol = chain === 'solana';
  sec = sec || {};
  const lines = [];
  const flags = [];
  let red = 0, yellow = 0, green = 0;
  const R = (s) => { lines.push('🔴 ' + s); red++; flags.push(s); };
  const Y = (s) => { lines.push('🟡 ' + s); yellow++; flags.push(s); };
  const G = (s) => { lines.push('✅ ' + s); green++; };
  const secLoaded = Object.keys(sec).length > 0;

  if (knownRug) {
    // Three empty lookups in a row can also be a DexScreener glitch, so liquidity that's back is a warning.
    if (+pair?.liquidity?.usd > 0) Y(`This bot's watch found no liquidity for this token ${rugWhen(knownRug, now)}; it has liquidity again now`);
    else R(`This bot's watch saw the liquidity disappear ${rugWhen(knownRug, now)}`);
  }
  if (isSol && rcFailed) lines.push('⚠️ The RugCheck lookup failed, so the insider and LP-lock checks are missing. Try again in a minute.');
  if (!secLoaded && pair) {
    lines.push(secFailed
      ? '⚠️ The GoPlus lookup failed, so the contract checks are missing. Try again in a minute.'
      : '⚠️ GoPlus has no data on this token yet (common for new tokens), so the contract checks are missing.');
  } else if (secSource === 'honeypot.is') {
    lines.push(secFailed
      ? '⚠️ The GoPlus lookup failed, so only the honeypot.is checks ran (sell simulation, taxes, source verification).'
      : "⚠️ GoPlus has no data on this token yet, so only the honeypot.is checks ran (sell simulation, taxes, source verification).");
  }

  // ── can you sell, taxes, owner powers
  if (!isSol) {
    if (yes(sec.is_honeypot)) R('Honeypot: buys go through, sells fail');
    else if (sec.is_honeypot !== undefined) G(secSource === 'honeypot.is' ? 'Sell simulation passed' : 'Not flagged as a honeypot');
    const bt = Math.round((+sec.buy_tax || 0) * 100), st = Math.round((+sec.sell_tax || 0) * 100);
    if (bt > 10 || st > 10) R(`High tax: buy ${bt}% / sell ${st}%`);
    else if (bt > 0 || st > 0) Y(`Tax: buy ${bt}% / sell ${st}%`);
    if (yes(sec.cannot_sell_all)) R("You can't sell your whole balance at once");
    if (flag(sec.is_open_source) === '0') R('Contract source is not verified');
    if (yes(sec.hidden_owner)) R('Hidden owner');
    if (yes(sec.can_take_back_ownership)) R('Owner can reclaim ownership after renouncing');
    if (yes(sec.is_proxy)) Y('Upgradeable proxy: the contract code can be changed');
    // Owner-only functions can't be called once ownership is renounced, unless the owner can come back
    // (hidden owner, reclaimable ownership) or the code itself can be swapped (proxy).
    const renounced = BURN.test(sec.owner_address || '') && !yes(sec.hidden_owner)
      && !yes(sec.can_take_back_ownership) && !yes(sec.is_proxy);
    // Name the switches still in the code, so a renounced card doesn't hide that they exist.
    const left = OWNER_SWITCHES.filter(([k]) => yes(sec[k])).map(([, name]) => name);
    if (renounced) G(left.length ? `Ownership renounced, so nobody can use these owner switches: ${left.join(', ')}` : "Ownership renounced, so owner-only functions can't be called");
    else {
      if (yes(sec.is_mintable)) Y('Owner can mint more tokens');
      if (yes(sec.transfer_pausable)) Y('Transfers can be paused');
      if (yes(sec.is_blacklisted)) Y("Owner can blacklist wallets, and a blacklisted wallet can't sell");
      if (yes(sec.slippage_modifiable)) R('Tax can be changed at any time');
      if (yes(sec.personal_slippage_modifiable)) R('Tax can be changed for a single wallet');
      if (yes(sec.owner_change_balance)) R('Owner can change balances');
      if (yes(sec.trading_cooldown)) Y('Cooldown between trades');
    }
    if (yes(sec.selfdestruct)) R('Contract can self-destruct');
  } else {
    if (yes(sec.non_transferable ?? sec.none_transferable)) R("Token is non-transferable: it can't be sold");
    if (yes(sec.mintable)) Y('Mint authority still active');
    else if (sec.mintable !== undefined) G('Mint authority revoked');
    if (yes(sec.freezable)) R('Freeze authority active: your tokens can be frozen');
    if (yes(sec.balance_mutable_authority)) R('Balances can be changed');
    if (Array.isArray(sec.transfer_hook) && sec.transfer_hook.length) R('Transfer hook set: a program runs on every transfer and can block sells');
    // Token-2022 transfer fee: GoPlus gives it as a ratio (0.02 = 2%), charged on every transfer, sells included.
    const pct = (r) => +((+r || 0) * 100).toFixed(1);
    const fee = pct(sec.transfer_fee?.current_fee_rate?.fee_rate);
    const nextFee = Math.max(0, ...(sec.transfer_fee?.scheduled_fee_rate || []).map((f) => pct(f.fee_rate)));
    if (fee > 10) R(`High transfer fee: ${fee}% on every transfer, sells included`);
    else if (fee > 0) Y(`Transfer fee: ${fee}% on every transfer`);
    if (nextFee > fee) (nextFee > 10 ? R : Y)(`Transfer fee is scheduled to rise to ${nextFee}%`);
    if (yes(sec.transfer_fee_upgradable)) R('The transfer fee can be added or raised later');
    if (yes(sec.closable)) Y('Mint close authority is set');
    if (yes(sec.metadata_mutable)) Y('Name and logo can be changed');
  }

  // ── holders. GoPlus lists only the 10 largest holders, so after the pool, lockers and burn are
  // left out, this covers fewer wallets.
  const lpAddr = (pair?.pairAddress || '').toLowerCase();
  const counted = (sec.holders || []).filter((h) => !nonDumpHolder(h, lpAddr)).slice(0, 10);
  const top10 = counted.reduce((s, h) => s + (+(h.percent || 0)), 0) * 100;
  // Compare the rounded number, so the card never says "30%" under a rule that starts above 30.
  const topPct = Math.round(top10);
  const topLine = `Top holders own ${topPct}% (pool, lockers and burn left out)`;
  if (topPct > 50) R(topLine);
  else if (topPct > 30) Y(topLine);
  else if (topPct > 0) G(topLine);
  // GoPlus often leaves exchange wallets unlabeled, so they count toward the share. Say so under a
  // warning; the warning stays, since nothing in the data proves a wallet belongs to an exchange.
  const unlabeled = counted.filter((h) => !(h.tag || '').trim());
  if (topPct > 30 && unlabeled.length) {
    const biggest = (Math.max(...unlabeled.map((h) => +h.percent || 0)) * 100).toFixed(1);
    const cex = !isSol && yes(sec.is_in_cex?.listed) ? (sec.is_in_cex.cex_list || []).filter(Boolean) : [];
    lines.push(`ℹ️ May include exchange wallets: ${unlabeled.length} of ${counted.length} have no label (largest ${biggest}%)${cex.length ? `; GoPlus lists it on ${andList(cex)}` : ''}`);
  }
  // Holder count from GoPlus only, on every chain, and the card says so. RugCheck counts differently
  // (2,118,440 against GoPlus's 1,020,041 for BONK on 2026-11-27), so the two are never mixed.
  if (+sec.holder_count) lines.push(`👥 ${plural(+sec.holder_count, 'holder')} (GoPlus)`);
  if (+sec.total_supply > 0) lines.push(`🪙 Supply ${fmtNum(sec.total_supply)}`);

  // ── liquidity lock. Each line names what it measured.
  // Solana: the locked or burned share of the token's liquidity across all its pools, weighted by
  // dollar value. That is the figure RugCheck's summary endpoint reports (on 2026-11-27 both gave
  // 21.26% for BONK over 1,287 pools, while the deepest pool alone read 0%), worked out here from the
  // full report's markets. GoPlus's Solana LP data can call a 99%-burned pool "unlocked", so it isn't used.
  // EVM: add up GoPlus lp_holders, the holders of the pool's LP tokens: locked, burned, or held by the
  // token's own contract with ownership renounced (it can't withdraw). Uniswap v3/v4-style pools issue
  // no LP tokens, so they aren't in this figure.
  const lp = sec.lp_holders || [];
  const lpVal = (m) => (+m.lp?.quoteUSD || 0) + (+m.lp?.baseUSD || 0);
  const rcMarkets = (rc?.markets || []).filter((m) => typeof m.lp?.lpLockedPct === 'number' && lpVal(m) > 0);
  const rcValue = rcMarkets.reduce((s, m) => s + lpVal(m), 0);
  const rcLpPct = rcValue > 0 ? rcMarkets.reduce((s, m) => s + lpVal(m) * m.lp.lpLockedPct, 0) / rcValue : null;
  const lpProviders = +rc?.totalLPProviders || 0;
  const SOL_LP = ' · all pools, by value (RugCheck)', EVM_LP = ' · LP-token pools (GoPlus)';
  // Percentages are rounded before they're compared, so 89.6% reads "90%" and is green.
  const onlyLocked = (p, of) => (p > 0 ? `Only ${p}% of the liquidity is locked or burned` : 'None of the liquidity is locked or burned') + of;
  let lpKnown = false;
  const rcLp = () => {
    const p = Math.round(rcLpPct);
    lpKnown = true;
    if (p >= 90) G(`Liquidity ${p}% locked or burned${SOL_LP}`);
    else if (p >= 50) Y(onlyLocked(p, SOL_LP));
    else if (lpProviders > 0 && lpProviders < 10) R(`Most liquidity is unlocked and held by ${plural(lpProviders, 'wallet')}, so it can be pulled`);
    // Unlocked but spread across many LP providers is normal for older tokens: a fact, not a warning.
    else if (lpProviders >= 10) lines.push(`🔓 ${p > 0 ? `Liquidity ${p}% locked or burned` : 'No liquidity locked or burned'}${SOL_LP}; LP spread across ${plural(lpProviders, 'wallet')}`);
    else Y(onlyLocked(p, SOL_LP));
  };
  // On Solana only RugCheck's number is used: GoPlus's Solana LP entries have no address to test for
  // a burn or a lock, so its rules below would call a burned pool unlocked.
  if (isSol) { if (rcLpPct !== null) rcLp(); }
  else if (lp.length) {
    lpKnown = true;
    const token = (addr || '').toLowerCase();
    const ownerGone = BURN.test(sec.owner_address || '') && !yes(sec.hidden_owner) && !yes(sec.can_take_back_ownership) && !yes(sec.is_proxy);
    const safe = (h) => h.is_locked === 1 || h.is_locked === '1' || BURN.test(h.address || '')
      || (ownerGone && (h.address || '').toLowerCase() === token);
    const lockedPct = Math.round(lp.filter(safe).reduce((s, h) => s + (+h.percent || 0), 0) * 100);
    const biggest = Math.round(Math.max(0, ...lp.filter((h) => !safe(h)).map((h) => +h.percent || 0)) * 100);
    if (lockedPct >= 90) G(`Liquidity ${lockedPct}% locked or burned${EVM_LP}`);
    else if (biggest >= 50) R(`${biggest}% of liquidity is in one unlocked wallet, so it can be pulled`);
    else Y(onlyLocked(lockedPct, EVM_LP));
  }

  // ── RugCheck: rugged flag, insider networks, creator
  if (rc) {
    if (rc.rugged === true) R('RugCheck marks this token as rugged');
    const sup = +(rc.token?.supply) || 0;
    const insAmt = (rc.insiderNetworks || []).reduce((s, n) => s + (+n.tokenAmount || 0), 0);
    const insPct = sup > 0 ? insAmt / sup * 100 : 0;
    const insN = rc.graphInsidersDetected || 0;
    const who = insN > 1 ? ` (${insN} wallets)` : '';
    // Networks can overlap, so the sum can exceed 100%. Then the share means nothing: report the
    // finding as a warning, not a number.
    const hold = () => (insN === 1 ? `One linked insider wallet holds ${insPct.toFixed(0)}% of supply`
      : `Linked insider wallets hold ${insPct.toFixed(0)}% of supply${who}`);
    if (insPct > 100) Y(`Linked insider networks${who} overlap, so their share of supply can't be measured`);
    else if (insPct >= 20) R(hold());
    else if (insPct >= 5) Y(hold());
    else if (insN > 0) lines.push(`👀 ${plural(insN, 'linked insider wallet')}, ${insPct.toFixed(1)}% of supply`);
    // Creator holdings count from 0.1% of supply (compared at one decimal place). Creators often keep a
    // dust balance: BONK's creator held 146,082 BONK on 2026-11-27, about 0.0000002% of supply, and a
    // warning for that only inflated the count. Both numbers are raw units, so no decimals step.
    // With no supply to compare against, any balance is still reported.
    const crePct = sup > 0 ? Math.round(+rc.creatorBalance / sup * 1000) / 10 : null;
    if (crePct === null ? +rc.creatorBalance > 0 : crePct >= 0.1) Y(crePct === null ? 'Creator still holds tokens' : `Creator still holds ${crePct.toFixed(1)}% of supply`);
    const devN = (rc.creatorTokens || []).length;
    if (devN > 1) lines.push(`🧬 Creator has launched ${devN} tokens`);
  }

  if (!lines.length) lines.push('⚠️ Not enough data on this token yet (very new, or DexScreener has no trading pair for it).');

  // ── market, one line
  const mkt = [];
  if (pair?.liquidity?.usd != null) mkt.push(`💧 ${usd(pair.liquidity.usd)} liquidity`);
  if (pair?.volume?.h24 != null) mkt.push(`24h vol ${usd(pair.volume.h24)}`);
  if (pair?.txns?.h24) mkt.push(`${plural(+pair.txns.h24.buys || 0, 'buy')} / ${plural(+pair.txns.h24.sells || 0, 'sell')}`);
  // A change of 10,000% or more is almost always a stale or empty pool; don't show it.
  if (pair?.priceChange?.h24 != null && Math.abs(+pair.priceChange.h24) < 10000) {
    const ch = Math.round(+pair.priceChange.h24) || 0;   // || 0 turns -0 into 0
    mkt.push(`24h ${ch > 0 ? '+' : ''}${ch}%`);
  }
  if (mkt.length) lines.push(mkt.join(' · '));

  // ── what the project says about itself, quoted, plus links
  const desc = (sec.metadata?.description || pair?.info?.description || '').trim();
  if (desc) lines.push(`📋 Project says: "${desc.slice(0, 140)}${desc.length > 140 ? '…' : ''}" (unverified)`);
  const site = pair?.info?.websites?.[0]?.url;
  // DexScreener returns socials as { type, url }; its published schema says { platform, handle }. Read both.
  const twS = (pair?.info?.socials || []).find((s) => /^(twitter|x)$/i.test(s.type || s.platform || '')
    || /^https?:\/\/(www\.)?(twitter|x)\.com\//i.test(s.url || ''));
  const tw = twS && (twS.url || (twS.handle ? `https://x.com/${String(twS.handle).replace(/^@/, '')}` : null));
  const links = [site && `Site ${site}`, tw && `X ${tw}`].filter(Boolean);
  if (links.length) lines.push('🔗 ' + links.join(' · '));

  // ── verdict, from the actual counts
  // The fallback is explained in the card body, so the verdict line doesn't repeat it.
  const warnings = (n) => plural(n, 'warning');
  let verdict;
  if (red > 0) verdict = `🔴 High risk · ${plural(red, 'red flag')}${yellow ? ` + ${warnings(yellow)}` : ''}`;
  else if (yellow > 0) verdict = `🟡 Caution · ${warnings(yellow)}`;
  else if (secSource === 'honeypot.is') verdict = '⚠️ Only the honeypot, tax and source-code checks ran (backup source). Check again later for the full list.';
  // Green needs a pair, a liquidity-lock reading and the full contract data, not just two passes.
  else if (green >= 2 && secLoaded && pair && lpKnown && !(isSol && rcFailed)) verdict = `🟢 No alarms raised · ${plural(green, 'check')} passed`;
  else if (secLoaded) verdict = '⚠️ No red flags, but too few checks ran or passed to call it clean (new token, no liquidity-lock data, or a source didn\'t answer). Don\'t read this as safe.';
  else verdict = pair
    ? '⚠️ The contract checks are missing. Don\'t read this as safe.'
    : '⚠️ Token not found. The address may be wrong, or DexScreener has no trading pair for it.';

  const sym = cleanSym(pair?.baseToken?.symbol);
  const head = [`${sym ? '$' + sym : addr.slice(0, 6) + '…'} (${chainName(chain)})`];
  const age = ageStr(pair?.pairCreatedAt, now);
  if (age) head.push(`pool age ${age}`);
  if (pair?.marketCap) head.push(`mcap ${usd(pair.marketCap)}`);
  else if (pair?.fdv) head.push(`FDV ${usd(pair.fdv)}`);

  const used = [secSource === 'goplus' && 'GoPlus', secSource === 'honeypot.is' && 'honeypot.is', rc && 'RugCheck', pair && 'DexScreener'];
  const card = `${verdict}\n${head.join(' · ')}\n\n${lines.join('\n')}\n\n${footer(used)}`;
  return { card, verdict, flags, red, yellow, green };
}
