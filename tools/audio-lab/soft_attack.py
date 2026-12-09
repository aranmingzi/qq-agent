# -*- coding: utf-8 -*-
"""字头柔化（transient tamer）：只压 3ms 尺度的起手尖峰，不动持续段的电平。

B站成品的人声「字头硬度」实测 5.9 dB/10ms，我们干声 8.9、补完高频 10.0。
这里按 (fast/slow) 比值只削尖峰：gain = clamp((fast/slow)^-k, 0, 1)，
k=0 不动，k=0.5 明显变软。削完再看指标和总电平。

用法: python soft_attack.py IN.wav OUT.wav [--k 0.45] [--max 4]
"""
from __future__ import annotations

import sys

import numpy as np
import soundfile as sf


def env(y: np.ndarray, sr: int, ms: float) -> np.ndarray:
    fr = max(1, int(sr * ms / 1000))
    n = len(y) // fr
    e = np.sqrt(np.mean(y[: n * fr].reshape(n, fr) ** 2, axis=1) + 1e-12)
    return 20 * np.log10(e + 1e-12), fr


def main() -> int:
    src, dst = sys.argv[1], sys.argv[2]
    k, max_db = 0.45, 4.0
    for i, a in enumerate(sys.argv):
        if a == "--k":
            k = float(sys.argv[i + 1])
        if a == "--max":
            max_db = float(sys.argv[i + 1])

    y, sr = sf.read(src, always_2d=True)
    mono = y.mean(axis=1)
    fast_db, fr = env(mono, sr, 3.0)
    slow_src, _ = env(mono, sr, 3.0)
    # 50ms 滑动的「持续电平」
    w = max(1, int(50 / 3.0))
    pad = np.pad(slow_src, (w // 2, w - w // 2 - 1), mode="edge")
    slow_db = np.array([pad[i:i + w].mean() for i in range(len(slow_src))])

    over = np.clip(fast_db - slow_db, 0.0, 12.0)
    red = np.clip(over * k, 0.0, max_db)
    k_h = np.hanning(7)
    k_h /= k_h.sum()
    red = np.convolve(np.pad(red, 3, mode="edge"), k_h, mode="valid")
    g = 10 ** (-red / 20.0)
    gs = np.interp(np.arange(len(mono)), np.arange(len(g)) * fr, g)
    out = y * gs[:, None]
    sf.write(dst, np.clip(out, -1, 1).astype("float32"), sr)
    print(f"reduce_db p50 {np.percentile(red,50):.2f} p95 {np.percentile(red,95):.2f} max {red.max():.2f}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())