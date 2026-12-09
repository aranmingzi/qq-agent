# -*- coding: utf-8 -*-
"""电平归一后的「对手 vs 原唱」频段比 —— QC 门限的标定尺。

为什么必须归一：QC 里的 band_1_4k / presence_2_6k 都是「相对原唱的能量比」，
不除电平的话，成品响度比原唱高 2.8dB 就直接翻 1.9 倍，比的是响度不是谱型。
"""
from __future__ import annotations

import json
import sys

import librosa
import numpy as np
import soundfile as sf

SR = 44100
REF = r"C:\QQAgent\_cmp_qhc\青花瓷_03_原唱周杰伦_同段30s.wav"


def load(p: str) -> np.ndarray:
    y, sr = sf.read(p, always_2d=True)
    m = y.mean(axis=1)
    if sr != SR:
        m = librosa.resample(m, orig_sr=sr, target_sr=SR)
    return m.astype(np.float32)


def band_e(m: np.ndarray) -> dict:
    P = np.abs(librosa.stft(m, n_fft=2048, hop_length=512)) ** 2
    f = librosa.fft_frequencies(sr=SR, n_fft=2048)

    def e(lo, hi):
        return float(P[(f >= lo) & (f < hi)].sum() + 1e-20)

    return {"b1_4k": e(1000, 4000), "pres": e(2000, 6000),
            "mud": e(400, 800), "low": e(40, 80)}


def main() -> None:
    r = load(REF)
    rr = band_e(r)
    ref_db = 20 * np.log10(np.sqrt((r ** 2).mean()) + 1e-12)
    for p in sys.argv[1:]:
        m = load(p)
        db = 20 * np.log10(np.sqrt((m ** 2).mean()) + 1e-12)
        g = 10 ** ((ref_db - db) / 20)  # 把被测文件拉到与原唱同响度
        b = band_e(m * g)
        print(json.dumps({
            "file": p.split("\\")[-1],
            "rms": round(float(db), 2),
            "band_1_4k": round(b["b1_4k"] / rr["b1_4k"], 2),
            "presence_2_6k": round(b["pres"] / rr["pres"], 2),
            "mud_400_800": round(b["mud"] / rr["mud"], 2),
            "band_40_80": round(b["low"] / rr["low"], 2),
        }, ensure_ascii=False))


if __name__ == "__main__":
    main()