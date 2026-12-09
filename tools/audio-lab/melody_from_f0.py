# -*- coding: utf-8 -*-
"""从「原唱人声」直接量出一份一字一音的谱面（不再用扒谱 json 的碎音）。

为什么：`songs/melodies/青花瓷 - 周杰伦.json` 是自动扒出来的 127 音 / 35.7s，
里面 28 个 <120ms 的装饰碎音，按音符个数分给 39 个字会变成「每字两截」；
而且逐槽比对发现谱面与原唱中位差 49 音分、41% 的槽差 >50 音分（扒错/被伴奏干扰）。

这里改成：把人声轨的 f0 按「字数」均分成槽，每个槽取槽内中位 f0 → 四舍五入到半音，
一个槽 = 一个音（duration 相同）。谱面来自真实演唱，音高也就跟着真实演唱走。

用法:
  python melody_from_f0.py VOCAL.wav --slots 39 --bpm 107.7 --name "青花瓷 f0" --out OUT.json
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import librosa
import numpy as np


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("vocal")
    ap.add_argument("--slots", type=int, required=True)
    ap.add_argument("--bpm", type=float, default=107.7)
    ap.add_argument("--name", default="f0 melody")
    ap.add_argument("--out", required=True)
    a = ap.parse_args()

    y, sr = librosa.load(a.vocal, sr=22050, mono=True)
    f0, vflag, _ = librosa.pyin(y, fmin=65, fmax=1000, sr=sr, frame_length=2048, hop_length=256)
    hop_sec = 256.0 / sr
    t = np.arange(len(f0)) * hop_sec
    total = len(y) / sr
    n = max(1, a.slots)
    slot = total / n
    beat_sec = 60.0 / max(30.0, a.bpm)
    mids, silent = [], 0
    for i in range(n):
        m = (t >= i * slot) & (t < (i + 1) * slot) & vflag & np.isfinite(f0) & (f0 > 0)
        if m.sum() < 2:
            mids.append(None)
            silent += 1
            continue
        hz = float(np.median(f0[m]))
        mids.append(69.0 + 12.0 * np.log2(hz / 440.0))
    # 空槽用它前后最近的音补
    for i in range(n):
        if mids[i] is not None:
            continue
        for d in range(1, n):
            for j in (i - d, i + d):
                if 0 <= j < n and mids[j] is not None:
                    mids[i] = mids[j]
                    break
            if mids[i] is not None:
                break
        if mids[i] is None:
            mids[i] = 60.0
    notes = [{"midi": int(round(m)), "start_beat": round(i * slot / beat_sec, 4),
              "dur_beat": round(slot / beat_sec, 4)} for i, m in enumerate(mids)]
    doc = {"name": a.name, "bpm": a.bpm, "offset_sec": 0.0,
           "source": str(Path(a.vocal)), "slots": n, "slot_sec": round(slot, 4),
           "notes": notes}
    Path(a.out).parent.mkdir(parents=True, exist_ok=True)
    json.dump(doc, open(a.out, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    print(f"{a.out}  {n} 音 / {total:.2f}s（每音 {slot:.3f}s）空槽 {silent}，"
          f"midi {min(x['midi'] for x in notes)}–{max(x['midi'] for x in notes)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())