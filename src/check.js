// One full check: market data, security data, the card. Results are cached for 5 minutes,
// so a token pasted in a busy group costs one set of API calls, not one per person.
import { normAddr, cleanSym, chainName } from './util.js';
import { dexLookup, goPlusSec, rugCheckReport, honeypotIs, SUPPORTED_CHAINS } from './sources.js';
import { renderCard, footer, rugWhen } from './card.js';

export const CHECK_TTL = 300;
export const checkKey = (addr) => `chk:${normAddr(addr)}`;

// Tokens whose liquidity this bot's own watch job saw disappear.
async function knownRug(env, addr) {
  try { return await env.DB.prepare('SELECT first_seen FROM rugged WHERE addr=?').bind(normAddr(addr)).first(); } catch { return null; }
}

export async function freshCheck(env, ca) {
  const { pair, failed: dexFailed } = await dexLookup(ca.addr);
  // No trading pair: stop here instead of asking GoPlus and RugCheck about an address that may be
  // wrong. Say whether DexScreener didn't answer or answered with nothing.
  if (!pair) {
    // After a rug the pair is often gone too: say what the watch saw instead of "not found".
    const rug = dexFailed ? null : await knownRug(env, ca.addr);
    return {
      card: (dexFailed
        ? "⚠️ DexScreener didn't answer, so I couldn't look this token up. Try again in a minute."
        : rug
          ? `🔴 This bot's watch saw this token's liquidity disappear ${rugWhen(rug)}, and DexScreener no longer lists a trading pair for it.`
          : '⚠️ Token not found. The address may be wrong, or the token has no trading pair on DexScreener yet.')
        + `\n\n${footer(['DexScreener'])}`,
      token: null, sym: null, chain: null, verdict: dexFailed ? 'lookup failed' : rug ? 'liquidity gone' : 'not found',
      flags: rug ? ['liquidity gone'] : [], noPair: true,
    };
  }
  const chain = pair.chainId;
  // The real token address: what people paste is often the pair address.
  const token = pair?.baseToken?.address || ca.addr;
  const isSol = chain === 'solana';

  if (pair && !SUPPORTED_CHAINS.has(chain)) {
    const sym = cleanSym(pair.baseToken?.symbol);
    return {
      card: `⚠️ This token is on ${chainName(chain)}, which the bot doesn't support\n${sym ? '$' + sym : ca.addr.slice(0, 6) + '…'} (${chainName(chain)})\n\nSupported: Solana, Ethereum, Base, BSC, Polygon, Arbitrum, Optimism, Avalanche.\n\n${footer(['DexScreener'])}`,
      token: null, sym: sym || null, chain, verdict: `${chain} not supported`, flags: [],
    };
  }

  const [gp, rcRes] = await Promise.all([
    goPlusSec(env, token, chain, isSol),
    isSol ? rugCheckReport(env, token) : Promise.resolve({ report: null, failed: false }),
  ]);
  let sec = gp.result || {};
  let secSource = Object.keys(sec).length ? 'goplus' : null;
  if (!secSource && !isSol) {
    const hp = await honeypotIs(token, chain).catch(() => null);
    if (hp) { sec = hp; secSource = 'honeypot.is'; }
  }

  const r = renderCard({ addr: token, chain, pair, sec, rc: rcRes.report, rcFailed: rcRes.failed, secSource, secFailed: gp.failed, knownRug: await knownRug(env, token) });
  const out = { card: r.card, token: pair ? token : null, sym: cleanSym(pair?.baseToken?.symbol) || null, chain,
                verdict: r.verdict, flags: r.flags };
  // Cache only complete results. A fallback or partial one should be retried by the next person.
  const complete = pair && secSource === 'goplus' && !(isSol && rcRes.failed);
  if (complete) await env.KV.put(checkKey(ca.addr), JSON.stringify(out), { expirationTtl: CHECK_TTL }).catch(() => {});
  return out;
}

export async function cachedCheck(env, addr) {
  const raw = await env.KV.get(checkKey(addr)).catch(() => null);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}
