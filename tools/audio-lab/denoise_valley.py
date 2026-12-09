# -*- coding: utf-8 -*-
"""谐波谷降噪：只削「谐波之间的底噪」，不动峰、不动辅音。

为什么需要（2026-11-19 实测）：
  源人声干声 1–8k 谱平坦度 0.041 → RVC 32k 输出 0.084（翻倍）→ 成品 0.0078~0.015。
  B站成品 0.0046。差值全在「谐波之间的谷」里：声码器把缝填了一层宽带噪声，
  耳机上一听就是「沙哑 / 电音」。空气段（air_restore）是反方向——它补的是
  8k 以上的真实细节；所以两件事要分开做：谷降噪 + 空气补足。

做法：
  1) 逐帧 f0（yin）建谐波掩码（±1.5 bin，只看 60–4000Hz 的谐波，更高处不判）；
  2) 噪声底 = 每个频点在「非谐波帧」上的幅度中位数（×1.45 修正到均值口径）；
  3) 增益 = 1 − alpha·noise/|X|，只在 |X| 低于 3×噪声时生效（峰不碰），
     下限 floor 防止过削；相位原样保留；
  4) 输出电平回正（只改谱形不改响度）。

用法: python denoise_valley.py in.wav out.wav [--alpha 1.0] [--floor 0.35]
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
    ap.add_argument("--alpha", type=float, default=1.0)
    ap.add_argument("--floor", type=float, default=0.35)
    ap.add_argument("--protect", type=float, default=3.0, help="超过噪声这么多倍就不碰")
    a = ap.parse_args()

    y, sr = sf.read(a.src, always_2d=True, dtype="float32")
    mono = y.mean(axis=1)
    n_fft, hop = 2048, 512
    win = np.hanning(n_fft).astype("float32")
    S = librosa.stft(mono, n_fft=n_fft, hop_length=hop, window=win)
    mag, phase = np.abs(S), np.angle(S)
    freqs = librosa.fft_frequencies(sr=sr, n_fft=n_fft)
    n = mag.shape[1]

    f0 = librosa.yin(mono, fmin=65, fmax=1000, sr=sr, frame_length=n_fft, hop_length=hop)
    f0 = np.asarray(f0, dtype="float32")
    if len(f0) < n:
        f0 = np.pad(f0, (0, n - len(f0)), mode="edge")
    f0 = f0[:n]

    mask = np.zeros_like(mag, dtype=bool)
    bin_hz = sr / n_fft
    hmax = int(4000 / 65)
    for t in range(n):
        f = float(f0[t])
        if f <= 0:
            continue
        h = 1
        while h <= hmax:
            hz = h * f
            if hz > 4000:
                break
            k = int(round(hz / bin_hz))
            if 0 < k < len(freqs):
                lo, hi = max(1, k - 2), min(len(freqs) - 1, k + 3)
                mask[lo:hi, t] = True
            h += 1

    valley = ~mask
    noise = np.zeros(mag.shape[0], dtype="float32")
    for b in range(mag.shape[0]):
        v = mag[b][valley[b]]
        if v.size < 8:
            noise[b] = 1e-9
        else:
            noise[b] = float(np.median(v)) * 1.45
    noise = noise[:, None]
    ratio = mag / np.maximum(noise, 1e-9)
    gain = np.clip(1.0 - a.alpha * np.minimum(1.0, 1.0 / np.maximum(ratio, 1e-9)),
                   a.floor, 1.0)
    soft = np.clip((a.protect - ratio) / a.protect, 0.0, 1.0)  # 峰附近不生效
    gain = 1.0 - (1.0 - gain) * soft
    gain[mask] = 1.0

    out = librosa.istft(mag * gain * np.exp(1j * phase), hop_length=hop,
                        window=win, length=len(mono))
    r0 = float(np.sqrt(np.mean(mono ** 2)) + 1e-12)
    r1 = float(np.sqrt(np.mean(out ** 2)) + 1e-12)
    out *= r0 / r1

    if y.shape[1] > 1:
        out = np.stack([out] * y.shape[1], axis=1)
    sf.write(a.dst, out.astype("float32"), sr)
    print(f"降噪完成 alpha={a.alpha} floor={a.floor} "
          f"平均增益 {20 * np.log10(max(gain.mean(), 1e-9)):.2f}dB → {a.dst}")


if __name__ == "__main__":
    main()