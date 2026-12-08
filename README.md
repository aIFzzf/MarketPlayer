# MarketPlayer

<div align="center">

**AI 智能交易助手 - 面向华人个人投资者**

[![TypeScript](https://img.shields.io/badge/TypeScript-5.3-blue.svg)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-20+-green.svg)](https://nodejs.org/)
[![License](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Status](https://img.shields.io/badge/Status-Development-orange.svg)](PROJECT_STATUS.md)
[![Market News](https://github.com/actions/workflows/market-news.yml/badge.svg)](../../actions/workflows/market-news.yml)

</div>

---

## 📖 项目简介

MarketPlayer 是一个基于 AI 的智能交易助手系统，7×24 监控 **A股/港股/美股/BTC** 市场，通过 Discord Bot 推送 AI 信号参考，用户人工确认后自动在富途下单。

### 核心价值

- ✅ **7×24 全市场监控**：自动抓取四大市场资讯，主动推送关键信号
- ✅ **AI 中文解读**：Claude AI 深度分析，生成中文交易参考
- ✅ **智能风控**：实时持仓检查，多层风控保障
- ✅ **人工确认**：永不自动下单，所有交易必须用户确认
- ✅ **一键执行**：Discord 内确认后自动在富途下单

### 核心流程

```mermaid
graph LR
    A[资讯抓取] --> B[规则预筛选]
    B --> C[AI分析]
    C --> D[风控检查]
    D --> E[Discord推送]
    E --> F[用户确认]
    F --> G[富途下单]
    G --> H[执行反馈]
```

### 项目特点

- ✅ **安全第一**：强制人工确认，永不绕过人工确认
- ✅ **智能分析**：支持多种 AI 提供商（Anthropic、OpenAI、Azure、自定义）
- ✅ **风控保障**：多层风控检查，实时持仓验证
- ✅ **幂等性**：防止重复下单，分布式锁保护
- ✅ **可插拔架构**：AI 和资讯获取都支持多种方式
- ✅ **生产就绪**：Docker 部署，PM2 管理，完整日志

## 🛠️ 技术栈

### 后端技术
- **Runtime**: Node.js 20+ (TypeScript 5.3)
- **框架**: Express.js 4.18
- **任务队列**: BullMQ 5.0 (基于 Redis)
- **定时任务**: node-cron 3.0

### 数据存储
- **主数据库**: PostgreSQL 15+ (状态持久化、日志)
- **缓存/队列**: Redis 7+ (持仓缓存、分布式锁、消息队列)

### AI & 外部服务
- **AI 模型**: 可插拔架构，支持 Anthropic Claude、OpenAI、Azure、自定义 API
- **推送渠道**: Discord.js v14 (主渠道) + 飞书 Feishu/Lark + Telegram (备用)
- **券商对接**: 富途 (futu-api + OpenD) · 长桥 LongBridge (OAuth MCP / longport SDK)
- **资讯获取**: 可插拔架构，支持 API、Skill、MCP 等多种方式
  - **Skill 服务器**: 统一协议的独立资讯服务（US/A/HK/BTC 四市场全覆盖）
  - **内置源**: Yahoo Finance、新浪财经、东方财富、CoinGecko 等
- **Agent 调用**: MCP 工具服务器，支持 AI Agent（如 Claude Code）按需编排任意模块

### 基础设施
- **容器化**: Docker + Docker Compose
- **进程管理**: PM2
- **日志系统**: Winston 3.11
- **错误追踪**: Sentry 7.0
- **测试框架**: Jest 29 + ts-jest

## 🚀 快速开始

### 方式一：一键启动（推荐）

```bash
# 克隆项目
git clone <repository-url>
cd MarketPlayer

# 安装依赖
npm install

# 生成加密密钥
npm run generate-keys

# 配置环境变量（将生成的密钥复制到 .env）
cp .env.example .env
# 编辑 .env 文件，填入必需的配置

# 一键启动
./start.sh
```

### 方式二：手动启动

#### 1. 环境准备

```bash
# 安装依赖
npm install

# 生成加密密钥
npm run generate-keys
```

#### 2. 配置环境变量

复制 `.env.example` 到 `.env` 并填入以下必需配置：

```bash
# 数据库
DATABASE_URL=postgresql://trading_user:password@localhost:5432/trading_bot
REDIS_URL=redis://localhost:6379

# Discord Bot（在 https://discord.com/developers/applications 创建）
DISCORD_BOT_TOKEN=your_discord_bot_token
DISCORD_CLIENT_ID=your_discord_client_id

# AI 配置（可插拔）
AI_PROVIDER=anthropic
AI_API_KEY=your_api_key
AI_MODEL=claude-sonnet-4-20250514
# 可选：OpenAI 兼容 API 地址
AI_API_BASE_URL=

# 加密密钥（使用 npm run generate-keys 生成）
ENCRYPTION_KEY=your_generated_key
ENCRYPTION_IV=your_generated_iv
JWT_SECRET=your_generated_secret
```

#### 3. 启动数据库

**使用 Docker（推荐）：**
```bash
# 使用 Docker Compose 启动
docker-compose up -d postgres redis
```

**本地安装（如果没有 Docker）：**
```bash
# 查看详细安装指南
cat DATABASE_SETUP.md

# 或运行自动安装脚本
./install-db.sh
```

> 💡 **提示**：如果你还没有安装 Homebrew 或数据库，请查看 [DATABASE_SETUP.md](DATABASE_SETUP.md) 获取详细的安装指南。

#### 4. 运行数据库迁移

```bash
npm run migrate
```

#### 5. 启动开发服务器

```bash
npm run dev
```

### macOS 桌面应用（Electron）

配置项目根目录的 `.env` 并启动 PostgreSQL、Redis 后，运行 `npm run desktop`。
应用会复用 `http://localhost:<PORT>/api/health` 返回 200 的后端，否则使用内置 Node
运行时启动编译后的后端，再打开交易面板。退出应用时会关闭自己启动的后端；macOS
关闭窗口后可从 Dock 重新打开，使用 Cmd+Q 完全退出。

运行 `npm run desktop:pack` 生成 `release/mac-arm64/MarketPlayer.app`（Intel Mac 为
`release/mac/MarketPlayer.app`）。此构建未签名。打包应用无需系统安装 Node，但仍需要
PostgreSQL、Redis 及有效配置。首次运行前，将配置好的 `.env` 放到
`~/Library/Application Support/MarketPlayer/.env`；后端日志保存在同一目录的 `logs/`。
`.env` 和密钥不会打包进应用。默认端口为 3000，可用 `.env` 的 `PORT` 修改。

### 生产部署

```bash
# 构建项目
npm run build

# 使用 Docker Compose 启动所有服务
docker-compose up -d

# 或使用 PM2 启动
pm2 start ecosystem.config.js --env production

# 查看日志
pm2 logs market-player
```

### GitHub Actions 定时运行（每 2 小时）

项目内置 `.github/workflows/market-news.yml`，在 GitHub Actions 上每 2 小时自动完成完整管道：

```
资讯抓取（4 市场）→ AI 分析 → Discord 推送
```

**首次配置**：在仓库 **Settings → Secrets and variables → Actions** 中添加以下 Secrets：

| Secret | 说明 |
|--------|------|
| `DATABASE_URL` | PostgreSQL 连接串（需外网可访问，如 Supabase / Railway） |
| `REDIS_URL` | Redis 连接串（如 Upstash） |
| `DISCORD_BOT_TOKEN` | Discord Bot Token |
| `DISCORD_CLIENT_ID` | Discord 应用 Client ID |
| `AI_API_KEY` | Anthropic API Key |
| `JWT_SECRET` | 任意随机字符串 |
| `COINGECKO_API_KEY` | 可选，免费层不填也可运行 |

配置完成后可在 **Actions → Market News → Run workflow** 手动触发验证。

> Workflow 会在同一 job 内自动启动所有 Skill 服务器（US/A/HK/BTC），使用统一的 Skill 协议获取各市场资讯，无需额外配置外部服务。

## 📁 项目结构

```
MarketPlayer/
├── src/
│   ├── index.ts                    # 主入口文件
│   ├── config/                     # 配置管理
│   │   └── index.ts               # 环境变量读取与验证
│   ├── db/                         # 数据库层
│   │   ├── postgres.ts            # PostgreSQL 连接
│   │   ├── redis.ts               # Redis 连接
│   │   ├── queries.ts             # 查询辅助函数
│   │   └── migrations/            # 数据库迁移脚本
│   ├── models/                     # 数据模型
│   │   ├── user.ts                # 用户模型
│   │   ├── signal.ts              # 信号模型
│   │   ├── order.ts               # 订单模型
│   │   └── position.ts            # 持仓模型
│   ├── mcp/                        # MCP 工具服务器（Agent 调用层）
│   │   ├── server.ts              # HTTP 工具服务器（11 个工具）
│   │   └── tools/                 # 各工具实现
│   │       ├── news.ts            # fetch_news / process_pipeline
│   │       ├── analysis.ts        # analyze_news / generate_signal
│   │       ├── risk.ts            # check_risk
│   │       ├── position.ts        # get_positions / get_account / get_broker_balance
│   │       └── order.ts           # get_deliveries / get_delivery / confirm_order
│   ├── services/                   # 业务服务
│   │   ├── news/                  # 资讯抓取
│   │   │   ├── sources/          # 各市场数据源
│   │   │   ├── adapters/         # 外部适配器（MCP/Skill/API）
│   │   │   └── filter.ts         # 预筛选规则
│   │   ├── ai/                    # AI 分析
│   │   │   ├── analyzer.ts       # AI 分析引擎（可插拔）
│   │   │   ├── base.ts           # AI Provider 基类
│   │   │   └── prompts.ts        # Prompt 模板加载器
│   │   ├── risk/                  # 风控引擎
│   │   │   └── engine.ts         # 风控规则
│   │   ├── discord/               # Discord Bot
│   │   │   ├── bot.ts            # Bot 主逻辑
│   │   │   └── formatter.ts      # 消息格式化
│   │   ├── futu/                  # 富途对接
│   │   │   ├── connection.ts     # 连接管理（OpenD WebSocket）
│   │   │   ├── position.ts       # 持仓/余额查询
│   │   │   └── order.ts          # 下单执行（A/B/C 三模式）
│   │   ├── longbridge/            # 长桥 LongBridge 对接
│   │   │   ├── connection.ts     # TradeContext 连接管理
│   │   │   ├── position.ts       # 持仓/余额查询
│   │   │   └── order.ts          # 下单执行（A/B/C 三模式）
│   │   └── scheduler/             # 定时任务
│   │       ├── news-fetcher.ts   # 资讯抓取定时器
│   │       └── expiry-checker.ts # 过期检查定时器
│   ├── queues/                     # BullMQ 队列
│   │   ├── news-queue.ts          # 资讯处理队列
│   │   └── order-queue.ts         # 订单执行队列
│   ├── api/                        # REST API
│   │   ├── server.ts              # Express 服务器
│   │   └── routes/                # API 路由
│   └── utils/                      # 工具函数
│       ├── logger.ts              # 日志系统
│       ├── encryption.ts          # 加密工具
│       ├── idempotency.ts         # 幂等性工具
│       └── market-hours.ts        # 市场时间工具
├── prompts/                        # AI Prompt 模板（可自定义，无需改代码）
│   ├── analyze_news.md            # 资讯分析 prompt
│   └── generate_signal.md         # 信号生成 prompt
├── tests/                          # 测试文件
├── dev-docs/                       # 开发文档
├── scripts/                        # 工具脚本
│   ├── query-futu-balance.ts      # 富途余额查询
│   ├── query-longbridge-balance.ts # 长桥余额查询
│   └── ...                        # 其他调试脚本
├── docker-compose.yml              # Docker 配置
├── ecosystem.config.js             # PM2 配置
└── package.json                    # 项目配置
```

## ⚡ 核心功能

### 1. 📰 资讯抓取与AI处理

- **多市场监控**：美股、港股、A股、BTC 全覆盖
- **可插拔数据源**：支持 API、Skill、MCP 等多种方式获取资讯
  - 统一的 Skill 服务器架构（US/A/HK/BTC 四市场）
  - 优先级配置：外部 Skill > 内置源
  - 自动降级和容错机制
- **定时抓取**：每5分钟自动抓取最新资讯
- **智能预筛选**：规则过滤减少 30-40% 无效 AI 调用
- **AI 深度分析**：支持多种 AI 提供商（Anthropic、OpenAI、Azure、自定义）
- **成本控制**：每日调用限制，实时成本监控

### 2. 🛡️ 风控引擎

- **多层检查**：
  - 单标的持仓上限（保守10%/均衡20%/激进30%）
  - 总仓位上限（保守60%/均衡80%/激进95%）
  - 可用资金验证
- **实时持仓**：60秒缓存，下单前强制实时拉取
- **多平台合并**：支持富途 + 手动填写的其他平台持仓
- **二次验证**：下单前再次风控检查

### 3. 💬 Discord Bot 交互

- **实时推送**：信号生成后立即推送到用户 DM
- **按钮交互**：一键确认/调整/忽略
- **有效期管理**：15分钟自动失效
- **风控提示**：清晰显示持仓状态和风险警告
- **3秒响应**：按钮交互立即 ACK，异步处理

### 4. 📦 订单执行

- **幂等性保障**：每个订单唯一 Token，防止重复下单
- **分布式锁**：用户维度锁，防止并发冲突
- **二次风控**：下单前实时拉取持仓再次验证
- **自动重试**：`retryable` 错误自动指数退避重试（2s/4s/8s，最多3次）
- **状态回写**：订单重试中/成功/失败会回写到原 Discord 消息
- **多券商支持**：
  - 🔶 **富途 (Futu)**：方案A全自动 / 方案B深链接 / 方案C纯通知
  - 🔷 **长桥 (LongBridge)**：方案A全自动 / 方案B深链接 / 方案C纯通知

### 5. 🎯 Skill 服务器（资讯获取层）

MarketPlayer 使用统一的 Skill 协议获取各市场资讯，支持独立部署和扩展。

```bash
# 启动所有 Skill 服务器（推荐）
npx ts-node scripts/start-all-skills.ts

# 或单独启动
npx ts-node scripts/skill-us-server.ts   # 美股 :3101
npx ts-node scripts/skill-a-server.ts    # A股 :3102
npx ts-node scripts/skill-hk-server.ts   # 港股 :3103
npx ts-node scripts/skill-btc-server.ts  # BTC :3104

# 测试 Skill 服务器
npx ts-node scripts/test-skills.ts
```

详细配置请参考：
- [SKILL_SERVERS_GUIDE.md](SKILL_SERVERS_GUIDE.md) - Skill 服务器部署指南
- [SKILL_CONFIG_EXAMPLES.md](SKILL_CONFIG_EXAMPLES.md) - 配置示例（Docker/K8s/PM2）

### 6. 🤖 MCP 工具服务器（Agent 调用层）

供 AI Agent（Claude Code / 自定义 Agent）按需调用任意模块：

| 工具 | 说明 |
|------|------|
| `fetch_news` | 按市场抓取资讯 |
| `process_pipeline` | 完整管道（抓取→AI→Discord） |
| `analyze_news` | 对单条资讯做 AI 分析 |
| `generate_signal` | 基于分析生成交易信号 |
| `check_risk` | 风控检查 |
| `get_positions` | 查用户持仓（支持 broker 参数） |
| `get_account` | 查账户资金概况（支持 broker 参数） |
| `get_broker_balance` | 直接查询券商余额（futu / longbridge） |
| `get_deliveries` | 查信号推送记录 |
| `get_delivery` | 查单条推送详情 |
| `confirm_order` | 将推送加入下单队列 |

```bash
# 启动 MCP 服务器
MCP_SERVER_PORT=3001 npx ts-node src/mcp/server.ts

# 查询所有工具
curl http://localhost:3001/tools

# Agent 调用示例：查长桥账户余额
curl -X POST http://localhost:3001/tools/get_broker_balance \
  -H 'Content-Type: application/json' \
  -d '{"broker":"longbridge"}'
```

## 量化回测与自选股策略扫描

交易工作台的“风控与规则”弹窗提供历史回测和“🔍 扫描自选股策略”。两者均需交易 JWT；回测使用当前图表标的及周期，扫描使用全部自选股及当前周期。支持 EMA、KDJ、MACD 交叉、RSI 区间/阈值、BOLL 突破和 AND/OR 组合。

`POST /api/trade/quant/backtest` 请求示例：

```json
{
  "symbol": "AAPL", "market": "us", "timeframe": "1d",
  "initialCapital": 100000, "commissionBps": 5, "slippageBps": 5,
  "strategy": {
    "operator": "AND", "conditions": [{ "type": "ema_cross", "direction": "golden" }],
    "exit": { "operator": "OR", "conditions": [{ "type": "macd_cross", "direction": "death" }] }
  }
}
```

佣金和滑点默认各为单边 5 bp（0.05%），允许 `0 <= bp < 10000`。买入价格加滑点，卖出价格减滑点，双边按成交额扣佣金；资金不足时按含佣金价格计算可买数量。交易盈亏及总收益包含这些成本。信号在下一根开盘模拟成交，最终持仓在最后收盘平仓。

返回的 `metrics.sharpeRatio` 使用包含空仓期的逐根收盘权益收益、样本标准差、零无风险利率，按日线 252 次（加密资产 365 次）、周线 52 次、月线 12 次年化；样本不足或波动为零时为 0。`benchmarkReturnPct` 为同一批 K 线首尾收盘价的买入持有毛收益（含指标预热期），`alphaPct` 为策略净收益率减该基准收益率，单位均为百分点。

`POST /api/trade/quant/scan` 接受同样的 `strategy`（可含 `exit`）及 `timeframe`，默认读取当前用户自选股。可用 `symbols: [{ "symbol": "AAPL", "market": "us" }]` 指定扫描子集（最多 100 个）；结果包含逐标的状态、信号和通知渠道投递结果，单个行情失败不会中断其他标的。最新 K 线满足条件且前一根不满足时视为新信号；行情源的最新 K 线可能尚未收盘。相同用户/策略/周期/标的/方向的重复或更旧信号在当前进程内抑制，最多缓存 10000 项；重启、缓存淘汰或多实例可能重复提醒。

扫描只发布用户范围的 WebSocket `signal` 事件，并通过 `pushNotification` 向用户已配置、已启用且允许信号事件的 Bark/Email 发送“需确认”通知。未配置或被偏好过滤的渠道返回 `skipped`。通知打开对应标的的工作台，用户需手动预览并确认委托。扫描不创建可执行交付记录、不进入订单队列、不调用券商下单；退出信号同样只提醒。

## 家庭服务器的手机远程确认链接

`PUBLIC_BASE_URL` 是通知中的工作台/确认链接和默认 OAuth 回调使用的外部访问源地址。默认 `http://localhost:3000` 指向打开链接的设备本身；手机离开家庭 Wi-Fi 后也无法直接使用家庭内网 IP。把 `.env` 中的值设为手机可访问的 HTTPS 源地址（仅协议、主机及可选端口，无 `/trade.html` 路径），然后重启 MarketPlayer。

**Cloudflare Tunnel：** 在家庭服务器安装 `cloudflared`，先启动 MarketPlayer，再运行以下命令验证访问。命令会打印临时 HTTPS 地址，将该地址填入 `PUBLIC_BASE_URL`。临时地址会变化，长期使用应建立带固定域名的 Tunnel，将域名转发到 `http://localhost:3000`，并让连接器持续运行。参见 [Cloudflare Quick Tunnels](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/) 和 [Tunnel 设置](https://developers.cloudflare.com/tunnel/get-started/)。

```bash
cloudflared tunnel --url http://localhost:3000
# .env 示例，替换为实际分配的源地址
# PUBLIC_BASE_URL=https://your-tunnel.trycloudflare.com
```

**Tailscale 私有访问：** 在家庭服务器和手机安装 Tailscale 并登录同一 tailnet，在服务器运行 `tailscale serve --bg 3000`，按提示启用 HTTPS，复制输出的 HTTPS 源地址，例如 `https://home-server.your-tailnet.ts.net`，作为 `PUBLIC_BASE_URL`。手机在外使用移动网络时须保持 Tailscale 已连接，并有访问该服务器的权限；Serve 地址只在 tailnet 内可用。详见 [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve)。

切换手机到移动网络，打开 `PUBLIC_BASE_URL/trade.html` 并登录，再从 Bark/Email 测试通知打开链接，确认能看到对应标的并完成正常的人工预览/确认流程。反向代理应转发整个应用，包括 `/api` 与 WebSocket 升级。保留应用登录和每笔委托确认；通过 Cloudflare 公开访问时可进一步配置 Access 访问控制。修改源地址只影响新生成的链接，旧通知仍保留旧地址。

## 长桥一键 OAuth 登录

在交易工作台打开“长桥账户”，选择全球或中国内地区域，点击“一键长桥 OAuth 授权登录”。MarketPlayer 根据[长桥官方 MCP 文档](https://open.longbridge.com/docs/mcp)动态发现授权服务并注册公共客户端，使用 OAuth + PKCE S256；无需填写券商 API Key。余额、股票持仓及估值经官方 MCP 工具加载，令牌加密保存在已有的 `broker_accounts` 中，临近到期时自动续期。

将 `PUBLIC_BASE_URL` 设置为用户打开应用的地址；默认回调为该地址下的 `/api/account/broker/longbridge/oauth/callback`。生产环境使用 HTTPS。可通过 `LONGBRIDGE_OAUTH_CALLBACK_URL` 指定回调，或用 `LONGBRIDGE_MCP_GLOBAL_URL` / `LONGBRIDGE_MCP_CN_URL` 覆盖对应区域的 MCP 地址。无需配置 client ID 或 client secret。桌面版回调地址应使用桌面应用自身的本地服务地址。

勾选“打开页面时若未授权自动跳转长桥登录”后，登录 MarketPlayer 或重新打开页面会检查授权。有效令牌自动加载账户；未连接或需要重新授权时自动跳转。失败回调及本次浏览会话中的重复尝试会被阻止，可点击登录按钮手动重试。Redis 保存待授权状态 10 分钟；Redis 不可用时使用当前进程内存，服务重启后需要重新发起授权。

OAuth MCP 提供账户读取和官方订单预览，默认提交方式仍为 B（券商跳转）；A 模式的 SDK 下单与推送订阅继续使用完整的手动 API Key 绑定。区域、账户及授权范围会影响官方工具可用性。断开绑定会清除已保存令牌并尝试撤销授权。

直接委托必须经过两步：使用交易 JWT 调用 `POST /api/trade/orders/preview`，检查返回的数量调整、价格和五道风控；用户明确确认后，将**原始请求参数**连同 `previewToken` 和 `confirmed: true` 发至 `POST /api/trade/orders`。当前支持限价单 `LO`（默认），价格使用 `entryPrice` 或 `price`。数量按 A 股 100 股、港股实际每手股数、美股整数股、Binance `LOT_SIZE` 规则向下调整；无法取得规则时拒绝提交。

预览令牌为 5 分钟有效的一次性随机凭证，保存在当前进程内存中，绑定用户和全部订单参数。重启或切换进程后需重新预览，多实例部署需保持同一进程路由。提交时重新检查实时账户、持仓上限、当日亏损、10 秒重复委托窗口和连接状态；配置当日亏损上限但缺少数据时拒绝提交。OAuth MCP 仅以省略 `execute` 的 `submit_order` 获取官方 `confirmation_code`，此调用不执行交易，遵循[官方工具预览协议](https://open.longbridge.cn/docs/mcp/tools)。

所有交易规则（包括已有的 `auto_order` 规则）仅生成信号。止损、止盈和移动止损只跟踪并通知；新的保护单和自动退出单不会提交。队列只处理已由用户确认的委托，失败后需要重新确认，不自动重试下单。

## ⚙️ 环境变量说明

详见 `.env.example` 文件，关键配置：

| 变量名 | 说明 | 默认值 | 必需 |
|--------|------|--------|------|
| `DATABASE_URL` | PostgreSQL 连接字符串 | - | ✅ |
| `REDIS_URL` | Redis 连接字符串 | - | ✅ |
| `DISCORD_BOT_TOKEN` | Discord Bot Token | - | ✅ |
| `AI_PROVIDER` | AI 提供商（anthropic/openai/azure/custom） | `anthropic` | ✅ |
| `AI_API_KEY` | AI API Key | - | ✅ |
| `AI_MODEL` | AI 模型名 | `claude-sonnet-4-20250514` | - |
| `AI_API_BASE_URL` | 自定义 AI API 地址 | - | - |
| `ENCRYPTION_KEY` | 加密密钥（32字节hex） | - | ✅ |
| `ENCRYPTION_IV` | 加密IV（16字节hex） | - | ✅ |
| `JWT_SECRET` | JWT 密钥 | - | ✅ |
| `COLD_START_MODE` | 测试模式（禁用实际下单） | `true` | ⚠️ |
| `AI_DAILY_CALL_LIMIT` | AI 每日调用上限 | `500` | - |
| `FUTU_ORDER_MODE` | 富途下单模式（A/B/C） | `B` | - |
| `FUTU_TRD_ENV` | 富途交易环境（SIMULATE/REAL） | `SIMULATE` | - |
| `FUTU_WEBSOCKET_PORT` | 富途 OpenD WebSocket 端口 | `33333` | - |
| `FUTU_WEBSOCKET_KEY` | 富途 OpenD WebSocket Key | - | - |
| `FUTU_TRADE_PASSWORD` | 富途交易密码 | - | - |
| `FUTU_AUTO_UNLOCK` | 是否自动解锁交易 | `true` | - |
| `LONGPORT_APP_KEY` | 长桥 App Key | - | SDK 模式 |
| `LONGPORT_APP_SECRET` | 长桥 App Secret | - | SDK 模式 |
| `LONGPORT_ACCESS_TOKEN` | 长桥 Access Token | - | SDK 模式 |
| `LONGBRIDGE_ORDER_MODE` | 长桥下单模式（A/B/C） | `B` | - |
| `MCP_SERVER_PORT` | MCP 工具服务器端口 | 不启动 | - |
| `PROMPT_DIR` | 自定义 Prompt 目录 | `./prompts` | - |
| `PORT` | API 服务端口 | `3000` | - |
| `LOG_LEVEL` | 日志级别 | `info` | - |

**下单模式说明（富途 / 长桥通用）**：
- `A` = 全自动下单（需交易级 API 权限）
- `B` = 深链接跳转（默认，无需特殊权限）
- `C` = 纯推送通知（仅提示，不执行）

## 📝 常用命令

```bash
# 开发
npm run dev              # 启动开发服务器
npm run build            # 构建生产版本
npm run migrate          # 运行数据库迁移
npm test                 # 运行测试
npm run lint             # 代码检查

# 工具
npm run generate-keys    # 生成加密密钥
npm run cost-report      # 查看 AI 成本报告
npm run test:openclaw    # 测试 OpenClaw 集成

# 部署
docker-compose up -d     # 启动所有服务（Docker）
pm2 start ecosystem.config.js  # 使用 PM2 启动
pm2 logs market-player   # 查看日志
pm2 restart market-player  # 重启服务
pm2 stop market-player   # 停止服务
```

## 📚 开发文档

详细开发文档请查看以下文件：

| 文档 | 说明 |
|------|------|
| [DATABASE_SETUP.md](DATABASE_SETUP.md) | 数据库安装指南 |
| [INSTALLATION.md](INSTALLATION.md) | 完整安装指南 |
| [AI_PROVIDER_GUIDE.md](AI_PROVIDER_GUIDE.md) | AI 提供商配置指南 |
| [NEWS_ADAPTER_GUIDE.md](NEWS_ADAPTER_GUIDE.md) | 资讯获取架构指南 |
| [OPENCLAW_GUIDE.md](OPENCLAW_GUIDE.md) | OpenClaw/AI Agent 集成指南 |
| [OPENCLAW_QUICK_REFERENCE.md](OPENCLAW_QUICK_REFERENCE.md) | OpenClaw 快速参考卡 |
| [OPENCLAW_CHECKLIST.md](OPENCLAW_CHECKLIST.md) | OpenClaw 兼容性检查清单 |
| [PROJECT_STATUS.md](PROJECT_STATUS.md) | 项目状态报告 |
| [DEVELOPMENT.md](DEVELOPMENT.md) | 开发指南 |
| [dev-docs/00-INDEX.md](dev-docs/00-INDEX.md) | 文档索引 |
| [dev-docs/01-OVERVIEW.md](dev-docs/01-OVERVIEW.md) | 项目概览 |
| [dev-docs/02-DATA-MODELS.md](dev-docs/02-DATA-MODELS.md) | 数据模型 |
| [dev-docs/03-NEWS-PIPELINE.md](dev-docs/03-NEWS-PIPELINE.md) | 资讯流水线 |
| [dev-docs/04-RISK-ENGINE.md](dev-docs/04-RISK-ENGINE.md) | 风控引擎 |
| [dev-docs/05-DISCORD-BOT.md](dev-docs/05-DISCORD-BOT.md) | Discord Bot |
| [dev-docs/06-ORDER-EXECUTION.md](dev-docs/06-ORDER-EXECUTION.md) | 订单执行 |
| [dev-docs/10-ENV-CONFIG.md](dev-docs/10-ENV-CONFIG.md) | 环境配置 |
| [dev-docs/11-OPENCLAW-SETUP.md](dev-docs/11-OPENCLAW-SETUP.md) | OpenClaw 开发者设置 |

## 🔒 安全注意事项

### 核心安全原则

1. ✅ **永不绕过人工确认**：所有交易必须用户在 Discord 手动确认后才会进入执行流程
2. ✅ **加密存储**：API 密钥使用 AES-256 加密存储
3. ✅ **幂等性保障**：每个订单唯一 Token，防止重复下单
4. ✅ **二次验证**：下单前实时拉取持仓再次风控检查
5. ✅ **分布式锁**：防止并发下单冲突

### 风控声明

- 每条推送必须显示"风控仅覆盖富途账户"声明
- 用户需手动确认其他平台持仓
- 超出风控限制时明确提示并拦截

### 免责声明

- 每条推送底部显示免责声明
- 明确标注"不构成投资建议，盈亏自负"
- 测试模式下禁用实际下单功能

### 开发安全

- ⚠️ 不要提交 `.env` 文件到代码仓库
- ⚠️ 定期更换 API 密钥
- ⚠️ 加密密钥一旦设置不要更改（会导致已加密数据无法解密）
- ⚠️ 生产环境使用 HTTPS
- ⚠️ 定期备份数据库

## 🤝 贡献指南

欢迎贡献代码！请遵循以下步骤：

1. Fork 本仓库
2. 创建特性分支 (`git checkout -b feature/AmazingFeature`)
3. 提交更改 (`git commit -m 'Add some AmazingFeature'`)
4. 推送到分支 (`git push origin feature/AmazingFeature`)
5. 开启 Pull Request

### 代码规范

- 使用 TypeScript 严格模式
- 遵循 ESLint 规则
- 编写单元测试
- 更新相关文档

## ❓ 常见问题 (FAQ)

### Q: 如何获取 Discord Bot Token？
A: 访问 [Discord Developer Portal](https://discord.com/developers/applications)，创建应用 → Bot → 复制 Token。需要启用以下权限：
- Send Messages
- Read Messages
- Use Slash Commands
- Manage Messages

### Q: 如何获取 Anthropic API Key？
A: 访问 [Anthropic Console](https://console.anthropic.com/)，注册账号后在 API Keys 页面创建。

### Q: 富途 API 需要什么权限？
A:
- **方案A（全自动）**：需要申请富途 OpenAPI 交易级权限
- **方案B（深链接）**：无需特殊权限，使用富途 App 深链接
- **方案C（纯推送）**：无需富途 API

### Q: 如何控制 AI 成本？
A:
1. 设置 `AI_DAILY_CALL_LIMIT` 限制每日调用次数
2. 运行 `npm run cost-report` 查看实时成本
3. 调整资讯抓取频率
4. 优化预筛选规则

### Q: 测试模式和生产模式有什么区别？
A:
- **测试模式** (`COLD_START_MODE=true`)：禁用实际下单，仅推送信号
- **生产模式** (`COLD_START_MODE=false`)：启用真实下单功能

### Q: 如何测试完整流程？
A:
```bash
# 1. 启动 MCP 测试服务器（第一个终端）
npm run mcp-server

# 2. 运行端到端测试（第二个终端）
npm run test-e2e

# 3. 检查 Discord 私信是否收到信号推送
```

详细测试指南请查看 [E2E_TEST_GUIDE.md](E2E_TEST_GUIDE.md)

### Q: 如何添加新的资讯源？
A:
1. 配置 MCP 服务器或 Skill 适配器
2. 在 `.env` 中添加 `NEWS_ADAPTERS` 配置
3. 重启服务即可

详细配置请查看 [NEWS_ADAPTER_GUIDE.md](NEWS_ADAPTER_GUIDE.md)

### Q: 数据库迁移失败怎么办？
A:
```bash
# 检查数据库连接
docker ps | grep postgres

# 查看数据库日志
docker logs marketplayer-postgres-1

# 手动连接数据库检查
docker exec -it marketplayer-postgres-1 psql -U trading_user -d trading_bot
```

### Q: Redis 连接失败怎么办？
A:
```bash
# 检查 Redis 状态
docker ps | grep redis

# 测试 Redis 连接
docker exec -it marketplayer-redis-1 redis-cli ping
```

## 📊 项目状态

- **当前版本**: V1.0
- **开发状态**: 🟢 核心流程全部完成并验证
- **代码质量**: ✅ 无 TypeScript 错误
- **文档完整度**: ✅ 齐全
- **测试覆盖**: 🟡 基础测试 + 端到端测试

### 已完成功能

✅ **Phase 1: 核心流程**
- [x] 资讯获取可插拔架构（API / Skill / MCP 外部源）
- [x] 统一 Skill 服务器架构（US/A/HK/BTC 四市场全覆盖）
- [x] Skill 服务器统一启动脚本和测试工具
- [x] AI 分析可插拔架构（Anthropic / OpenAI / Azure / 自定义）
- [x] Prompt 可配置（`prompts/*.md` 无需改代码即可调整 AI 行为）
- [x] 规则预筛选
- [x] AI 深度分析 + 信号生成
- [x] 风控引擎（持仓上限 / 总仓位 / 可用资金）
- [x] Discord Bot 推送 + 按钮交互（确认 / 调整仓位 / 忽略 / 提醒）
- [x] 订单执行（富途方案A全自动 / 方案B深链接 / 方案C纯通知）
- [x] 富途持仓 / 资金查询

✅ **Phase 2: 数据源（四市场全通）**
- [x] 美股（Yahoo Finance RSS，无需 API key）
- [x] 港股（Yahoo Finance RSS，无需 API key）
- [x] A 股（新浪财经滚动新闻，无需 API key）
- [x] BTC（CoinGecko + CoinDesk RSS 备用）
- [x] 端到端 Skill 管道验证（四市场 fetch → AI 分析 → Discord ✅）

✅ **Phase 3: Agent 兼容 + 自动化**
- [x] MCP 工具服务器（`src/mcp/server.ts`，11 个工具，POST /tools/:name）
- [x] `get_broker_balance` 工具：Agent 可直接查询 futu / longbridge 余额
- [x] `get_positions` / `get_account` 支持 `broker` 参数（futu / longbridge）
- [x] Skill 服务器（`scripts/skill-*-server.ts`，统一协议，四市场独立部署）
- [x] GitHub Actions 定时 workflow（每 2 小时，四市场全量管道）

✅ **Phase 4: 多券商支持**
- [x] 长桥 LongBridge SDK 集成（`longport` npm 包）
- [x] 长桥持仓/余额查询（`src/services/longbridge/position.ts`）
- [x] 长桥下单/撤单（`src/services/longbridge/order.ts`，A/B/C 三模式）
- [x] `scripts/query-longbridge-balance.ts` — 余额查询脚本
- [x] `scripts/query-futu-balance.ts` — 富途余额查询脚本（含 UnlockTrade）

### 下一步方向 📋
- [ ] 长桥 API 凭证接入（申请 App Key/Secret/Token）
- [ ] 富途真实账户 API 权限申请（accStatus 0 才能查余额）
- [ ] 增加单元测试覆盖率
- [ ] Telegram 备用推送
- [ ] Web 管理后台

详细状态请查看 [PROJECT_STATUS.md](PROJECT_STATUS.md)

## 📞 支持与反馈

- 📖 查看 [开发文档](DEVELOPMENT.md)
- 📊 查看 [项目状态](PROJECT_STATUS.md)
- 🐛 提交 [Issue](../../issues)
- 💬 加入讨论

## 📄 许可证

本项目采用 [MIT License](LICENSE) 开源协议。

## ⚠️ 免责声明

**重要提示**：

1. 本系统仅供技术研究和学习使用
2. 不构成任何投资建议或推荐
3. 使用本系统进行交易的所有风险由用户自行承担
4. 开发者不对任何投资损失负责
5. 请在使用前充分了解金融市场风险
6. 建议咨询专业金融顾问

**合规提醒**：

- 上线前请咨询当地金融合规律师
- 确保符合所在地区的金融监管要求
- 完善用户风险协议和免责声明
- 定期审查和更新合规文档

---

<div align="center">

**⭐ 如果这个项目对你有帮助，请给个 Star！**

Made with ❤️ by MarketPlayer Team

</div>
