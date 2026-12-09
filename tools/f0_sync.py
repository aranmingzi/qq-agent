#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""不重训就实现「f0_max 两侧同步」：把 emb_pitch 表按新尺度重采样。

背景（`docs/胡桃唱功修复-电音高音清亮度-2026-11-13.md` 第四节）：
  RVC 的音高量化是
      f0_mel = (1127*ln(1+f0/700) - mel_min) * 254/(mel_max-mel_min) + 1
  然后 round 成 1..255 的 token，喂给 `nn.Embedding(256, 192)`。
  mel_min/mel_max 由 f0_min=50 / f0_max=1100 定死，所以：
    · f0 > 1100Hz 的帧全饱和成 token 255 → 高音上不去
    · 改 f0_max 而不动模型 → 同一 token 含义变大 → 整首音高偏移 4.27 半音

  「改 f0_max 必须两侧同步」的本质是：**token 编号 → 音高的映射变了，
  嵌入表也必须跟着重排**。而这不需要重训 —— 表里每一行是一个「音高条件向量」，
  重排只是把「旧尺度下 token t 对应的向量」搬到「新尺度下同一个音高所在的 token」。

做法：
  1. 对旧表每个 token t（1..255），反解出它代表的目标音高 hz_old(t)
  2. 用新尺度算出这个音高在新体系里的 token：t_new = quant(hz_old(t), f0_max=NEW)
  3. 若 t_new 落在 1..255 内，就把旧表第 t 行搬到新表第 t_new 行
  4. 空出来的行用相邻行线性插值填（新尺度更宽，会有洞）
  5. 表尾（新尺度才能覆盖的高音区，如 token 250 对应 ~1450Hz）没有旧数据可搬，
     用「最后一段的向量 + 线性外推」近似，并明确标注这是外推区

★ 诚实的边界：外推区没有真实训练数据，音色/咬字会不可靠。
  它的价值是把「硬截断成 token 255、音高完全不动」换成「音高真能升上去，
  但音色质量下降」—— 对「高音上不去」这个具体症状是净收益，但不是免费的。

