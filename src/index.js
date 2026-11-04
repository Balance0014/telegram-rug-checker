// telegram-rug-checker · a Telegram bot on Cloudflare Workers.
// Before you buy: send a token address, get a risk card (honeypot, taxes, owner powers, holders,
// liquidity lock, insiders). After you buy: /watch it and get a message if liquidity is pulled
// or drops to half its peak, or the price halves. It only reports facts from public data; it never predicts price.
import { extractCA, extractAllCA, normAddr, safeEqual, short } from './util.js';
import { freshCheck, cachedCheck } from './check.js';
import { send, tg, botUsername, NO_PREVIEW } from './telegram.js';
import { runWatchJob, cmdWatch, cmdUnwatch, cmdList, unwatchAddr, WATCH_HOW } from './watch.js';
import { summarize, aiEnabled } from './ai.js';
import { takeQuota, refundQuota, dailyLimit } from './quota.js';
import { DISCLAIMER } from './card.js';

export const WEBHOOK_PATH = '/telegram/webhook';

const help = (name) => `Send me a token address (Solana, Ethereum, Base, BSC, Polygon, Arbitrum, Optimism, Avalanche). I'll check whether it's flagged as a honeypot, its taxes, what the owner can still change, how concentrated the holders are, whether the liquidity is locked, and (on Solana) linked insider wallets.

After you buy, tap "Watch it" under the result in a private chat, or send /watch <address>. ${WATCH_HOW}

/watch <address> · /unwatch <address> · /list · /help${name ? `\nIn any chat: type @${name} <address> to share a recent check.` : ''}

${DISCLAIMER}`;

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === '/health') return new Response('ok');
    if (req.method === 'POST' && url.pathname === WEBHOOK_PATH) {
      // Fail closed: without a configured secret, or with the wrong one, nothing gets in.
      if (!env.TELEGRAM_WEBHOOK_SECRET || !safeEqual(req.headers.get('x-telegram-bot-api-secret-token'), env.TELEGRAM_WEBHOOK_SECRET)) {
        return new Response('forbidden', { status: 403 });
      }
      let update; try { update = await req.json(); } catch { return new Response('ok'); }
      ctx.waitUntil(handleUpdate(update, env).catch((e) => console.error('update', e)));
      return new Response('ok');
    }
    return new Response('telegram-rug-checker', { status: 200 });
  },
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runWatchJob(env).catch((e) => console.error('watch job', e)));
  },
};

export async function handleUpdate(u, env) {
  if (u.inline_query) return void await handleInlineQuery(u.inline_query, env);
  if (u.callback_query) return void await handleCallback(u.callback_query, env);
  const m = u.message;
  if (!m || !m.text || m.from?.is_bot) return;
  const chatId = m.chat.id;
  const userId = String(m.from?.id || chatId);
  const isPrivate = m.chat.type === 'private';
  const text = m.text.trim();

  // "/help@otherbot" is meant for another bot in the group.
  const to = text.match(/^\/\w+@(\w+)/)?.[1];
  if (to) {
    const me = await botUsername(env).catch(() => '');
    if (me && to.toLowerCase() !== me.toLowerCase()) return;
  }

  if (/^\/start\b/.test(text)) {
    const arg = text.split(/\s+/)[1] || '';
    if (arg.startsWith('scan_')) { const ca = extractCA(arg.slice(5)); if (ca) return void await handleScan(env, chatId, isPrivate, userId, ca, arg); }
    return void await send(env, chatId, help(await botUsername(env).catch(() => '')));
  }
  if (/^\/help\b/.test(text)) return void await send(env, chatId, help(await botUsername(env).catch(() => '')));
  if (/^\/watch\b/.test(text)) return void await cmdWatch(env, chatId, text);
  if (/^\/unwatch\b/.test(text)) return void await cmdUnwatch(env, chatId, text);
  if (/^\/list\b/.test(text)) return void await cmdList(env, chatId);

  // In groups, only messages with an address get an answer, so the bot stays quiet otherwise.
  const ca = extractCA(text);
  if (!ca) { if (isPrivate && !text.startsWith('/')) await send(env, chatId, 'Send me a token address to check it. /help for more.'); return; }
  await handleScan(env, chatId, isPrivate, userId, ca, text);
}

