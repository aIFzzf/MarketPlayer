#!/usr/bin/env bash
# MarketPlayer 统一控制面单常驻守护进程安装脚本（macOS LaunchAgent + caffeinate 防休眠）
# 用法：
#   ./scripts/install-control-plane-daemon.sh            # 仅预览生成的 plist（默认 dry-run）
#   ./scripts/install-control-plane-daemon.sh --install  # 写入 ~/Library/LaunchAgents 并加载启动
#   ./scripts/install-control-plane-daemon.sh --uninstall # 卸载并停止常驻服务

set -euo pipefail

REPO_DIR="${MARKETPLAYER_REPO_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"
NODE_BIN="${NODE_BIN:-$(command -v node)}"
LABEL="com.marketplayer.control-plane"
PLIST_PATH="$HOME/Library/LaunchAgents/${LABEL}.plist"
LOG_DIR="$REPO_DIR/logs"

mkdir -p "$LOG_DIR"

PLIST_CONTENT="$(cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/caffeinate</string>
    <string>-i</string>
    <string>-m</string>
    <string>-s</string>
    <string>${NODE_BIN}</string>
    <string>${REPO_DIR}/dist/index.js</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${REPO_DIR}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>NODE_ENV</key>
    <string>production</string>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>15</integer>
  <key>StandardOutPath</key>
  <string>${LOG_DIR}/control-plane.stdout.log</string>
  <key>StandardErrorPath</key>
  <string>${LOG_DIR}/control-plane.stderr.log</string>
</dict>
</plist>
EOF
)"

case "${1:-}" in
  --install)
    if [ ! -f "$REPO_DIR/dist/index.js" ]; then
      echo "❌ 未找到 ${REPO_DIR}/dist/index.js，请先在仓库目录运行 npm run build" >&2
      exit 1
    fi
    mkdir -p "$HOME/Library/LaunchAgents"
    if [ -d "$REPO_DIR/.githooks" ]; then
      git -C "$REPO_DIR" config core.hooksPath .githooks || true
    fi
    launchctl bootout "gui/$(id -u)/${LABEL}" 2>/dev/null || true
    printf '%s\n' "$PLIST_CONTENT" > "$PLIST_PATH"
    chmod 600 "$PLIST_PATH"
    launchctl bootstrap "gui/$(id -u)" "$PLIST_PATH"
    echo "✅ 已安装并启动唯一常驻控制面守护进程：${LABEL}"
    echo "   验证：curl -s http://127.0.0.1:3000/api/health"
    echo "   Electron 桌面端请以纯客户端连接（MARKETPLAYER_EXTERNAL_BACKEND=1），关闭窗口不会杀后端。"
    ;;
  --uninstall)
    launchctl bootout "gui/$(id -u)/${LABEL}" 2>/dev/null || true
    rm -f "$PLIST_PATH"
    echo "✅ 已停止并卸载 ${LABEL}"
    ;;
  *)
    echo "=== Dry-run preview for ${PLIST_PATH} ==="
    printf '%s\n' "$PLIST_CONTENT"
    echo ""
    echo "执行安装：./scripts/install-control-plane-daemon.sh --install"
    echo "卸载回滚：./scripts/install-control-plane-daemon.sh --uninstall"
    ;;
esac
