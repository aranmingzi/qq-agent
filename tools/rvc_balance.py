#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""按音域分档配平：中低音补量、高音保底、总量可控。

## 要解决的问题（实测，`tools/pitch_bands.py`）

1:1 混合后，说话最自然的 M1 档（260-350Hz，也是胡桃本音）从 53.7% **腰斩到 26.9%**。
模型在这一档的 `emb_pitch` 行拿不到足够梯度 → 中低音唱得虚、不像本人。

根因是第三轮抽说话素材时用了「优先弹音高最高的 40%」（`--high-voice`），
把中低音段挤掉了。本轮改成**分档配额**：每档定最低占比，按配额抽。

## 候选池（不能只用 clean 一个）

| 池 | 段数 | 音域特点 | 用途 |
|---|---|---|---|
| `clean` | 506 | M1 54% / M2 36% | 中低音主力 |
| `aug`（±2/±4） | 1006 | M2 60% / H1 24% | 补 M2/H1 |
| `aug7`（+7） | 80 | **H2 54% / H1 29% / H3 17%** | **高音唯一来源** |
| `sing` | 206 | M2 51% / H1 11% | 唱歌方式，全留 |

★ 关键发现（差点漏掉）：**高音 H2/H3 的候选池里，`clean` 只有 2+10 段，
完全凑不出配额。真正撑起高音的是 `aug7` 那 80 条 +7 变调样本**。
所以配平必须跨池抽，不能只在 clean 里挑。

## 配额（占说话侧段数）

按「角色本音区优先」设计：

| 档 | Hz | 配额 | 理由 |
|---|---|---|---|
| L | 130-260 | 5% | 多了拖低音高感知 |
| **M1** | **260-350** | **35%** | **本音区，修腰斩**（原始 54% → 目标 35% 已够） |
| **M2** | **350-466** | **28%** | 老模型上限所在，唱到 466 的关键 |
| H1 | 466-620 | 15% | 学「上得去」 |
| H2 | 620-830 | 12% | 高音，靠 aug7 |
| H3 | 830-1700 | 5% | 极高，只要一点点（合成感强） |

用法：
  python tools/rvc_balance.py --plan
  python tools/rvc_balance.py --apply --total 620
  python tools/rvc_balance.py --apply --total 620 --no-dry
