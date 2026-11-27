# telegram-rug-checker

一个 Telegram 机器人：买币前帮你查合约，买了之后帮你盯流动性。贴一个合约地址，它会告诉你：有没有被识别为貔貅、税多少（EVM 链看买卖税，Solana 看转账手续费）、项目方还能改什么、大户持仓占比多少、流动性锁没锁。

跑在 Cloudflare Workers 上，数据源全免费，不需要任何 API key。我在自己电脑上测试（不是部署好的 worker），数据源都正常响应时，一次新检查 2 到 5 秒；RugCheck 没响应的时候，最长 9 秒。

[English](README.md) · MIT · Solana、Ethereum、Base、BSC、Polygon、Arbitrum、Optimism、Avalanche

很多 rug 在你买之前就能在链上看出迹象：合约不让卖、卖出税 99%、项目方明天就能改税、流动性没锁、十个钱包拿着大部分筹码。这些数据都是公开的，只是散在四个网站上。机器人替你挨个查完，把结果汇总成一条消息发回聊天里。

下面是以太坊上 PEPE 的卡片，用机器人的卡片代码跑真实数据生成（2026 年 11 月 27 日 11:10 UTC，关掉了 AI 总结；卡片为英文）：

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

## 查什么

| | EVM 链 | Solana |
| --- | --- | --- |
| 能不能卖 | GoPlus 的貔貅标记；在 Ethereum、BSC 和 Base 上，GoPlus 没响应或没有数据时，改用 honeypot.is 模拟买卖。另查：不能一次卖光、项目方能拉黑钱包 | 不可转账、冻结权限、转账钩子 |
| 税和项目方权限 | 买卖税、税率可改（对所有人或单个钱包）、隐藏 owner、可收回所有权、可升级代理合约、可改余额、可增发、可暂停转账、交易冷却、可自毁、源码未验证 | 当前转账手续费和已排期的上调、以后可加或可调高手续费、增发权限、改余额权限、mint 账户可被关闭（mint close authority）、名字和图标可改 |
| 持仓 | GoPlus 列出的最大几个持仓（最多 10 个）合计占比，剔除 LP 池、锁仓和销毁地址。持币人数用 GoPlus 的 | 同左，但池子地址只有被 GoPlus 打了标签才会剔除。另加关联的老鼠仓钱包，以及占供应量 0.1% 以上的 dev（创建者）持仓，数据来自 RugCheck |
| 流动性 | LP 里锁仓、销毁，或在放弃所有权后由代币合约自己持有的比例（GoPlus 的 LP 持有人）。Uniswap v3、v4 那类池子不发 LP 代币，不算在内。一个没锁的钱包拿着一半以上的 LP，算高风险 | 这个币所有池子按美元价值加权后，锁仓或销毁的比例（RugCheck，和它汇总接口给的是同一个数）。锁了 50% 到 89% 算警示。锁了不到一半时，LP 在不到 10 个钱包手里算高风险，RugCheck 没给出 LP 持有钱包数时算警示；分散在 10 个及以上钱包里（老币常见），只列一行事实 |
| 行情 | 流动性、24 小时成交量、买卖笔数、24 小时涨跌、池子创建时长、市值、项目链接（DexScreener） | 同左 |

项目方放弃了所有权之后，只有 owner 能调用的那些功能（增发、暂停、拉黑、改税、改余额、交易冷却）就没人能用了，卡片不再为它们报警，改成一项「已通过」并列出代码里还留着哪些开关。但如果 owner 是隐藏的、所有权能收回，或者合约是可升级的代理合约，就照样报。

卡片标题这样定：有一项高风险就标红；没有高风险但有警示项就标黄；至少两项检查通过，有交易对，查到了流动性锁仓情况，GoPlus 也有返回（Solana 上还要有 RugCheck），才标绿。有查询失败时，卡片会写明缺了哪些检查。

**买了之后**，在私聊里点卡片下面的 **Watch it**，或者发 `/watch <地址>`（在开着隐私模式的群里要发 `/watch@你的机器人用户名 <地址>`）。接下来 7 天，每 2 分钟查一次这个币的流动性和价格：流动性被撤、跌到峰值的一半，或者价格跌到你开始盯时的一半，就在这个聊天里发消息，然后停止盯这个币。

