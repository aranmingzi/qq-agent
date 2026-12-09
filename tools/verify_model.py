#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""验收新训练模型：重点查「中低音有没有修好」+「高音有没有上去」。

## 为什么验收必须分音域

本轮训练的起因是中低音腰斩。如果只看「高音上去了没」，会得出错误结论 ——
偏偏高音是上一轮就解决的问题，中低音才是本轮的目标。

四个检查项：
  1. **中低音还原度**：拿 M1 档(260-350Hz)素材推理，输出音高是否跟得住输入
  2. **高音是否保住**：H1/H2 档素材，输出有没有被压回 466Hz
  3. **谱形距离**：输出 vs 源的 1/3 倍频程能量差（越小越像真人）
  4. **音域跟随**：逐帧 f0 的 log 相关（饱和模型会掉到 0.3 以下）

用法：
  python tools/verify_model.py --model hutao_bal
  python tools/verify_model.py --model hutao_bal --compare rvc/models/hutao.pth
"""
from __future__ import annotations

import argparse
import glob
import json
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
import soundfile as sf

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(r"C:\QQAgent")
PY = ROOT / "diffsinger-env" / "Scripts" / "python.exe"
INFER = ROOT / "diffsinger-hutao" / "rvc_inference.py"
OUTDIR = ROOT / "_probe" / "verify"

BANDS = [("L", 130, 260), ("M1", 260, 350), ("M2", 350, 466),
         ("H1", 466, 620), ("H2", 620, 830), ("H3", 830, 1700)]


def f0_pyin(p, fmin=80, fmax=1700):
    import librosa
    y, sr = sf.read(str(p), dtype="float32", always_2d=True)
    if y.ndim > 1:
        y = y.mean(1)
    if sr != 44100:
        y = librosa.resample(y, orig_sr=sr, target_sr=44100)
        sr = 44100
    y = y / (np.abs(y).max() + 1e-9)
    f, _, _ = librosa.pyin(y, fmin=fmin, fmax=fmax, sr=sr,
                           frame_length=2048, hop_length=441)
    return f


def band_of(hz):
    for n, lo, hi in BANDS:
        if lo <= hz < hi:
            return n
    return "H3" if hz >= 830 else "L"


def pick_inputs(per_band=2):
    """从 balanced 训练集里按档各挑几段做输入（已知它们的音高）。"""
    d = ROOT / "_rvc_train" / "dataset" / "hutao" / "balanced"
    fs = sorted(d.glob("*.wav"))
    cache = ROOT / "_probe" / "pitch_cache" / "balanced2.json"
    if not cache.is_file():
        cache = ROOT / "_probe" / "pitch_cache" / "balanced.json"
    db = {}
    if cache.is_file():
        db = json.loads(cache.read_text(encoding="utf-8"))
    buckets = {b[0]: [] for b in BANDS}
    for f in fs:
        hz = db.get(f.name, 0.0)
        if hz <= 0:
            continue
        buckets[band_of(hz)].append((hz, f))
    picked = []
    for b, _, _ in BANDS:
        items = sorted(buckets[b])[:per_band]
        picked += [(b, hz, f) for hz, f in items]
    return picked


def run_infer(model, src, dst, f0up=0):
    cmd = [str(PY), str(INFER), "--input", str(src), "--output", str(dst),
           "--model", model, "--f0up", str(f0up), "--device", "cpu"]
    r = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8",
                       errors="replace", cwd=str(ROOT / "diffsinger-hutao"))
    return dst.is_file() and dst.stat().st_size > 10000


def shape_dist(out, src):
    import librosa
    def third_oct(p):
        y, sr = sf.read(str(p), dtype="float32", always_2d=True)
        if y.ndim > 1:
            y = y.mean(1)
        if sr != 48000:
            y = librosa.resample(y, orig_sr=sr, target_sr=48000)
            sr = 48000
        y = y / (np.abs(y).max() + 1e-9)
        S = np.abs(librosa.stft(y, n_fft=4096, hop_length=1024)).mean(1) ** 2
        f = librosa.fft_frequencies(sr=sr, n_fft=4096)
        C = [50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000,
             1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000, 10000, 12500, 16000]
        out_ = {}
        for c in C:
            m = (f >= c / 2 ** (1 / 6)) & (f < c * 2 ** (1 / 6))
            out_[c] = float(S[m].sum()) if m.any() else 0.0
        tot = sum(out_.values()) + 1e-18
        return {c: max(v / tot, 1e-12) for c, v in out_.items()}
    a, b = third_oct(out), third_oct(src)
    d = [10 * np.log10(a[c] / b[c]) for c in a if b[c] > 1e-6 or a[c] > 1e-6]
    return dict(rms=round(float(np.sqrt(np.mean(np.square(d)))), 2),
                mx=round(float(np.max(np.abs(d))), 2))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default="hutao_bal")
    ap.add_argument("--per-band", type=int, default=2)
    ap.add_argument("--f0up", type=int, default=0)
    a = ap.parse_args()

    OUTDIR.mkdir(parents=True, exist_ok=True)
    picked = pick_inputs(a.per_band)
    if not picked:
        print("❌ 找不到验收素材")
        return 1

    print("=" * 88)
    print(f"验收模型 {a.model}   输入 {len(picked)} 段（按音域档各取 {a.per_band} 段）")
    print("=" * 88)
    print(f"{'档':<4}{'输入Hz':>8}{'输出Hz':>8}{'偏差st':>8}{'跟随':>7}{'有声':>6}"
          f"{'谱形RMS':>9}{'谱形max':>9}{'文件'}")
    print("-" * 88)

    rows = []
    for band, hz_in, src in picked:
        dst = OUTDIR / f"{a.model}_{band}_{src.stem}.wav"
        if not run_infer(a.model, src, dst, a.f0up):
            print(f"{band:<4}{hz_in:>8.0f}{'-':>8}{'-':>8}{'-':>9}{'-':>9}  推理失败")
            continue
        f_in = f0_pyin(src)
        f_out = f0_pyin(dst)
        n = min(len(f_in), len(f_out))
        vi, vo = f_in[:n], f_out[:n]
        # ★ 只在「两边都有声」的帧上算相关。
        #   早期版本用整段相关，静音帧（NaN 被排除后仍占分母）会把 corr 拉到 0.2 以下，
        #   看起来像「模型没学会」，实际是测法问题：L90 输入只有 24/271 帧有声，
        #   而输出 103/269 帧有声 —— 模型其实唱得比输入更实。
        m = np.isfinite(vi) & np.isfinite(vo)
        # ★ 默认值必须先给全：早期只在 if 分支里赋值，else 分支走到 rows.append
        #   会 UnboundLocalError。
        corr, hz_out, hz_in_med, semi_dev, voiced_ratio, best_shift = (
            float("nan"), 0.0, 0.0, 0.0, 0.0, 0)
        # 互相关：把输出与输入在 ±40 帧内对齐（RVC 有 ~几十 ms 的时延）
        best_shift, best_corr = 0, -2.0
        if m.sum() > 40:
            for sh in range(-40, 41, 2):
                # ★ 变量名不能用 a/b：外层 `a` 是 argparse 的 Namespace，
                #   早期版本在这里覆盖掉它，后面 a.model 就 AttributeError。
                ai = vi.copy(); bo = vo.copy()
                if sh > 0:
                    ai = ai[sh:]; bo = bo[:-sh] if sh else bo
                elif sh < 0:
                    ai = ai[:sh]; bo = bo[-sh:]
                mm = np.isfinite(ai) & np.isfinite(bo)
                if mm.sum() > 40:
                    c = float(np.corrcoef(np.log2(ai[mm]), np.log2(bo[mm]))[0, 1])
                    if c > best_corr:
                        best_corr, best_shift = c, sh
        if m.sum() > 40:
            corr = best_corr
            hz_out = float(np.median(vo[m]))
            hz_in_med = float(np.median(vi[m]))
            semi_dev = float(12 * np.log2(hz_out / hz_in_med)) if hz_in_med > 0 else 0.0
            voiced_ratio = float(m.sum() / len(vi))
        else:
            corr, hz_out, semi_dev, voiced_ratio = float("nan"), 0.0, 0.0, 0.0
        sd = shape_dist(dst, src)
        rows.append(dict(band=band, hz_in=round(hz_in_med, 0), hz_out=round(hz_out, 0),
                         semi_dev=round(semi_dev, 2), corr=round(corr, 3),
                         voiced=round(voiced_ratio, 2), shift=best_shift,
                         **sd, file=dst.name))
        r = rows[-1]
        print(f"{band:<4}{r['hz_in']:>8.0f}{r['hz_out']:>8.0f}{r['semi_dev']:>+8.1f}"
              f"{r['corr']:>7.3f}{r['voiced']:>6.2f}"
              f"{r['rms']:>9.2f}{r['mx']:>9.2f}  {r['file'][:28]}")

    print("-" * 88)
    if rows:
        m1 = [r for r in rows if r["band"] == "M1"]
        hi = [r for r in rows if r["band"] in ("H1", "H2", "H3")]
        print()
        print("分档汇总：")
        for lab, sel in (("中低音 M1", m1), ("高音 H1+", hi)):
            if not sel:
                continue
            print(f"  {lab:<10} 平均偏差 {np.mean([r['semi_dev'] for r in sel]):+.2f} 半音  "
                  f"平均跟随 {np.mean([r['corr'] for r in sel]):.3f}  "
                  f"平均谱形 {np.mean([r['rms'] for r in sel]):.2f}dB  "
                  f"({len(sel)} 段)")
        print()
        print("判读标准：")
        print("  跟随 >0.85 = 音高跟得住；<0.5 = 该档基本没学会")
        print("  谱形 <5dB = 接近真人；>8dB = 明显失真")
    (OUTDIR / f"verify_{a.model}.json").write_text(
        json.dumps(rows, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"\n报告 → {OUTDIR/('verify_'+a.model+'.json')}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
