#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把「老模型 vs 新模型」的验收样本拼成 AB 对比音频，方便人耳判断。

## 为什么要拼成一条

逐个文件点开听效率太低，而且容易忘了刚才听的是哪个模型。
拼成「A 老模型 → 停顿 → B 新模型」的连续音频，听同一段素材的两个版本，
差异最明显（换文件听会有响度/音量的心理偏差）。

## 输出

按音域分三组，每组一条：

- `ab_LOW_m1_m2.wav`   中低音（M1/M2）—— 本轮重点，确认没退化
- `ab_HIGH_h1_h2_h3.wav` 高音（H1/H2/H3）—— 确认上得去
- `ab_ALL.wav`         全部拼一起

每段前的提示音 + 顺序：老模型(A) → 静音 0.4s → 新模型(B) → 静音 0.8s

用法：
  python tools/make_ab.py
  python tools/make_ab.py --out C:/QQAgent/out/ab
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np
import soundfile as sf

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(r"C:\QQAgent")
VERIFY = ROOT / "_probe" / "verify"
OUT = ROOT / "out" / "ab"

GROUPS = {
    "LOW_m1_m2": ["M1", "M2"],
    "HIGH_h1_h2_h3": ["H1", "H2", "H3"],
}
SR = 48000
GAP_AB = 0.40      # A/B 之间
GAP_PAIR = 0.90    # 每对之间


def load(p: Path):
    y, sr = sf.read(str(p), dtype="float32", always_2d=True)
    if y.ndim > 1:
        y = y.mean(1)
    if sr != SR:
        import librosa
        y = librosa.resample(y, orig_sr=sr, target_sr=SR)
    peak = float(np.abs(y).max())
    if peak > 0:
        y = y / peak * 0.85
    return y


def beep(freq=880.0, dur=0.12, sr=SR):
    """短促提示音，标记「下一段是新模型」。"""
    t = np.arange(int(sr * dur)) / sr
    w = np.sin(2 * np.pi * freq * t) * np.hanning(len(t))
    return (w * 0.25).astype("float32")


def collect(bands):
    """→ [(band, src_stem, old_path, new_path)]"""
    rows = []
    old_files = {f.name: f for f in VERIFY.glob("hutao_*.wav")}
    for band in bands:
        for f in sorted(VERIFY.glob(f"hutao_bal_{band}_*.wav")):
            stem = f.name[len("hutao_bal_"):]
            o = old_files.get("hutao_" + stem)
            if o and o.is_file():
                rows.append((band, stem, o, f))
    return rows


def build(rows, dst: Path):
    parts = []
    log = []
    for band, stem, old, new in rows:
        a = load(old)
        b = load(new)
        parts.append(a)
        parts.append(np.zeros(int(SR * GAP_AB), "float32"))
        parts.append(beep())            # 提示「下面是新模型」
        parts.append(np.zeros(int(SR * 0.08), "float32"))
        parts.append(b)
        parts.append(np.zeros(int(SR * GAP_PAIR), "float32"))
        log.append(dict(band=band, file=stem, old_sec=round(len(a)/SR, 2),
                        new_sec=round(len(b)/SR, 2)))
    if not parts:
        return None
    y = np.concatenate(parts)
    dst.parent.mkdir(parents=True, exist_ok=True)
    sf.write(str(dst), y, SR, subtype="PCM_24")
    return dict(file=dst.name, sec=round(len(y)/SR, 1), items=log)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="")
    a = ap.parse_args()
    dst_dir = Path(a.out) if a.out else OUT
    dst_dir.mkdir(parents=True, exist_ok=True)

    print("=" * 70)
    print("生成 AB 对比音频（老模型 hutao → 提示音 → 新模型 hutao_bal）")
    print("=" * 70)
    summary = []
    for name, bands in GROUPS.items():
        rows = collect(bands)
        if not rows:
            print(f"  {name}: 无样本")
            continue
        r = build(rows, dst_dir / f"ab_{name}.wav")
        if r:
            print(f"  {r['file']:<26} {r['sec']:>6.1f}s  {len(r['items'])} 对")
            summary.append(r)
    # 全部拼一起
    allrows = collect(["L", "M1", "M2", "H1", "H2", "H3"])
    if allrows:
        r = build(allrows, dst_dir / "ab_ALL.wav")
        print(f"  {r['file']:<26} {r['sec']:>6.1f}s  {len(r['items'])} 对")
        summary.append(r)

    (dst_dir / "ab_index.json").write_text(
        json.dumps(summary, indent=2, ensure_ascii=False), encoding="utf-8")
    print()
    print(f"→ {dst_dir}")
    print()
    print("听法：")
    print("  1. ab_LOW_m1_m2.wav  重点听「像不像胡桃」—— 本轮目标是这档不退化")
    print("  2. ab_HIGH_h1_h2_h3.wav 重点听「上不上得去、有没有金属音」")
    print("  3. 每段都是 A=老模型、B=新模型（中间那声提示音之后是 B）")
    print()
    print("★ 用耳机听。手机外放听不出 466Hz 以上那段的差别。")
    return 0


if __name__ == "__main__":
    sys.exit(main())