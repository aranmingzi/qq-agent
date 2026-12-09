#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""按音域分档统计各集合的覆盖度，找出「中低音缺多少」。

## 为什么要按档看

只看中位数会骗人：`all_picked` 中位 634Hz、`clean` 中位 356Hz，
但「缺不缺中低音」要看**每个音域档里各有多少段**。
如果某一档在训练集里占比过低，模型在该档的 `emb_pitch` 行就得不到足够梯度，
表现就是「那个音域唱得虚/不像本人」。

## 分档依据

按女声演唱的实际音域分，边界对齐到常用音名：

| 档 | Hz 范围 | 音名 |
|---|---|---|
| L 低沉 | 130–260 | C3–C4 |
| M1 中低 | 260–350 | C4–F4 |
| M2 中 | 350–466 | F4–A#4 ← 老模型上限在这 |
| H1 中高 | 466–620 | A#4–D#5 |
| H2 高 | 620–830 | D#5–G#5 |
| H3 极高 | 830–1700 | G#5 以上 |

用法：
  python tools/pitch_bands.py                # 统计四套集合
  python tools/pitch_bands.py --set clean mixed
"""
from __future__ import annotations

import argparse
import glob
import json
import sys
from pathlib import Path

import numpy as np
import soundfile as sf

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(r"C:\QQAgent")
DS = ROOT / "_rvc_train" / "dataset" / "hutao"

BANDS = [
    ("L  低沉", 130, 260),
    ("M1 中低", 260, 350),
    ("M2 中", 350, 466),      # 老模型上限
    ("H1 中高", 466, 620),
    ("H2 高", 620, 830),
    ("H3 极高", 830, 1700),
]
OLD_LIMIT = 466.0


def pitch_median(p: Path, fmin=80, fmax=1700) -> float:
    """用 pyin 的**中位数**（不用 yin，也不用 p90 —— 理由见混音文档的统计陷阱）。"""
    import librosa
    try:
        y, sr = sf.read(str(p), dtype="float32", always_2d=True)
        if y.ndim > 1:
            y = y.mean(1)
        if len(y) < sr * 0.4:
            return 0.0
        y = y / (np.abs(y).max() + 1e-9)
        f, _, _ = librosa.pyin(y, fmin=fmin, fmax=fmax, sr=sr,
                               frame_length=2048, hop_length=512)
        v = f[np.isfinite(f)]
        return float(np.median(v)) if v.size > 10 else 0.0
    except Exception:
        return 0.0


def band_of(hz: float) -> str:
    if hz <= 0:
        return "?"
    for name, lo, hi in BANDS:
        if lo <= hz < hi:
            return name.split()[0]
    return "H3" if hz >= BANDS[-1][2] else "L"


def scan(d: Path, label: str, cache: Path, limit: int = 0):
    """扫目录里所有 wav 的音高中位数，结果缓存到 json（重跑不用再算）。"""
    fs = sorted(d.glob("*.wav"))
    if not fs:
        return None
    if limit:
        fs = fs[:limit]
    key = f"{label}|{d}|{len(fs)}"
    db = {}
    if cache.is_file():
        try:
            db = json.loads(cache.read_text(encoding="utf-8"))
        except Exception:
            db = {}
    todo = [f for f in fs if f.name not in db]
    if todo:
        print(f"  量 {label}：{len(todo)} 段待测（已有 {len(db)} 段缓存）…")
        for i, f in enumerate(todo, 1):
            db[f.name] = pitch_median(f)
            if i % 100 == 0:
                print(f"    {i}/{len(todo)}")
        cache.parent.mkdir(parents=True, exist_ok=True)
        cache.write_text(json.dumps(db, ensure_ascii=False), encoding="utf-8")
    vals = np.array([db.get(f.name, 0.0) for f in fs])
    vals = vals[vals > 0]
    return vals


def report(sets, cache_dir: Path):
    print("=" * 84)
    print("按音域分档覆盖率")
    print("=" * 84)
    rows = []
    for label, name in sets:
        d = DS / name
        if not d.is_dir():
            continue
        vals = scan(d, label, cache_dir / f"{name}.json")
        if vals is None or vals.size == 0:
            continue
        counts = {b[0].split()[0]: 0 for b in BANDS}
        for v in vals:
            counts[band_of(v)] += 1
        n = len(vals)
        rows.append((label, n, counts, float(np.median(vals))))

    hdr = f"{'集合':<12}{'段数':>5}" + "".join(f"{b[0].split()[0]:>8}" for b in BANDS) + f"{'中位':>8}"
    print(hdr)
    print("-" * 84)
    for label, n, counts, med in rows:
        line = f"{label:<12}{n:>5}" + "".join(f"{counts[b[0].split()[0]]:>8}" for b in BANDS)
        print(line + f"{med:>7.0f}Hz")
    print("-" * 84)
    print("档位占比（%）：")
    print(f"{'集合':<12}{'段数':>5}" + "".join(f"{b[0].split()[0]:>8}" for b in BANDS))
    print("-" * 84)
    for label, n, counts, med in rows:
        pct = [counts[b[0].split()[0]] / n * 100 for b in BANDS]
        print(f"{label:<12}{n:>5}" + "".join(f"{p:>7.1f}%" for p in pct))
    print()
    print("档位说明：" + "  ".join(f"{b[0]}={b[1]}-{b[2]}Hz" for b in BANDS))
    print(f"老模型稳定上限 {OLD_LIMIT:.0f}Hz 落在 M2 与 H1 之间")
    return rows


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--set", nargs="*", default=None)
    a = ap.parse_args()
    all_sets = [("说话-原始", "clean"), ("说话-精选", "all_picked"),
                ("唱歌", "sing"), ("1:1混合", "mixed")]
    if a.set:
        all_sets = [s for s in all_sets if s[1] in a.set]
    report(all_sets, ROOT / "_probe" / "pitch_cache")
    return 0


if __name__ == "__main__":
    sys.exit(main())
