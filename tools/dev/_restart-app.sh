#!/bin/bash
# 重启安装版：走真正的启动器 launcher.mjs（它会设好 QQ_AGENT_* 环境变量，
# 包括 QQ_AGENT_SNOWLUMA_DIR —— 直接起 app.js 会丢这些变量，OneBot 就永远连不上）。
set -u
INST="C:/Users/<user>/AppData/Local/Programs/QQAgent"
cd "$INST" || exit 1

PID=$(netstat -ano | grep ':3210 ' | grep LISTENING | awk '{print $5}' | head -1)
if [ -n "$PID" ]; then
  echo "killing app pid $PID"
  taskkill //F //PID "$PID" >/dev/null 2>&1
  sleep 2
fi

# 用 VBS 启动器：wscript 隐藏窗口，内部 exec launcher.mjs
powershell -NoProfile -Command "Start-Process -FilePath 'wscript.exe' -ArgumentList '\"$INST\\launcher\\QQAgent.vbs\"' -WorkingDirectory '$INST'" >/dev/null 2>&1

echo "waiting for 3210..."
for i in $(seq 1 60); do
  sleep 1
  if curl -s -m 2 http://127.0.0.1:3210/api/status >/dev/null 2>&1; then
    echo "api ready after ${i}s"
    break
  fi
done

# 再等 OneBot（NapCat/SnowLuma 起得要久一点）
for i in $(seq 1 60); do
  sleep 2
  if curl -s -m 3 http://127.0.0.1:3210/api/status 2>/dev/null | grep -q '"connected":true'; then
    echo "onebot connected after $((i*2))s"
    break
  fi
done
curl -s -m 8 http://127.0.0.1:3210/api/status | head -c 420
echo
