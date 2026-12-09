# -*- coding: utf-8 -*-
"""填掉短于 ~250ms 的能量凹陷（DiffSinger 出声在音符内部会有 10ms 级的「小坑」）。

做法：10ms 帧 RMS → 250ms 滑动中值当基准 → 只往上抬（0..max_db），逐样本插值增益。
不动相位、不动音高，纯粹补能量。

用法: python dedip.py IN.wav OUT.wav [--max-db 4] [--win 0.25]
"""
from __future__ import annotations

import argparse
import sys

import numpy as np
import soundfile as sf


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("src")
    ap.add_argument("dst")
    ap.add_argument("--max-db", type=float, default=4.0)
    ap.add_argument("--win", type=float, default=0.25)
    ap.add_argument("--frame", type=float, default=0.01)
    a = ap.parse_args()

    y, sr = sf.read(a.src, always_2d=False)
    mono = y if y.ndim == 1 else y.mean(axis=1)
    hop = max(1, int(sr * a.frame))
    n = len(mono) // hop
    rms = np.sqrt(np.mean(mono[: n * hop].reshape(n, hop) ** 2, axis=1) + 1e-12)
    half = max(1, int(a.win / a.frame / 2))
    smooth = np.array([
        np.median(rms[max(0, i - half): min(n, i + half + 1)]) for i in range(n)
    ])
    gain_db = 20 * np.log10(smooth / rms)
    gain_db = np.clip(gain_db, 0.0, a.max_db)
    gain = 10 ** (gain_db / 20.0)
    # 帧增益 → 样本增益（线性插值，避免台阶）
    idx = np.arange(len(mono))
    g = np.interp(idx, (np.arange(n) + 0.5) * hop, gain, left=gain[0], right=gain[-1])
    out = y * g[:, None] if y.ndim == 2 else y * g
    sf.write(a.dst, out, sr)
    print(f"{a.dst}  抬升: 中位 {np.median(gain_db):.2f}dB  p95 {np.percentile(gain_db, 95):.2f}dB  最大 {gain_db.max():.2f}dB")
    return 0


if __name__ == "__main__":
    sys.exit(main())