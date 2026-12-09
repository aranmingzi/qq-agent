# -*- coding: utf-8 -*-
"""字头闸门：补高频（air）只补持续段，不补每个字的起手。

air_restore 把 8k 以上整段抬起来，实测会把「字头硬度」从 8.9 抬到 10.0
（B站成品是 5.9）。这里在离线把 air 的增量在强起音附近压掉，看指标能不能下来。

用法: python air_gate.py RVC.wav AIR.wav OUT.wav [--hold 30] [--depth 0.75]
"""
from __future__ import annotations

import sys

import numpy as np
import soundfile as sf


def env_db(y: np.ndarray, sr: int, hop_ms: float = 5.0) -> tuple[np.ndarray, int]:
    fr = max(1, int(sr * hop_ms / 1000))
    n = len(y) // fr
    e = np.sqrt(np.mean(y[: n * fr].reshape(n, fr) ** 2, axis=1) + 1e-12)
    return 20 * np.log10(e + 1e-12), fr


def main() -> int:
    rvc, air, dst = sys.argv[1], sys.argv[2], sys.argv[3]
    hold_ms, depth = 30.0, 0.75
    for i, a in enumerate(sys.argv):
        if a == "--hold":
            hold_ms = float(sys.argv[i + 1])
        if a == "--depth":
            depth = float(sys.argv[i + 1])

    yb, sr = sf.read(rvc, always_2d=True)
    ya, _ = sf.read(air, always_2d=True)
    n = min(len(yb), len(ya))
    yb, ya = yb[:n], ya[:n]
    mono = yb.mean(axis=1)
    edb, fr = env_db(mono, sr)
    d = np.diff(edb, prepend=edb[0])
    # 强起音：导数进前 8%，并且是「从低处往上冲」
    thr = np.percentile(d, 92)
    on = (d > max(thr, 3.0)) & (edb > -35)
    hold = int(hold_ms / 5.0)
    gate = np.ones(len(edb))
    for i in np.flatnonzero(on):
        lo = max(0, i - 2)
        hi = min(len(gate), i + hold)
        gate[lo:hi] = np.minimum(gate[lo:hi], 1.0 - depth)
    # 平滑闸门，避免自己造出台阶
    k = np.hanning(9)
    k /= k.sum()
    gate = np.convolve(np.pad(gate, 4, mode="edge"), k, mode="valid")
    gs = np.interp(np.arange(n), np.arange(len(gate)) * fr, gate)
    out = yb + (ya - yb) * gs[:, None]
    sf.write(dst, np.clip(out, -1, 1).astype("float32"), sr)
    print(f"onsets {int(on.sum())} / gate mean {gs.mean():.3f}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())