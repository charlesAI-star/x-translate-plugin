#!/usr/bin/env bash
set -euo pipefail

LABEL="${KB_TUNNEL_LABEL:-com.xknowledge.tunnel}"
TARGET="${KB_TARGET:-$HOME/programs/x-knowledge}"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
UID_VALUE="$(id -u)"
SSH_BIN="${KB_SSH_BIN:-/usr/bin/ssh}"

usage() {
  cat <<'EOF'
用法：
  install-tunnel-launchd.sh <user@host> [选项]

选项：
  --port <n>          SSH 端口，默认 1024
  --remote-port <n>   VPS 回环地址上的隧道端口，默认 8788
  --local-port <n>    本机 agent 端口，默认 8787
  --identity <path>   SSH 私钥，默认使用 ssh 配置
  --uninstall         卸载隧道 LaunchAgent
  -h, --help          显示帮助

示例：
  agent/scripts/install-tunnel-launchd.sh root@65.49.209.151 --port 1024
EOF
}

if [[ "${1:-}" == "--uninstall" ]]; then
  launchctl bootout "gui/$UID_VALUE" "$PLIST" 2>/dev/null || true
  rm -f "$PLIST"
  echo "已卸载 SSH 反向隧道：$LABEL"
  exit 0
fi

SSH_TARGET="${1:-}"
if [[ -z "$SSH_TARGET" || "$SSH_TARGET" == "-h" || "$SSH_TARGET" == "--help" ]]; then
  usage
  exit 1
fi
shift

SSH_PORT=1024
REMOTE_PORT=8788
LOCAL_PORT=8787
IDENTITY=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port) SSH_PORT="$2"; shift 2 ;;
    --remote-port) REMOTE_PORT="$2"; shift 2 ;;
    --local-port) LOCAL_PORT="$2"; shift 2 ;;
    --identity) IDENTITY="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数：$1" >&2; usage; exit 1 ;;
  esac
done

mkdir -p "$TARGET/logs" "$HOME/Library/LaunchAgents"

SSH_OPTIONS=(
  -p "$SSH_PORT"
  -o BatchMode=yes
  -o ConnectTimeout=8
  -o StrictHostKeyChecking=accept-new
  -o ServerAliveInterval=30
  -o ServerAliveCountMax=3
  -o TCPKeepAlive=yes
  -o ExitOnForwardFailure=yes
)
if [[ -n "$IDENTITY" ]]; then
  SSH_OPTIONS+=(-i "$IDENTITY")
fi

if ! "$SSH_BIN" "${SSH_OPTIONS[@]}" "$SSH_TARGET" true; then
  echo "SSH 连接失败。请先在终端配置免密登录：" >&2
  echo "  ssh -p $SSH_PORT $SSH_TARGET" >&2
  echo "或使用 --identity 指定私钥。" >&2
  exit 1
fi

ARGS_XML=""
for arg in "$SSH_BIN" "${SSH_OPTIONS[@]}" "-N" "-R" "127.0.0.1:$REMOTE_PORT:127.0.0.1:$LOCAL_PORT" "$SSH_TARGET"; do
  escaped="${arg//&/&amp;}"
  escaped="${escaped//</&lt;}"
  escaped="${escaped//>/&gt;}"
  ARGS_XML+="    <string>$escaped</string>"$'\n'
done

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
$ARGS_XML  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>15</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>$TARGET/logs/tunnel.out.log</string>
  <key>StandardErrorPath</key>
  <string>$TARGET/logs/tunnel.err.log</string>
</dict>
</plist>
EOF

launchctl bootout "gui/$UID_VALUE" "$PLIST" 2>/dev/null || true
launchctl bootstrap "gui/$UID_VALUE" "$PLIST"
launchctl kickstart -k "gui/$UID_VALUE/$LABEL"

echo "已安装 SSH 反向隧道：$SSH_TARGET:$REMOTE_PORT -> 127.0.0.1:$LOCAL_PORT"
echo "Caddy 应反代到 127.0.0.1:$REMOTE_PORT"
echo "查看状态：launchctl print gui/$UID_VALUE/$LABEL"
