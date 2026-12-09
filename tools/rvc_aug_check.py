#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""校验扩音域增强：变调是否严格落在 +2/+4 半音，以及总体音域是否真的被推高。

为什么必须校验：`asetrate`+`atempo` 这条 ffmpeg 链路依赖两个互为倒数的倍率表，
只要表里一个数字写错，音高就会偏几个半音 —— 而偏掉的训练数据比没有更糟
（模型学到的是错的音高映射）。第一轮的 47.1 分钟素材里，说话语料 p90 只有
300~400Hz，扩音域是唯一能把上限推上去的手段，所以这一步必须可信。
"""
from __future__ import annotations

import glob
import os
import sys
from pathlib import Path

import numpy as np
import soundfile as sf

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(r"C:\QQAgent")
CLEAN = ROOT / "_rvc_train" / "dataset" / "hutao" / "clean"
AUG = ROOT / "_rvc_train" / "dataset" / "hutao" / "aug"


def p90(path, fmin=80, fmax=1600):
    """用 pyin 的 **中位数**（不是 p90）取代表音高。

    ★ 两个坑，都是实测踩出来的：
      1) 不能用 yin：frame_length=1024 / fmin=65 时「一帧装不下两个周期」，
         会把二次谐波当基频。同一个文件 yin 报 p90=2080Hz、pyin 报 1005Hz。
      2) 不能用 p90：真人说话里偶发一个上扬的尾音就把 p90 拉高一个八度
         （实测 hutao_0002 的 p90=1295Hz，而中位数只有 372Hz —— 那 1295 是谐波漏检）。
         变调整体平移，用中位数最稳。
    """
    import librosa
    y, sr = sf.read(str(path), dtype="float32", always_2d=True)
    if y.ndim > 1:
        y = y.mean(1)
    if len(y) < sr * 0.3:
        return 0.0
    y = y / (np.abs(y).max() + 1e-9)
    f0, _, _ = librosa.pyin(y, fmin=fmin, fmax=fmax, sr=sr,
                            frame_length=2048, hop_length=256)
    v = f0[np.isfinite(f0)]
    return float(np.median(v)) if v.size > 10 else 0.0


def main(n=8):
    print("=" * 72)
    print("扩音域校验：变调精度与音域上限")
    print("=" * 72)
    rows = []
    for semi, tag in ((2, "up2"), (4, "up4")):
        files = sorted(AUG.glob(f"*_{tag}.wav"))[:n]
        for f in files:
            base = CLEAN / f.name.replace(f"_{tag}.wav", ".wav")
            if not base.is_file():
                continue
            a, b = p90(base), p90(f)
            if a <= 0 or b <= 0:
                continue
            rows.append((f.name, semi, a, b, 12 * np.log2(b / a)))

    if not rows:
        print("❌ 没找到可配对的 clean/aug 样本")
        return 1

    print(f"{'文件':<30}{'目标':>6}{'原始p90':>10}{'变调后':>10}{'实测半音':>10}{'误差':>8}")
    print("-" * 72)
    errs = []
    for name, semi, a, b, got in rows:
        err = got - semi
        errs.append(err)
        flag = "" if abs(err) <= 0.6 else "  ⚠"
        print(f"{name:<30}{semi:>+6}{a:>9.0f}Hz{b:>9.0f}Hz{got:>+10.2f}{err:>+8.2f}{flag}")
    print("-" * 72)
    errs = np.array(errs)
    # 判据用「中位误差 + 多数样本落点」，不用绝对最大：
    # pyin 在个别短促/气声片段上会跳一个八度，那是测音器的抖动，不是变调算错。
    med = float(np.median(errs))
    within = float(np.mean(np.abs(errs) <= 0.6))
    print(f"变调误差 中位 {med:+.2f} 半音  |误差|≤0.6 的样本占 {within*100:.0f}%")
    ok = abs(med) <= 0.25 and within >= 0.75
    print(f"判定     {'✅ 变调准确（SEMI_RATE 表正确）' if ok else '❌ 变调有系统性偏差，检查 SEMI_RATE 表'}")
    if not ok:
        print(f"         参考：中位应为 0，实测 {med:+.2f}；落在 ±0.6 内的只有 {within*100:.0f}%")

    # 音域上限：清洗集 vs 增强集的整体 p90 分布
    print()
    print("音域上限（抽样 40 个，比 p90 的高分位）：")
    for tag, d in (("清洗集", CLEAN), ("增强集", AUG)):
        fs = sorted(d.glob("*.wav"))[:40]
        vals = [p90(f) for f in fs]
        vals = [v for v in vals if v > 0]
        if vals:
            print(f"  {tag:<8} p50={np.percentile(vals,50):.0f}Hz "
                  f"p90={np.percentile(vals,90):.0f}Hz max={max(vals):.0f}Hz")
    print()
    print("基线：老模型稳定发声上限 466Hz（A#4）；训练目标 ≥800Hz（G5）")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