警报是在下跌之后才发的，不会提前。DexScreener 上交易对还在、池子里还剩一些流动性的，下一次检查就会触发「跌一半」的规则。如果显示流动性为 0，或者交易对被下掉了，要连续 3 次都这样才发警报，接口偶尔出错一次不会误报；这种警报会在 4 到 6 分钟后发出。交易对还在、但没给流动性数字的，这一次按没数据算；交易对显示没有流动性的币，`/watch` 会直接拒绝。两种时间都从 DexScreener 的数据变化算起，而它本身可能比链上慢。一旦监控发现某个币的流动性没了，之后在你部署的机器人上谁再查这个币，卡片都会写出来（如果之前的结果还在缓存里，要等它过期，最多 5 分钟）：交易对已下架或显示没有流动性时标高风险；流动性又出现了就降为警示，因为 DexScreener 接口抽风也可能连续 3 次查不到。

**在任何聊天里**输入 `@你的机器人用户名 <地址>`，可以分享最近一次检查。inline 模式要求很快回应，所以这里只分享 5 分钟内的缓存结果；其他币会发一个按钮，点开机器人在私聊里跑检查。

**AI 总结（默认开启）**：新检查的卡片里，页脚上方由 Workers AI 加一两句总结。提示词要求它只复述卡片上已有的结论。超过 200 个字符的回复，以及像在喊单、给买卖建议或者下「安全」结论的回复，机器人一律丢掉。

## 不做什么

不预测价格，不说买或卖，不连钱包，不要私钥或助记词。它只看合约和池子。合约干净，持有人照样可以砸盘，项目方照样可以跑路。绿色卡片只说明这些检查都没报警。

## 部署

需要 Node 20 以上、一个 Cloudflare 账号（免费版就行）和一个 Telegram 账号。

