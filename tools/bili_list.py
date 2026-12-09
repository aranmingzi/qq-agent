#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""列出 B 站客户端缓存目录里的视频，并解析标题（避免 GBK 乱码）。

Windows 控制台默认 GBK，标题里有 emoji/繁体时会 UnicodeEncodeError —— 所以
强制 stdout 为 UTF-8，并且只打印安全字段。
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

BILI = Path(r"C:\Users\<user>\Videos\bilibili")


def dig(obj, keys, out):
    if isinstance(obj, dict):
        for k, v in obj.items():
            if k in keys and isinstance(v, (str, int, float)):
                out.setdefault(k, v)
            dig(v, keys, out)
    elif isinstance(obj, list):
        for x in obj:
            dig(x, keys, out)
    return out


def info(d: Path):
    vi = d / "videoInfo.json"
    if not vi.is_file():
        return {}
    try:
        j = json.loads(vi.read_text(encoding="utf-8", errors="replace"))
    except Exception:
        return {}
    r = dig(j, {"title", "bvid", "aid", "duration", "cid", "page", "part"}, {})
    return r


def main():
    rows = []
    for d in sorted(BILI.iterdir()):
        if not d.is_dir():
            continue
        m4s = list(d.glob("*.m4s"))
        if not m4s:
            continue
        # 音频轨：30280=192k / 30232=132k / 30216=64k / 100050=杜比
        audio = [p for p in m4s if any(t in p.name for t in ("30280", "30232", "30216", "100050"))]
        video = [p for p in m4s if any(t in p.name for t in ("30080", "30077", "30066", "100026"))]
        abytes = sum(p.stat().st_size for p in audio)
        i = info(d)
        rows.append(dict(
            id=d.name,
            title=str(i.get("title", "?"))[:60],
            bvid=i.get("bvid", ""),
            dur=i.get("duration", 0),
            audio_mb=round(abytes / 1e6, 1),
            n_audio=len(audio),
            has_video=bool(video),
            mtime=d.stat().st_mtime,
        ))
    rows.sort(key=lambda r: -r["mtime"])
    print(f"{'缓存ID':<14}{'时长':>7}{'音频MB':>8}  {'BV号':<14}{'标题'}")
    print("-" * 100)
    for r in rows[:20]:
        dur = r["dur"]
        ds = f"{int(dur)//60}m{int(dur)%60:02d}s" if dur else "-"
        print(f"{r['id']:<14}{ds:>7}{r['audio_mb']:>8}  {r['bvid']:<14}{r['title']}")
    print()
    print(f"共 {len(rows)} 个缓存目录，有音频轨的 {sum(1 for r in rows if r['n_audio'])} 个")


if __name__ == "__main__":
    main()
