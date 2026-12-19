# MarketPlayer

面向个人投资者的多市场交易工作台。通过 Web 或 Electron 查看资讯、自选股与多券商账户，研究策略、预览订单并人工确认。后端使用 TypeScript、Express、PostgreSQL、Redis 和 BullMQ。

[开发进度](#progress) · [任务看板](#backlog) · [多人及多 AI 协作](#handoff) · [本地运行](#start) · [交易边界](#orders) · [专项文档](#docs)

> **交接基线**　2026-12-20 · `main`。已整合 `codex/macro-monitor` 及全部开源/修复 PR（#28–#50）。新任务从最新的 `origin/main` 建分支。[合并前的主分支说明](https://github.com/aIFzzf/MarketPlayer/blob/67a3fdd/README.md) 保留了早期数据、脚本和运维背景。

### 交易工作台 · 建议溯源与研究委员会

登录后从顶部「交易工作台」右侧打开 [建议溯源](http://localhost:3000/dashboard/decisions.html) 或 [研究委员会](http://localhost:3000/dashboard/committee.html)。智能分析下方有「查看分析历史与评论」，生成新分析后也可直接打开对应记录。推送信号卡和委员会报告可逐步评论。排除指标仅试算，不修改真实委托。历史技术分析从启用归档起保存，AI 复核默认关闭。

本分支沿用宏观看板和量化回测入口。升级时先备份数据库，再安装依赖并运行 `npm run build`，重启后自动执行迁移 022、023。委员会回测需要 Python 3，宏观归档可用 `npm run research:sync` 在主服务停止时单独更新。

### V3.5 · 五日复盘中心

在「研究委员会」查看预计到期和等待日线的报告。批量复盘按生成日期从早到晚执行，可在当前项完成后停止，也可以只重试失败项。按交易所当地日期预筛，最终以服务端五根完整日线为准，节假日或停牌会延后。范围沿用当前账户最近 500 份报告的去重样本。

- 自动复盘默认关闭。仅在本页打开且可见时运行，勾选后立即检查，此后每小时最多处理 10 份，优先尝试本轮尚未处理的报告。刷新或切换账户会关闭。不会生成新报告、调用 AI 或交易。
- 展开「研究绩效与五日模拟」查看按复盘结束月统计的命中率，逐笔记录支持筛选未命中、命中、待复盘和不计分。点击记录跳到该报告的五日复盘步骤，支持保留意见版本。

### 委员会新闻与逐条溯源

新报告的「新闻」证据卡复用现有新闻方向分析。仅使用近七日同市场且明确关联该代码的重点新闻，去重后最多四条。展开「事件解读」可查看方向、分析与可能涉及的标的。推断的关联标的不作为选入条件，事件方向不参与五日加权或下单。

点击「评论此事件」直接进入该报告对应的新闻步骤。事件 ID、标题、来源、原文链接和解读随报告保存。相同新闻在同标的、同周期的后续报告中可追溯此前意见。旧报告不补写，离线导出保留解读、移除在线评论链接。

### V3.0–V3.1 首期 · 宏观研究

[研究框架](docs/research-architecture.md) · [数据仓库](src/services/research/warehouse.ts) · [公式与个人 CSV](public/js/research.js)

1. 安装依赖并登录，在「宏观看板」打开 [宏观研究](http://localhost:3000/dashboard/macro.html#research)。首次点击「同步公开数据」，之后手动同步。也可在主服务停止时运行 `npm run research:sync` 单独更新，不会启动交易任务。只运行一个写入进程。
2. 用 `(US10Y - US2Y) * 100` 查看美债利差（基点）。其他预设包括流动性代理、通胀差和金油比。自定义算式支持数字、代码、括号与四则运算，最多 160 字符。仅匹配共同观测日，除零留空，单位由研究者核对。可导出结果及输入列。
3. 个人表格使用 UTF-8 纯数字 CSV，首行例如 `Date,MY_RATE,MY_INDEX`，数据行例如 `2026-01-02,4.25,100`。支持 1–12 列，最多 5000 行、1 MB。不能覆盖内置代码。可试算 `MY_RATE - US2Y`。文件不上传，离开页面后清空。最多保存 20 个公式，保存在本浏览器，同站点账号共享。
4. 登录接口 `POST /api/market/research/sync` 使用既有 16 项行情及宏观来源，沿用一小时缓存。仅新内容归档，失败或回退数据保留上个有效版本。通过 `GET /api/market/research?from=2026-01-01&to=2026-12-31` 查询，附加 `asOf` 毫秒时间戳可回查历史快照。时间为本系统归档时间，不代表上游首次发布时间。
5. DuckDB 使用进程内连接，Parquet 默认保存在工作目录的 `data/research/`，可用 `RESEARCH_DATA_DIR` 改到可写的持久化目录。多账户共享公开数据文件。目录不入 Git，需自行备份，旧版本不会自动删除。此次未改变 PostgreSQL 表结构。

此次验收覆盖真实数据入库、两次版本查询、离线源回退、公式、浏览器导入导出和手机宽度。该页覆盖 16 个公共指标。个股日线研究使用下方独立接口。

### V3.2 首期 · Python 个股回测

登录交易工作台，选择 [个股回测](http://localhost:3000/dashboard/macro.html#quant)。本地需要 Node.js 及 Python 3.9+，Python 计算只用标准库。默认启动 `python3`，可通过 `RESEARCH_PYTHON` 指定解释器路径。使用编译版前执行 `npm run build` 复制 Python 脚本。

1. 选择美股、港股或 A 股，例如 `AAPL`、`700`、`600519`。首次运行按需下载 Yahoo Finance 近五年日线，按交易所日期排除当天未定稿数据，存入研究目录下的 `equities/`。后续默认读本地快照。需要新数据时，在日线版本选择「更新日线并回测」。
2. 选择双均线或 20 日动量。输入起止日期、每次成交的费率和滑点（基点）。如需启用 10Y − 2Y 利差过滤，请先在宏观研究同步数据。仅使用信号日前最多 7 天的共同观测值，缺值按空仓处理。整个区间缺值会明确报错。
3. 回测结果提供净值、回撤、均线、动量与波动率、逐日明细和模拟成交。可导出 CSV、JSON。复现时将 JSON 的 `params` 作为请求体发给登录接口 `POST /api/market/research/backtest`，保留对应的 Parquet 文件及引擎版本。相同参数、日线版本、利差数据与引擎对应相同运行编号。
4. 这是单标的历史模拟。默认允许碎股，全仓做多或空仓，未模拟手数、涨跌停、流动性、汇率、现金利息及券商最低收费。复权数据和宏观序列可能含事后修订。未实现组合回测、样本外选参或模拟盘前向验证，QNT-02 继续保留。

[数据归档](src/services/research/equities.ts) · [Python 引擎](src/services/research/lab.py) · [接口与版本绑定](src/services/research/lab.ts) · [回归测试](tests/quant-lab.test.ts)

### V3.3 · 研究委员会

升级时先备份数据库，启动迁移会创建 [022 研究报告表](src/db/migrations/022_research_committee.sql)。登录后从交易工作台或宏观看板进入 [研究委员会](http://localhost:3000/dashboard/committee.html)。

1. 选择美股、港股或 A 股并输入代码。默认读取归档日线，首次使用自动下载。勾选「更新日线」可刷新股价。利差依赖宏观研究页单独同步，新闻取自服务端最近七天的重点事件。
2. 生成报告后，查看宏观、技术、量化、新闻、反方和独立风控六组证据。缺数据时标记缺口。风控否决优先，不触发交易、推送或自动下单。
3. AI 辩论默认关闭。启用后向配置的模型提供标的、公开证据及新闻标题，正反方独立分析，主席归纳。每份报告最多三次模型调用，沿用每日额度和成本记录。模型失败或引用格式无效时保留规则报告。
4. 每个账户可查看最近 30 份报告并导出 JSON 或单份离线 HTML。五个有效交易日后手动复盘，分别检验均线和动量方向。结果按首次成功计算保存，未计算实际交易盈亏。

报告顶部的六步流程可直接跳转到数据来源、证据整理、规则检查、研究结论、AI 辩论和五日复盘。点击规则或 AI 引用编号可回到证据卡。新报告保存八项检查的观测值和触发条件，按优先级标出决定结论的组。旧报告保留原始摘要。导出的 HTML 只含当前报告，可离线查看，包含新闻和已生成的模型观点，请按需分享。

[研究口径与接口](docs/research-architecture.md#v33-研究委员会) · [规则实现](src/services/research/committee.ts) · [测试](tests/committee.test.ts)

### V3.4 · 研究绩效与五日模拟

从 [研究委员会](http://localhost:3000/dashboard/committee.html) 展开「研究绩效与五日模拟」。沿用迁移 022，无新增数据库表。

1. 按市场和美债 10Y−2Y 利差环境查看均线、动量、AI 正方、反方及主席的五日方向命中率。无明确预测、平盘和待复盘记录不参与命中率。宏观、新闻、风控仅提供证据或约束。
2. 新报告在五日复盘区显示生成时的角色权重、历史样本数、加权方向和模拟持有或空仓。权重只使用生成前已完成的复盘，不改变独立风控和研究结论。
3. 从逐笔记录点击「更新并复盘」。按最近 500 份报告去重统计，报告详情选择器仍展示最近 30 份。旧报告可贡献已有方向样本，不补算模拟持仓。
4. 五日模拟是独立的等额观察，未接券商或模拟账户下单。样本可能重叠，手动复盘可能产生选择偏差。平均净收益不能当作组合累计收益。

[评分与模拟实现](src/services/research/performance.ts) · [统计口径](docs/research-architecture.md#v34-研究绩效与五日模拟) · [测试](tests/committee-performance.test.ts)

### 建议溯源与逐步评论

升级到本版本前备份数据库，启动迁移 [023](src/db/migrations/023_decision_history.sql) 会创建技术分析及逐步评论表。登录后从工作台进入 [建议溯源](http://localhost:3000/dashboard/decisions.html)，也可从「智能分析」结果、推送信号卡、研究委员会报告直接跳到对应记录。

1. 按代码查询历史。手动智能分析会归档当次 K 线、报价、流通股本（如有）、指标值、权重、分数、参考价格与可选 AI 解读。仅查看图表不会产生记录。分析结果提示未归档时请检查数据库。升级前未保存的技术建议无法恢复。
2. 展开任一步，填写评论并提交「认可」「质疑」或「建议修正」。每一步从 v1 独立编号，可查看当次证据和旧版本。同来源、同市场、同代码和同周期的后续记录可跳回此前该步骤最近一次意见。反馈只在当前账户可见。
3. 有效技术指标还可选择「排除该项试算」，对比原评分和试算方向。多项排除可以叠加，提交其他类型意见恢复单项。试算只影响当前记录的对照显示，不更改原始建议、其他分析、风控或订单。
4. AI 复核默认关闭。勾选后把标的、该步骤标题、摘要和本次评论发送给已配置模型，可能产生费用。模型回复附在本次评论下，失败时仍保存评论。请勿填写密钥或敏感账户资料。

[数据来源与版本规则](docs/research-architecture.md#建议溯源与逐步评论) · [接口](src/api/routes/decisions.ts) · [评分试算测试](tests/decision-history.test.ts)

### 首轮分支合并

| 来源 | 合并内容 |
| --- | --- |
| `feature/continuous-improvement-2026-04-08` | 保留因子、情绪、策略学习、行情缓存、Python 券商工具及旧面板。原有共享接口要求管理员身份 |
| `v2-refactor` 与两个 `proposal/*` 分支 | [#2](https://github.com/aIFzzf/MarketPlayer/pull/2) 策略条件与 [#1](https://github.com/aIFzzf/MarketPlayer/pull/1) 历史行情回退。优先读取有效缓存，按可用性尝试 Yahoo、Stooq 和长桥。回退到合成数据时明确警告，研究排名和统计排除合成样本 |
| `codex/marketplayer-batch-1` 至 `batch-3` | [#4](https://github.com/aIFzzf/MarketPlayer/pull/4) 整合交易预览与人工确认、风控、订单恢复、新闻筛选、信号跟踪、资产和复盘 |
| `codex/macro-monitor` | [#3](https://github.com/aIFzzf/MarketPlayer/pull/3) 加入 16 项指标、美债曲线、CSV、拖动排序和页面阈值提醒 |

**升级提示**

- 登录后使用 [交易工作台](http://localhost:3000/dashboard/trade.html)、[宏观看板](http://localhost:3000/dashboard/macro.html)、[投资复盘](http://localhost:3000/dashboard/insights.html) 或 [管理面板](http://localhost:3000/dashboard/dashboard.html)。端口取自 `PORT`。旧通知的 `/trade.html` 会保留市场、代码和信号参数跳转。
- 升级前备份 PostgreSQL，先在隔离库验证启动迁移。主服务沿用新版鉴权、预览与确认、账户绑定、通知渠道及 WebSocket。旧管理员面板移到 [legacy](public/legacy/)，新闻面板使用轮询。旧版共享股票池、情绪建议和组合查询依赖原有业务表及数据，001–023 不会创建完整的旧业务库。新版个人自选股使用 `user_watchlist`。
- 历史分支的行情缓存包含较短的倒序样本。复现实验前请检查日期区间、顺序和数据格式。[合并前的缓存](https://github.com/aIFzzf/MarketPlayer/tree/67a3fdd/data/cache/klines) 仍可按提交取回。仓库内的旧定时任务、PM2 配置和个人路径需要按实际环境核对，不会因合并自动部署。
- 核对分支覆盖可运行 `git fetch origin` 和 `git branch -r --no-merged origin/main`。没有输出表示当前获取的远端分支均已在主分支历史中。分支若继续提交，需重新检查。

<a id="progress"></a>
## 开发进度

“已有”表示在代码中找到实现。各券商的真实权限、线上部署和端到端成交未在本轮验证。版本号为规划里程碑，发布记录以实际 Git 标签为准。

| 模块 | 已有能力与代码入口 | 仍需验证或补齐 |
| --- | --- | --- |
| 服务与存储 | [启动与关闭](src/index.ts)、[迁移 001–023](src/db/migrations/)、[队列](src/queues/)、[HTTP 与 WebSocket](src/api/server.ts) | Worker 导入时即启动，需验证迁移期间的消费顺序与重启恢复 |
| 资讯 | [调度](src/services/scheduler/news-fetcher.ts)、[数据源](src/services/news/)、[分析与分发](src/queues/news-queue.ts) 覆盖美股、港股、A 股和 BTC。已增加周报预告、平台公告和 PR 稿过滤 | 已支持同标题事件合并，待补语义聚类和成本统计 |
| AI 与规则 | [模型与分析](src/services/ai/)、[规则](src/services/rules/)、[指标](src/services/indicators/) | 已记录模型、提示词哈希和五个周期的表现，支持分组成绩单 |
| 账户 | [登录、账户绑定和偏好](src/api/routes/account.ts)、[券商适配层](src/services/broker/)、[富途](src/services/futu/)、[长桥](src/services/longbridge/)、[Binance](src/services/binance/) | 各通道的预览、提交、撤单与回报能力不同。需补充账户切换和权限变化测试 |
| 交易 | [预览与确认](src/services/trading/)、[异步执行](src/queues/order-queue.ts)、[风控](src/services/risk/engine.ts)、[保护与手动平仓](src/services/sl-tp/engine.ts) | 待完成无回执订单的人工核对工作台 |
| 通知与工具 | [通知分发](src/services/notification/)、[Discord](src/services/discord/)、[飞书](src/services/feishu/)、[邮件](src/services/email/)、[MCP 工具注册](src/mcp/server.ts) | 按事件及渠道核验权限、投递、重复提醒与失败记录 |
| 量化与复盘 | [回测、扫描、模拟交易、滚动回测](src/services/quant/)、[每日复盘调度](src/services/scheduler/daily-review-scheduler.ts) | 当前滚动回测比较固定策略，合成行情保留明细并从研究统计中排除。需隔离数据并增加前向验证 |
| 客户端 | [交易工作台](public/trade.html)、[仪表盘](public/dashboard.html)、[图表](public/js/trade-chart.js)、[桌面端](electron/main.js) | 资产历史、收益归因、待核对订单和前端模块拆分 |
| 工程与运维 | [PR 检查](.github/workflows/ci.yml)、[定时资讯](.github/workflows/market-news.yml)、[巡检逻辑](src/services/ops/hourly-discovery.ts) | 补运行指标，区分仓库中的实现与实际启用的任务 |

- **TRD-02**　迁移 016 固定队列委托条件，旧任务缺少确认记录时拒绝执行。富途和长桥 OAuth 需要走直接预览。账户绑定或长桥模式变化需重新确认。6 套件 141 用例通过。

- **TRD-03**　迁移 017 增加期初资金流。配置上限后，数据缺失、缓存或达到上限均拦截普通买卖委托（包括减仓），未配置时不新增限制。未提供可靠资金流的券商无法使用快照回退。6 套件 166 用例通过。

- **TRD-04**　迁移 018 将已确认记录作为持久化待投递任务，按原令牌补投。已有入场单绝不重发，结果未知显示待核对。只自动修复本地有回执的状态，无回执需向券商人工核实。8 套件 191 用例通过。

- **SIG-01**　迁移 019 新增研究元数据和五周期结果。覆盖已忽略、过期、已执行信号，按交付用户隔离。

- **TRD-05**　预览和防重复窗口改用共享 Redis。存储不可用时拒绝提交。使用 MP_TEST_REDIS_SOCKET 指定隔离 Redis 套接字可复跑双连接并发测试。

- **SIG-02**　交易工作台 → 投资复盘 → 信号成绩单。迁移 020 后新采样的观察点支持基准差和行情极值。最近 100 条信号按市场、模型、事件或置信度分组，缺失样本不计入分母。旧观察点不补造数据。

- **UI-01**　资产净值页显示已读取账户、汇率、原币浮盈亏及 90 天美元净值。按活跃绑定统计，缺账户或汇率的采样日留空。曲线包含出入金，标普 500 以首个配对点等值折算。105 个相关用例通过。

- **REV-01**　迁移 021 增加交易日志，支持每日、每周汇总、费用录入、关联资讯、信号与退出单，AI 复盘按需生成。

### 最近一次本地验证

2026-12-13，合并版在 Node.js 22.14.0 上执行，用 `npm ci --ignore-scripts` 安装依赖。CI 使用 Node.js 20。

| 命令 | 结果 |
| --- | --- |
| `./node_modules/.bin/tsc --noEmit --incremental false --pretty false` | 通过 |
| `MP_TEST_REDIS_SOCKET=<临时套接字> npm test -- --runInBand --silent` | 66 个套件、1,869 个测试全部通过 |
| `./node_modules/.bin/eslint src --ext .ts` | 0 个错误、474 个警告 |

`npm run build` 通过。临时 PostgreSQL 15 按顺序执行 001–023 两轮，独立 Redis 套接字用于并发测试。回归覆盖旧接口鉴权、旧面板脚本、通知跳转、行情回退与合成样本隔离。委员会验收使用隔离库、归档日线和测试新闻，覆盖账户隔离、移动端、导出及并发复盘，模型调用使用测试替身。未在生产库执行迁移，未测试真实券商下单、外部推送、历史 Python 工具链和桌面打包。

<a id="backlog"></a>
## 任务看板

状态使用 **待领 → 进行中 → 待验收 → 完成**，受阻时写 **阻塞** 并记录原因。表中“—”表示当前没有负责人或前置任务。完成后保留 ID，附上 PR 或提交及测试证据。优先级表示业务顺序，依赖列决定哪些任务可以同时开展。

### V2.1 · 交易可靠性

| ID | 状态 / 负责人 | 问题与入口 | 验收条件 | 依赖 |
| --- | --- | --- | --- | --- |
| TRD-01 · P0 | 已合入 main / Codex [回归](tests/queue-risk-direction.test.ts) | [队列复核](src/queues/steps/order-risk.ts) 与分发、MCP 检查已传入买卖方向，[风控](src/services/risk/engine.ts) 对缺省方向按买入计算 | 同一快照下，直接与队列路径对买入、减仓、清仓结论一致。覆盖现金不足时卖出及超持仓卖出 | — |
| TRD-02 · P0 | 已合入 main / Codex | [确认](src/services/trading/orders.ts) 时保存队列条件，[执行](src/queues/steps/order-execute.ts) 核对绑定和固定参数。[队列载荷](src/queues/order-queue.ts) 只有交付 ID 和令牌 | 确认时固定券商、账户、方向、数量、限价、有效期。更改配置、切换账户或关键参数变化时不得静默改投。覆盖富途、长桥和缺失预览授权 | — |
| TRD-03 · P0 | 已合入 main / Codex | [预览](src/services/trading/order-preview.ts) 与[普通风控](src/services/risk/engine.ts) 共享日亏损判断 | 明确交易日、币种、出入金及缺失数据政策。各入口对缺失、恰达上限、跨日和减仓有一致且可解释的测试结果 | DATA-01 |
| TRD-04 · P0 | 已合入 main / Codex | [确认落库](src/services/trading/orders.ts) 和 [任务入队](src/queues/steps/order-interact.ts) 由[定时恢复](src/services/scheduler/order-recovery.ts) 补偿中断窗口 | 建议用事务消息表记录待投递任务。模拟 Redis 离线、进程中断、重复投递、券商受理后响应丢失。恢复后可核对，结果未知时禁止盲目重发 | TRD-02 确认记录格式 |
| TRD-05 · P1 | 已合入 main / Codex | [预览与防重复窗口](src/services/trading/order-preview.ts) 使用 Redis 原子操作 | 多实例可原子消费同一预览且仅成功一次。测试过期、重放、跨用户和篡改，不削弱 [MCP 授权校验](src/services/broker/order-confirmation.ts) | TRD-02 |

### V2.2–V2.5 · 数据、产品与研究

| ID | 状态 / 负责人 | 交付内容 | 验收条件 | 依赖 |
| --- | --- | --- | --- | --- |
| DATA-01 · P0 | 已合入 main / Codex [回归](tests/daily-equity.test.ts) | V2.2 每日资产快照，供 TRD-03 使用 | 按用户、券商、账户和交易日幂等保存期初权益、资金流、币种、汇率与采样时间。缺失值可辨识，覆盖跨日和重复采集 | — |
| QNT-01 · P1 | 已合入 main / Codex [回归](tests/paper-and-regression.test.ts) | V2.2 [滚动回测](src/services/quant/regression.ts) 区分工程测试和真实研究 | [持续评估](src/services/quant/continuous-trainer.ts) 与报告都排除合成数据的研究排名、汇总和跨期比较。全合成时显示无有效样本 | — |
| SIG-01 · P1 | 已合入 main / Codex | V2.2 信号生成时保存来源、模型、提示词版本、方向、置信度、时间和当时可得价格 | 对执行、忽略、过期信号均可追踪。按 15 分钟、1 小时、1/3/5 交易日幂等补算，停牌或缺价标记待补 | — |
| NEWS-01 · P1 | 已合入 main / Codex [回归](tests/news-event.test.ts) | V2.3 多源事件聚合与时间线 | 同一事件保留多个来源和首发时间，重复稿不重复分析，实质更新可再次提醒。用固定样本验证误合并和漏合并 | — |
| UI-01 · P2 | 已合入 main / Codex | V2.3 多券商资产页、净值与基准、持仓归因 | 原币与折算值可核对，能识别陈旧数据和缺失账户，部分券商离线时仍能查看其余账户 | DATA-01 |
| SIG-02 · P2 | 已合入 main / Codex | V2.4 AI 信号成绩单 | 按模型、市场、事件及置信度分组，展示样本数、命中率、基准差、最大有利与不利变动。区分模拟结果与实际成交 | SIG-01 |
| REV-01 · P2 | 已合入 main / Codex | V2.5 交易日志与每日、每周复盘 | 可从一笔成交追溯到资讯、信号、人工决定、执行偏差、费用和退出记录。缺失关联时明确标注 | SIG-01、TRD-04 |
| QNT-02 · P2 | 待领 / — | V2.5 策略版本、组合回测与模拟盘前向验证 | 固定数据与参数可重现，记录费用、滑点、复权和交易日历。研究结果不能直接触发实盘委托 | QNT-01 |

### 工程演进

| ID | 状态 / 负责人 | 任务与验收条件 | 依赖 |
| --- | --- | --- | --- |
| CORE-01 · P2 | 待领 / — | 统一下单状态迁移与对账，保留各入口授权差异。用同一组场景回放 Web、消息和 MCP 路径 | TRD-01 至 TRD-05 |
| UI-02 · P2 | 待领 / — | 按账户、行情、订单和通知拆分 [trade-app.js](public/js/trade-app.js)。维持已有 API 合约，回归 Web 与 Electron | 与 UI-01 错开共享文件 |
| OPS-01 · P2 | 待领 / — | 记录队列积压、行情新鲜度、模型费用、待核对订单。验证数据库就绪后才消费任务，关闭后无遗留 Worker | — |
| QA-01 · P2 | 待领 / — | 分模块清理 474 个基线警告，补充券商返回结构、64 位账户 ID、港股每手数量和授权过期的契约样例 | 与对应模块负责人协调 |

<a id="handoff"></a>
## 多人及多 AI 协作

**图上委托（2026-12-12）**　在交易工作台选「入场」「止损」或「止盈」后点击 K 线图，拖动标签松手调价，也可直接修改表单。先画止损或止盈且已有报价时，会把当时的报价填入入场价。红区表示入场至止损，绿区表示入场至止盈。每侧一个阈值。清除画线只清除草稿中的三个价位，不会撤单或修改持仓保护。

直接委托先请求服务端预览，核对调整后的数量、价格、预估盈亏和风控结果，再点「确认买入」或「确认卖出」。推送调整使用单独的确认提示，按原推送确认会忽略画线。仅长桥非 OAuth 的 A 模式支持成交后按实际成交价同比调整阈值并跟踪提醒，不会自动平仓。只读指数禁用委托画线。验收使用模拟委托与 Chrome 图表测试，56 套件 1752 项通过，未向券商下单。

**行情修复（2026-12-12）**　交易页选择「大盘指数」后可直接输入 DJI、SPX、HSI 等简称。页面和报价、K 线接口统一识别已支持的指数，个股仍需选择对应市场。通过类型检查及 trade-ui、trade-api、market-data-fallback 共 430 项测试，公开行情源实测 DJI 返回报价和 501 根日线。

**主分支进度**　第一批 TRD-01、QNT-01、DATA-01、NEWS-01 与第二批 TRD-02、TRD-03、TRD-04、SIG-01 均已通过本地验收。第三批 TRD-05、SIG-02、UI-01、REV-01 也已通过，累计 12/17。剩余 QNT-02、CORE-01、UI-02、OPS-01、QA-01。涉及多个新表的任务先约定迁移编号，当前最高为 021。

1. **同步并领取**。查看 `git status -sb`、`git log -5 --oneline`、看板及在途 PR。由协调者在共享分支登记任务 ID、负责人、分支及文件范围。不同本地副本的 README 不会自动同步，先核对是否已有认领。
2. **隔离工作区**。每个任务使用独立分支和目录，例如 `codex/trd-01-sell-risk`。共享的模型、迁移、API 和队列字段先约定格式与兼容方案。不同任务不要覆盖彼此的未提交改动。
3. **先验证再实现**。缺陷先补失败用例，功能先明确输入和验收样例。使用测试配置和模拟券商，避免真实下单、撤单、账户变更或外部通知。不要提交密钥、令牌和真实账户数据。
4. **提交验收**。记录改动范围、定向测试、类型检查、完整测试和未验证项。涉及数据库需说明升级、兼容及恢复方式。发现阻塞给出复现步骤与下一步，保留原任务 ID。
5. **合并交接**。各任务在 PR 中提交下方交接记录，由协调者统一更新本页，避免并行改写同一张表。合并并满足验收条件后才标完成，刷新基线与验证日期。

### 给下一位 AI 的任务模板

```text
阅读仓库根目录 README.md 的开发进度、任务看板和协作规则。
本次任务为 <ID>，负责人 <名称>，工作分支 <分支>。
先核对基线、前置任务、在途改动与验收条件，只处理已领取范围。
使用模拟数据和测试适配器，不连接真实账户或发送外部消息。
复现问题，完成实现和回归测试。若依赖未就绪，记录阻塞与最小复现。
交接时输出任务 ID、状态、涉及文件、接口变化、测试结果、风险、
未验证项、提交或 PR、下一步。由协调者统一更新 README 看板。
```

### 验证命令

在已安装依赖的仓库根目录执行。首次安装可用 `npm ci`。Jest 通过 [setup-env.js](tests/setup-env.js) 加载测试默认值，现有环境变量优先，请使用隔离的测试环境。

```bash
# 按任务选择定向测试
npm test -- --runInBand tests/order-queue.test.ts tests/order-execute.test.ts tests/risk.test.ts
npm test -- --runInBand tests/trading-domain.test.ts tests/order-preview-confirmation.test.ts
npm test -- --runInBand tests/paper-and-regression.test.ts tests/continuous-quant-and-pr-workflow.test.ts

# 提交前检查，build 会写入 dist/
npx tsc --noEmit
npm run build
npm run lint
npm test -- --runInBand
git diff --check
```

<a id="start"></a>
## 本地运行

建议采用与 CI 一致的 Node.js 20。服务依赖 PostgreSQL 和 Redis，仓库的 [Compose 文件](docker-compose.yml) 分别使用 PostgreSQL 15 和 Redis 7。仅阅读代码或运行模拟测试无需启动整套服务。

```bash
npm ci
# 仅首次创建，保留已有配置
test -f .env || cp .env.example .env
npm run generate-keys
```

将新环境的密钥填入本地配置，已有加密数据的环境不要随意替换密钥。以 [配置校验](src/config/index.ts) 和 [.env.example](.env.example) 为准。

| 配置 | 说明 |
| --- | --- |
| `DATABASE_URL`、`REDIS_URL` | 指向独立开发实例，数据库名及凭据与 Compose 一致 |
| `DISCORD_BOT_TOKEN`、`DISCORD_CLIENT_ID` | 当前启动校验要求非空，Bot 连接失败时主服务可继续 |
| `ENCRYPTION_KEY`、`ENCRYPTION_IV`、`JWT_SECRET` | 分别为 64 位十六进制、32 位十六进制、至少 32 字符 |
| `ENABLE_AI_SIGNAL`、`AI_PROVIDER`、`AI_API_KEY` | 信号开关默认关闭，新闻队列此时推送原始资讯。启用模型前配置对应提供商及密钥 |
| `PREFERRED_BROKER`、`FUTU_TRD_ENV` | 首选券商为长桥或富途，默认长桥。富途交易环境默认 SIMULATE，该配置仅针对富途 |
| `PORT`、`PUBLIC_BASE_URL`、`MCP_SERVER_PORT` | API 默认 3000，公开地址用于回调和通知链接。主服务按端口配置启动可选 MCP 工具服务 |

### 宏观监控与美债曲线（2026-12-13）

登录后打开 [/dashboard/macro.html](public/macro.html)。默认将美债 10 年和纳斯达克综合指数按首个共同日期折算为 100，可换成比特币等指标。支持单项原值、双线对比、同单位相减和比值。利率相减用百分点，美债专页利差用基点。只配对相同观测日，区间截至最后匹配日期，分母为零时留空。月度观测日可能早于发布日期，不宜用作当时已知值回测。

- 登录接口 `GET /api/market/macro/:id` 仅接受 [16 个指标](src/services/market-data/macro.ts)。美债来自[美国财政部](https://home.treasury.gov/resource-center/data-chart-center/interest-rates/TextView?type=daily_treasury_yield_curve)，资产负债表、TGA、隔夜逆回购、M2、季调 CPI 与 PCE 同比、非农就业月增、失业率来自 [FRED](https://fred.stlouisfed.org/series/WALCL)，其余日线来自 Yahoo Finance。服务端内存缓存一小时。抓取失败可回退旧值，缓存回退或美债缺年时标记并暂停该指标的阈值判断。
- 拖动卡片或点击箭头排序，比较设置、排序和单项原值阈值保存在本浏览器和站点，同浏览器账号共享。打开或刷新时按最新观测值判断，仅在页面提示，无后台通知或交易动作。
- 美债曲线与 CSV 使用 `GET /api/market/treasury`，支持保存视图、期限对比和本地 CSV 导入导出。CSV 首行示例 `Date,2Y,10Y`，数据行示例 `2026-01-02,4.25,4.50`，限 5000 行、1 MB，仅支持美债期限列。
- 验收命令为 `npm test -- --runInBand tests/macro.test.ts tests/treasury.test.ts`。

**可定制宏观看板（2026-12-13）**　登录后从交易页打开「宏观看板」或访问 `/dashboard/insights.html#treasury`。可选 3M、6M、1Y、2Y、3Y、5Y、7Y、10Y、20Y、30Y，默认展示近一年 10Y − 2Y。按同日长期收益率减短期收益率计算基点，负值表示倒挂。点击表格日期查看该日各期限的收益率曲线。原有 10Y − 3M 指标保持不变。

- [数据服务](src/services/market-data/treasury.ts) 通过登录接口 `GET /api/market/treasury` 返回[美国财政部日表](https://home.treasury.gov/resource-center/data-chart-center/interest-rates/TextView?type=daily_treasury_yield_curve)中本年和前五年的数据。服务端按年缓存一小时，获取失败时标识受影响年份并尽量返回旧缓存。缺失期限不补零、不跨日配对。
- [看板](public/js/treasury.js) 支持按名称保存期限、区间和五个模块的显隐。偏好仅在当前浏览器和站点保存，同一浏览器下的不同账号共享。自有 CSV 仅在当前页面内存使用，导入不覆盖官方数据。首行示例 `Date,2Y,10Y`，数据行示例 `2026-01-02,4.25,4.50`，最多 5000 行、1 MB。支持上述期限列，不支持任意宏观字段。导出包含当前区间内同日配对的日期、可用期限及所选利差。
- 验收通过 57 套件 1791 项测试。Chrome 验证了视图切换、导入、倒挂和日期联动。3010 登录实测获取 1486 条日数据，近一年 251 条导出后可重新导入。

**资讯精选（2026-12-12）**　工作台默认「只看重要事件」，取消勾选可看普通资讯，不改变外部通知范围。概览和手动刷新从最近 150 条记录对应的事件中优先保留最多 10 条重要报道，合计最多返回 30 条。每日复盘、原始资讯通知和 AI 纯资讯通知使用[同一套标题规则](public/js/news-quality-filter.js)，重点识别业绩变化、利率和宏观数据、并购融资、监管决定及明确达到 5% 的部分价格异动。规则可能漏掉新措辞，未做语义聚类。列表合并 24 小时内同标题的不同来源并保留原文。Redis 按用户和规范化标题去重 24 小时，保留数字变化；Redis 不可用时仍尝试推送。普通资讯筛选不覆盖交易信号、订单和持仓保护通知。

`NEWS_FILTER_COMMENTARY=false` 可放宽采集层过滤，不会关闭外部通知精选。仓库的 `scripts/mcp-news-server.js` 使用固定演示新闻，请勿接入实际资讯源。当前版本在聚合、采集和队列处理时剔除其 `example.com/news/数字` 记录；历史数据不删除。验收通过 56 套件 1781 项测试，通知渠道使用模拟回执。

**本地登录（2026-12-12）**　默认允许当前 `PORT` 下的 HTTP localhost 和 127.0.0.1，保留原 localhost 3000、3001。配置 `CORS_ORIGINS` 时只接受显式列出的来源，多个地址用逗号分隔。验收改端口时需带浏览器 Origin 测试登录，单独访问健康检查无法覆盖此问题。3010 实测登录、交易概览和行情成功，交易 API 49 项测试通过。

**启动前检查**　主服务会运行迁移、启动队列和定时任务，可能访问外部服务。请先核对开发库、通知目标与券商配置。`COLD_START_MODE` 只影响部分路径，无法隔离全部外部调用。

```bash
docker compose up -d postgres redis
npm run dev
# 另开终端检查服务
curl http://localhost:3000/api/health
```

打开 [交易工作台](http://localhost:3000/trade.html) 或 [仪表盘](http://localhost:3000/dashboard.html)。用 `npm run build` 构建后可运行 `npm start`，主服务会在启动时执行迁移。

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

### 投资复盘

登录交易工作台后，点击顶部 **投资复盘**，或访问 [复盘页](http://localhost:3000/dashboard/insights.html)。升级需执行 020、021 两份增量迁移，回退应用可保留新增列和日志表。普通单测会跳过依赖 MP_TEST_REDIS_SOCKET 的双连接测试，集成验证请使用专用临时实例。

- **信号成绩单** 支持五个观察期。入场单有成交回报时记为已有成交，收益列始终展示信号模拟结果。有效点中方向收益大于零算命中，持平计入样本但不算命中。行情极值受五分钟线和日线的采样范围限制。
- **资产净值** 读取账户汇总及最近 90 天的每日快照。历史曲线需启用 DAILY_EQUITY_CRON 并至少积累两个完整采样日。基准按常规美股交易时长估算可用收盘点，节假日或提前收市时可能滞后。
- **交易日志** 按委托创建时间切换上海自然日和周一至周日。成交偏差以参考价为基准，按单等权，正数为不利。费用由用户按单录入并分币种合计，空值与零区分。笔记保存在本地服务使用的 PostgreSQL 中。点击生成 AI 复盘才会调用已配置的模型并计入用量，仅提交执行汇总，不发送笔记、账户标识或具体标的。

### AI 信号追踪

启用 AI 信号后，新生成的新闻信号记录模型、来源、提示词模板 SHA-256、建议价及可用报价，不回填旧信号。登录后通过 `GET /api/trade/signal-outcomes` 查看当前用户最近 100 条已交付信号。返回的 signedReturnPct 为按方向计算的价格变化百分比，未扣交易成本，不代表账户收益。

[采样任务](src/services/scheduler/signal-tracking.ts) 每 5 分钟检查到期记录，冷启动时停用。基准报价最长允许滞后 15 分钟，缺失时仅用生成前已结束的近期 5 分钟 K 线补齐。15 分钟和 1 小时采用目标时间起 5 分钟内首根 K 线开盘价。日线采用信号日期之后第 1、3、5 个交易日的收盘价，待当地日期结束再计算。美、港、A 股以对应指数行情日期近似交易日，BTC 按 UTC 自然日。barTimestamp 是行情条目的时间戳。缺价时对应周期暂缺，最多补算 30 天。行情供应商的数据缺口或复权可能影响结果。

### 资讯事件时间线

迁移 [015](src/db/migrations/015_news_events.sql) 增加可空的事件键和版本去重表。新入库的报道按 UTC 发布日、市场、标的集合和规范化标题匹配。重复版本保留来源，只让首份进入推送或分析流程。部分金额或百分比变化会生成同一事件的新版本，仍受原有冷却与预算限制。交易工作台可展开来源和最早报道时间。

该规则不做语义推断，不回填旧稿。相同来源和外部 ID 仍沿用原有去重逻辑。入库与队列之间没有事务补偿，入队异常需核对日志。回退程序时可保留新增列和表。

### 每日资产采样

迁移 [014](src/db/migrations/014_daily_equity.sql) 增加 daily_equity 表。按需设置 `DAILY_EQUITY_CRON="0 * * * *"` 启用每小时采集，默认关闭，冷启动模式下不运行。清空该变量并重启即可停止采集，旧版本可保留新增表。仅处理活跃用户的已绑定券商账户，按绑定 ID 汇总，券商内部子账户沿用适配器的合计口径。

按上海自然日保留首个和最新有效样本，期初为首个观测值，不能当作交易所开盘权益。汇率沿用账户汇总的每美元折算单位及其回退值。接口可记录当日累计净资金流，现有适配器未提供时记 null，不能当成零。日亏损优先使用实时券商数据，缺失时仅在期初和当前净资金流均已核实时使用快照计算。

### 定时任务与外部服务

应用内资讯轮询由 `NEWS_POLL_CRON` 控制，默认每分钟。每日复盘与量化评估分别由 `DAILY_REVIEW_CRON`、`QUANT_TRAIN_CRON` 控制。独立的 [Market News 工作流](.github/workflows/market-news.yml) 配置为每天四次，北京时间 02:00、08:00、14:00、22:00，也支持手动触发。工作流所需 Secrets 见文件内的环境映射。启用前核对是否与常驻服务重复推送。

### Skill 服务器（资讯获取层）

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

### MCP 工具服务

独立启动可用 `MCP_SERVER_PORT=3001 npm run mcp`，通过 `GET /tools` 查看实际工具清单。具体实现见 [工具目录](src/mcp/tools/)。其中包含查询、确认、撤单和平仓等操作，开发联调使用模拟依赖，仅在受控环境开放服务。协作开发无需启动 MCP 或连接券商。

<a id="orders"></a>
## 交易边界

- **直接委托**：先调用 `POST /api/trade/orders/preview`。用户核对券商、标的、方向、数量、价格和风控结果后，携原始参数、`previewToken` 和 `confirmed: true` 调用 `POST /api/trade/orders`。当前为限价单，数量按市场和券商规则调整。
- **预览时效**：一次性令牌有效 5 分钟，使用共享 Redis 加密存储，同一环境的进程须共享 ENCRYPTION_KEY，升级前签发的令牌需重新预览。提交时复核账户连接、仓位、日亏损及 10 秒重复委托窗口。已知差异见 TRD-01 至 TRD-05。
- **信号交付**：交付记录可经人工确认后立即执行或入队。队列有重试机制，任务完成或券商受理都不代表已经成交。OAuth MCP 路径另有一次性预览授权要求。
- **止盈止损**：当前长桥非 OAuth 的 A 模式可创建保护跟踪。行情触发阈值时发送通知，手动平仓是单独的交易操作，可能向券商提交退出单。详见 [保护创建条件](src/services/trading/lifecycle.ts) 和 [保护引擎](src/services/sl-tp/engine.ts)。

## 量化回测与自选股策略扫描

滚动回测的 `summary` 只统计 fetched 和 provided 切片，调用方负责核实自带行情来源。查看 `sampleCount` 与 `excludedSynthetic` 了解覆盖范围。若 `hasSamples=false`，收益、回撤等指标为 null，无策略排名或跨期比较。旧记录未标明样本来源时也不参与比较。合成行情明细仍供工程测试使用。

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

账户区域和授权范围会影响可用工具。OAuth MCP 的交易预览与提交逻辑见 [长桥客户端](src/services/longbridge/mcp-client.ts)，SDK 连接与订阅见 [长桥连接](src/services/longbridge/connection.ts)。

<a id="docs"></a>
## 专项文档

以下资料补充具体操作，历史示例中的配置、测试数字和阶段进度可能已过期。实现以当前源码、迁移和测试为准。

- [模块索引](docs/modules.md) · [模拟交易](docs/paper-trading.md) · [PR 审查流程](docs/pr-review-workflow.md)
- [安装指南](INSTALLATION.md) · [数据库](DATABASE_SETUP.md) · [开发指南](DEVELOPMENT.md) · [历史设计索引](dev-docs/00-INDEX.md)
- [AI 提供商](AI_PROVIDER_GUIDE.md) · [资讯适配器](NEWS_ADAPTER_GUIDE.md) · [飞书集成](docs/FEISHU_INTEGRATION.md) · [OpenClaw](OPENCLAW_GUIDE.md)

## 许可与风险提示

[package.json](package.json) 声明 MIT。项目用于技术研究和学习，AI 分析与模拟结果不构成投资建议。历史回测不保证未来表现，真实交易可能造成损失。请妥善保管账户凭据，不要在文档、日志或问题报告中粘贴密钥。
