# 富途 API 模块

## 官方 OAuth MCP

在交易页账户弹窗的「富途牛牛 (Futu MCP)」区域点击「一键富途 OAuth 授权登录」即可连接。
使用 OAuth 2.1 PKCE S256 和动态客户端注册，无需配置 client ID、client secret 或 API Key。
访问令牌和刷新令牌加密保存在当前用户的 `broker_accounts` 富途绑定中。

默认 MCP 地址为 `https://mcp.futunn.com/mcp`，可通过 `FUTU_MCP_URL` 覆盖。
回调默认使用 `PUBLIC_BASE_URL` 下的 `/api/account/broker/futu/oauth/callback`，
也可通过 `FUTU_OAUTH_CALLBACK_URL` 配置。生产环境应使用浏览器可访问的 HTTPS 地址。

OAuth 持仓读取使用官方 `account_authorized_trd_accs`、`account_funds` 和 `account_positions` 工具，
将已授权业务账户的资产和可用资金统一折算为 USD；持仓价格和市值保留原币种。
目前支持 MarketPlayer 的美股、港股和 A 股持仓；无法估值或不支持的持仓会使读取失败。
令牌到期前自动刷新，刷新失败时提示重新授权。断开绑定会删除本地凭据，并在服务声明撤销端点时尝试撤销令牌。
OAuth 仅用于账户读取；OpenD 自动下单仍使用下方独立配置。

## 架构概览

```
src/services/futu/
├── connection.ts   # 富途 API 连接管理
├── position.ts     # 持仓查询
└── order.ts        # 订单执行
```

## 订单执行方案

### Plan A：全自动下单（需要 futu-api）

```bash
npm install futu-api
```

**配置**：
```bash
FUTU_ORDER_MODE=A              # 全自动模式
FUTU_API_HOST=127.0.0.1
FUTU_API_PORT=11111
FUTU_TRD_ENV=SIMULATE          # SIMULATE | REAL
FUTU_TRADE_ACC_ID=your_acc_id
FUTU_TRADE_PASSWORD=your_pwd
```

**流程**：
```
用户确认
    ↓
连接富途 OpenD
    ↓
解锁交易账户
    ↓
下单（市价单/限价单）
    ↓
返回订单号
    ↓
更新订单状态
```

### Plan B：深链接跳转（推荐，无需权限）

```bash
FUTU_ORDER_MODE=B              # 深链接模式
FUTU_FALLBACK_TO_PLAN_B=true   # Plan A 失败时自动切换
```

**流程**：
```
用户确认
    ↓
生成富途 App 深链接
    ↓
Discord 消息显示链接
    ↓
用户点击跳转到富途 App
    ↓
手动确认下单
```

**深链接格式**：
```
futunn://trade?
  symbol=AAPL
  &market=US
  &action=BUY
  &quantity=10
  &price=150.00
```

### Plan C：纯文本指令（最简单）

```bash
FUTU_ORDER_MODE=C              # 纯文本模式
```

**输出**：
```
📋 交易指令

标的: AAPL (美股)
方向: 买入
数量: 10 股
参考价: $150.00
建议仓位: 5.0%
依据: AI 分析显示...

请复制后前往富途 App 手动执行
```

## 持仓查询

### 实时持仓 (`getAccountSnapshot`)

```typescript
const snapshot = await getAccountSnapshot(userId);
// {
//   totalAssets: 100000,
//   availableCash: 50000,
//   positions: [
//     { symbol: 'AAPL', quantity: 100, marketValue: 15000, ... }
//   ]
// }
```

**数据来源**：
- Plan A：富途 API 实时查询
- Plan B/C：返回空快照（使用手动持仓）

### 手动持仓

用户在 `manual_positions` 表中录入其他平台持仓：
```sql
INSERT INTO manual_positions (user_id, symbol, market, quantity, cost_price)
VALUES ('user_id', 'AAPL', 'us', 100, 145.50);
```

## 配置说明

| 配置项 | 说明 | 默认值 |
|--------|------|--------|
| `FUTU_ORDER_MODE` | A=全自动, B=深链接, C=纯文本 | B |
| `FUTU_TRD_ENV` | SIMULATE=模拟, REAL=真实 | SIMULATE |
| `FUTU_FALLBACK_TO_PLAN_B` | Plan A 失败时切换 Plan B | true |
| `FUTU_AUTO_UNLOCK` | 自动解锁交易账户 | true |
| `FUTU_ORDER_PRICE_SLIPPAGE_PCT` | 限价单滑点百分比 | 0.01 (1%) |

## 安全机制

### 1. 冷启动模式

```bash
COLD_START_MODE=true   # 禁用真实下单
```

测试期间建议开启，防止意外交易。

### 2. 模拟环境

```bash
FUTU_TRD_ENV=SIMULATE  # 使用富途模拟账户
```

### 3. 幂等性

每个订单有唯一 `orderToken`，防止重复下单：
```typescript
const existing = await getOrderByToken(orderToken);
if (existing) return;  // 已存在，跳过
```

### 4. 二次风控

执行前再次检查持仓和资金。

## 扩展其他券商

1. 创建新文件 `src/services/broker/xxx.ts`
2. 实现统一接口：
```typescript
interface BrokerAPI {
  gns(userId): Promise<Position[]>;
  placeOrder(order): Promise<OrderResult>;
  getOrderStatus(orderId): Promise<OrderStatus>;
}
```

3. 在 `order-queue.ts` 中根据券商类型调用对应 API