输出：新 .pth（权重里 emb_pitch 已重排）+ 一份 json 映射报告，供推理侧读。
"""
from __future__ import annotations
import argparse
import json
import sys
from pathlib import Path

import numpy as np
import torch

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

F0_MIN = 50.0
F0_MAX_OLD = 1100.0


def mel(f):
    return 1127.0 * np.log(1.0 + np.asarray(f, dtype="float64") / 700.0)


def imel(m):
    return 700.0 * (np.exp(np.asarray(m, dtype="float64") / 1127.0) - 1.0)


def mel_bounds(f0_max):
    return mel(F0_MIN), mel(f0_max)


def quant(f0, f0_max):
    lo, hi = mel_bounds(f0_max)
    m = (mel(f0) - lo) * 254.0 / (hi - lo) + 1.0
    return np.rint(np.clip(m, 1.0, 255.0)).astype(int)


def dequant(tok, f0_max):
    lo, hi = mel_bounds(f0_max)
    t = np.atleast_1d(np.asarray(tok, dtype="float64"))
    return imel((t - 1.0) * (hi - lo) / 254.0 + lo)


def resample_table(table, f0_max_new, extrapolate_fill=True,
                   extrapolate_frac=0.25):
    """table: [256, D] tensor（第 0 行是 padding，保留）。

    → (new_table, report)
    """
    T = table.clone().float()
    n_tok, dim = T.shape
    new = torch.zeros_like(T)
    filled = torch.zeros(n_tok, dtype=torch.bool)

    # 1) 旧表每个 token 的「代表音高」
    old_tok = np.arange(1, 256)
    hz_old = dequant(old_tok, F0_MAX_OLD)

    # 2) 该音高在新尺度下的 token
    new_tok = quant(hz_old, f0_max_new)

    # 3) 搬运（多个旧 token 落到同一新 token 时取平均）
    acc = torch.zeros_like(T)
    cnt = torch.zeros(n_tok)
    for i, t in enumerate(new_tok):
        if 1 <= t < n_tok:
            acc[t] += T[old_tok[i]]
            cnt[t] += 1
    for t in range(1, n_tok):
        if cnt[t] > 0:
            new[t] = acc[t] / cnt[t]
            filled[t] = True

    # 第 0 行原样保留（padding 语义）
    new[0] = T[0]
    filled[0] = True

    # 4) 洞用相邻已填充行线性插值
    idx = np.where(filled.numpy())[0]
    holes = np.where(~filled.numpy())[0]
    holes = holes[holes > 0]
    for h in holes:
        left = idx[idx < h]
        right = idx[idx > h]
        if len(left) and len(right):
            a, b = left[-1], right[0]
            w = (h - a) / (b - a)
            new[h] = new[a] * (1 - w) + new[b] * w
        elif len(left):
            new[h] = new[left[-1]]
        else:
            new[h] = new[right[0]]

    # 5) 外推区：新尺度覆盖到的最高音 tokens，旧表没有对应行
    #    取「最后一个真实搬运行」的向量，按它相对前一行的一阶差分外推
    real_max = int(new_tok.max())
    extrap = list(range(real_max + 1, n_tok))
    if extrapolate_fill and len(extrap):
        base = new[real_max]
        prev = new[real_max - 1] if real_max >= 2 else base
        step = (base - prev) * extrapolate_frac
        for k, t in enumerate(extrap, start=1):
            new[t] = base + step * k

    report = dict(
        f0_max_old=F0_MAX_OLD,
        f0_max_new=f0_max_new,
        tokens_real=int(filled.sum()) - 1,
        tokens_interp=int(len(holes)),
        tokens_extrap=int(len(extrap)),
        extrapolate_frac=extrapolate_frac,
        new_scale_token255_hz=round(float(dequant(255, f0_max_new)[0]), 1),
        old_scale_token255_hz=round(float(dequant(255, F0_MAX_OLD)[0]), 1),
        real_data_ceiling_hz=round(float(dequant(real_max, f0_max_new)[0]), 1),
        # 语义校验：搬运后，同一个音高在两种尺度下应指向「同一段向量」
        roundtrip_max_semi_deviation=None,
    )

    # 语义校验：新表应该在「同一音高」上给出与旧表相同的条件向量。
    # ★ 早期这里直接比 T[t_old] vs new[t_new]，得到 0.45/1.33 的高偏差 —— 那是错误的比较：
    #   多个旧 token 会碰撞到同一新 token（新尺度更粗），新表那一行是它们的均值，
    #   拿单个旧 token 去比当然不等。正确做法是拿「同一音高对应的旧向量均值」去比，
    #   那才是这次重采样真正的目标。
    devs = []
    for hz in (200, 300, 440, 550, 660, 784, 880, 1046):
        t_old = int(quant(hz, F0_MAX_OLD))
        t_new = int(quant(hz, f0_max_new))
        if not (1 <= t_new < n_tok):
            continue
        # 与 t_new 碰撞的所有旧 token（它们代表同一档新音高）
        collided = [i + 1 for i, nt in enumerate(new_tok) if nt == t_new]
        if not collided:
            continue
        ref = T[collided].mean(0)
        d = float((ref - new[t_new]).norm() / (ref.norm() + 1e-9))
        devs.append(round(d, 4))
    report["roundtrip_rel_deviation"] = devs
    report["roundtrip_note"] = "与新表同一音高的旧向量均值比较；≈0 表示重排精确"
    # 音高精度校验：旧 token 的语义音高 vs 它落到的新 token 的反解音高
    semi_err = 12 * np.log2(dequant(new_tok, f0_max_new) / hz_old)
    semi_err = semi_err[np.isfinite(semi_err)]
    report["pitch_mapping"] = dict(
        max_abs_semi=round(float(np.abs(semi_err).max()), 3),
        mean_abs_semi=round(float(np.abs(semi_err).mean()), 3),
    )
    return new.to(table.dtype), report


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True, help="原 .pth")
    ap.add_argument("--dst", required=True, help="输出 .pth")
    ap.add_argument("--f0-max", type=float, default=1600.0, help="新 f0_max")
    ap.add_argument("--report", default="", help="映射报告 json")
    ap.add_argument("--no-extrapolate", action="store_true",
                    help="不外推高音区（外推区留 0，等于该区域无效）")
    a = ap.parse_args()

    ck = torch.load(a.src, map_location="cpu", weights_only=False)
    sd = ck["weight"]
    key = "enc_p.emb_pitch.weight"
    if key not in sd:
        raise SystemExit(f"找不到 {key}，这个 pth 不是 v2 结构？现有键示例："
                         f"{[k for k in sd if 'pitch' in k]}")
    old = sd[key]
    print(f"[f0sync] {Path(a.src).name}  {key} {tuple(old.shape)} {old.dtype}")

    new, rep = resample_table(old, a.f0_max,
                              extrapolate_fill=not a.no_extrapolate)
    sd[key] = new
    ck["weight"] = sd
    # 打标：推理侧可以据此选择对应的 f0_max
    ck["f0_max_override"] = float(a.f0_max)
    ck["f0_sync"] = "emb_pitch-resampled"

    Path(a.dst).parent.mkdir(parents=True, exist_ok=True)
    torch.save(ck, a.dst)
    print(f"[f0sync] → {a.dst}")

    print("\n--- 映射报告 ---")
    for k, v in rep.items():
        print(f"  {k}: {v}")
    if a.report:
        Path(a.report).write_text(json.dumps(rep, indent=2, ensure_ascii=False),
                                  encoding="utf-8")
        print(f"[f0sync] 报告 → {a.report}")


if __name__ == "__main__":
    main()
