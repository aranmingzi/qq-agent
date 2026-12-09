# -*- coding: utf-8 -*-
"""姣斻€屽敱鍑烘潵鐨勯煶楂樻洸绾裤€嶅拰鍘熷敱浜哄０鐨勯煶楂樻洸绾匡紙鍚屾锛夛紝dt 卤0.4s 鎼滄渶浼樺榻愩€?
鐢ㄦ硶: python ds_pitch_check.py OURS.wav REF_VOCAL.wav
杈撳嚭锛歜est_dt / median|cents| / p90 / 鍦?卤35 闊冲垎鍐呯殑甯у崰姣?/ gross(>300) 鍗犳瘮
"""
from __future__ import annotations

import sys

import librosa
import numpy as np


def f0track(path: str):
    y, sr = librosa.load(path, sr=22050, mono=True)
    f0, vflag, _ = librosa.pyin(y, fmin=65, fmax=1000, sr=sr, frame_length=2048, hop_length=256)
    return f0, vflag, 256.0 / sr


def cents(a, b):
    return 1200.0 * np.log2(a / b)


def main() -> int:
    ours, ref = sys.argv[1], sys.argv[2]
    f_o, v_o, hop = f0track(ours)
    f_r, v_r, _ = f0track(ref)
    t_o = np.arange(len(f_o)) * hop
    t_r = np.arange(len(f_r)) * hop
    best = None
    for dt in np.arange(-0.40, 0.401, 0.01):
        # 鎶?ref 閲囨牱鍒?ours 鐨勬椂闂磋酱涓?        fr = np.interp(t_o - dt, t_r, f_r)
        vr = np.interp(t_o - dt, t_r, v_r.astype(float)) > 0.5
        m = v_o & vr & np.isfinite(f_o) & np.isfinite(fr) & (f_o > 0) & (fr > 0)
        if m.sum() < 100:
            continue
        c = np.abs(cents(f_o[m], fr[m]))
        med = float(np.median(c))
        if best is None or med < best[1]:
            best = (dt, med, float(np.percentile(c, 90)),
                    float((c <= 35).mean()), float((c > 300).mean()), int(m.sum()))
    if not best:
        print("娌℃湁閲嶅彔鐨勬湁澹板抚")
        return 2
    dt, med, p90, w35, gross, n = best
    print(f"best_dt {dt:+.2f}s  涓綅 {med:.0f} 闊冲垎  p90 {p90:.0f}  卤35 鍐?{w35*100:.1f}%  "
          f"gross>300 {gross*100:.1f}%  鏈夊０甯?{n}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
