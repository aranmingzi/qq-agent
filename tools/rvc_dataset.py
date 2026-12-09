#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""RVC 重训落地：阶段 1 —— 素材准备 + 扩音域数据增强。

要解决的问题（前两轮实测结论）：
  · 胡桃模型稳定发声上限 466Hz（A#4），源曲 p99 常到 770~900Hz → 高音上不去
  · 换音色前只能靠 pitch_fit 折八度兜底（听感是「降调唱」），不是真唱上去

真解：训练集里必须有**连续覆盖到目标最高音**的样本（RVC-Boss 原话：
「训练集内需要带高音数据」）。胡桃原始素材 47.1min / 567 条，
但那是**说话**语料，音域本来就窄 —— 直接喂进去，模型学不到高音。

本脚本干两件事：
  A. 清洗：导出 16bit/单声道/44.1k wav 到干净目录，剔除异常短/长/静音
  B. 扩音域：对素材做 ±2、±4 半音的变调复制（音高变、时长守恒），
     只保留「原本已在自己音域上沿」的片段做升调 —— 让模型见到高音样本，
     又不用把整批素材都扭曲一遍（整批 shift 会让低音区音色也漂）

★ 为什么不整批 shift：±4 半音会把每个音的共振峰一起搬走，模型的「音色」
  跟着变；只对已在高位的片段升调，漂移集中在模型最缺的那一档，
  低音区保持原样 —— 这是净收益。

半音↔倍率（ffmpeg asetrate+atempo，实测时长守恒）：
  -4 = 0.793701/1.259921   -2 = 0.890899/1.122462   -1 = 0.943874/1.059463
  +1 = 1.059463/0.943874   +2 = 1.122462/0.890899   +3 = 1.189207/0.840896
  +4 = 1.259921/0.793701

用法：
  python tools/rvc_dataset.py --plan                 # 只统计，看会产出什么
  python tools/rvc_dataset.py --run                  # 真跑（清洗 + 增强）
  python tools/rvc_dataset.py --run --shifts 2,4     # 只扩 +2/+4
  python tools/rvc_dataset.py --run --no-augment     # 只清洗不增强
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import numpy as np

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(r"C:\QQAgent")
SRC_ROOT = Path(r"E:\AnimeWwiseData\Out\genshin")
OUT = ROOT / "_rvc_train" / "dataset" / "hutao"
TARGET_SR = 44100
# 高音判据：片段自身 f0 的 p90 超过这个值，就算「已在音域上沿」，值得升调复制
HIGH_P90_HZ = 380.0
# 目标：训练集要能覆盖到的最高音（扩音域后）
TARGET_TOP_HZ = 900.0

SEMI_RATE = {
    -4: (0.793701, 1.259921), -3: (0.840896, 1.189207), -2: (0.890899, 1.122462),
    -1: (0.943874, 1.059463), 1: (1.059463, 0.943874), 2: (1.122462, 0.890899),
    3: (1.189207, 0.840896), 4: (1.259921, 0.793701),
}


def sh(cmd, **kw):
    return subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8",
                          errors="replace", **kw)


def ffmpeg():
    return shutil.which("ffmpeg") or "ffmpeg"


# ── 素材扫描 ─────────────────────────────────────────────────────────────
def scan():
    items = []
    for dp, _, fs in os.walk(SRC_ROOT):
        if "hutao" not in dp.lower():
            continue
        for f in fs:
            if f.lower().endswith(".wav"):
                items.append(Path(dp) / f)
    return sorted(items)


def probe(p):
    import soundfile as sf
    try:
        i = sf.info(str(p))
        # 峰值粗判（只读前 2 秒，避免扫全盘）
        y, sr = sf.read(str(p), frames=int(i.samplerate * 2), dtype="float32",
                        always_2d=True)
        peak = float(np.abs(y).max()) if y.size else 0.0
        return dict(dur=i.duration, sr=i.samplerate, ch=i.channels, peak=peak)
    except Exception as e:
        return dict(err=str(e))


def f0_p90(p, fmin=65, fmax=1200):
    """片段 f0 的 p90，用来判断它是否已在音域上沿。"""
    import librosa
    import soundfile as sf
    try:
        y, sr = sf.read(str(p), dtype="float32", always_2d=True)
        if y.ndim > 1:
            y = y.mean(1)
        if len(y) < sr * 0.4:
            return 0.0
        y = y / (np.abs(y).max() + 1e-9)
        f = librosa.yin(y, fmin=fmin, fmax=fmax, sr=sr, frame_length=1024,
                        hop_length=256)
        v = f[(f > 0) & np.isfinite(f)]
        return float(np.percentile(v, 90)) if v.size > 10 else 0.0
    except Exception:
        return 0.0


# ── 清洗 ─────────────────────────────────────────────────────────────────
def clean_one(src, dst):
    """统一成 44.1k / 单声道 / 16bit，去直流、轻高通。"""
    cmd = [ffmpeg(), "-y", "-hide_banner", "-loglevel", "error", "-i", str(src),
           "-af", "highpass=f=60,dynaudnorm=f=200:g=5",
           "-ar", str(TARGET_SR), "-ac", "1", "-c:a", "pcm_s16le", str(dst)]
    r = sh(cmd)
    return r.returncode == 0 and dst.is_file()


