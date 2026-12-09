#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""按训练预算挑选素材：在 CPU 上把「总 step 数」控制在可接受范围。

## 为什么需要这一步

RVC 的 epoch 是「过一遍全部数据」，所以：

    训练时间 ∝ 样本数 × epoch = 总 step 数

实测（32k / batch 1 / seg 6400 / CPU）：**每条样本 4.58 秒/epoch**。

全量合并集 1592 条 → 121 分钟/epoch → 30 epoch = **40 小时**。不可行。

但收敛看的是**总 step 数**，不是 epoch 数。所以正确做法是：
**在固定时间预算内，选总 step 数最多、且音域覆盖最全的那批素材。**

## 两种选法

1. `--budget-hours 18`（推荐）：按预算反算「条数 × epoch」，自动给方案
2. `--high-voice`：优先保留高音样本（+7 档、中位音高最高的 clean）
   —— 这是治「高音上不去」的关键，不能因为抽样把高音样本抽没了

用法：
  python tools/rvc_pick.py --budget-hours 18
  python tools/rvc_pick.py --high-voice --count 600
  python tools/rvc_pick.py --apply --count 600     # 真建 all_picked/ 目录
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import shutil
import sys
from pathlib import Path

import numpy as np

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(r"C:\QQAgent")
DS = ROOT / "_rvc_train" / "dataset" / "hutao"
SEC_PER_SAMPLE = 151.0 / 33.0      # 实测：每条样本每 epoch 的 CPU 秒数


def scan():
    out = []
    for tag in ("clean", "aug", "aug7"):
        d = DS / tag
        if not d.is_dir():
            continue
        for f in sorted(d.glob("*.wav")):
            out.append((tag, f))
    return out


def dur(p):
    import soundfile as sf
    try:
        return sf.info(str(p)).duration
    except Exception:
        return 0.0


def pick(count, high_voice=True, seed=1234):
    """选 count 条，优先保高音档，其余在 clean 里均匀抽。"""
    items = scan()
    clean = [(t, f) for t, f in items if t == "clean"]
    up = [(t, f) for t, f in items if t in ("aug", "aug7")]
    rng = np.random.default_rng(seed)

    chosen = []
    if high_voice:
        # 最多 40% 给高音档（aug7 全留，aug 抽一部分）—— 高音是稀缺资源
        hi_budget = int(count * 0.40)
        aug7 = [x for x in up if x[0] == "aug7"]
        aug = [x for x in up if x[0] == "aug"]
        take7 = aug7[:hi_budget]                      # +7 全留（只有 80 条）
        rest = hi_budget - len(take7)
        if rest > 0 and aug:
            idx = rng.choice(len(aug), size=min(rest, len(aug)), replace=False)
            take7 += [aug[i] for i in sorted(idx)]
        chosen += take7
    n_clean = max(0, count - len(chosen))
    if n_clean and len(clean) > n_clean:
        idx = rng.choice(len(clean), size=n_clean, replace=False)
        chosen += [clean[i] for i in sorted(idx)]
    else:
        chosen += clean
    # 还差就继续从 aug 补
    if len(chosen) < count:
        extra = [x for x in up if x not in chosen]
        chosen += extra[:count - len(chosen)]
    return chosen[:count]


def report(count, hours_budget=None):
    items = scan()
    print(f"当前数据集 {len(items)} 条（clean/aug/aug7）")
    print(f"实测基准 每条 {SEC_PER_SAMPLE:.2f} 秒/epoch（32k, batch 1, seg 6400, CPU）")
    print()
    print("%-16s %6s %10s %9s %9s" % ("方案", "条数", "分钟/epoch", "30ep(时)", "总step(万)"))
    for name, n in (("全量 1592", len(items)), ("全量 clean", 506),
                    ("推荐 %d" % count, count)):
        pe = n * SEC_PER_SAMPLE / 60
        print("%-16s %6d %10.1f %9.1f %9.1f"
              % (name, n, pe, pe * 30 / 60, n * 30 / 1e4))
    if hours_budget:
        max_n = int(hours_budget * 3600 / (SEC_PER_SAMPLE * 30))
        print()
        print(f"预算 {hours_budget} 小时 / 30 epoch → 最多 {max_n} 条")
        print(f"预算 {hours_budget} 小时 / 20 epoch → 最多 {int(hours_budget*3600/(SEC_PER_SAMPLE*20))} 条")


def apply(count, high_voice, out_name="all_picked"):
    dst = DS / out_name
    dst.mkdir(parents=True, exist_ok=True)
    chosen = pick(count, high_voice)
    n, total = 0, 0.0
    for tag, f in chosen:
        t = dst / f"{tag}_{f.name}"
        if not t.is_file():
            shutil.copy2(f, t)
        n += 1
        total += dur(f)
    print(f"✅ {dst}  {n} 条  {total/60:.1f} 分钟")
    tags = {}
    for tag, _ in chosen:
        tags[tag] = tags.get(tag, 0) + 1
    print(f"   构成：{tags}")
    per_ep = n * SEC_PER_SAMPLE / 60
    print(f"   预计 {per_ep:.1f} 分钟/epoch；30 epoch ≈ {per_ep*30/60:.1f} 小时")
    rep = dict(count=n, minutes=round(total/60, 1), tags=tags,
               min_per_epoch=round(per_ep, 1), dir=str(dst))
    (DS / f"{out_name}_report.json").write_text(
        json.dumps(rep, indent=2, ensure_ascii=False), encoding="utf-8")
    return dst


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--count", type=int, default=600)
    ap.add_argument("--budget-hours", type=float, default=0,
                    help="给定时按预算反算 count（按 30 epoch 算）")
    ap.add_argument("--high-voice", action="store_true", default=True)
    ap.add_argument("--no-high-voice", dest="high_voice", action="store_false")
    ap.add_argument("--apply", action="store_true")
    a = ap.parse_args()

    count = a.count
    if a.budget_hours:
        count = int(a.budget_hours * 3600 / (SEC_PER_SAMPLE * 30))
        print(f"[budget] {a.budget_hours}h / 30ep → {count} 条")
    if a.apply:
        apply(count, a.high_voice)
    else:
        report(count, a.budget_hours or None)
        print()
        print(f"（用 --apply --count {count} 真建目录）")


if __name__ == "__main__":
    sys.exit(main())
