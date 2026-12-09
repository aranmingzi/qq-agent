# -*- coding: utf-8 -*-
"""用「原唱人声的高频」给唱出来的人声补空气，而不是用算法补噪声。

为什么这样做
-----------
之前 `air_restore` 是拿 1–4k 的能量按比例造 8–16.5k 的噪声，指标上去了，
听感是「沙」——因为 B站那 3~4dB 的 8–16k 里是**真实的人声齿音/气声**。
这里改成：同段原唱人声（demucs 分离出来的 vocals）的 8k–hi 频段，按目标电平
（相对 1–4k 的分贝数）直接叠进我们的人声，相位、时变包络都是真的。

用法:
  python air_ref.py OURS.wav REF_VOCAL.wav OUT.wav --target-air -10.6 --presence 3.5 --hi 16500
    --target-air: 目标 air（8k–hi 相对 1–4k 的分贝数）；B站实测 −10.6
    --presence:   3.5kHz 峰值 EQ 的增益（dB），补 2–6k；0 = 不动
"""
from __future__ import annotations

import argparse
import sys

import numpy as np
import soundfile as sf
from scipy.signal import iirpeak, lfilter

N_FFT = 2048
HOP = 512


def stft(x: np.ndarray) -> np.ndarray:
    win = np.hanning(N_FFT + 1)[:-1]
    n = 1 + max(0, (len(x) - N_FFT) // HOP)
    pad = np.zeros(n * HOP + N_FFT)
    pad[: len(x)] = x
    frames = np.lib.stride_tricks.as_strided(
        pad, shape=(n, N_FFT), strides=(pad.strides[0] * HOP, pad.strides[0])
    )
    return np.fft.rfft(frames * win, axis=1)


def istft(S: np.ndarray, length: int) -> np.ndarray:
    win = np.hanning(N_FFT + 1)[:-1]
    frames = np.fft.irfft(S, n=N_FFT, axis=1) * win
    out = np.zeros((frames.shape[0] - 1) * HOP + N_FFT)
    nrm = np.zeros_like(out)
    for i, fr in enumerate(frames):
        out[i * HOP: i * HOP + N_FFT] += fr
        nrm[i * HOP: i * HOP + N_FFT] += win ** 2
    out /= np.maximum(nrm, 1e-8)
    return out[:length]


def band_mask(n_bins: int, sr: int, lo: float, hi: float) -> np.ndarray:
    f = np.fft.rfftfreq(N_FFT, 1.0 / sr)
    m = np.zeros(n_bins)
    sel = (f >= lo) & (f <= hi)
    m[sel] = 1.0
    # 两端 300Hz 余弦过渡，避免硬边
    edge = (f >= max(0.0, lo - 300)) & (f < lo)
    m[edge] = 0.5 * (1 - np.cos(np.pi * (f[edge] - (lo - 300)) / 300))
    return m


def band_rms(x: np.ndarray, sr: int, lo: float, hi: float) -> float:
    y = istft(stft(x) * band_mask(N_FFT // 2 + 1, sr, lo, hi), len(x))
    return float(np.sqrt(np.mean(y ** 2)) + 1e-12)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("ours")
    ap.add_argument("ref")
    ap.add_argument("out")
    ap.add_argument("--target-air", type=float, default=-10.6)
    ap.add_argument("--presence", type=float, default=0.0)
    ap.add_argument("--presence-hz", type=float, default=3500.0)
    ap.add_argument("--hi", type=float, default=16500.0)
    ap.add_argument("--lo", type=float, default=8000.0)
    ap.add_argument("--max-add-db", type=float, default=12.0)
    a = ap.parse_args()

    y, sr = sf.read(a.ours, always_2d=False)
    if y.ndim == 2:
        y = y.mean(axis=1)
    r, sr2 = sf.read(a.ref, always_2d=False)
    if r.ndim == 2:
        r = r.mean(axis=1)
    if sr2 != sr:
        raise SystemExit(f"采样率不同: {sr} vs {sr2}")
    # 长度对齐（ref 通常略短）
    if len(r) < len(y):
        r = np.pad(r, (0, len(y) - len(r)))
    r = r[: len(y)]

    so, sr_ = stft(y), None
    sr_ = stft(r)
    mask = band_mask(so.shape[1], sr, a.lo, a.hi)

    def rms_of(S: np.ndarray) -> float:
        return float(np.sqrt(np.mean(istft(S * mask, len(y)) ** 2)) + 1e-12)

    harm_mid = band_rms(y, sr, 1000.0, 4000.0)
    ours_hf = rms_of(so)
    ref_hf = rms_of(sr_)
    target = harm_mid * 10 ** (a.target_air / 20.0)
    need = target ** 2 - ours_hf ** 2
    if need <= 0:
        g = 0.0
        print(f"已有 8k+ 能量 {20*np.log10(ours_hf/harm_mid):+.1f}dB 已达目标 {a.target_air:.1f}dB，不再叠")
    else:
        g = float(np.sqrt(need) / ref_hf)
        cap = harm_mid * 10 ** (a.max_add_db / 20.0) / ref_hf
        g = min(g, cap)

    out_stft = so + g * sr_ * mask
    y2 = istft(out_stft, len(y))

    if a.presence:
        b, aa = iirpeak(a.presence_hz / (sr / 2.0), Q=1.1)
        gain = 10 ** (a.presence / 20.0) - 1.0
        y2 = y2 + gain * lfilter(b, aa, y2)

    # 只做轻微防爆：不改变整体电平（母带那一步还会再配平）
    pk = float(np.max(np.abs(y2)))
    if pk > 0.98:
        y2 *= 0.98 / pk
    sf.write(a.out, y2, sr)
    print(f"{a.out}  叠加速度 {20*np.log10(max(g,1e-9)):+.1f}dB  "
          f"air {20*np.log10(rms_of(stft(y2))/harm_mid):+.1f}dB（目标 {a.target_air:.1f}）  "
          f"presence EQ {a.presence:+.1f}dB @ {a.presence_hz:.0f}Hz")
    return 0


if __name__ == "__main__":
    sys.exit(main())