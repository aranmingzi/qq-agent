#!/bin/bash
# 把工作区改动同步到安装版 1.2.7，先备份原文件
set -e
cd /d/QQagent || exit 1
INST="C:/Users/<user>/AppData/Local/Programs/QQAgent/versions/1.2.7/app/src"
STAMP=$(date +%H%M%S)
BK="/d/QQagent/_backup/install-sync-$STAMP"
mkdir -p "$BK"
cp -r "$INST/." "$BK/" 2>/dev/null || true
echo "backup -> $BK"
for f in server.js gpt-sovits.js sing-song.js song-jobs.js tools.js asset-vault.js; do
  cp "src/$f" "$INST/$f"
  node --check "$INST/$f" && echo "  ok $f"
done
echo "--- sync done"