def shift_one(src, dst, semi):
    """变调不变速：asetrate 改采样率→音高变，aresample 回 44.1k，atempo 补时长。"""
    a, b = SEMI_RATE[semi]
    af = f"asetrate={int(TARGET_SR*a)},aresample={TARGET_SR},atempo={b}"
    cmd = [ffmpeg(), "-y", "-hide_banner", "-loglevel", "error", "-i", str(src),
           "-af", af, "-ar", str(TARGET_SR), "-ac", "1",
           "-c:a", "pcm_s16le", str(dst)]
    r = sh(cmd)
    return r.returncode == 0 and dst.is_file()


# ── 主流程 ───────────────────────────────────────────────────────────────
def plan(items):
    print(f"扫描到胡桃素材 {len(items)} 个 wav")
    rows = []
    for p in items:
        info = probe(p)
        if "err" in info:
            continue
        if info["dur"] < 1.0 or info["dur"] > 20.0:
            continue
        if info["peak"] < 0.02:
            continue
        rows.append((p, info))
    print(f"通过时长/电平筛选 {len(rows)} 个，总时长 "
          f"{sum(r[1]['dur'] for r in rows)/60:.1f} 分钟")
    return rows


def run(shifts, augment=True, workers=1):
    items = scan()
    rows = plan(items)
    if not rows:
        print("❌ 没有可用素材")
        return 1

    clean_dir = OUT / "clean"
    aug_dir = OUT / "aug"
    clean_dir.mkdir(parents=True, exist_ok=True)
    aug_dir.mkdir(parents=True, exist_ok=True)

    kept, failed = [], 0
    for i, (p, info) in enumerate(rows, 1):
        dst = clean_dir / f"hutao_{i:04d}.wav"
        if dst.is_file() and dst.stat().st_size > 1000:
            kept.append(dst)
            continue
        if clean_one(p, dst):
            kept.append(dst)
        else:
            failed += 1
        if i % 50 == 0:
            print(f"  清洗 {i}/{len(rows)} ...")
    print(f"[clean] ✅ {len(kept)} 个 → {clean_dir}（失败 {failed}）")

    if not augment or not shifts:
        return summarize(clean_dir, aug_dir, [])

    # 找出「已在音域上沿」的片段做升调
    print(f"[aug] 测各片段 f0 p90（判据 >{HIGH_P90_HZ}Hz 值得升调）")
    highs = []
    for i, p in enumerate(kept, 1):
        v = f0_p90(p)
        if v >= HIGH_P90_HZ:
            highs.append((p, v))
        if i % 30 == 0:
            print(f"  量音高 {i}/{len(kept)} ...")
    print(f"[aug] 高音片段 {len(highs)}/{len(kept)}")

    made = []
    for p, v in highs:
        for s in shifts:
            dst = aug_dir / f"{p.stem}_up{s}.wav"
            if dst.is_file() and dst.stat().st_size > 1000:
                made.append((dst, s))
                continue
            if shift_one(p, dst, s):
                made.append((dst, s))
    print(f"[aug] ✅ 生成 {len(made)} 个变调样本 → {aug_dir}")

    # 校验：升调后的实际音高是否真的上去了
    verify = []
    for dst, s in made[:20]:
        got = f0_p90(dst)
        verify.append(dict(file=dst.name, semi=s, p90_hz=round(got, 1)))
    if verify:
        print(f"\n[aug] 抽查 {len(verify)} 个变调样本的实际音高：")
        for r in verify[:8]:
            print(f"  +{r['semi']} 半音  p90={r['p90_hz']}Hz  {r['file']}")
    return summarize(clean_dir, aug_dir, verify)


def summarize(clean_dir, aug_dir, verify):
    import soundfile as sf
    def total(d):
        t = n = 0
        for f in d.glob("*.wav"):
            try:
                i = sf.info(str(f)); t += i.duration; n += 1
            except Exception:
                pass
        return n, t
    nc, tc = total(clean_dir)
    na, ta = total(aug_dir)
    print(f"\n{'='*60}")
    print(f"清洗集   {nc} 个  {tc/60:.1f} 分钟")
    print(f"增强集   {na} 个  {ta/60:.1f} 分钟")
    print(f"合计     {nc+na} 个  {(tc+ta)/60:.1f} 分钟")
    print(f"RVC 推荐 10~50 分钟；{'✅ 达标' if (tc+ta)/60 >= 10 else '⚠ 偏少'}")
    rep = dict(clean=nc, clean_min=round(tc/60, 1), aug=na, aug_min=round(ta/60, 1),
               verify=verify)
    (OUT / "dataset_report.json").write_text(
        json.dumps(rep, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"报告 → {OUT/'dataset_report.json'}")
    return 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--plan", action="store_true")
    ap.add_argument("--run", action="store_true")
    ap.add_argument("--no-augment", action="store_true")
    ap.add_argument("--shifts", default="2,4", help="要扩的半音，逗号分隔")
    a = ap.parse_args()
    shifts = [int(x) for x in a.shifts.split(",") if x.strip()] if a.shifts else []
    if a.plan or not a.run:
        plan(scan())
        return 0
    return run(shifts, augment=not a.no_augment)


if __name__ == "__main__":
    sys.exit(main())
