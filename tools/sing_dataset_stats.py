#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""统计唱歌训练集：段数、时长、来源分布、音域。

为什么要单独一个统计脚本：`song_to_dataset.py` 每处理一首歌都会覆盖
`dataset_report.json`，多首跑下来只看得到最后一首。这里直接扫 clips/ 目录，
把全部已入集的片段重新量一遍，并和「说话素材」基线对比。
"""
from __future__ import annotations

import sys
from collections import Counter
from pathlib import Path

import numpy as np
import soundfile as sf

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(r"C:\QQAgent")
CLIPS = ROOT / "_probe" / "hutao_sing_dataset" / "clips"
# 对比基线（第三轮实测）
SPEECH_MEDIAN_HZ = 359.0
OLD_LIMIT_HZ = 466.0


def f0_median(p):
    import librosa
    y, sr = sf.read(str(p), dtype="float32", always_2d=True)
    if y.ndim > 1:
        y = y.mean(1)
    if len(y) < sr * 0.5:
        return 0.0, 0.0
    y = y / (np.abs(y).max() + 1e-9)
    f, _, _ = librosa.pyin(y, fmin=80, fmax=1600, sr=sr,
                           frame_length=2048, hop_length=512)
    v = f[np.isfinite(f)]
    if v.size < 10:
        return 0.0, 0.0
    return float(np.median(v)), float(np.percentile(v, 90))


def main():
    fs = sorted(CLIPS.glob("*.wav"))
    if not fs:
        print(f"❌ {CLIPS} 里没有片段")
        return 1
    tot = 0.0
    src = Counter()
    meds, p90s = [], []
    print(f"{'文件':<30}{'时长':>7}{'中位音高':>10}{'p90':>8}")
    print("-" * 60)
    for f in fs:
        d = sf.info(str(f)).duration
        tot += d
        song = f.stem.rsplit("_", 1)[0]
        src[song] += 1
        m, p9 = f0_median(f)
        if m > 0:
            meds.append(m)
            p90s.append(p9)
        if len(meds) <= 12:
            print(f"{f.name:<30}{d:>6.1f}s{m:>9.0f}Hz{p9:>7.0f}Hz")
    if len(fs) > 12:
        print(f"... 另有 {len(fs)-12} 段")

    print("-" * 60)
    print(f"合计     {len(fs)} 段  {tot/60:.2f} 分钟")
    print(f"来源分布 {dict(src)}")
    if meds:
        a = np.array(meds)
        print()
        print("音域对比（这是关键）：")
        print(f"  唱歌素材 中位音高 p50={np.median(a):.0f}Hz  "
              f"p90={np.percentile(a,90):.0f}Hz  max={a.max():.0f}Hz")
        print(f"  说话素材 中位音高 {SPEECH_MEDIAN_HZ:.0f}Hz（第三轮实测）")
        print(f"  老模型上限 {OLD_LIMIT_HZ:.0f}Hz（A#4）")
        p90all = np.array(p90s)
        above = int((p90all > OLD_LIMIT_HZ).sum())
        print(f"  段级 p90 超过老模型上限的: {above}/{len(p90all)} 段 "
              f"({above/max(1,len(p90all))*100:.0f}%)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
