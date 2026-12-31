#!/bin/bash
# [RETIRED] 2026-12-31 — 旧版 OpenClaw crontab 脚本已退役（曾含硬编码数据库口令与旧 ~/.openclaw 路径）。
# 所有调度任务现统一纳管于 AUTOMATION_REGISTRY.json 与 MarketPlayer 统一控制面 LaunchAgent。
echo "This legacy script has been retired. Use AUTOMATION_REGISTRY.json and scripts/install-control-plane-daemon.sh instead." >&2
exit 1
