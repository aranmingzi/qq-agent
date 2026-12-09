#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""按 1:1 混合「唱歌素材」与「说话素材」，生成混合训练集。

## 为什么混合

两份素材各有各的毛病，混起来互相补：

| 素材 | 强项 | 弱项 |
|---|---|---|
| 说话（472 段 / 41.4 分钟） | 音色干净、咬字清晰 | **没有唱歌的连贯气流与颤音**，唱出来像念 |
| 唱歌（206 段 / 13.4 分钟） | 有乐句、气口、颤音、高音 | **是 AI 调音作品**，混响/和声残留、音色有合成感 |

纯唱歌训练出来的模型会把「AI 感」和「混响」一起学进去；
纯说话训练出来的模型唱起来发硬。1:1 是目前手上最平衡的组合。

## 「1:1」按什么算 —— 必须是条数，不是时长

- 按时长：唱歌 13.4 分钟 → 说话只配 13.4 分钟 ≈ 152 段
- 按条数：唱歌 206 段 → 说话配 206 段（约 18.2 分钟）

**选条数**。RVC 的每个 epoch 是「过一遍全部片段」，每条样本无论多长都只贡献
一次梯度。按条数配平，模型对两类素材的学习机会才真正相同；
按时长配会让长段（说话平均 5.3s）压制短段（唱歌平均 3.9s）。

## 抽样策略（不能纯随机）

- **唱歌全留 206 段** —— 它本来就少，而且是高音的唯一来源
- **说话抽 206 段**，但必须**按音高分层抽**：优先保 p90 高的段，
  否则随机抽样可能把少数高音段抽没了，混合后音域反而退化

用法：
  python tools/rvc_mix.py --plan                  # 只看方案与耗时
  python tools/rvc_mix.py --apply                 # 真建 mixed/ 目录
  python tools/rvc_mix.py --apply --seed 7        # 换随机种子（可复现）
