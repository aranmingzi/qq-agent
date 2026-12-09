#!/usr/bin/env python3
# -*- coding: utf-8 -*-
r"""按「真实感 + 带宽 + 音高覆盖」筛训练素材，而不是按音高配额配平。

## 为什么要另写一个（和 rvc_balance.py 的区别）

`tools/rvc_balance.py` 解决的是**音域配平**（M1 腰斩），按 Hz 分档配额抽。
它的 `DS = _rvc_train/dataset/hutao` 目录**已随 _rvc_train 删除失效**，
而且它完全不看音质 —— 一条噪声大的素材和高保真素材在它眼里权重一样。

这个脚本解决的是**音质提纯**：从现有 `voice-sets/hutao/raw`（1040 条 / 89 分钟）
里按客观指标筛出「平铺谱够脏、带宽够宽」的子集重训。

## 指标为什么是这两个（2026-11-18 电音修复时定下来的）

| 指标 | 量的什么 | 判据依据 |
|---|---|---|
| `flat` | 帧级谱平坦度中位（几何均值/算术均值） | 源干声 0.23~0.34，RVC 输出只有 0.13 —— **差距就是"太干净"的电音味**。太低的素材喂进去等于固化缺陷 |
| `roll99` | 99% 能量滚降频率 | 现有素材 med 9093Hz；跑 32k 模型时 Nyquist=16k，素材本身 9k 以上有能量才学得到 |
| `hi523` | f0 > 523Hz（C5）的帧占比 | 红昭愿/牵丝戏高音段在 500~800Hz，现有素材只有 5.5% |

## 已知陷阱

1. **flatness 必须在原始采样率上算**。重采样到 22050 会把源从 0.2367 抬到 0.4352，
   结论全反。
2. **RMVPE 只吃 16k**，且内部 mel 提取器固定 hop 160（10ms）。
3. `mel` 包络的低频段可能算到空区间 → 强制 `idx[j] = max(idx[j], idx[j-1]+1)`。
4. 帧级 flatness 用中位数而不是均值：一段里如果有半段静音，均值会被拉低。

用法：
  python tools/rvc_quality.py --scan                  # 全量扫描，写 cache
  python tools/rvc_quality.py --plan                  # 看分布与各阈值能筛出多少
  python tools/rvc_quality.py --plan --flat-min 0.30 --roll-min 9000
  python tools/rvc_quality.py --apply --flat-min 0.30 --roll-min 9000 --out C:/QQAgent/_probe/quality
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
RAW = ROOT / "voice-sets" / "hutao" / "raw"
CACHE = ROOT / "_probe" / "quality_cache.json"
RMVPE_PATH = ROOT / "rvc" / "pretrain" / "rmvpe" / "rmvpe_e2e.pt"

# 帧级谱分析口径：★ 必须与 _probe/electro_stat.py 完全一致
#   （n_fft 2048 / hop 512 / 全部帧中位数），否则和「源 0.2367、RVC 0.13」不可比。
#   早前一度用过 n_fft 1024 + 只取有声帧，算出来 0.06~0.09，与 0.23~0.34 差一个量级，
#   那组数据不能用来判断素材质量 —— 口径不一致的指标比没有指标更危险。
N_FFT = 2048
HOP = 512


def read_mono(path: Path):
    y, sr = sf.read(str(path), dtype="float32", always_2d=True)
    m = y.mean(axis=1) if y.shape[1] > 1 else y[:, 0]
    return m.astype(np.float32), int(sr)


def frame_flatness(m: np.ndarray) -> float:
    """帧级谱平坦度中位（全部帧，含静音）。

    ★ 口径与 `_probe/electro_stat.py::flatness` 逐字一致：
      n_fft 2048 / hop 512 / 全部帧 / 取中位数 / `+1e-12` 防 log(0)。
    静音帧的谱接近白噪声（flatness≈1），会把中位数抬高；这和电音诊断时的
    源/RVC 对比是同一把尺子，所以「素材 flatness 0.06」与「RVC 输出 0.13」
    不能混着比 —— 素材是念白（大量停顿），RVC 输出是唱的（连续有声）。
    """
    if len(m) < N_FFT * 2:
        return 0.0
    nf = 1 + (len(m) - N_FFT) // HOP
    w = np.hanning(N_FFT).astype("float32")
    vals = np.empty(nf, dtype="float32")
    for i in range(nf):
        S = np.abs(np.fft.rfft(m[i * HOP:i * HOP + N_FFT] * w)) + 1e-12
        vals[i] = float(np.exp(np.mean(np.log(S))) / np.mean(S))
    return float(np.median(vals))


def roll99(m: np.ndarray, sr: int) -> float:
    if len(m) < N_FFT * 4:
        return 0.0
    win = np.hanning(N_FFT).astype(np.float32)
    acc = np.zeros(N_FFT // 2 + 1, dtype=np.float64)
    nf = 1 + (len(m) - N_FFT) // HOP
    for i in range(nf):
        a = i * HOP
        S = np.abs(np.fft.rfft(m[a:a + N_FFT] * win))
        acc += S.astype(np.float64) ** 2
    f = np.fft.rfftfreq(N_FFT, 1.0 / sr)
    c = np.cumsum(acc)
    if c[-1] <= 0:
        return 0.0
    return float(f[min(np.searchsorted(c, c[-1] * 0.99), len(f) - 1)])


def silence_ratio(m: np.ndarray) -> float:
    nf = max(1, len(m) // HOP)
    rms = np.array([np.sqrt(np.mean(m[i * HOP:(i + 1) * HOP] ** 2))
                    for i in range(nf)])
    if rms.size == 0:
        return 1.0
    p95 = float(np.percentile(rms, 95))
    if p95 <= 1e-9:
        return 1.0
    return float(np.mean(rms < p95 * 10 ** (-35 / 20.0)))


_RMVPE = None


def rmvpe():
    global _RMVPE
    if _RMVPE is None:
        from infer_rvc_python.lib.rmvpe import RMVPE
        _RMVPE = RMVPE(str(RMVPE_PATH), is_half=False, device="cpu")
    return _RMVPE


def f0_stats(m: np.ndarray, sr: int) -> dict:
    n16 = int(round(len(m) * 16000 / sr))
    if n16 < 16000:
        return {"f0med": 0.0, "f0p95": 0.0, "hi523": 0.0, "voiced": 0.0}
    y16 = np.interp(np.linspace(0, 1, n16, endpoint=False),
                    np.linspace(0, 1, len(m), endpoint=False), m).astype(np.float32)
    f0 = np.nan_to_num(np.asarray(rmvpe().infer_from_audio(y16, thred=0.03),
                                 dtype="float32"))
    v = f0[f0 > 0]
    if v.size < 10:
        return {"f0med": 0.0, "f0p95": 0.0, "hi523": 0.0, "voiced": 0.0}
    return {"f0med": round(float(np.median(v)), 1),
            "f0p95": round(float(np.percentile(v, 95)), 1),
            "hi523": round(float(np.mean(v > 523.0)) * 100, 2),
            "voiced": round(float(v.size / max(1, f0.size)) * 100, 1)}


def scan(limit: int = 0) -> dict:
    files = sorted(RAW.glob("*.wav"))
    if limit:
        files = files[:limit]
    db = {}
    if CACHE.is_file():
        try:
            db = json.loads(CACHE.read_text(encoding="utf-8"))
        except Exception:
            db = {}
    print(f"扫描 {len(files)} 条（已缓存 {len(db)} 条）")
    todo = [f for f in files if f.name not in db]
    print(f"需要新算 {len(todo)} 条")
    done = 0
    for f in todo:
        try:
            m, sr = read_mono(f)
            rec = {"dur": round(len(m) / sr, 2), "sr": sr,
                   "rms": round(float(np.sqrt(np.mean(m ** 2))), 5),
                   "sil": round(silence_ratio(m), 3),
                   "flat": round(frame_flatness(m), 4),
                   "roll99": round(roll99(m, sr))}
            rec.update(f0_stats(m, sr))
            db[f.name] = rec
        except Exception as e:  # noqa: BLE001
            db[f.name] = {"err": f"{type(e).__name__}: {str(e)[:60]}"}
        done += 1
        if done % 50 == 0:
            CACHE.write_text(json.dumps(db, ensure_ascii=False), encoding="utf-8")
            print(f"  {done}/{len(todo)}")
    CACHE.write_text(json.dumps(db, ensure_ascii=False), encoding="utf-8")
    return db


def load() -> dict:
    if not CACHE.is_file():
        print(f"❌ 没有 cache：{CACHE}\n   先跑 --scan")
        return {}
    return json.loads(CACHE.read_text(encoding="utf-8"))


def fmt(vals, fmt_s="%.4f"):
    if not vals:
        return "---"
    v = np.asarray(vals)
    return (fmt_s % np.percentile(v, 10) + " / " + fmt_s % np.percentile(v, 50)
            + " / " + fmt_s % np.percentile(v, 90))


def plan(db: dict, flat_min: float, roll_min: float, dur_min: float,
         sil_max: float, need_hi: bool):
    ok = {k: v for k, v in db.items() if "err" not in v}
    print("=" * 88)
    print(f"全量 {len(db)} 条（有效 {len(ok)}）")
    print("=" * 88)
    flats = [v["flat"] for v in ok.values()]
    rolls = [v["roll99"] for v in ok.values()]
    durs = [v["dur"] for v in ok.values()]
    sils = [v["sil"] for v in ok.values()]
    his = [v.get("hi523", 0) for v in ok.values()]
    tot = sum(durs)
    print(f"{'指标':<10}{'p10':>10}{'p50':>10}{'p90':>10}")
    print("-" * 88)
    print(f"{'flat':<10}{fmt(flats,'%.4f'):>32}")
    print(f"{'roll99':<10}{fmt(rolls,'%.0f'):>32}")
    print(f"{'时长s':<10}{fmt(durs,'%.2f'):>32}")
    print(f"{'静音比':<10}{fmt(sils,'%.3f'):>32}")
    print(f"{'hi523%':<10}{fmt(his,'%.2f'):>32}")
    print(f"\n总量 {tot/60:.1f} 分钟")

    print("\n" + "-" * 88)
    print("逐条阈值筛选（每加一条，看剩多少）")
    print("-" * 88)
    print(f"{'条件':<44}{'条数':>7}{'分钟':>9}{'flat中位':>10}{'roll中位':>10}{'hi523%':>8}")
    print("-" * 88)
    steps = [("全部", ()),
             (f"flat ≥ {flat_min:.2f}", ("flat",)),
             (f"flat ≥ {flat_min:.2f} + roll99 ≥ {roll_min:.0f}", ("flat", "roll")),
             (f"  + 时长 ≥ {dur_min:.1f}s", ("flat", "roll", "dur")),
             (f"  + 静音比 ≤ {sil_max:.2f}", ("flat", "roll", "dur", "sil"))]

    def pick(keys):
        out = {}
        for k, v in ok.items():
            if "flat" in keys and v["flat"] < flat_min:
                continue
            if "roll" in keys and v["roll99"] < roll_min:
                continue
            if "dur" in keys and v["dur"] < dur_min:
                continue
            if "sil" in keys and v["sil"] > sil_max:
                continue
            out[k] = v
        return out

    best = {}
    for label, keys in steps:
        s = pick(keys)
        if keys:
            best = s
        mins = sum(v["dur"] for v in s.values()) / 60
        fm = np.median([v["flat"] for v in s.values()]) if s else 0
        rm = np.median([v["roll99"] for v in s.values()]) if s else 0
        hm = np.median([v.get("hi523", 0) for v in s.values()]) if s else 0
        print(f"{label:<44}{len(s):>7}{mins:>9.1f}{fm:>10.4f}{rm:>10.0f}{hm:>8.2f}")

    if need_hi and best:
        hi = {k: v for k, v in best.items() if v.get("hi523", 0) >= 3.0}
        hm = sum(v["dur"] for v in hi.values()) / 60
        print(f"\n其中 hi523 ≥ 3%（高音段）: {len(hi)} 条 / {hm:.1f} 分钟")

    print("\n" + "-" * 88)
    print("分档：按 hi523 看高音够不够")
    print("-" * 88)
    for lo, hi_ in [(0, 1), (1, 3), (3, 10), (10, 100)]:
        s = {k: v for k, v in (best or ok).items() if lo <= v.get("hi523", 0) < hi_}
        dm = sum(v["dur"] for v in s.values()) / 60
        print(f"  hi523 {lo:>2}~{hi_:<3}%  {len(s):>4} 条  {dm:>6.1f} 分钟")
    return best


def apply(db: dict, sel: dict, out: Path):
    import os
    out.mkdir(parents=True, exist_ok=True)
    n = 0
    total = 0.0
    for k in sorted(sel):
        src = RAW / k
        dst = out / k
        if dst.exists():
            dst.unlink()
        try:
            os.link(src, dst)
        except OSError:
            import shutil
            shutil.copy2(src, dst)
        n += 1
        total += sel[k]["dur"]
    print(f"\n✅ {out}  {n} 段  {total/60:.1f} 分钟（硬链接，不占额外空间）")
    rep = {"count": n, "minutes": round(total / 60, 1),
           "flat_median": round(float(np.median([v["flat"] for v in sel.values()])), 4),
           "roll99_median": round(float(np.median([v["roll99"] for v in sel.values()]))),
           "hi523_median": round(float(np.median([v.get("hi523", 0) for v in sel.values()])), 2),
           "files": sorted(sel)}
    (out / "_quality_report.json").write_text(
        json.dumps(rep, indent=2, ensure_ascii=False), encoding="utf-8")
    return 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--scan", action="store_true")
    ap.add_argument("--plan", action="store_true")
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--limit", type=int, default=0, help="只扫前 N 条（调试）")
    ap.add_argument("--flat-min", type=float, default=0.30)
    ap.add_argument("--roll-min", type=float, default=9000.0)
    ap.add_argument("--dur-min", type=float, default=2.5)
    ap.add_argument("--sil-max", type=float, default=0.35)
    ap.add_argument("--need-hi", dest="need_hi", action="store_true", default=True)
    ap.add_argument("--no-need-hi", dest="need_hi", action="store_false")
    ap.add_argument("--out", default=str(ROOT / "_probe" / "quality"))
    a = ap.parse_args()

    if a.scan:
        db = scan(a.limit)
        print(f"✅ cache {CACHE}  {len(db)} 条")
        return 0
    db = load()
    if not db:
        return 1
    sel = plan(db, a.flat_min, a.roll_min, a.dur_min, a.sil_max, a.need_hi)
    if a.apply:
        if not sel:
            print("❌ 没有可筛的条目")
            return 1
        return apply(db, sel, Path(a.out))
    return 0


if __name__ == "__main__":
    sys.exit(main())