#!/usr/bin/env bash
# 真唱 8 声库逐个复验：走 sing_engine.py（与 Node 侧同一入口）
cd /d/QQagent || exit 1
PY=rvc/py310/python.exe
ENG=diffsinger-hutao/sing_engine.py
mkdir -p cache/dsv2
for k in hutao ayaka nahida march7 liuying sparkle robin xiadie; do
  t0=$(date +%s)
  "$PY" "$ENG" --lyrics "夜色渐深星星落在你眼里" --voice "$k" \
    --out "cache/dsv2/$k.wav" --bpm 92 --key B3 --device cpu \
    --acoustic-steps 20 --pitch-steps 8 --variance-steps 8 \
    > "cache/dsv2/$k.log" 2>&1
  rc=$?
  t1=$(date +%s)
  if [ -f "cache/dsv2/$k.wav" ]; then
    sz=$(stat -c %s "cache/dsv2/$k.wav")
    echo "[ok]   $k ${sz}B $((t1-t0))s"
  else
    echo "[FAIL] $k rc=$rc $((t1-t0))s"
    tail -3 "cache/dsv2/$k.log"
  fi
done
echo "DSV2 DONE"
