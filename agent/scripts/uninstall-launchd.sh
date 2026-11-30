#!/usr/bin/env bash
set -euo pipefail

LABEL="${KB_LAUNCHD_LABEL:-com.xknowledge.agent}"
TARGET="${1:-$HOME/programs/x-knowledge}"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
UID_VALUE="$(id -u)"

launchctl bootout "gui/$UID_VALUE" "$PLIST" 2>/dev/null || true
rm -f "$PLIST"
pkill -f "$TARGET/app/server.js" 2>/dev/null || true

echo "已卸载开机自启：$LABEL"
echo "已删除：$PLIST"
echo "数据仍保留在：$TARGET/data"
