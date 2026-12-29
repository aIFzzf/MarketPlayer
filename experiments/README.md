# Experiments Sandbox (`experiments/`)

本目录用于存放**探索性研究脚本、一次性回测诊断、因子验证与原型代码**（Tier 0 沙盒），与生产代码目录 `src/` 物理隔离（遵循 [PRINCIPLES.md](../PRINCIPLES.md) **P3**）。

## 使用规则

1. **探索只写这里**：AI 或人类做策略探索、数据核验、参数扫描时，新脚本放 `experiments/<topic>/`，原始结果数据放 `reports/<topic>/`，**严禁在 `src/` 或 `scripts/` 留下未跟踪的临时实验文件**。
2. **晋升机制（Promote → `src/`）**：
   - 当实验验证有效并准备进入生产系统时，必须满足：
     1. 产出 `docs/research/YYYY-MM-DD-<topic>.md`（附 Before→After 指标与护栏）；
     2. 走 **Tier 2** 人工拍板批准；
     3. 整理为干净、带完整单测的模块迁入 `src/`，并附 `Change Card`。
3. **周度归档**：每周架构保洁日，不再继续的探索脚本移入 `experiments/archive/` 或删除，保持仓库轻量可读。