1. **建机器人**。在 Telegram 里找 [@BotFather](https://t.me/BotFather)：发 `/newbot`，复制令牌。要在群里用，发 `/setprivacy`，选你的机器人，再选 **Disable**；不然它在群里只看得到明确发给它的命令（比如 `/watch@你的机器人用户名 <地址>`），看不到别人贴的地址。机器人如果已经在群里，改完要把它移出群再拉回来（或者设成管理员）。想在别的聊天里用 `@你的机器人用户名 <地址>`，再发 `/setinline`，选你的机器人，输入一句占位提示，比如 `token address`。
2. **拿代码，登录 Cloudflare**。
   ```bash
   git clone https://github.com/Balance0014/telegram-rug-checker
   cd telegram-rug-checker
   npm install
   npx wrangler login
   ```
3. **建存储**。每条命令都会打印一个 ID，把两个 ID 填进 `wrangler.toml`。
   ```bash
   npx wrangler kv namespace create KV
   npx wrangler d1 create rug-checker
   ```
   然后建表：
   ```bash
   npx wrangler d1 execute rug-checker --remote --file schema.sql
   ```
4. **配置密钥（secret）**。webhook 密钥是由 1 到 256 个字母、数字、`_` 或 `-` 组成的字符串。Telegram 每次推送都会带上它，不带的请求 worker 一律拒绝。记下这串，第 5 步要用。
   ```bash
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   openssl rand -hex 32        # 输出的这串就当 webhook 密钥
   npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
   ```
5. **部署，接上 webhook**。网址用 `wrangler deploy` 打印出来的那个。
   ```bash
   npx wrangler deploy
   TELEGRAM_BOT_TOKEN=... TELEGRAM_WEBHOOK_SECRET=... WORKER_URL=https://... npm run webhook
   ```
6. 给你的机器人发一个合约地址。

## 设置

在 `wrangler.toml` 的 `[vars]` 里：

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `DAILY_LIMIT` | `0`（不限） | 每人每天（按 UTC 计）的新检查次数。命中缓存的不计次数。机器人公开给别人用时建议设上。 |
| `WATCH_LIMIT` | `5` | 一个聊天同时能盯几个币。 |
| `AI_SUMMARY` | `on` | 设成 `off` 不出总结。删掉 `[ai]` 绑定也会关掉。 |
| `BOT_USERNAME` | （自动获取） | 机器人用户名，拼链接用。文件里是注释掉的；不填就用 `getMe` 取，缓存一天。 |

## 免费版的额度

免费版上，机器人一天至少能做 250 次新检查，最多撑大约 6,900 个监控；每 2 分钟的一次运行最多查 240 个币，超过就分批轮流查。

<details>
<summary>这些数字怎么来的</summary>

四个数据源都免费、不要 key，各有各的限流。GoPlus 超时、限流（GoPlus 对此返回错误码 4029）或服务端出错时，机器人 30 秒内不再调它，Ethereum、BSC 和 Base 上的币改用 honeypot.is（其他链没有备用源）；RugCheck 超时、限流或服务端出错时，60 秒内不再调它。每个完整结果缓存 5 分钟，一个币在热闹的群里被贴很多次，也只花一轮调用。GoPlus 的返回缓存 10 分钟，所以卡片上的合约数据最多可能是大约 15 分钟前的。

Workers 免费版的 KV 每天只能写 1,000 次。一次新检查最多写 4 个键（通常 2 到 3 个），命中缓存的检查和监控任务都不写，所以一天至少能做 250 次新检查。不够用时，Workers 付费版（每月 5 美元）每月含 100 万次 KV 写入。

D1 免费版每天可以写 100,000 行，更新索引也算写入。监控任务的运行锁每天最多占 1,440 次行写入（每次运行 2 行）。添加或删除一个监控会写几行，流动性峰值只在比上次记录高出 5% 时才写。D1 每天还能读 500 万行。监控任务每次运行都把整张监控表读一遍，所以免费的读取额度最多撑大约 6,900 个监控（500 万 ÷ 720 次运行）。AI 总结用的是 Workers AI，每天含 10,000 个 Neuron；用完后，卡片照常发，只是不带总结。

监控任务每跑一次，也不能超过免费版的单次上限：fetch 最多 50 个，D1 查询最多 50 次（一次 batch 算一次）。它向 DexScreener 一次查 30 个币，数据库的写入合成一批发出，每次最多发 20 条消息、不重试，剩下的等下一次运行再发。240 个币分散在全部八条链上时，一次最多 35 个 fetch（DexScreener 15 个、Telegram 20 个）和 5 次 D1 查询（超过 240 个时 6 次）。

免费版每次运行的 CPU 时间上限是 10 毫秒。在我的电脑上（Node 24），解析一次真实的 30 个币的 DexScreener 返回并挑出交易对，大约 0.3 毫秒，最坏情况下一次运行要处理 15 个返回，合计约 5 毫秒。我没有在部署好的免费版 worker 上测过 CPU 时间。

</details>

## 局限

- **新币**常常还没被 GoPlus 或 RugCheck 收录；卡片会直说缺了哪些检查，不会猜。
- **不覆盖**：首批买家和狙击手（sniper）持仓集中度（需要付费 RPC）、开始盯之后的改税、上面八条以外的链。
- **盯币按聊天算**。在群里 `/watch`，警报会发到群里。
- **盯的币超过 240 个**时，监控任务分批轮流查，每个币的检查间隔会超过 2 分钟。
- **交易所钱包也算持仓**。像上面 PEPE 这样的大币，大户占比里包含交易所钱包。大户警告里算进了没标签的钱包时，卡片会加一行提示可能含交易所钱包。
- **在关了隐私模式的群里**，任何 40 到 44 位的 base58 字母数字串都会触发回复，所以一个不是代币地址的长 ID 也会收到一条简短的「Token not found」回复。

## 开发

```bash
npm test
```

测试离线跑，Node 20 以上，KV、D1 和 `fetch` 都用 mock；mock 的 KV 和真的一样，过期时间短于 60 秒会报错。覆盖容易判错的卡片规则（LP 池被当成大户、放弃所有权、老鼠仓网络持仓重叠导致合计超过 100%、死池子带来的离谱涨跌幅、分叉链上照搬以太坊地址的仿盘池子比真池子还多、Solana 转账手续费、小池子锁了而最深的池子没锁、创建者只剩零头、大户里没标签的钱包可能是交易所）、监控任务的各种边界情况、webhook 密钥和各个备用源。

```text
src/
  index.js     webhook、命令、inline、定时入口
  check.js     一次完整检查，带 5 分钟缓存
  card.js      风险卡片（纯函数）
  sources.js   GoPlus、RugCheck、honeypot.is、DexScreener
  watch.js     监控任务：/watch、/unwatch、/list 和每 2 分钟的定时任务
  ai.js        可选的总结和它的过滤
  quota.js     可选的每日次数限制
  telegram.js  Bot API 调用
  util.js      地址解析和格式化
scripts/
  set-webhook.mjs   设置 webhook 和命令菜单
schema.sql     D1 表
test/          离线测试
```

欢迎提 issue 和 PR。卡片判错了某个币，请开 issue，附上地址和链。

## 许可证

MIT
