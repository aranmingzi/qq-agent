# -*- coding: utf-8 -*-
"""相位相干度：验证「相位续接」到底有没有把帧边界的相位焊住。

对每个有声帧的每个谐波峰：
    dev = princarg(φ[k,m] − φ[k,m−1] − 2π·h·f0·hop/sr)
    R   = |mean(exp(i·dev))|   （1 = 完全按谐波步进前进；0 = 相位随机跳）

R 越接近 1，说明帧与帧之间的相位是「接着走」的，声码器那种每帧重置的颗粒就少。
用法: python phase_coh.py A.wav [B.wav ...] [--f0 csv]
"""
from __future__ import annotations

import sys

import numpy as np
import soundfile as sf


def princarg(x):
    return x - 2 * np.pi * np.round(x / (2 * np.pi))


def coh(path: str, n_fft=1024, hop=256) -> dict:
    import librosa

    y, sr = sf.read(path, always_2d=True)
    mono = y.mean(axis=1)
    win = np.hanning(n_fft + 1)[:-1]
    pad = n_fft // 2
    xp = np.concatenate([np.zeros(pad), mono, np.zeros(pad + hop)])
    n = 1 + (len(xp) - n_fft) // hop
    X = np.stack([np.fft.rfft(xp[m * hop: m * hop + n_fft] * win) for m in range(n)])
    ph = np.angle(X)
    f0, _v, _p = librosa.pyin(mono, fmin=65, fmax=900, sr=sr,
                              frame_length=2048, hop_length=hop, center=True)
    if len(f0) < n:
        f0 = np.concatenate([f0, np.full(n - len(f0), np.nan)])

    Rs, cnt = [], 0
    for m in range(1, n):
        f = f0[m]
        if not np.isfinite(f) or f <= 40:
            continue
        hs = np.arange(1, int(min(0.45 * sr / f, 40)) + 1)
        bins = np.round(hs * f * n_fft / sr).astype(int)
        ok = (bins >= 1) & (bins < ph.shape[1])
        hs, bins = hs[ok], bins[ok]
        if len(bins) < 3:
            continue
        step = 2 * np.pi * hs * f * hop / sr
        dev = princarg(ph[m, bins] - ph[m - 1, bins] - step)
        Rs.append(np.abs(np.mean(np.exp(1j * dev))))
        cnt += 1
    Rs = np.array(Rs)
    return {"file": path.split("\\")[-1], "frames": int(cnt),
            "R_med": round(float(np.median(Rs)), 3),
            "R_p25": round(float(np.percentile(Rs, 25)), 3),
            "R_p10": round(float(np.percentile(Rs, 10)), 3)}


if __name__ == "__main__":
    for p in [a for a in sys.argv[1:] if a.endswith(".wav")]:
        try:
            print(coh(p))
        except Exception as e:  # noqa: BLE001
            print({"file": p, "error": f"{type(e).__name__}: {e}"})