"""
from __future__ import annotations

import argparse
import json
import shutil
import sys
from pathlib import Path

import numpy as np

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(r"C:\QQAgent")
DS = ROOT / "_rvc_train" / "dataset" / "hutao"
SING = DS / "sing"
SPEECH = DS / "all_picked"
OUT = DS / "mixed"
SEC_PER_CLIP = 4.44      # 实测：每切片每 epoch 的 CPU 秒数（第三/四轮一致）


def wavs(d: Path):
    return sorted(d.glob("*.wav")) if d.is_dir() else []


def dur(p: Path) -> float:
    import soundfile as sf
    try:
        return sf.info(str(p)).duration
    except Exception:
        return 0.0


def p90_hz(p: Path) -> float:
    """粗测片段的音高 p90，用于分层抽样。"""
    import librosa
    import soundfile as sf
    try:
        y, sr = sf.read(str(p), dtype="float32", always_2d=True)
        if y.ndim > 1:
            y = y.mean(1)
        if len(y) < sr * 0.4:
            return 0.0
        y = y / (np.abs(y).max() + 1e-9)
        f, _, _ = librosa.pyin(y, fmin=80, fmax=1600, sr=sr,
                               frame_length=2048, hop_length=512)
        v = f[np.isfinite(f)]
        return float(np.percentile(v, 90)) if v.size > 10 else 0.0
    except Exception:
        return 0.0


def pick_speech(n: int, seed: int = 1234, high_first: float = 0.30):
    """从说话集抽 n 段：先保音高最高的 high_first 比例，其余随机。"""
    pool = wavs(SPEECH)
    if not pool:
        return []
    if len(pool) <= n:
        return pool
    rng = np.random.default_rng(seed)
    print(f"  量 {len(pool)} 段说话素材的音高（分层抽样用）…")
    scored = []
    for i, f in enumerate(pool, 1):
        scored.append((p90_hz(f), f))
        if i % 100 == 0:
            print(f"    {i}/{len(pool)}")
    scored.sort(key=lambda x: -x[0])

    n_high = int(n * high_first)
    high = [f for _, f in scored[:n_high]]
    rest = [f for _, f in scored[n_high:]]
    k = n - len(high)
    idx = rng.choice(len(rest), size=min(k, len(rest)), replace=False)
    picked = high + [rest[i] for i in sorted(idx)]
    order = {f: i for i, f in enumerate(pool)}
    picked.sort(key=lambda f: order.get(f, 0))
    return picked[:n]


def report():
    s, sp = wavs(SING), wavs(SPEECH)
    sd = [dur(f) for f in s]
    pd = [dur(f) for f in sp]
    print("=" * 68)
    print("1:1 混合方案")
    print("=" * 68)
    print(f"唱歌集 {len(s):>4} 段  {sum(sd)/60:>6.1f} 分钟  平均 {np.mean(sd):.1f}s")
    print(f"说话集 {len(sp):>4} 段  {sum(pd)/60:>6.1f} 分钟  平均 {np.mean(pd):.1f}s")
    print()
    n_sing = len(s)
    for label, n_sp in (("按条数 1:1", n_sing), ("按时长 1:1", int(sum(sd)/np.mean(pd)))):
        tot = n_sing + n_sp
        pe = tot * SEC_PER_CLIP / 60
        print(f"  {label:<12} 唱歌{n_sing:>4} + 说话{n_sp:>4} = {tot:>4} 段  "
              f"{pe:>5.1f} 分钟/epoch  → 20ep {pe*20/60:.1f}h  30ep {pe*30/60:.1f}h")
    print()
    print("推荐「按条数 1:1」：RVC 每个 epoch 过一遍全部片段，每条只贡献一次梯度，")
    print("按条数配平才是真正的等权；按时长配会让长段（说话 5.3s）压制短段（唱歌 3.9s）。")


def apply(n_speech: int | None, seed: int):
    s = wavs(SING)
    if not s:
        print(f"❌ 唱歌集为空：{SING}")
        return 1
    n = n_speech or len(s)
    print(f"[mix] 唱歌 {len(s)} 段（全留）+ 说话 {n} 段（分层抽）")
    sp = pick_speech(n, seed)
    if not sp:
        print(f"❌ 说话集为空：{SPEECH}")
        return 1

    if OUT.is_dir():
        for f in OUT.glob("*.wav"):
            f.unlink()
    OUT.mkdir(parents=True, exist_ok=True)

    total, kept = 0.0, 0
    for f in s:
        shutil.copy2(f, OUT / f"sing_{f.name}")
        total += dur(f)
        kept += 1
    for f in sp:
        shutil.copy2(f, OUT / f"speech_{f.name}")
        total += dur(f)
        kept += 1

    pe = kept * SEC_PER_CLIP / 60
    rep = dict(sing=len(s), speech=len(sp), total=kept,
               minutes=round(total/60, 1), seed=seed,
               min_per_epoch=round(pe, 1),
               hours_20ep=round(pe*20/60, 1), hours_30ep=round(pe*30/60, 1),
               dir=str(OUT))
    (DS / "mixed_report.json").write_text(
        json.dumps(rep, indent=2, ensure_ascii=False), encoding="utf-8")
    print()
    print(f"✅ {OUT}")
    print(f"   唱歌 {len(s)} + 说话 {len(sp)} = {kept} 段  {total/60:.1f} 分钟")
    print(f"   预计 {pe:.1f} 分钟/epoch → 20ep {pe*20/60:.1f}h / 30ep {pe*30/60:.1f}h")
    print(f"   报告 → {DS/'mixed_report.json'}")
    return 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--plan", action="store_true")
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--speech", type=int, default=0, help="说话段数（默认=唱歌段数）")
    ap.add_argument("--seed", type=int, default=1234)
    a = ap.parse_args()
    if a.apply:
        return apply(a.speech or None, a.seed)
    report()
    return 0


if __name__ == "__main__":
    sys.exit(main())
