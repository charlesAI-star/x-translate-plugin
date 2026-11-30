#!/usr/bin/env bash
set -euo pipefail

LABEL="${KB_LAUNCHD_LABEL:-com.xknowledge.agent}"
TARGET="${1:-$HOME/programs/x-knowledge}"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
UID_VALUE="$(id -u)"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ ! -f "$TARGET/app/server.js" ]]; then
  echo "未找到 $TARGET/app/server.js，请先运行 agent/scripts/deploy.sh 部署。" >&2
  exit 1
fi

NODE_BIN="${KB_NODE_BIN:-$(command -v node || true)}"
CLAUDE_BIN="${KB_CLAUDE_BIN:-$(command -v claude || true)}"
if [[ -z "$NODE_BIN" ]]; then
  echo "未找到 node，请通过 KB_NODE_BIN 指定。" >&2
  exit 1
fi

mkdir -p "$TARGET/logs" "$TARGET/data" "$HOME/Library/LaunchAgents"

cat > "$TARGET/run.sh" <<EOF
#!/bin/bash
set -e
export PATH="$(dirname "$NODE_BIN"):$(dirname "${CLAUDE_BIN:-/usr/bin/false}"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export KB_CONFIG="$TARGET/config.json"
export KB_DATA_DIR="$TARGET/data"
cd "$TARGET"
exec "$NODE_BIN" "$TARGET/app/server.js"
EOF
chmod 700 "$TARGET/run.sh"

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$TARGET/run.sh</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$TARGET</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>$TARGET/logs/launchd.out.log</string>
  <key>StandardErrorPath</key>
  <string>$TARGET/logs/launchd.err.log</string>
</dict>
</plist>
EOF

launchctl bootout "gui/$UID_VALUE" "$PLIST" 2>/dev/null || true
pkill -f "$TARGET/app/server.js" 2>/dev/null || true
pkill -f "node app/server.js" 2>/dev/null || true
PORT_VALUE="${KB_PORT:-}"
if [[ -z "$PORT_VALUE" && -f "$TARGET/config.json" ]]; then
  PORT_VALUE="$("$NODE_BIN" -e "try{const c=require('$TARGET/config.json');process.stdout.write(String(c.port||8787))}catch{process.stdout.write('8787')}" 2>/dev/null || true)"
fi
PORT_VALUE="${PORT_VALUE:-8787}"
OLD_PIDS="$(lsof -ti "tcp:$PORT_VALUE" -sTCP:LISTEN 2>/dev/null || true)"
if [[ -n "$OLD_PIDS" ]]; then
  # 只结束仍占用配置端口的旧 agent；launchd 随后会启动新进程。
  kill $OLD_PIDS 2>/dev/null || true
fi
sleep 1
launchctl bootstrap "gui/$UID_VALUE" "$PLIST"
launchctl kickstart -k "gui/$UID_VALUE/$LABEL"

echo "已安装开机自启：$PLIST"
echo "服务目录：$TARGET"
echo "查看状态：$SCRIPT_DIR/status-launchd.sh \"$TARGET\""