"""
from __future__ import annotations

import argparse
import json
import random
import shutil
import sys
from pathlib import Path

import numpy as np
import soundfile as sf

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(r"C:\QQAgent")
DS = ROOT / "_rvc_train" / "dataset" / "hutao"
OUT = DS / "balanced"
CACHE = ROOT / "_probe" / "pitch_cache"
SEC_PER_CLIP = 4.44

# 候选池：(目录名, 是否参与配额竞争)
POOLS = [
    ("clean", True),
    ("dry", True),        # 49.8 分钟纯干声（从 B 站「全网最全胡桃干声」分离）
    ("aug", True),
    ("aug7", True),
    ("sing", False),      # 唱歌全留，不参与配额
]

BANDS = [
    ("L", 130, 260),
    ("M1", 260, 350),
    ("M2", 350, 466),
    ("H1", 466, 620),
    ("H2", 620, 830),
    ("H3", 830, 1700),
]

QUOTA = {"L": 0.05, "M1": 0.35, "M2": 0.28, "H1": 0.15, "H2": 0.12, "H3": 0.05}


def pitch_of(p: Path) -> float:
    cf = CACHE / f"{p.parent.name}.json"
    if cf.is_file():
        try:
            db = json.loads(cf.read_text(encoding="utf-8"))
            if p.name in db:
                return float(db[p.name])
        except Exception:
            pass
    import librosa
    try:
        y, sr = sf.read(str(p), dtype="float32", always_2d=True)
        if y.ndim > 1:
            y = y.mean(1)
        if len(y) < sr * 0.4:
            return 0.0
        y = y / (np.abs(y).max() + 1e-9)
        f, _, _ = librosa.pyin(y, fmin=80, fmax=1700, sr=sr,
                               frame_length=2048, hop_length=512)
        v = f[np.isfinite(f)]
        return float(np.median(v)) if v.size > 10 else 0.0
    except Exception:
        return 0.0


def band_of(hz: float):
    if hz <= 0:
        return None
    for name, lo, hi in BANDS:
        if lo <= hz < hi:
            return name
    return "H3" if hz >= BANDS[-1][2] else "L"


def build_index(pools, sing_ratio: float = 1.0, seed: int = 1234):
    """→ {band: [(hz, path, pool)], sing: [path]}"""
    groups = {b[0]: [] for b in BANDS}
    sing = []
    for name, in_quota in pools:
        d = DS / name
        if not d.is_dir():
            continue
        fs = sorted(d.glob("*.wav"))
        if not fs:
            continue
        print(f"  索引 {name}: {len(fs)} 段")
        for i, f in enumerate(fs, 1):
            hz = pitch_of(f)
            b = band_of(hz)
            if not in_quota:
                sing.append(f)
            elif b:
                groups[b].append((hz, f, name))
            if i % 200 == 0:
                print(f"    {i}/{len(fs)}")
    # ★ sing_ratio < 1 时抽样唱歌集：唱歌段 M1 只有 26%，硬全留会把整体 M1 拉低
    #   （实测：说话配额 35% + 唱歌 206 段 → 整体只有 33.1%）。
    #   想让中低音更足，就降 sing_ratio（代价是唱歌方式学得少些）。
    if sing and sing_ratio < 1.0:
        k = max(1, int(len(sing) * sing_ratio))
        rng = random.Random(seed)
        sing = rng.sample(sing, k)
    return groups, sing


def allocate(n_speech: int, groups):
    want = {b: int(round(n_speech * q)) for b, q in QUOTA.items()}
    got, deficit = {}, 0
    for b in QUOTA:
        avail = len(groups.get(b, []))
        take = min(want[b], avail)
        got[b] = take
        deficit += want[b] - take
    if deficit > 0:
        # 缺口匀给还有余量的档（配额大的优先）
        for b in sorted(QUOTA, key=lambda x: -QUOTA[x]):
            if deficit <= 0:
                break
            avail = len(groups.get(b, [])) - got[b]
            if avail > 0:
                add = min(avail, deficit)
                got[b] += add
                deficit -= add
    return got, deficit


def plan(n_speech: int, pools, sing_ratio: float = 1.0, seed: int = 1234):
    print("=" * 80)
    print("分档配平")
    print("=" * 80)
    groups, sing = build_index(pools, sing_ratio, seed)
    got, deficit = allocate(n_speech, groups)
    print()
    print(f"{'档':<5}{'Hz':<14}{'配额':>6}{'目标':>6}{'候选':>6}  候选来源")
    print("-" * 80)
    for b, lo, hi in BANDS:
        items = groups.get(b, [])
        srcs = {}
        for _, _, s in items:
            srcs[s] = srcs.get(s, 0) + 1
        tag = "  ".join(f"{k}:{v}" for k, v in sorted(srcs.items(), key=lambda x: -x[1]))
        print(f"{b:<5}{f'{lo}-{hi}':<14}{QUOTA[b]*100:>5.0f}%{got[b]:>6}{len(items):>6}  {tag or '-'}")
    print("-" * 80)
    tot = len(sing) + sum(got.values())
    print(f"唱歌(全留) {len(sing)} + 配额选中 {sum(got.values())} = {tot} 段"
          + (f"（缺口 {deficit}）" if deficit else ""))
    pe = tot * SEC_PER_CLIP / 60
    print(f"预计 {pe:.1f} 分钟/epoch → 10ep {pe*10/60:.1f}h / 15ep {pe*15/60:.1f}h")
    return groups, sing, got, deficit


def apply(n_speech: int, seed: int, pools, sing_ratio: float = 1.0):
    groups, sing, got, deficit = plan(n_speech, pools, sing_ratio, seed)
    print(f"唱歌段数 {len(sing)}（sing_ratio={sing_ratio}）")
    if not sing and not any(got.values()):
        print("❌ 没有任何候选素材")
        return 1
    rng = random.Random(seed)
    if OUT.is_dir():
        for f in OUT.glob("*.wav"):
            f.unlink()
    OUT.mkdir(parents=True, exist_ok=True)

    total, n = 0.0, 0
    for f in sing:
        shutil.copy2(f, OUT / f"sing_{f.name}")
        total += sf.info(str(f)).duration
        n += 1
    for b in QUOTA:
        items = groups.get(b, [])
        k = got[b]
        if not items or k <= 0:
            continue
        for _, f, src in rng.sample(items, min(k, len(items))):
            shutil.copy2(f, OUT / f"sp_{src}_{f.name}")
            total += sf.info(str(f)).duration
            n += 1

    pe = n * SEC_PER_CLIP / 60
    rep = dict(total=n, sing=len(sing), speech=n - len(sing),
               minutes=round(total / 60, 1), seed=seed,
               quota=QUOTA, got=got, deficit=deficit,
               min_per_epoch=round(pe, 1))
    (DS / "balanced_report.json").write_text(
        json.dumps(rep, indent=2, ensure_ascii=False), encoding="utf-8")
    print()
    print(f"✅ {OUT}  {n} 段  {total/60:.1f} 分钟  预计 {pe:.1f} 分钟/epoch")
    return 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--plan", action="store_true")
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--total", type=int, default=620)
    ap.add_argument("--seed", type=int, default=1234)
    ap.add_argument("--no-dry", action="store_true", help="不含 dry（49.8min 干声）")
    ap.add_argument("--sing-ratio", type=float, default=1.0,
                    help="唱歌段保留比例 0~1；<1 可提高整体 M1 占比（代价：唱歌学得少）")
    a = ap.parse_args()
    pools = [p for p in POOLS if not (a.no_dry and p[0] == "dry")]
    if a.apply:
        return apply(a.total, a.seed, pools, a.sing_ratio)
    plan(a.total, pools, a.sing_ratio, a.seed)
    return 0


if __name__ == "__main__":
    sys.exit(main())
