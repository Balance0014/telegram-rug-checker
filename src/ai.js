// Optional one- or two-sentence summary added to fresh checks, written by Workers AI from the card's
// own flags. On when the worker has an AI binding (see wrangler.toml) and AI_SUMMARY isn't "off".
// The prompt asks the model to restate only the flags. Its answer is thrown away if it is empty,
// too long, or reads like price talk, advice, or a safety verdict.
export const AI_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';

// "Buy" alone is allowed: "you can buy but not sell" is how a honeypot is described.
// "Safe" is not: the card never calls a token safe, so the summary can't either.
export const ADVICE = /\b(buy now|buy it|buy more|buy the dip|should (buy|sell)|worth buying|good buy|time to (buy|sell)|sell now|ape|aping|moon|mooning|pump(ing)?|dump(ing)?|100x|10x|1000x|to the moon|will (go up|rise|drop|fall|crash)|price (will|could|should)|undervalued|gem|guaranteed|can'?t lose|financial advice|nfa|good entry|entry point|take profit|all in|safe|safer|low[- ]risk|no risk|risk[- ]free|legit|trustworthy|can be trusted)\b/i;

export const aiEnabled = (env) => !!env.AI && String(env.AI_SUMMARY || '').toLowerCase() !== 'off';

export function acceptSummary(line) {
  line = String(line || '').trim();
  if (!line || line.length > 200 || ADVICE.test(line)) return null;
  return line;
}

function hash(s) { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0; return h; }

export async function summarize(env, verdict, flags) {
  if (!aiEnabled(env)) return null;
  const flagsStr = (flags || []).slice(0, 6).join('; ') || 'no risk flags found';
  // Same verdict and flags → same summary, so cache it for a day.
  const key = `ai:${hash(verdict + '|' + flagsStr)}`;
  const hit = await env.KV.get(key).catch(() => null);
  if (hit) return hit;
  const system = 'You explain token contract check results in plain English. Using ONLY the verdict and flags given, write one or two sentences (under 40 words) naming the biggest risk the flags show, or saying that no red flags were found. Never add facts, never predict price, never say whether to buy or sell, never call a token safe. Output JSON only: {"line":"..."}';
  let out = null;
  try {
    const r = await env.AI.run(AI_MODEL, { temperature: 0, max_tokens: 120, messages: [
      { role: 'system', content: system },
      { role: 'user', content: `<verdict>${verdict}</verdict><flags>${flagsStr}</flags>` },
    ] });
    const resp = r?.response;
    const obj = typeof resp === 'object' ? resp : JSON.parse(String(resp).match(/\{[\s\S]*?\}/)?.[0] || 'null');
    out = acceptSummary(obj?.line);
  } catch { out = null; }
  if (out) await env.KV.put(key, out, { expirationTtl: 86400 }).catch(() => {});
  return out;
}
