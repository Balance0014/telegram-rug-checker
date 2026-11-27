# telegram-rug-checker: a rug-pull and honeypot checker bot for Telegram

A Telegram bot that checks a token contract for rug-pull and honeypot signs before you buy, and watches its liquidity afterwards. Paste an address and it reports whether the token is flagged as a honeypot, its taxes (buy and sell tax on EVM chains, the transfer fee on Solana), what the owner can still change, how concentrated the holders are, and whether the liquidity is locked.

It runs on Cloudflare Workers, and the data sources are free and need no API keys. In my tests, run from my machine rather than a deployed worker, a fresh check took 2 to 5 seconds when every source answered, and up to 9 seconds when RugCheck didn't answer.

[中文说明](README.zh-CN.md) · MIT · Solana, Ethereum, Base, BSC, Polygon, Arbitrum, Optimism, Avalanche · by [Balance Zhao](https://x.com/balance0014)

Many rug pulls show up on-chain before you buy: a token you can't sell, a 99% sell tax, an owner who can raise the tax tomorrow, liquidity that isn't locked, ten wallets holding most of the supply. The data is public but spread across four sites. The bot queries them and posts one summary in the chat.

The card for PEPE on Ethereum, from the bot's card code on real data, November 27, 2026, 11:10 UTC, with the AI summary turned off:

```text
🟡 Caution · 1 warning
$PEPE (Ethereum) · pool age 1322d · mcap $1.50B

✅ Not flagged as a honeypot
✅ Ownership renounced, so nobody can use these owner switches: pause transfers, blacklist wallets
🟡 Top holders own 36% (pool, lockers and burn left out)
ℹ️ May include exchange wallets: 9 of 9 have no label (largest 11.9%); GoPlus lists it on Binance and Coinbase
👥 580,960 holders (GoPlus)
🪙 Supply 420.7T
✅ Liquidity 99% locked or burned · LP-token pools (GoPlus)
💧 $23.8M liquidity · 24h vol $890K · 273 buys / 374 sells · 24h +2%
🔗 Site https://www.pepe.vip/ · X https://twitter.com/pepecoineth

Data from GoPlus and DexScreener. Not a prediction and not financial advice.
```

## What it checks

| | EVM chains | Solana |
| --- | --- | --- |
| Can you sell? | Honeypot flag from GoPlus; on Ethereum, BSC and Base, if GoPlus doesn't answer or has no data, a buy/sell simulation from honeypot.is. Also: can't sell your whole balance, owner can blacklist wallets | Non-transferable, freeze authority, transfer hook |
| Taxes and owner powers | Buy/sell tax, tax changeable (for everyone or one wallet), hidden owner, reclaimable ownership, upgradeable proxy, balances editable, mintable, pausable, trade cooldown, self-destruct, unverified source | Current transfer fee and any scheduled rise, a fee that can be added or raised later, mint authority, balance-changing authority, mint close authority, mutable name and logo |
| Holders | Share held by the largest holders GoPlus lists (up to 10), with the LP pool, lockers and burn addresses left out. The holder count is GoPlus's | Same, but the pool is left out only when GoPlus tags it. Plus linked insider wallets, and creator holdings of 0.1% of supply or more (RugCheck) |
| Liquidity | Share of the LP locked, burned, or held by the token's own contract after ownership is renounced (GoPlus LP holders). Uniswap v3 and v4 style pools issue no LP tokens, so they aren't counted. One unlocked wallet with half or more of the LP is a red flag | Locked or burned share of all the token's pools, weighted by dollar value (RugCheck; the same figure as its summary). 50 to 89% locked is a warning. Under half locked is a red flag when fewer than 10 wallets hold the LP, and a warning when RugCheck doesn't report how many do. Spread over 10 or more, which is normal for older tokens, it's shown as a plain line |
| Market | Liquidity, 24h volume, buys and sells, 24h change, pool age, market cap, the project's links (DexScreener) | Same |

When ownership is renounced, the owner-only warnings (mint, pause, blacklist, tax and balance changes, cooldown) become one passed check that names the switches still in the code, because nobody can use them. That doesn't apply if the owner is hidden, ownership can be reclaimed, or the contract is an upgradeable proxy.

Any red flag makes the headline red; otherwise any warning makes it yellow. Green needs at least two passed checks, a trading pair, a liquidity-lock reading and an answer from GoPlus (plus RugCheck on Solana). If a lookup fails, the card says which checks are missing instead.

**After you buy**, tap **Watch it** under the card in a private chat, or send `/watch <address>` (in a group with privacy mode on, `/watch@yourbot <address>`). Every 2 minutes for 7 days the bot checks the token's liquidity and price, and messages that chat if the liquidity is pulled or drops to half its peak, or the price falls to half of what it was when you started watching. Then it stops watching that token.

The alert comes after the drop, not before it. If DexScreener still lists the pool with some liquidity left, the 50% rule fires on the next check. If it shows zero liquidity or drops the pair, that has to happen in three checks in a row, so one bad API response doesn't set off an alert; that alert comes 4 to 6 minutes later. A pair listed without a liquidity figure counts as no data, and `/watch` refuses a token whose pair shows no liquidity. Both timings start when DexScreener's data changes, which can lag the chain. Once the watch sees a token's liquidity disappear, every later check of that token on your deployment says so (once any cached result has expired, at most 5 minutes later): as a red flag while the pair is gone or shows no liquidity, and as a warning if liquidity shows up again, since a DexScreener glitch can also produce three empty lookups in a row.

**In any chat**, type `@yourbot <address>` to share a recent check. Inline answers have to come back fast, so this only shares results cached in the last 5 minutes. For any other token it posts a button that opens the bot and runs the check there.

**AI summary (on by default):** on fresh checks, Workers AI adds one or two sentences above the footer. The prompt asks it to restate only the card's flags. The bot drops any reply over 200 characters and any that reads like a price call, buy/sell advice or a safety verdict.

## What it doesn't do

It never predicts price, never says buy or sell, never connects to a wallet and never asks for a private key or seed phrase. It only looks at the contract and the pool. Holders can still dump a token with a clean contract, and the team can still walk away. A green card only means none of these checks fired.

## Deploy

You need Node 20+, a Cloudflare account (the free plan works) and a Telegram account.

1. **Create the bot.** In Telegram, talk to [@BotFather](https://t.me/BotFather): `/newbot`, then copy the token. To use it in groups, send `/setprivacy`, pick your bot and choose **Disable**; otherwise, in groups it only sees commands addressed to it, such as `/watch@yourbot <address>`, not pasted addresses. If the bot is already in a group, remove it and add it again after the change (or make it an admin). For `@yourbot <address>` in other chats, also send `/setinline`, pick your bot and type a placeholder such as `token address`.
2. **Get the code and log in to Cloudflare.**
   ```bash
   git clone https://github.com/Balance0014/telegram-rug-checker
   cd telegram-rug-checker
   npm install
   npx wrangler login
   ```
3. **Create the storage.** Each command prints an ID; paste both into `wrangler.toml`.
   ```bash
   npx wrangler kv namespace create KV
   npx wrangler d1 create rug-checker
   ```
   Then create the tables:
   ```bash
   npx wrangler d1 execute rug-checker --remote --file schema.sql
   ```
4. **Add the secrets.** The webhook secret is any string of 1 to 256 letters, digits, `_` and `-`. Telegram sends it with every update, and the worker rejects requests without it. Keep it for step 5.
   ```bash
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   openssl rand -hex 32        # use the output as the webhook secret
   npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
   ```
5. **Deploy and connect the webhook.** Use the URL that `wrangler deploy` prints.
   ```bash
   npx wrangler deploy
   TELEGRAM_BOT_TOKEN=... TELEGRAM_WEBHOOK_SECRET=... WORKER_URL=https://... npm run webhook
   ```
6. Send your bot a token address.

## Settings

In `wrangler.toml` under `[vars]`:

| Variable | Default | What it does |
| --- | --- | --- |
| `DAILY_LIMIT` | `0` (no limit) | Fresh checks per user per day (UTC). Cached results don't count. Set it if the bot is public. |
| `WATCH_LIMIT` | `5` | Tokens one chat can watch at once. |
| `AI_SUMMARY` | `on` | `off` skips the summary. Removing the `[ai]` binding also turns it off. |
| `BOT_USERNAME` | (looked up) | Your bot's username, for links. Commented out in the file; if unset, it's looked up with `getMe` and cached for a day. |

## Free-plan limits

On the free plan the bot handles at least 250 fresh checks a day, up to about 6,900 watches, and 240 watched tokens per 2-minute run before it starts rotating through them.

<details>
<summary>Where those numbers come from</summary>

All four data sources are free with no keys, and each has its own rate limit. When GoPlus times out, rate-limits (GoPlus uses code 4029 for this) or has a server error, the bot stops calling it for 30 seconds and uses honeypot.is on Ethereum, BSC and Base (other chains get no fallback). When RugCheck times out, rate-limits or has a server error, the bot stops calling it for 60 seconds. A complete result is cached for 5 minutes, so a token pasted in a busy group costs one set of calls. GoPlus answers are cached for 10 minutes, so the contract data on a card can be up to about 15 minutes old.

On the Workers free plan, KV allows 1,000 writes a day. A fresh check writes up to 4 keys (usually 2 or 3), and cached checks and the watch job write none, so that's at least 250 fresh checks a day. If you outgrow that, the Workers Paid plan ($5 a month) includes a million KV writes a month.

D1 allows 100,000 row writes a day on the free plan, and index updates count as writes. The watch job's lock uses at most 1,440 of them a day (two per run). Adding or removing a watch writes a few rows, and a token's liquidity peak is recorded only when it's 5% above the last one. D1 also allows 5 million rows read a day. Each run of the watch job reads the whole watchlist once, so the free reads last up to about 6,900 watches (5 million ÷ 720 runs). The AI summary uses Workers AI, which includes 10,000 neurons a day; once those run out, cards go out without the summary.

Each run of the watch job also has to fit the free plan's per-run limits: 50 fetch subrequests and 50 D1 queries (a batch counts as one). It looks up 30 tokens per DexScreener request, sends all its database writes as one batch, and sends at most 20 messages per run, with no retries; the rest wait for the next run. With 240 tokens spread over all eight chains, that's at most 35 fetches (15 DexScreener, 20 Telegram) and 5 D1 queries per run (6 once there are more than 240).

The free plan also allows 10 ms of CPU per run. On my machine (Node 24), parsing a real 30-token DexScreener response and picking the pairs took about 0.3 ms, so the 15 responses of a worst-case run come to about 5 ms. I haven't measured CPU time on a deployed free-plan worker.

</details>

## Known gaps

- **New tokens** often aren't indexed by GoPlus or RugCheck yet. The card says the contract checks are missing instead of guessing.
- **Not covered:** first-buyer and sniper concentration (needs a paid RPC), tax changes after you start watching, and chains other than the eight above.
- **Watches are per chat.** `/watch` in a group sends alerts to the group.
- **Above 240 watched tokens**, the watch job checks them in a rotating window, so each token is checked less often than every 2 minutes.
- **Exchange wallets count as holders.** On large listed tokens like PEPE above, the top-holder share includes exchange wallets. When a top-holder warning counts unlabeled wallets, the card adds a line saying some may be exchanges.
- **In groups with privacy mode off**, any 40-to-44-character string of base58 letters and digits gets a reply, so a long ID that isn't a token address gets a short "Token not found" reply.

## Development

```bash
npm test
```

The tests run offline on Node 20+, with fake KV, D1 and `fetch`. The fake KV rejects expiry times under 60 seconds, as the real one does. They cover the card rules that are easy to get wrong (the LP pool counted as a whale, renounced ownership, overlapping insider networks, jumps from stale pools, fork copies of an Ethereum address outnumbering the real pools, Solana transfer fees, liquidity locked in small pools but not the deepest one, a creator's leftover dust balance, unlabeled top holders that may be exchanges), the watch job's edge cases, the webhook secret and the fallbacks.

```text
src/
  index.js     webhook, commands, inline mode, cron entry
  check.js     one full check, with the 5-minute cache
  card.js      the risk card (pure function)
  sources.js   GoPlus, RugCheck, honeypot.is, DexScreener
  watch.js     the watch job: /watch, /unwatch, /list and the 2-minute cron
  ai.js        optional summary and its filter
  quota.js     optional daily limit
  telegram.js  Bot API calls
  util.js      address parsing and formatting
scripts/
  set-webhook.mjs   sets the webhook and the command menu
schema.sql     D1 tables
test/          offline tests
```

Issues and pull requests are welcome. If the card gets a token wrong, open an issue with the address and chain.

## FAQ

**How do I check if a token is a rug pull before I buy?**  
Look at five things: whether you can sell it (a honeypot can't be sold), the buy and sell tax, what the owner can still change, how much the largest wallets hold, and whether the liquidity is locked. They're public, but spread across GoPlus, RugCheck, honeypot.is and DexScreener. Paste the address into the bot and it posts all five on one card. A clean card means none of these checks fired, not that the token is safe: holders can still dump and the team can still leave.

**Is it a honeypot checker?**  
Yes. On EVM chains it reads GoPlus's honeypot flag, and on Ethereum, BSC and Base it falls back to a buy and sell simulation from honeypot.is when GoPlus has no answer. On Solana it checks whether the token is non-transferable, has a freeze authority or a transfer hook.

**Does it work for Solana tokens?**  
Yes. Solana checks use RugCheck and GoPlus: transfer fee, mint and freeze authority, insider wallets, creator holdings and the locked share of the pools. Very new tokens are often not indexed yet, and the card says which checks are missing instead of guessing.

**How is it different from rugcheck.xyz or honeypot.is?**  
It uses them as data sources and puts the results in one card inside Telegram, in a private chat or a group. After you buy, `/watch` checks the token every 2 minutes for 7 days and messages the chat if the liquidity is pulled or halves, or the price halves.

**Is it free?**  
The code is MIT, the four data sources need no API keys, and it runs on Cloudflare's free Workers plan: at least 250 fresh checks a day, as worked out in [Free-plan limits](#free-plan-limits). You deploy your own copy; there's no hosted bot.

**Will it tell me whether to buy?**  
No. It never predicts price, never says buy or sell, never connects to a wallet and never asks for a private key or seed phrase.

## License

MIT

---

<!-- more-from:start -->
## More from Balance Zhao

Open-source tools by [Balance Zhao](https://github.com/Balance0014), an AI and crypto creator who researches post-quantum blockchains. New tools are posted on [X @balance0014](https://x.com/balance0014).

- **Crypto research:** [Post-quantum blockchain map](https://github.com/Balance0014/post-quantum-blockchains) · **Rug-pull and honeypot checker bot for Telegram** (this repo) · [Bitcoin and economic cycle dashboard](https://github.com/Balance0014/cycle-board-public)
- **Claude Code and AI agents:** [Claude Code Stop hook that checks "done" claims](https://github.com/Balance0014/claude-code-claim-check) · [Claude Code token usage report and /clear reminder](https://github.com/Balance0014/claude-code-when-to-clear) · [One-person AI company playbook](https://github.com/Balance0014/one-person-ai-company)
- **AI video and content:** [Explainer video skill for coding agents](https://github.com/Balance0014/source-to-explainer-video) · [AI pet video storyboard skill](https://github.com/Balance0014/ai-pet-short-video-director) · [Translate English videos to Chinese subtitles](https://github.com/Balance0014/video-translation-x-post) · [Trending GitHub projects to X posts](https://github.com/Balance0014/github-to-x-posts)
- **Finding users:** [Reddit lead finder Chrome extension](https://github.com/Balance0014/reddit-lead-finder)
<!-- more-from:end -->
