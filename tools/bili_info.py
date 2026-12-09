#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""读 B 站缓存 videoInfo.json，打印标题/简介/UP 主。

为什么要看 desc：**B 站上的「胡桃翻唱」大部分是 AI 调音作品**，
即原唱是别人（常见男声或低音女声），只是把音色换成了胡桃。
这类素材的音高上限取决于原唱，不是胡桃本人 —— 直接拿来当「高音素材」
会发现音域比角色语音还窄。必须先看清素材来源再决定怎么用。
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

BASE = Path(r"C:\Users\<user>\Videos\bilibili")


def walk(o, found):
    if isinstance(o, dict):
        for k, v in o.items():
            if k in ("desc", "title", "name") and isinstance(v, str) and k not in found:
                found[k] = v
            walk(v, found)
    elif isinstance(o, list):
        for x in o:
            walk(x, found)
    return found


def main(ids):
    for vid in ids:
        p = BASE / vid / "videoInfo.json"
        print("=" * 70)
        print(vid)
        if not p.is_file():
            print("  (无 videoInfo.json)")
            continue
        try:
            d = json.loads(p.read_text(encoding="utf-8", errors="replace"))
        except Exception as e:
            print("  ERR", e)
            continue
        f = walk(d, {})
        print("  标题:", (f.get("title") or "")[:80])
        print("  UP主:", (f.get("name") or "")[:40])
        desc = (f.get("desc") or "").replace("\n", " ")
        print("  简介:", desc[:400] if desc else "(空)")


if __name__ == "__main__":
    args = sys.argv[1:] or ["1633604239", "1650285491", "37254794159"]
    main(args)
