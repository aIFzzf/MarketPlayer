# 第一阶段 Agent 门禁

金融链只调度经过审核的研究候选。账户风控、用户确认和券商执行独立生效。开发链只记录四个既有目标的重载请求，`completed` 表示本地记录已提交，不代表服务已部署。

## 入口与依赖

在项目根目录安装锁文件依赖并构建。使用 Node 20 和带标准库 `sqlite3` 的 Python 3。单独导入 Agent 不创建连接、启动计划任务或发出通知。需要 PostgreSQL 的独立历史任务读取 `DATABASE_URL`。

| 主机配置 | 用途 |
| --- | --- |
| `MP_MEMORY_STORE_PATH` | 门禁和路由共用的 SQLite 文件绝对路径。旧环境默认读取根目录的 `memory-store.db`。运行环境请挂载同一份持久文件，限制写权限，避免重新检出或每个进程一份副本导致消费记录丢失。 |
| `MP_AGENT_HISTORY_PATH` | 独立学习任务读写的历史库，默认 `memory-store/marketplayer.db`。使用已有表结构。 |
| `MP_GATE_TRUST_FILE` | 受控只读 JSON 文件绝对路径。缺少可信主体时不允许重载或例外。 |
| `MP_AGENT_FEISHU_USER` | 通知收件人。开盘命令缺少收件人时在占用路由窗口前失败。 |
| `MP_CANDIDATE_SCOPE` | `paper` 为默认值，`live` 只影响研究候选审核范围。 |
| `MP_PAUSE_DISPATCH`、`MP_PAUSE_RELOAD` | 分别设为 `1` 可暂停新的候选调度、重载动作。研究摘要仍可生成。 |
| `GITHUB_SHA`、`MP_BUILD_ID`、`MP_DEPLOY_ARTIFACT`、`MP_DEPLOY_ENVIRONMENT` | 由受信运行环境提供完整提交号、构建号、待核验产物文件路径和目标环境。构建号默认取 `GITHUB_RUN_ID`。 |

SQLite 使用 `BEGIN IMMEDIATE` 串行化写入。所有消费者都须能看到同一文件的事务锁和已提交数据。多机独立副本不提供全局去重。请求体不能传入运行配置、验证器、回执查询器或数据库路径。

## 候选调度

- `trigger-engine/daily-trigger.js` 的开盘流程按市场生成独立批次。量化和回测直接传递本批数据，单步限时 30 秒。旧 `output.json` 仅供独立研究脚本使用。量化失败或超时停止本批。
- `candidate_runs` 持久化原始信号、回测和评估。有效期为 15 分钟，按运行号、候选号、市场、策略版本、范围和输入摘要绑定。胜率与回撤均以 0 至 1 的小数传递。旧字段仅接受无冲突的 `sharpe_ratio` 和单标的 `symbols_tested`。
- 只有同范围的 `candidate_paper` 或 `candidate_live` 且通过 `risk-agent` 的信号可进入调度。策略评估、观察、淘汰、黑名单、证据不完整、市场状态不明确均不可放行。历史日线按交易所当地日期排序，只采用开盘日之前的完整交易日。缓存超过信号持仓天数时保持研究状态。美股 SPY 缓存超过配置持仓天数时视为市场状态不明。
- 回测对每个历史收盘点按原策略重新生成同方向信号，在次日开盘按单仓计算，按该历史信号的止盈、止损和最长持仓规则在收盘估值退出。只纳入具备完整持仓窗口的样本。少于 100 条日线、少于两笔完整交易、波动率不可计算或策略不匹配时不放行。年化按 252 个交易日计算，夏普沿用 2% 年化无风险利率，回放未计费用、滑点和借券成本。
- 例外复核使用开盘入口的 `--review=<文件路径>` 参数，文件仅传 `runId`、`candidateId` 和签名的 `exception`。复核重读原批次并重新计算判断。策略学习独立只读查询开盘批次的评估（SQLite JSON 函数），与历史库按评估编号去重，写回后续假设，不能改变当次结果。

## 测试许可和例外

`routing-policy/routing-policy.js` 的 `dev_sync` 和旧入口 `dev`、直接入口 `hooks/deploy-hook.js` 都核验同一份许可。路由计划 `pending_gate` 不授权执行。直接入口从首个文件参数读取包含 `test` 和可选 `exception` 的 JSON 对象。

- 受信签发端调用 `testEvidence(report, actor)` 构造载荷。报告包含 `commit`、`buildId`、`artifactDigest`、`environment`、`policyVersion`、`completedAt`、`checks`。策略版本固定为 `phase1-v1`，时间采用 UTC ISO 格式，产物摘要为文件 SHA-256 小写十六进制。报告在完成后最多有效一小时。
- 检查项包含 `name`、`status`、`total`、`failed`、`skipped`。必测项为 `typecheck`、`build`、`lint`、`agents`、`unit`、`postgres`、`redis`。前三项各计一次，其余使用实际用例数。空集、缺项、重复、跳过和计数矛盾一律阻断。
- 信任文件按 `identities[角色]` 提供 `principal` 和 PEM 格式 Ed25519 `publicKey`。可信签发端对 `policy.encode(payload)` 的 UTF-8 字节签名，传回含 `payload` 和 Base64 `signature` 的对象。工作进程只持有公钥，不自行签发许可。CI 汇总数据本身没有许可效力。
- 测试结果由 `test-agent` 签发。金融和开发例外分别由 `commander`、`dev-commander` 签发。信任文件中的 `waivable.dispatch` 和 `waivable.reload` 分别列出可豁免的正式风险原因或测试项，未配置时不允许任何例外。
- 例外载荷字段为 `role`、`actor`、`kind`、`policyVersion`、`key`、`evidenceDigest`、`failures`、`reason`、`issuedAt`、`expiresAt`。按原始决定的动作键、证据摘要和完整失败清单核对。签发时间不能早于原始证据。没有有效原始证据时，例外无效。

## 中断恢复与本地验收

`gate_decisions` 保存审核证据和例外。`gate_actions` 的唯一动作键在调用接收方之前与证据同事务提交，初始状态为 `needs_review`。事务失败时不调用接收方。收到回执后才进入 `completed`。中断、暂停或回执丢失时保留原占用，禁止删除记录后重试。

运营人员可用 `reconcileAction(key)` 查验状态。只有主机接入原接收方的可信查询函数 `lookup(key)`，并返回匹配的 `key` 和非空 `receipt`，才能结案。无法核实时保持待核。重载记录可在 `audit_log` 逐一核对四个目标的动作键和构建信息。

本地测试使用临时 SQLite、临时密钥及隔离接收器，不发送通知、不连接券商、不执行部署。

```sh
npm test -- --runInBand --runTestsByPath tests/agent-entrypoints.test.ts tests/agent-gates.test.ts
```
