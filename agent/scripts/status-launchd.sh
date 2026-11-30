#!/usr/bin/env bash
set -euo pipefail

LABEL="${KB_LAUNCHD_LABEL:-com.xknowledge.agent}"
TARGET="${1:-$HOME/programs/x-knowledge}"
PORT="${KB_PORT:-8787}"
UID_VALUE="$(id -u)"

echo "== launchd =="
if launchctl print "gui/$UID_VALUE/$LABEL" >/dev/null 2>&1; then
  launchctl print "gui/$UID_VALUE/$LABEL" | grep -E 'state =|pid =|last exit code|path =' || true
else
  echo "未加载（$LABEL）"
fi

echo
echo "== health =="
if ! curl -fsS --max-time 5 "http://127.0.0.1:$PORT/health"; then
  echo "健康检查失败：http://127.0.0.1:$PORT/health" >&2
  echo "查看日志：tail -n 100 \"$TARGET/logs/launchd.err.log\"" >&2
  exit 1
fi
echo
