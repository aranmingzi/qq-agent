# -*- coding: utf-8 -*-
"""帧间幅度平滑：把「字与字之间音色翻面」抹平（相位不动，幅度轻扫 2~3 帧）。

动机：实测我们成品的 1–4kHz 质心帧间翻面 8.5 次/秒，B站成品 4.5 次/秒；这是
幅度谱在相邻帧之间抖，听感就是音色在字间换脸。相位不动 → 瞬态位置不变。

用法: python spec_smooth.py IN.wav OUT.wav [--frames 3] [--strength 0.6]
"""
from __future__ import annotations

import sys

import numpy as np
import soundfile as sf


def main() -> int:
    src, dst = sys.argv[1], sys.argv[2]
    n_fft, hop, strength = 1024, 256, 0.6
    taps = 3
    for i, a in enumerate(sys.argv):
        if a == "--frames":
            taps = int(sys.argv[i + 1])
        if a == "--strength":
            strength = float(sys.argv[i + 1])
        if a == "--nfft":
            n_fft = int(sys.argv[i + 1])
        if a == "--hop":
            hop = int(sys.argv[i + 1])

    y, sr = sf.read(src, always_2d=True)
    mono = y.mean(axis=1) if y.shape[1] > 1 else y[:, 0]
    win = np.hanning(n_fft + 1)[:-1]
    pad = n_fft // 2
    xp = np.concatenate([np.zeros(pad), mono, np.zeros(pad + hop)])
    n_frames = 1 + (len(xp) - n_fft) // hop

    X = np.stack([np.fft.rfft(xp[m * hop: m * hop + n_fft] * win) for m in range(n_frames)])
    mag, ph = np.abs(X), np.angle(X)
    logmag = np.log(np.maximum(mag, 1e-9))
    if taps >= 3:
        k = np.hanning(taps + 2)[1:-1]
        k /= k.sum()
        pad_l = taps // 2
        lp = np.pad(logmag, ((pad_l, pad_l), (0, 0)), mode="edge")
        sm = sum(k[i] * lp[i: i + n_frames] for i in range(taps))
    else:
        sm = logmag
    new_mag = np.exp((1 - strength) * logmag + strength * sm)
    X2 = new_mag * np.exp(1j * ph)

    out = np.zeros(len(xp))
    wsum = np.zeros(len(xp))
    for m in range(n_frames):
        out[m * hop: m * hop + n_fft] += np.fft.irfft(X2[m], n_fft) * win
        wsum[m * hop: m * hop + n_fft] += win ** 2
    res = out / np.where(wsum < 1e-8, 1.0, wsum)
    res = res[pad: pad + len(mono)]
    res_out = np.repeat(res[:, None], y.shape[1], axis=1) if y.shape[1] > 1 else res[:, None]
    sf.write(dst, np.clip(res_out, -1, 1).astype("float32"), sr)
    print(f"frames {n_frames} taps {taps} strength {strength}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())