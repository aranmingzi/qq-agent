#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""对比「唱歌集 / 说话集 / 1:1 混合集」的音域与规模，确认混合没有把高音稀释掉。

为什么要查这个：说话素材是「分层抽样」来的（优先保 p90 高的段），
但抽样逻辑一旦写错，很容易把混合集的音域拉回说话素材的水平 ——
那样混合就白做了。这里直接把三份的分布摆出来对比。
"""
from __future__ import annotations

import glob
import sys
from pathlib import Path

import numpy as np
import soundfile as sf

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(r"C:\QQAgent")
DS = ROOT / "_rvc_train" / "dataset" / "hutao"
OLD_LIMIT = 466.0


def p90(p, fmin=80, fmax=1700):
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
        return float(np.percentile(v, 90)) if v.size > 10 else 0.0
    except Exception:
        return 0.0


def stat(d: Path, label: str, sample: int = 0, prefix: str = ""):
    """统计一个目录的音域。

    ★ 必须支持分层抽样：mixed/ 目录里前半是 sing_*、后半是 speech_*，
      直接取 sorted() 前 N 个会**全部落在 sing_ 上**，统计结果与纯唱歌完全一样
      （实测踩过：mixed 前 30 个全是 sing_，median 383Hz 看着像「混合没生效」）。
      传 prefix 时只量该前缀的文件，且随机抽样而不是取前 N。
    """
    fs = sorted(d.glob(f"{prefix}*.wav")) if prefix else sorted(d.glob("*.wav"))
    if not fs:
        return None
    durs = [sf.info(str(f)).duration for f in fs]
    if sample and len(fs) > sample:
        import random
        random.seed(0)
        fs = random.sample(fs, sample)
    print(f"  量 {label} {len(fs)} 段的音高…")
    vals = []
    for i, f in enumerate(fs, 1):
        v = p90(f)
        if v > 0:
            vals.append(v)
        if i % 150 == 0:
            print(f"    {i}/{len(fs)}")
    a = np.array(vals) if vals else np.array([0.0])
    return dict(
        label=label, n=len(fs), minutes=round(sum(durs) / 60, 1),
        p50=round(float(np.median(a)), 0),
        p90=round(float(np.percentile(a, 90)), 0),
        mx=round(float(a.max()), 0),
        over=int((a > OLD_LIMIT).sum()),
        over_pct=round(float((a > OLD_LIMIT).mean() * 100), 0),
    )


def main():
    print("=" * 78)
    print("音域对比：唱歌 / 说话 / 1:1 混合")
    print(f"基线：老模型稳定发声上限 {OLD_LIMIT:.0f}Hz（A#4）")
    print("=" * 78)
    rows = []
    for name, label in (("sing", "唱歌"), ("all_picked", "说话"), ("mixed", "1:1混合")):
        r = stat(DS / name, label, sample=40)
        if r:
            rows.append(r)
    # 混合集分开量两个来源，避免被排序偏差误导
    print()
    print("混合集内部构成（分开量，避免 sorted 偏差）：")
    for pre, lab in (("sing_", "  唱歌部分"), ("speech_", "  说话部分")):
        r = stat(DS / "mixed", lab, sample=25, prefix=pre)
        if r:
            rows.append(r)
    print()
    print(f"{'集合':<14}{'段数':>6}{'分钟':>8}{'中位':>8}{'p90':>8}{'max':>8}"
          f"{'超466段':>9}{'占比':>7}")
    print("-" * 78)
    for r in rows:
        print(f"{r['label']:<14}{r['n']:>6}{r['minutes']:>8.1f}{r['p50']:>7.0f}Hz"
              f"{r['p90']:>7.0f}Hz{r['mx']:>7.0f}Hz{r['over']:>9}{r['over_pct']:>6.0f}%")
    print("-" * 78)
    return 0


if __name__ == "__main__":
    sys.exit(main())
