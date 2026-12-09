#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把 B 站胡桃翻唱的 Demucs 人声轨做成 RVC 唱歌训练素材。

## 为什么不能直接用 Demucs 的 vocals.wav

Demucs 分离出的人声里会残留三样东西，直接拿去训练会污染模型：

1. **伴奏残留**（鼓点/贝斯低频）—— 模型会学到「唱歌时带鼓声」
2. **和声/双轨叠录**（合唱段）—— 模型学到「一个人唱两个音」
3. **混响尾巴**（B 站调音作品普遍加混响）—— 模型学到「唱歌带回声」

## 判据（每条都可量化，不靠耳朵）

对每个切好的片段算四组指标，全部达标才入训练集：

| 指标 | 含义 | 阈值 |
|---|---|---|
| `voiced_ratio` | 有声帧占比 | ≥ 0.55（太低是间奏/纯音乐） |
| `f0_stability` | f0 相邻帧半音差的中位数 | ≤ 0.35（抖动大=电音/和声打架） |
| `low_energy` | 80Hz 以下能量占比 | ≤ 0.02（超标=贝斯/鼓残留） |
| `reverb_tail` | 段尾 100ms 能量 / 段中能量 | ≤ 0.35（超标=混响尾巴） |
| `hf_ratio` | 8k+ 能量占比 | 0.01~0.35（太低闷，太高嘶） |

## 切片策略

唱歌素材和说话不同：**要按乐句切，不能按固定秒数切**。
按静音检测切（Demucs 人声轨里换气处能量会掉），限制 2~12 秒，
因为 RVC 训练片段太短学不到连贯唱法、太长会被 segment 截断。

用法：
  python tools/song_to_dataset.py --plan                     # 只看会产出多少
  python tools/song_to_dataset.py --run                      # 真跑
  python tools/song_to_dataset.py --run --song collection_raw  # 只处理一首
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import numpy as np

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(r"C:\QQAgent")
SEP = ROOT / "_probe" / "hutao_sep" / "htdemucs_ft"
OUT = ROOT / "_probe" / "hutao_sing_dataset"
SR = 44100

# 质检阈值
#
# ★ hf_min 从 0.01 降到 0.002（2026-11-13 实测修正）：
#   原来 0.01 把 140/346 段判死，看分布才发现淘汰的全是 hf=0.001~0.01 的段 ——
#   那是 **Demucs 分离时把 8k 以上削掉了**（人声轨常见），不是「发闷的坏素材」。
#   RVC 训练本身就走 32k/48k，高频可以靠后处理 hf_splice 补；
#   为了高频达标砍掉 40% 的训练数据得不偿失。
#   真正该拦的是「完全没有高频」的（hf≈0，通常是纯乐器残留段）。
TH = dict(
    voiced_min=0.55,
    f0_stab_max=0.35,
    low_max=0.02,
    reverb_max=0.35,
    hf_min=0.002,
    hf_max=0.35,
)
MIN_SEC, MAX_SEC = 2.0, 12.0


def ffmpeg():
    return shutil.which("ffmpeg") or "ffmpeg"


def load_mono(path, sr=SR):
    import soundfile as sf
    y, s = sf.read(str(path), dtype="float32", always_2d=True)
    if y.ndim > 1:
        y = y.mean(1)
    if s != sr:
        import librosa
        y = librosa.resample(y, orig_sr=s, target_sr=sr)
        s = sr
    return y, s


# ── 按静音切句 ───────────────────────────────────────────────────────────
def split_by_silence(y, sr, top_db=32, min_sec=MIN_SEC, max_sec=MAX_SEC):
    """按能量低谷切，返回 [(start_sample, end_sample)]。

    唱歌的换气处能量会掉，所以用「相对峰值 dB」判静音，比绝对阈值稳。
    过长的段再按 max_sec 硬切（乐句超 12 秒通常是间奏连唱）。
    """
    hop = int(sr * 0.02)
    win = int(sr * 0.04)
    n = len(y) // hop
    if n < 8:
        return []
    rms = np.array([
        float(np.sqrt((y[i * hop:i * hop + win] ** 2).mean() + 1e-12))
        for i in range(n)
    ])
    db = 20 * np.log10(rms + 1e-12)
    thr = db.max() - top_db
    voiced = db > thr

    segs = []
    start = None
    for i, v in enumerate(voiced):
        if v and start is None:
            start = i
        elif not v and start is not None:
            a, b = start * hop, i * hop
            if b - a >= sr * min_sec * 0.6:
                segs.append([a, b])
            start = None
    if start is not None:
        a, b = start * hop, len(y)
        if b - a >= sr * min_sec * 0.6:
            segs.append([a, b])

    # 合并过短间隙 + 硬切过长段
    out = []
    for a, b in segs:
        dur = (b - a) / sr
        if dur > max_sec:
            k = int(np.ceil(dur / max_sec))
            step = (b - a) // k
            for j in range(k):
                out.append([a + j * step, a + (j + 1) * step if j < k - 1 else b])
        else:
            out.append([a, b])
    return out


