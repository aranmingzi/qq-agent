# -*- coding: utf-8 -*-
"""验证「字与字之间的凹陷补偿」能不能把断字焊成句子。

思路：取 80~120ms 滑动 *最大值* 当「字应该保持的电平」，实际包络低于它时
补回来（上限 +6dB、只补有声区、增益曲线再 15ms 平滑，避免自己造出新的台阶）。
先在干声上验证，指标动了再往 route_a 里接。

用法: python legato_fix.py IN.wav OUT.wav [--win 100] [--max 6]
"""
from __future__ import annotations

import sys

import numpy as np
import soundfile as sf


def sliding_max(x: np.ndarray, w: int) -> np.ndarray:
    if w <= 1:
        return x.copy()
    pad = np.pad(x, (w // 2, w - w // 2 - 1), mode="edge")
    out = np.empty_like(x)
    for i in range(len(x)):
        out[i] = pad[i:i + w].max()
    return out


def smooth(x: np.ndarray, w: int) -> np.ndarray:
    if w <= 1:
        return x
    k = np.hanning(w)
    k /= k.sum()
    pad = np.pad(x, (w // 2, w - w // 2 - 1), mode="edge")
    return np.convolve(pad, k, mode="valid")[: len(x)]


def main() -> int:
    src, dst = sys.argv[1], sys.argv[2]
    win_ms, max_db = 100.0, 6.0
    for i, a in enumerate(sys.argv):
        if a == "--win":
            win_ms = float(sys.argv[i + 1])
        if a == "--max":
            max_db = float(sys.argv[i + 1])

    y, sr = sf.read(src, always_2d=True)
    mono = y.mean(axis=1)
    fr = max(1, int(0.004 * sr))  # 4ms
    n = len(mono) // fr
    env = np.sqrt(np.mean(mono[: n * fr].reshape(n, fr) ** 2, axis=1) + 1e-12)
    env_db = 20 * np.log10(env + 1e-12)

    w = max(3, int(win_ms / 4))
    top = sliding_max(env_db, w)
    gain_db = np.clip(top - env_db, 0.0, max_db)
    g = smooth(gain_db, max(3, int(15 / 4)))
    # 只在有声区补：低于 -50dB 的帧不动，避免抬气声/底噪
    gate = np.clip((env_db + 50.0) / 10.0, 0.0, 1.0)
    g = g * gate

    gs = np.interp(np.arange(len(mono)), np.arange(n) * fr, g)
    out = mono * (10 ** (gs / 20.0))
    out = np.clip(out, -1.0, 1.0)
    sf.write(dst, out.astype("float32"), sr)
    print(f"gain_db: p50 {np.percentile(g,50):.2f} p90 {np.percentile(g,90):.2f} max {g.max():.2f}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())