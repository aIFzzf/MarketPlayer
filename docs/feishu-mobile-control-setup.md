# MarketPlayer 飞书手机控制与需求闭环接入指南（3 步零公网 IP 上线）

本指南帮助你在 **无需购买服务器、无需公网 IP、无需手机开 VPN** 的前提下，通过飞书自建应用 WebSocket 长连接完成：
- 每天 **08:30** 接收 3 分钟《总控早报》（全绿日自动压缩 3 行心跳）；
- 随时在手机飞书发送 **`/req 你的需求`**（或在 GitHub 提带 `mp-req` 标签的 Issue），触发「Dual-Loop 编码验证 → 自动生成 Change Card & PR → 飞书手机一键批准合入/回滚」；
- 一键启停定时任务、锁定每周迭代方向（`/focus`）、应急急停自动化（`/stop`）；
- **红线安全保证**：飞书端彻底禁用直接下实盘单与 `confirm_warn` 风控覆盖，所有控制动作强制验证管理员 `open_id` 白名单 + HMAC-SHA256 签名 + PG 幂等防重 + 分级 TTL。

---

## 第 1 步：在飞书开放平台创建/配置自建应用（约 5 分钟）

1. 打开 [飞书开放平台](https://open.feishu.cn/app) → 创建「企业自建应用」（如命名 `MarketPlayer 控制官`）。
2. 在 **应用能力 → 添加应用能力** 中开启 **「机器人」**。
3. 在 **权限管理** 中开通以下最小权限（并发布一个版本使其生效）：
   - `im:message`（获取与发送单聊、群组消息）
   - `im:message:send_as_bot`（以应用身份发消息）
   - `im:message.p2p_msg:readonly`（接收用户发给机器人的单聊消息）
   - `im:message:update`（更新已发送的交互卡片）
4. 在 **事件与回调 → 事件配置** 中：
   - 订阅方式选择 **「使用长连接接收事件（推荐，无需公网回调 URL）」**；
   - 添加事件：**`im.message.receive_v1`**（接收消息）；
5. 在 **事件与回调 → 回调配置** 中：
   - 同样选择 **「使用长连接接收回调」**；
   - 添加回调：**`card.action.trigger`**（卡片交互回调）。
6. 在 **凭证与基础信息** 中复制 `App ID` 和 `App Secret`，并在飞书开放平台「API 调试台」或发送消息日志中获取你本人的 `open_id`（形如 `ou_xxxxxxxxxxxxxxxx`）。

---

## 第 2 步：在主仓 `.env` 填入最小必填配置（约 2 分钟）

将以下字段追加到主仓 `.env`（其余已有配置保持不动）：

```env
# 1. 安全加固（生产必填）
API_HOST=127.0.0.1
AUTH_PASSCODE=<自定登录口令>
ADMIN_TOKEN_SECRET=<自定管理员密钥>
MCP_AUTH_TOKEN=<自定MCP访问令牌>

# 2. 飞书自建应用 + WS 长连接（零公网 IP）
FEISHU_APP_ID=cli_xxxxxxxxxxxxxxxx
FEISHU_APP_SECRET=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
FEISHU_ADMIN_OPEN_IDS=ou_你的个人open_id
FEISHU_CONTROL_WS_ENABLED=true
# 可选：若想同步推送到某个私有管理群
# FEISHU_DEFAULT_CHAT_ID=oc_xxxxxxxxxxxxxxxx

# 3. 统一控制面与需求闭环
ENABLE_TASK_RUNNER=true
GOV_DAILY_DIGEST_CRON=30 8 * * *
GOV_WEEKLY_REVIEW_CRON=30 20 * * 0
DUAL_LOOP_AUTO_DISPATCH=true

# 4. 可选：GitHub Issue 提需求 & 自动建 PR 双向同步（需本机 gh 已登录或配置 GH_TOKEN）
GITHUB_ISSUE_SYNC_ENABLED=true
GITHUB_ISSUE_LABEL=mp-req
GITHUB_ISSUE_SYNC_CRON=*/10 * * * *

# 5. 可选：Mac 断网/休眠外置 Dead-Man's-Switch 心跳（强烈推荐，免费 Healthchecks.io）
# HEARTBEAT_PING_URL=https://hc-ping.com/<your-uuid>
# HEARTBEAT_INTERVAL_SEC=60
# BARK_DEVICE_KEY=<iOS Bark 强提醒密钥，用于 P0 离线兜底>
```

---

## 第 3 步：构建并启动唯一常驻控制面守护进程（约 2 分钟）

```bash
# 1. 构建并执行数据库迁移（新增 026_automation_control_plane.sql 6 张控制面表）
npm run build
npm run migrate

# 2. 启用仓库版本化 pre-push 治理钩子
git config core.hooksPath .githooks

# 3. 安装唯一 macOS LaunchAgent（内含 caffeinate -i -m -s 防休眠，插电常驻）
./scripts/install-control-plane-daemon.sh --install

# 4. 验证健康状态
curl -s http://127.0.0.1:3000/api/health
```

启动后，在飞书手机 App 私聊你的机器人发送：
- `/status` → 立刻收到带任务开关与急停按钮的实时状态卡片；
- `/digest` → 立刻拉取今日 3 分钟总控早报；
- `/focus 本周专注核心交易与模拟盘闭环，别碰新闻正则` → 生成方向锁预览卡，点击一键生效；
- `/req 给盘前简报增加港股南向资金净流入一行摘要` → 系统自动建单 → 跑 Dual-Loop 编码与 `tsc`/单测验证 → 自动创建 PR → 回推飞书审批卡片，你点 **`[✅ 批准并合入 PR]`** 即完成整套闭环（并支持一键 `[↩️ 安全回滚]`）。

---

## 电脑端协同入口（Web / Electron）

打开 `http://127.0.0.1:3000/dashboard/changes.html`（或在 Electron 客户端顶部点击 **「🛡️ 控制与变更中心」**），与手机飞书共享同一份 PostgreSQL 实时状态：
- 同样支持提交需求、一键同步 GitHub `mp-req` Issues、查看需求流水线、编辑本周方向锁、启停定时任务与批准/回滚。
- 桌面 Electron 启动时可配置 `MARKETPLAYER_EXTERNAL_BACKEND=1`，使其作为纯瘦客户端连接常驻守护进程，关闭桌面窗口不会中断定时任务与飞书长连接。
