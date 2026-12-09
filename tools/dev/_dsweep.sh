#!/usr/bin/env bash
# 8 个 DiffSinger 声库逐个冒烟：短句 + 算法旋律，确认都能出声
cd /d/QQagent || exit 1
PY=rvc/py310/python.exe
for v in hutao ayaka nahida march7 liuying sparkle robin xiadie; do
  t0=$(date +%s)
  out="cache/dsv-$v.wav"
  rm -f "$out"
  if $PY diffsinger-hutao/sing_engine.py --lyrics "夜色渐深星星落在你眼里" \
      --voice "$v" --out "$out" --bpm 92 --key B3 --device cpu \
      --acoustic-steps 10 --pitch-steps 5 --variance-steps 5 >"cache/dsv-$v.log" 2>&1; then
    sz=$(stat -c %s "$out" 2>/dev/null || echo 0)
    dur=$(grep -oE "音频长度: [0-9.]+" "cache/dsv-$v.log" | tail -1)
    echo "[ok] $v ${sz}B $dur $(( $(date +%s) - t0 ))s"
  else
    echo "[FAIL] $v $(( $(date +%s) - t0 ))s :: $(tail -3 "cache/dsv-$v.log" | tr '\n' ' ')"
  fi
done
echo "VOICE SWEEP DONE"
