# -*- coding: utf-8 -*-
"""谐波幅度时间平滑：压掉「帧间音色翻面」（1–4k 质心逐帧跳）。

为什么不是换 f0 提取（实测，2026-11-19 同一段青花瓷副歌 30s）：
  · pyin 8.54 / RMVPE 8.81 / index-rate 0.30 → 7.81 次每秒；B站同类成品 4.03。
  · 1/3 倍频「频段包络」匹配（src 模式）只到 8.44，时间低通模式 8.21 ——
    频段包络总量本来就没怎么抖，抖的是**每根谐波的幅度**。
所以真正对应的旋钮是：逐谐波幅度的时间低通（这里），配合 kept 相位。

用法: python harm_smooth.py in.wav out.wav [--ms 25] [--max-db 6] [--hi 4000]
"""
from __future__ import annotations

import argparse

import librosa
import numpy as np
import soundfile as sf


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("src")
    ap.add_argument("dst")
    ap.add_argument("--ms", type=float, default=25.0)
    ap.add_argument("--max-db", type=float, default=6.0)
    ap.add_argument("--hi", type=float, default=4000.0)
    a = ap.parse_args()

    y, sr = sf.read(a.src, always_2d=True, dtype="float32")
    mono = y.mean(axis=1)
    n_fft, hop = 1024, 256
    win = np.hanning(n_fft).astype("float32")
    S = librosa.stft(mono, n_fft=n_fft, hop_length=hop, window=win)
    mag, phase = np.abs(S), np.angle(S)
    n = mag.shape[1]

    f0 = np.asarray(librosa.yin(mono, fmin=65, fmax=1000, sr=sr,
                                frame_length=n_fft, hop_length=hop), dtype="float32")
    f0 = np.pad(f0, (0, max(0, n - len(f0))), mode="edge")[:n]
    bin_hz = sr / n_fft

    frames = max(1, int(round(a.ms / 1000.0 / (hop / sr))))
    kern = np.ones(frames, dtype="float32") / frames
    gain = np.ones_like(mag)
    touched = 0
    for t in range(n):
        f = float(f0[t])
        if f <= 0:
            continue
        h = 1
        while h * f <= a.hi:
            k = int(round(h * f / bin_hz))
            if 0 < k < mag.shape[0]:
                lo, hi = max(1, k - 2), min(mag.shape[0] - 1, k + 3)
                amp = mag[lo:hi, :].mean(axis=0)
                ref = np.convolve(amp, kern, mode="same")
                need = 20 * np.log10((ref[t] + 1e-9) / (amp[t] + 1e-9))
                need = float(np.clip(need, -a.max_db, a.max_db))
                if abs(need) > 0.05:
                    gain[lo:hi, t] *= 10 ** (need / 20.0)
                    touched += 1
            h += 1

    out = librosa.istft(mag * gain * np.exp(1j * phase), hop_length=hop,
                        window=win, length=len(mono))
    r0 = float(np.sqrt(np.mean(mono ** 2)) + 1e-12)
    r1 = float(np.sqrt(np.mean(out ** 2)) + 1e-12)
    out *= r0 / r1
    if y.shape[1] > 1:
        out = np.stack([out] * y.shape[1], axis=1)
    sf.write(a.dst, out.astype("float32"), sr)
    print(f"谐波幅度平滑 ms={a.ms} 触及 {touched} 处 → {a.dst}")


if __name__ == "__main__":
    main()