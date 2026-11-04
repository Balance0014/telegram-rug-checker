// Points your bot at the deployed worker and registers the command menu. Run once after deploying:
//   TELEGRAM_BOT_TOKEN=... TELEGRAM_WEBHOOK_SECRET=... WORKER_URL=<the URL wrangler deploy printed> \
//   node scripts/set-webhook.mjs
// Use the same TELEGRAM_WEBHOOK_SECRET you gave `wrangler secret put`.
const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_WEBHOOK_SECRET: secret, WORKER_URL: base } = process.env;
if (!token || !secret || !base) {
  console.error('Set TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET and WORKER_URL first.');
  process.exit(1);
}
if (!/^[A-Za-z0-9_-]{1,256}$/.test(secret)) {
  console.error('TELEGRAM_WEBHOOK_SECRET may only use A-Z, a-z, 0-9, _ and - (1-256 characters).');
  process.exit(1);
}
const call = async (method, body) => {
  const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }).then((x) => x.json());
  console.log(method, r.ok ? 'ok' : `failed: ${r.description}`);
  if (!r.ok) process.exitCode = 1;
};
await call('setWebhook', {
  url: base.replace(/\/+$/, '') + '/telegram/webhook',
  secret_token: secret,
  allowed_updates: ['message', 'callback_query', 'inline_query'],
  drop_pending_updates: true,
});
await call('setMyCommands', { commands: [
  { command: 'watch', description: "Alert me if a token's liquidity or price halves" },
  { command: 'unwatch', description: 'Stop watching a token' },
  { command: 'list', description: 'Tokens you are watching' },
  { command: 'help', description: 'How it works' },
] });
