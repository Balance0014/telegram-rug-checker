// Telegram Bot API. A rate limit comes back as { ok:false, error_code:429, parameters:{ retry_after } }
// in the body; read the body whatever the HTTP status.
import { fetchJSON } from './sources.js';

// A 429 is retried up to `retries` times: wait retry_after, then twice that, each wait capped at 5 s.
export async function tg(env, method, body, retries = 2) {
  const r = await fetchJSON(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null);
  if (r && r.ok === false && r.error_code === 429 && retries > 0) {
    const waitMs = Math.min((+r.parameters?.retry_after || 1) * 1000 * (3 - retries), 5000);
    await new Promise((s) => setTimeout(s, waitMs));
    return tg(env, method, body, retries - 1);
  }
  return r;
}

export const NO_PREVIEW = { is_disabled: true };

export function send(env, chatId, text, extra = {}, retries = 2) {
  return tg(env, 'sendMessage', { chat_id: chatId, text, link_preview_options: NO_PREVIEW, ...extra }, retries);
}

// The bot's @username, for links. Set BOT_USERNAME, or it's fetched with getMe and cached for a day.
export async function botUsername(env) {
  if (env.BOT_USERNAME) return env.BOT_USERNAME.replace(/^@/, '');
  const cached = await env.KV.get('bot:username').catch(() => null);
  if (cached) return cached;
  const me = await tg(env, 'getMe', {});
  const name = me?.result?.username || '';
  if (name) await env.KV.put('bot:username', name, { expirationTtl: 86400 }).catch(() => {});
  return name;
}
