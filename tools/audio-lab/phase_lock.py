# -*- coding: utf-8 -*-
"""相位续接（harmonic phase locking）：把声码器「每帧重新起相位」的颗粒焊成滑线。

原理（Laroche–Dolson 那套的简化版）：
  · 短时谱里，谐波 k 的相位每帧应按 2π·h·f0·H/sr 前进（h = 谐波号）。声码器逐帧
    重建时把这个「应为」扔了，帧与帧之间相位是随机的 —— 听感就是每个字重新起手、
    音色在字间翻面。
  · 这里把相位改成累加的：φ'[m] = φ'[m-1] + (实测偏差 + 理论步进)，并且同一谐波
    域内的旁瓣一律按 (k/p) 比例跟着峰走 —— 谐波内的相位关系被锁死，帧边界不再跳。
  · 幅度完全不动（只改相位），所以音色/响度/频谱包络都不变；strength 控制锁的比例。

用法:
  python phase_lock.py IN.wav OUT.wav [--f0 F0.csv] [--strength 0.75] [--nfft 1024] [--hop 256]
"""
from __future__ import annotations

import sys

import numpy as np
import soundfile as sf


def princarg(x: np.ndarray) -> np.ndarray:
    return x - 2 * np.pi * np.round(x / (2 * np.pi))


def f0_track(mono: np.ndarray, sr: int, hop: int, csv: str | None) -> np.ndarray:
    n_frames_total = 1 + len(mono) // hop
    if csv:
        try:
            d = np.loadtxt(csv, delimiter=",")
            t, f = d[:, 0], d[:, 1]
            idx = np.arange(n_frames_total) * hop / sr
            return np.interp(idx, t, np.where(f > 0, f, np.nan))
        except Exception as exc:  # noqa: BLE001
            print(f"f0 csv 读取失败（{exc}），改内部提取")
    import librosa

    f0, _v, _p = librosa.pyin(mono, fmin=65, fmax=900, sr=sr,
                              frame_length=2048, hop_length=hop, center=True)
    return f0


def main() -> int:
    src, dst = sys.argv[1], sys.argv[2]
    strength, n_fft = 0.75, 1024
    hop, csv = 256, None
    for i, a in enumerate(sys.argv):
        if a == "--strength":
            strength = float(sys.argv[i + 1])
        if a == "--nfft":
            n_fft = int(sys.argv[i + 1])
        if a == "--hop":
            hop = int(sys.argv[i + 1])
        if a == "--f0":
            csv = sys.argv[i + 1]

    y, sr = sf.read(src, always_2d=True)
    mono = y.mean(axis=1) if y.shape[1] > 1 else y[:, 0]
    win = np.hanning(n_fft + 1)[:-1]
    pad = n_fft // 2
    xp = np.concatenate([np.zeros(pad), mono, np.zeros(pad + hop)])
    n_frames = 1 + (len(xp) - n_fft) // hop

    f0 = f0_track(mono, sr, hop, csv)
    if len(f0) < n_frames:
        f0 = np.concatenate([f0, np.full(n_frames - len(f0), np.nan)])

    out = np.zeros(len(xp))
    wsum = np.zeros(len(xp))
    phase_acc = None
    prev_dev = None

    for m in range(n_frames):
        seg = xp[m * hop: m * hop + n_fft] * win
        X = np.fft.rfft(seg)
        mag, ph = np.abs(X), np.angle(X)
        f = f0[m] if m < len(f0) else np.nan

        if np.isfinite(f) and f > 40:
            h_idx = np.arange(1, int(min(0.45 * sr / f, 120)) + 1)
            bins = np.round(h_idx * f * n_fft / sr).astype(int)
            keep = (bins >= 1) & (bins < len(mag))
            h_idx, bins = h_idx[keep], bins[keep]
            if len(bins) >= 2:
                bins_u, first = np.unique(bins, return_index=True)
                h_u = h_idx[first]
                if phase_acc is None:
                    phase_acc = ph.copy()
                new = phase_acc.copy()
                for j, (b, h) in enumerate(zip(bins_u, h_u)):
                    step = 2 * np.pi * h * f * hop / sr
                    dev = princarg(ph[b] - phase_acc[b] - step)
                    if prev_dev is not None and np.isfinite(prev_dev):
                        dev = 0.7 * dev + 0.3 * prev_dev
                    prev_dev = dev
                    lo = (bins_u[j - 1] + b) // 2 if j else max(1, b - (bins_u[1] - b) // 2)
                    hi = (b + bins_u[j + 1]) // 2 if j + 1 < len(bins_u) else min(len(mag) - 1, b + (b - bins_u[-2]) // 2)
                    rng = np.arange(lo, hi + 1)
                    ratio = rng / max(b, 1)
                    new[lo:hi + 1] = phase_acc[lo:hi + 1] + (step + dev) * ratio
                new[0] = ph[0]
                blended = strength * np.exp(1j * new) + (1 - strength) * np.exp(1j * ph)
                X = mag * blended / np.maximum(np.abs(blended), 1e-12)
                # 累加器必须推进「锁定后的相位」，不能回读混合输出 ——
                # 否则它会一路被原始相位拉回去，锁相等于没做（实测 R 反而下降）。
                phase_acc = new.copy()
        frame = np.fft.irfft(X, n_fft) * win
        out[m * hop: m * hop + n_fft] += frame
        wsum[m * hop: m * hop + n_fft] += win ** 2

    wsum = np.where(wsum < 1e-8, 1.0, wsum)
    res = out / wsum
    res = res[pad: pad + len(mono)]
    if y.shape[1] > 1:
        res_out = np.repeat(res[:, None], y.shape[1], axis=1)
    else:
        res_out = res[:, None]
    sf.write(dst, np.clip(res_out, -1, 1).astype("float32"), sr)
    print(f"frames {n_frames} strength {strength} sr {sr}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())