# ── 质检 ─────────────────────────────────────────────────────────────────
def metrics(y, sr):
    import librosa
    y = y / (np.abs(y).max() + 1e-9)
    f0, vflag, _ = librosa.pyin(y, fmin=80, fmax=1600, sr=sr,
                                frame_length=2048, hop_length=512)
    v = f0[np.isfinite(f0)]
    voiced = float(v.size / max(1, f0.size))
    if v.size > 10:
        semi = 12 * np.log2(v[1:] / np.maximum(v[:-1], 1e-9))
        stab = float(np.median(np.abs(semi)))
    else:
        stab = 9.9

    S = np.abs(librosa.stft(y, n_fft=2048, hop_length=512)) ** 2
    freqs = librosa.fft_frequencies(sr=sr, n_fft=2048)
    tot = S.sum() + 1e-18
    low = float(S[freqs < 80].sum() / tot)
    hf = float(S[freqs >= 8000].sum() / tot)

    # 混响尾巴：最后 100ms 的能量 / 中间 60% 的能量中位
    tail_n = int(sr * 0.10)
    if len(y) > tail_n * 3:
        tail = float(np.sqrt((y[-tail_n:] ** 2).mean()))
        mid = y[len(y)//5: -len(y)//5]
        midr = float(np.sqrt((mid ** 2).mean())) + 1e-9
        tail_ratio = tail / midr
    else:
        tail_ratio = 9.9

    return dict(voiced=round(voiced, 3), stab=round(stab, 3),
                low=round(low, 5), hf=round(hf, 4),
                tail=round(tail_ratio, 3),
                f0_med=round(float(np.median(v)), 1) if v.size else 0.0)


def judge(m):
    fails = []
    if m["voiced"] < TH["voiced_min"]:
        fails.append(f"有声率 {m['voiced']}<{TH['voiced_min']}")
    if m["stab"] > TH["f0_stab_max"]:
        fails.append(f"音高抖 {m['stab']}>{TH['f0_stab_max']}")
    if m["low"] > TH["low_max"]:
        fails.append(f"低频残留 {m['low']}>{TH['low_max']}")
    if m["tail"] > TH["reverb_max"]:
        fails.append(f"混响尾 {m['tail']}>{TH['reverb_max']}")
    if not (TH["hf_min"] <= m["hf"] <= TH["hf_max"]):
        fails.append(f"高频 {m['hf']} 越界")
    return (not fails), fails


# ── 主流程 ───────────────────────────────────────────────────────────────
def songs(only=None):
    if not SEP.is_dir():
        return []
    d = [p for p in SEP.iterdir() if p.is_dir() and (p / "vocals.wav").is_file()]
    if only:
        d = [p for p in d if p.name == only or p.name.startswith(only)]
    return sorted(d)


def run(only=None, dry=False):
    ss = songs(only)
    if not ss:
        print(f"❌ 找不到分离结果（{SEP}）")
        print("   先跑 demucs：diffsinger-env/Scripts/demucs.exe -n htdemucs_ft -d cpu --out _probe/hutao_sep <wav>")
        return 1
    outdir = OUT / "clips"
    outdir.mkdir(parents=True, exist_ok=True)

    all_rep, kept = [], 0
    for s in ss:
        voc = s / "vocals.wav"
        y, sr = load_mono(voc)
        print(f"\n=== {s.name}  {len(y)/sr/60:.1f} 分钟")
        if dry:
            segs = split_by_silence(y, sr)
            print(f"  预计切 {len(segs)} 段")
            continue
        segs = split_by_silence(y, sr)
        ok_n = 0
        for i, (a, b) in enumerate(segs):
            dur = (b - a) / sr
            if not (MIN_SEC <= dur <= MAX_SEC):
                continue
            clip = y[a:b]
            m = metrics(clip, sr)
            good, fails = judge(m)
            name = f"{s.name}_{i:03d}.wav"
            if good:
                import soundfile as sf
                dst = outdir / name
                sf.write(str(dst), clip.astype("float32"), sr, subtype="PCM_16")
                ok_n += 1
                kept += 1
                all_rep.append(dict(file=name, song=s.name, sec=round(dur, 2), **m))
            else:
                all_rep.append(dict(file=name, song=s.name, sec=round(dur, 2),
                                    **m, fails=fails))
        print(f"  切 {len(segs)} 段 → 通过 {ok_n} 段")

    if dry:
        return 0

    total_sec = sum(r["sec"] for r in all_rep if "fails" not in r)
    print(f"\n{'='*66}")
    print(f"入训练集 {kept} 段  {total_sec/60:.1f} 分钟 → {outdir}")
    # 音域分布
    f0s = [r["f0_med"] for r in all_rep if "fails" not in r and r["f0_med"] > 0]
    if f0s:
        a = np.array(f0s)
        print(f"音域 中位音高: p50={np.percentile(a,50):.0f}Hz "
              f"p90={np.percentile(a,90):.0f}Hz max={a.max():.0f}Hz")
        print(f"（对比：说话素材中位 359Hz，老模型上限 466Hz）")
    fails = [r for r in all_rep if "fails" in r]
    if fails:
        from collections import Counter
        c = Counter()
        for r in fails:
            for f in r["fails"]:
                c[f.split()[0]] += 1
        print(f"淘汰 {len(fails)} 段，主因: {dict(c.most_common(5))}")
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "dataset_report.json").write_text(
        json.dumps(all_rep, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"报告 → {OUT/'dataset_report.json'}")
    return 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--plan", action="store_true")
    ap.add_argument("--run", action="store_true")
    ap.add_argument("--song", default="")
    a = ap.parse_args()
    if a.run:
        return run(a.song or None, dry=False)
    return run(a.song or None, dry=True)


if __name__ == "__main__":
    sys.exit(main())
