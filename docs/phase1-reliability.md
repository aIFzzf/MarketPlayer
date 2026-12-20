# 第一阶段验收与切换

本次覆盖盘前报告、Agent 审核、入场确认、保护平仓和订单回报。合并 PR 不会启动部署、启用实盘或向订阅者发消息。测试使用模拟券商和接收器。

## 复现验收

在干净检出中使用 Node 20、npm、带 sqlite3 的 Python 3、Chrome 或 Chromium、PostgreSQL 15 与 Redis。设置 `MP_TEST_POSTGRES_URL` 指向仅用于测试的数据库，测试账户需要创建和删除隔离 schema 的权限。`MP_TEST_REDIS_SOCKET` 指向独立 Redis 的 Unix 套接字。请勿使用业务库或生产 Redis。

```sh
npm ci
npm run verify:phase1
```

检查包括类型、构建、lint、Git 跟踪的 Agent 脚本、SQL 清单、Jest 全量套件及解包复核。任何必测套件缺失、跳过、空报告或失败都会阻断。验收目录默认在系统临时目录，可通过 `MP_VERIFY_DIR` 指定工作树以外的独立目录。`phase1.json` 记录提交、构建号、环境、策略版本、各组实际计数和 `marketplayer.tar.gz` 的 SHA-256。归档依赖由 npm 锁文件固定，不含 node_modules、数据库和运行时密钥。

PR 检查只生成未签名的验收报告。可信签发端独立确认构建和目标环境后才能签发测试许可。审批、例外、重载与候选的恢复操作见 [Agent 门禁](../agents/harness/gates/README.md)。

| 用例 | 主要测试文件，均位于 tests/ | 验收重点 |
| --- | --- | --- |
| Q01–Q03 | agent-entrypoints.test.ts | 脚本语法、无副作用导入、路由缺项与时间窗口 |
| Q04–Q06 | migrations.test.ts、preview-store.test.ts、verification.test.ts | 真正执行迁移、双 Redis 客户端互斥、缺项阻断、构建解包 |
| P01–P05 | pre-market-db.test.ts、trade-api.test.ts、trade-ui.test.ts | 新库及旧库校验、偏好往返、断库保留草稿、账户隔离 |
| P06–P10 | pre-market-report.test.ts、pre-market-db.test.ts、omnichannel-notifications.test.ts | 发送前落库、渠道回执、手动请求和定时任务幂等 |
| G01–G08 | agent-gates.test.ts | 同一候选的回测、评估、风控、审批持久化、研究与调度隔离 |
| G09–G12 | agent-gates.test.ts、verification.test.ts | 两个入口共享许可、跨进程单次消费、例外和中断恢复 |
| O01–O05 | exit-db.test.ts、sl-tp-engine.test.ts、trade-api.test.ts | 退出关联、撤单竞争、部分成交、重复点击、核对依据 |
| O06–O11 | orders-db.test.ts、order-queue.test.ts、order-preview-confirmation.test.ts | 即时和队列确认、断点恢复、授权、资金与数量竞争 |
| O12–O16 | order-migration-db.test.ts、orders-db.test.ts、trade-ui.test.ts、longbridge-order.test.ts | 受理、跳转、提醒、存量隔离、停写、渠道结果 |
| O17–O20 | order-poll-db.test.ts、orders-db.test.ts、order-recovery.test.ts | 版本竞争、终态争议、租约过期、跨批公平性与重启恢复 |

## 切换与核对

1. 在脱敏副本演练迁移，保留迁移前的订单、投递和保护数量。备份 PostgreSQL 及现有 Agent 台账。对大表先评估加列、历史回填、索引和锁等待，预留维护窗口。
2. 暂停新的提交和候选调度。设置 `MP_PAUSE_ORDER_SUBMISSIONS=true`、`MP_PAUSE_DISPATCH=1` 和 `MP_PAUSE_RELOAD=1` 后重启对应进程。停止旧版本写入进程和队列消费者，确认没有旧实例仍使用原有重发逻辑。
3. 在已配置的服务环境执行 `npm run migrate`。024 和 025 分别在事务内执行，并记录文件名与摘要。再次运行会校验已应用的版本和实际表结构。若旧表不兼容，先核对原数据并修复具体差异，保留原始表与迁移记录。
4. 启动兼容新状态的 API、工作台、轮询和消费者。保持暂停，核对下列查询。检查每笔旧异常的原值、归属、关联及券商凭据。完成核对后才按环境逐项恢复。
5. 若发现不一致，重新暂停写入并保留轮询、历史和人工核对。保留新字段、额度、订单及回执，避免直接回退到会重发已领取意图的旧消费者。对没有合法关联的历史退出单，先人工确认保护归属，禁止按标的猜测匹配。

```sql
SELECT version, filename, applied_at FROM marketplayer_migrations ORDER BY version;
SELECT status, execution_mode, send_state, count(*) FROM orders GROUP BY 1,2,3;
SELECT reason, count(*) FROM order_review_issues WHERE resolved_at IS NULL GROUP BY 1;
SELECT broker, currency, sum(reserved_cash), sum(reserved_units)
FROM order_reservations WHERE released_at IS NULL GROUP BY 1,2;
SELECT status, channel, count(*) FROM pre_market_deliveries GROUP BY 1,2;
```

## 运行边界

- `prepared` 可证尚未发出。超时只终止原尝试。`sending` 中断或回报不明时保留占用并转待核对。只有有效确认且尚未建单的队列意图可以补派。重试不得沿用已消耗的预览。
- 账户须有有效的用户绑定。重新登录更换绑定标识，自动刷新令牌保留标识。申请额度时使用发起查询前的数据库时间，防止查询途中发生的成交使旧余额再次可用。未结委托只有在券商明确确认该订单已从快照扣除时才能抵销本地预留。缺少该证据时可能保守限制可用额度。
- `handoff` 仅供跳转，`notify_only` 仅记录提醒。普通回报不可改变终态。数量冲突设置 `review_required`，保留原状态、恢复占用并停止自动查询。人工核对须提供最新版本、券商累计成交量、结果和可核实的回执引用。不要在引用中填入密钥或完整账户材料。
- 每次领取最多 50 笔，8 个查询并发，单次查询超时 8 秒，租约 75 秒。第 51 笔的验收按两个有效领取周期计，不能据此承诺固定的墙钟延迟。
- 手动盘前推送重试复用同一个 `requestId`。未带该字段的旧客户端每次请求视为新意图。渠道未知状态只核对，禁止自动重发。定时盘前任务需要 Redis 和数据库同时可用。
