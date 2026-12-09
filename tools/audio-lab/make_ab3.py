# -*- coding: utf-8 -*-
"""三方拼接：B站成品 / 我方母带直出 / 我方+字头柔化，各对齐到同一 RMS。"""
from __future__ import annotations

import sys

import numpy as np
import soundfile as sf


SR = 44100


def load(path: str) -> np.ndarray:
    import librosa

    y, sr = sf.read(path, always_2d=True)
    if sr != SR:
        y = librosa.resample(y.T, orig_sr=sr, target_sr=SR).T
    if y.shape[1] == 1:
        y = np.repeat(y, 2, axis=1)
    return y.astype("float64")


def to_rms(y: np.ndarray, dbfs: float) -> np.ndarray:
    cur = 20 * np.log10(np.sqrt(np.mean(y ** 2)) + 1e-12)
    g = 10 ** ((dbfs - cur) / 20)
    return y * g


def main() -> int:
    out = sys.argv[1]
    target = -10.3
    gap = np.zeros((int(0.7 * SR), 2))
    parts = []
    for p in sys.argv[2:]:
        y = to_rms(load(p), target)
        peak = np.abs(y).max()
        if peak > 0.985:
            y = y * (0.985 / peak)
        parts.append(y)
        parts.append(gap)
    mix = np.concatenate(parts[:-1], axis=0)
    sf.write(out, np.clip(mix, -1, 1).astype("float32"), SR)
    print(f"{out} {len(mix)/SR:.2f}s")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())