function watchButton(res, isPrivate) {
  // Alerts go to the chat that asked; in a group that would ping everyone, so the button is DM-only.
  if (!res.token || !isPrivate) return undefined;
  return { inline_keyboard: [[{ text: '🔔 Watch it', callback_data: 'w:' + res.token }]] };
}

export async function handleScan(env, chatId, isPrivate, userId, ca, text) {
  tg(env, 'sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
  let res = await cachedCheck(env, ca.addr);
  let fresh = false;
  if (!res) {
    if (!(await takeQuota(env, userId))) {
      return void await send(env, chatId, `You've used ${dailyLimit(env) === 1 ? 'your 1 check' : `all ${dailyLimit(env)} checks`} for today. The count resets at 00:00 UTC. A token with a complete check from the last 5 minutes doesn't count.`);
    }
    try {
      res = await freshCheck(env, ca); fresh = true;
      if (res.noPair) await refundQuota(env, userId);     // nothing was checked
    }
    catch (e) {
      console.error('check', e);
      await refundQuota(env, userId);
      return void await send(env, chatId, '⚠️ The check failed. Send the address again in a moment.');
    }
  }
  const sent = await send(env, chatId, res.card, { reply_markup: watchButton(res, isPrivate) });
  // Add the AI line above the footer by editing the card, so the card itself never waits on the model.
  if (fresh && res.token && aiEnabled(env) && sent?.result?.message_id) {
    const line = await summarize(env, res.verdict, res.flags).catch(() => null);
    if (line) {
      const cut = res.card.lastIndexOf('\n\n');
      await tg(env, 'editMessageText', { chat_id: chatId, message_id: sent.result.message_id,
        text: `${res.card.slice(0, cut)}\n\n💬 ${line}${res.card.slice(cut)}`,
        link_preview_options: NO_PREVIEW, reply_markup: watchButton(res, isPrivate) }).catch(() => {});
    }
  }
  const n = extractAllCA(text).length;
  if (n > 1) await send(env, chatId, `That message had ${n} addresses; I checked the first. Send the others one at a time.`);
}

async function handleCallback(cq, env) {
  await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id }).catch(() => {});
  const chatId = cq.message?.chat?.id;
  const data = cq.data || '';
  if (!chatId) return;
  if (data.startsWith('w:')) await cmdWatch(env, chatId, '/watch ' + data.slice(2));
  else if (data.startsWith('u:')) await unwatchAddr(env, chatId, data.slice(2));
}

// Inline mode: @yourbot <address> in any chat. Inline answers have to come back fast, so only
// cached results are offered; otherwise a button that runs the check in a private chat.
async function handleInlineQuery(iq, env) {
  // If the username can't be looked up, leave it out rather than print a bare "@".
  const name = await botUsername(env).catch(() => '');
  const at = name ? '@' + name : 'this bot';
  const ca = extractCA((iq.query || '').trim());
  const results = [];
  if (!ca) {
    results.push({ type: 'article', id: 'help', title: 'Type a token address',
      description: name ? `${at} <address> shares a recent check here` : 'Add an address to share a recent check here',
      input_message_content: { message_text: `Check a token contract before you buy: send its address to ${at}`, link_preview_options: NO_PREVIEW } });
  } else {
    const res = await cachedCheck(env, ca.addr);
    if (res?.card) {
      results.push({ type: 'article', id: normAddr(ca.addr).slice(0, 60),
        title: `${res.sym ? '$' + res.sym : 'Token'} · ${short(res.verdict, 48)}`,
        description: 'Send this check to the chat',
        input_message_content: { message_text: res.card, link_preview_options: NO_PREVIEW } });
    } else if (name) {
      results.push({ type: 'article', id: 'scan_' + ca.addr.slice(0, 50), title: 'Check this token',
        description: 'No recent complete check. Sends a button that runs one',
        input_message_content: { message_text: `Contract check for this token:\n${ca.addr}`, link_preview_options: NO_PREVIEW },
        reply_markup: { inline_keyboard: [[{ text: '🔍 Check it', url: `https://t.me/${name}?start=scan_${ca.addr}` }]] } });
    }
  }
  await tg(env, 'answerInlineQuery', { inline_query_id: iq.id, cache_time: 30, is_personal: true, results }).catch(() => {});
}
