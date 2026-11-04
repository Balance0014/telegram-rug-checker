// Optional per-user daily limit on fresh checks, so a public bot can't burn through the free
// API limits. Set DAILY_LIMIT (e.g. "20"); unset or 0 means no limit. Cached results don't count.
import { utcDay } from './util.js';

export const dailyLimit = (env) => Math.max(0, Math.floor(+env.DAILY_LIMIT || 0));
const key = (uid, now) => `q:${uid}:${utcDay(now)}`;

// Counts the check before it runs. KV isn't atomic, so a burst of messages can go a little over
// the limit; that's fine for its purpose. Returns true if allowed.
export async function takeQuota(env, uid, now = Date.now()) {
  const limit = dailyLimit(env);
  if (!limit) return true;
  const used = +(await env.KV.get(key(uid, now)).catch(() => 0)) || 0;
  if (used >= limit) return false;
  await env.KV.put(key(uid, now), String(used + 1), { expirationTtl: 2 * 86400 }).catch(() => {});
  return true;
}

// Give the check back if it failed for reasons that aren't the user's fault.
export async function refundQuota(env, uid, now = Date.now()) {
  if (!dailyLimit(env)) return;
  const used = +(await env.KV.get(key(uid, now)).catch(() => 0)) || 0;
  if (used > 0) await env.KV.put(key(uid, now), String(used - 1), { expirationTtl: 2 * 86400 }).catch(() => {});
}
