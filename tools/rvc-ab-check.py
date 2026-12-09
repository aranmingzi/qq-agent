#!/usr/bin/env python3
# -*- coding: utf-8 -*-
r"""RVC 模型 A/B 客观体检：把「唱歌难听」拆成可量的 6 项。

## 为什么要这个脚本

听感结论（闷 / 塑料 / 高音上不去）在仓库里出现过多次，但没有一个可复现的量尺，
每换一版模型都只能靠耳朵。这里把诊断阶段手工量过的指标固化成可重跑的体检：

  L1 音高保真   —— 输出的 f0 相对输入干声的 cents 偏差分布、八度错误率、抖动放大
  L2 有声保真   —— 输入有声→输出静音（丢音）、输入静音→输出有声（伪有声）
  L3 高频能力   —— 分带相对电平、-20dB 滚降点、质心
  L4 频响形状   —— 1-3k 鼓包量（塑料感来源）、6-9k 相对能量
  L5 音色贴合   —— 与目标音色 refs 的 mel 包络余弦相似度
  L6 电平       —— rms / peak / 削波帧数

## 用法

  # 单模型：给输入干声 + 模型，出全套指标
  python tools/rvc-ab-check.py --src vocals.wav --model hutao_rvc2 --tag new

  # 对比两个已生成的 wav（不跑推理）
  python tools/rvc-ab-check.py --src vocals.wav \
         --wav old=path/rvc.wav --wav new=path/rvc_new.wav

  # 加上目标音色 refs（可选）
  python tools/rvc-ab-check.py --src vocals.wav --refs voice-sets/hutao/refs \
         --wav new=path/rvc_new.wav

判据分两类，别混用：

  【绝对判据】对着诊断阶段实测的旧模型基线（hutao.pth + de_bright/de_scoop 全链）：
    · cents_std       旧 378.7
    · octave_err      旧 5.7%
    · drop_ratio      旧 33.6%（输入有声→输出静音）
    · ghost_ratio     旧 71.8%（输入静音→输出有声）

  【源相对判据】不拿旧模型当尺子，直接比「离源干声有多远」——换采样率后仍可比：
    · cents_spread    d 的 p90-p10（robust，不被少数极端帧拉爆）；旧 1052→新应 ≤ 700
    · cents_mad       |d - median| 的中位绝对偏差；越接近 0 越好
    · spec_dist_db    各带相对电平与源干声的平均绝对差（dB）；旧 6.9→新应 ≤ 4.5
    · air_ratio       输出 b3_6k 占比 / 源 b3_6k 占比；旧 1.96（hf_splice 刺）→ 越近 1 越好

  【音色目标判据】对着 refs（目标音色）量 —— RVC 的正事就是换成目标音色：
    · tone_1_3k_vs_refs  输出 1-3k 占比 / refs 1-3k 占比；1.0 = 与目标音色一致，判 0.70~1.40
    · air_3_6k_vs_refs   输出 3-6k 占比 / refs 3-6k 占比；判 0.50~2.00

  ★ 为什么必须加源相对判据：32k 模型 Nyquist 16kHz，旧模型标称 48k（Nyquist 24kHz），
    把 rolloff_20db 这类绝对阈值直接套到 32k 上必然吃亏；而 1-3k 鼓包、3-6k 过亮
    这些「塑料感 / 刺」的病灶，本来就应该以源干声为基准量，不是以旧模型为基准。

  ★ 为什么「1-3k / 源」不能当判据（2026-11-18 实测推翻了它）：
    胡桃 refs（目标音色）的 1-3k 占 40.4%，红昭愿干声只有 17.9%。换成胡桃的音色，
    1-3k 必然要涨 —— 旧模型 1.33×（音色几乎没换过去，对 refs 只有 0.59×），
    新模型 2.14×（对 refs 0.95×，音色确实换成了胡桃）。那条判据在**惩罚做对的事**，
    越换得像越判失败，所以改用 tone_1_3k_vs_refs 对着 refs 量。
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

BANDS = [
    ("sub_200", 0, 200),
    ("b200_1k", 200, 1000),
    ("b1_3k", 1000, 3000),
    ("b3_6k", 3000, 6000),
    ("b6_9k", 6000, 9000),
    ("b9_12k", 9000, 12000),
    ("b12_16k", 12000, 16000),
    ("b16_up", 16000, 24000),
]

# 诊断阶段实测的旧模型基线（hutao.pth + de_bright/de_scoop 后处理链）
BASELINE = {
    "cents_std": 378.7,
    "octave_err": 5.7,
    "drop_ratio": 33.6,
    "ghost_ratio": 71.8,
    "rolloff_20db": 9398.0,
    "bump_1_3k": 0.317,
}

# 源相对判据的阈值（对着源干声量，跨采样率可比）。数字来自 60s 干声的 old/新对照实测。
REL_LIMITS = {
    "cents_spread": 700.0,   # p90-p10；旧 1052
    "spec_dist_db": 4.5,     # 分带相对电平与源的平均绝对差；旧 6.9
    "air_ratio": 1.60,       # 输出 3-6k / 源 3-6k；旧 1.96（hf_splice 的刺）
}

# ★ 音色目标判据：对着 refs（目标音色）量，而不是对着源。
#
#   这里是踩过的坑：以前有一条「输出 1-3k / 源 1-3k ≤ 1.25」，本意是治「中频鼓包」。
#   但 RVC 干的活本来就是**把音色换成目标音色**，而胡桃 refs 的 1-3k 占 40.4%，
#   红昭愿干声只有 17.9% —— 换成胡桃的音色，1-3k 必然要涨到 2.2 倍左右。
#   实测：旧模型 1.33×（几乎没换成，音色还留在周杰伦身上，与 refs 的 1-3k 只到 0.59×），
#        新模型 2.14×（与 refs 的 1-3k 达到 0.95×，音色确实换过去了）。
#   也就是说那条判据在**惩罚做对的事**，越换得像越判失败。改成对着 refs 量：
REF_LIMITS = {
    "tone_1_3k_vs_refs": (0.70, 1.40),   # 输出 1-3k / refs 1-3k；1.0=与目标音色一致
    "air_3_6k_vs_refs": (0.50, 2.00),    # 输出 3-6k / refs 3-6k
}


def rel_metrics(meta: dict, f0: dict, src_meta: dict, src_f0: dict) -> dict[str, float]:
    """源相对指标：不看旧模型，只看「离源干声多远」。"""
    d = f0.get("_d")
    out = {}
    if d is not None and d.size >= 20:
        p10, p90 = np.percentile(d, [10, 90])
        out["cents_spread"] = float(p90 - p10)
        out["cents_mad"] = float(np.median(np.abs(d - np.median(d))))
        out["cents_p95_abs"] = float(np.percentile(np.abs(d), 95))
    else:
        out["cents_spread"] = 0.0
        out["cents_mad"] = 0.0
        out["cents_p95_abs"] = 0.0

    # 分带相对电平差：只比两者都有意义的带（受 Nyquist 限制的带跳过）
    sr_out = meta["sr"]
    keys = ["db_200_500", "db_500_1k", "db_2_4k", "db_4_6k", "db_6_8k"]
    diffs = []
    for k in keys:
        hi = {"db_200_500": 500, "db_500_1k": 1000, "db_2_4k": 4000,
              "db_4_6k": 6000, "db_6_8k": 8000}[k]
        if hi * 2 > sr_out:      # 越过 Nyquist 的带跳过
            continue
        a = meta["shape"].get(k)
        b = src_meta["shape"].get(k)
        if a is None or b is None or a <= -90 or b <= -90:
            continue
        diffs.append(abs(a - b))
    out["spec_dist_db"] = float(np.mean(diffs)) if diffs else 0.0

    sb = src_meta["bands"]
    ob = meta["bands"]
    out["tone_1_3k"] = float(ob["b1_3k"] / sb["b1_3k"]) if sb["b1_3k"] > 1e-6 else 1.0
    out["air_ratio"] = float(ob["b3_6k"] / sb["b3_6k"]) if sb["b3_6k"] > 1e-6 else 1.0
    return out


def ref_metrics(meta: dict, ref_bands: dict | None) -> dict[str, float]:
    """对着 refs（目标音色）量的音色贴合度 —— RVC 的正事就是换音色。

    ref_bands 是 refs 目录里各 wav 的分带占比平均值（见 mean_ref_bands）。
    """
    out = {}
    if not ref_bands:
        return out
    ob = meta["bands"]
    if ref_bands.get("b1_3k", 0) > 1e-6:
        out["tone_1_3k_vs_refs"] = float(ob["b1_3k"] / ref_bands["b1_3k"])
    if ref_bands.get("b3_6k", 0) > 1e-6:
        out["air_3_6k_vs_refs"] = float(ob["b3_6k"] / ref_bands["b3_6k"])
    return out


def mean_ref_bands(refs: list) -> dict | None:
    """把 refs 各条的分带占比平均成「目标音色频谱指纹」。"""
    if not refs:
        return None
    keys = ["sub_200", "b200_1k", "b1_3k", "b3_6k", "b6_9k", "b9_12k", "b12_16k", "b16_up"]
    acc = {k: [] for k in keys}
    for _name, _env, bands in refs:
        for k in keys:
            if k in bands:
                acc[k].append(bands[k])
    return {k: float(np.mean(v)) for k, v in acc.items() if v}


def load_mono(p: Path) -> tuple[np.ndarray, int]:
    y, sr = sf.read(str(p), dtype="float32", always_2d=True)
    if y.shape[1] > 1:
        y = y.mean(axis=1)
    else:
        y = y[:, 0]
    return np.ascontiguousarray(y), int(sr)


def band_energy(y: np.ndarray, sr: int) -> dict[str, float]:
    """各频带能量占比（n_fft 2048 / hop 512）。"""
    n_fft, hop = 2048, 512
    win = np.hanning(n_fft).astype(np.float32)
    if len(y) < n_fft:
        y = np.pad(y, (0, n_fft - len(y)))
    n = 1 + (len(y) - n_fft) // hop
    idx = np.arange(n_fft)[None, :] + hop * np.arange(n)[:, None]
    frames = y[idx] * win
    mag = np.abs(np.fft.rfft(frames, n=n_fft, axis=1))
    power = (mag**2).sum(axis=0)
    freqs = np.fft.rfftfreq(n_fft, 1.0 / sr)
    total = float(power.sum()) or 1.0
    out = {}
    for name, lo, hi in BANDS:
        m = (freqs >= lo) & (freqs < hi)
        out[name] = float(power[m].sum() / total)
    return out


def spectral_shape(y: np.ndarray, sr: int) -> dict[str, float]:
    """质心、滚降、分带 dB、-20/-30dB 滚降点。"""
    n_fft = 4096
    win = np.hanning(n_fft).astype(np.float32)
    if len(y) < n_fft:
        y = np.pad(y, (0, n_fft - len(y)))
    n = 1 + (len(y) - n_fft) // 512
    idx = np.arange(n_fft)[None, :] + 512 * np.arange(n)[:, None]
    mag = np.abs(np.fft.rfft(y[idx] * win, n=n_fft, axis=1))
    power = (mag**2).sum(axis=0)
    freqs = np.fft.rfftfreq(n_fft, 1.0 / sr)

    psum = power.sum() or 1.0
    centroid = float((freqs * power).sum() / psum)
    cum = np.cumsum(power) / psum
    roll85 = float(freqs[min(np.searchsorted(cum, 0.85), len(freqs) - 1)])

    db = 10 * np.log10(power + 1e-18)
    ref = float(np.median(db[(freqs >= 900) & (freqs <= 1100)]))
    rel = db - ref

    def cutoff(level: float) -> float:
        wide = rel >= level
        last = np.where(wide)[0]
        return float(freqs[last[-1]]) if last.size else 0.0

    def band_db(lo: float, hi: float) -> float:
        m = (freqs >= lo) & (freqs < hi)
        return float(np.mean(rel[m])) if m.any() else -99.0

    return {
        "centroid_hz": centroid,
        "rolloff85_hz": roll85,
        "rolloff_20db": cutoff(-20),
        "rolloff_30db": cutoff(-30),
        "db_200_500": band_db(200, 500),
        "db_500_1k": band_db(500, 1000),
        "db_2_4k": band_db(2000, 4000),
        "db_4_6k": band_db(4000, 6000),
        "db_6_8k": band_db(6000, 8000),
        "db_8_10k": band_db(8000, 10000),
    }


def f0_curve(y: np.ndarray, sr: int, fmin=60.0, fmax=1200.0):
    """pyin 取 f0，返回 (f0 数组, 帧移秒)。为速度降到 16k。"""
    import librosa

    if sr != 16000:
        y16 = librosa.resample(y, orig_sr=sr, target_sr=16000)
        sr = 16000
    hop = 256
    f0, _, _ = librosa.pyin(y16, fmin=fmin, fmax=fmax, sr=sr,
                            frame_length=1024, hop_length=hop)
    return f0, hop / sr


def cents_diff(ref_f0: np.ndarray, out_f0: np.ndarray) -> dict[str, float]:
    """输出相对参考的 cents 偏差；两列等长（调用方保证）。"""
    both = np.isfinite(ref_f0) & np.isfinite(out_f0) & (ref_f0 > 0) & (out_f0 > 0)
    d = 1200.0 * np.log2(out_f0[both] / ref_f0[both])
    ref_voiced = np.isfinite(ref_f0) & (ref_f0 > 0)
    out_voiced = np.isfinite(out_f0) & (out_f0 > 0)

    octave = np.abs(np.abs(d) - 1200.0) < 150.0
    res = {
        "frames": int(d.size),
        "cents_median": float(np.median(d)) if d.size else 0.0,
        "cents_std": float(np.std(d)) if d.size else 0.0,
        "abs_gt_50": float((np.abs(d) > 50).mean() * 100) if d.size else 0.0,
        "abs_gt_200": float((np.abs(d) > 200).mean() * 100) if d.size else 0.0,
        "octave_err": float(octave.mean() * 100) if d.size else 0.0,
        "drop_ratio": float((ref_voiced & ~out_voiced).sum() / max(ref_voiced.sum(), 1) * 100),
        "ghost_ratio": float((~ref_voiced & out_voiced).sum() / max((~ref_voiced).sum(), 1) * 100),
        "f0_median_hz": float(np.median(out_f0[out_voiced])) if out_voiced.any() else 0.0,
        "f0_p95_hz": float(np.percentile(out_f0[out_voiced], 95)) if out_voiced.any() else 0.0,
        "f0_max_hz": float(np.max(out_f0[out_voiced])) if out_voiced.any() else 0.0,
        "_d": d,   # 给源相对指标用，落盘前删掉
    }
    ref_v = ref_f0[ref_voiced]
    if ref_v.size > 10:
        res["ref_f0_median_hz"] = float(np.median(ref_v))
        res["ref_f0_max_hz"] = float(np.max(ref_v))
        res["jitter_gain"] = (
            float(res["cents_std"] / max(_cents_std(ref_v), 1e-6))
            if ref_v.size > 10 else 0.0
        )
    return res


def _cents_std(f0: np.ndarray) -> float:
    c = 1200.0 * np.log2(f0 / np.median(f0))
    return float(np.std(c))


def mel_envelope(y: np.ndarray, sr: int) -> np.ndarray:
    """80 维 mel 的**时间平均**包络（形状相似度用，与时长无关）。"""
    import librosa

    m = librosa.feature.melspectrogram(
        y=np.asarray(y, dtype=np.float32), sr=sr, n_fft=2048, hop_length=512,
        n_mels=80, fmin=40, fmax=8000, power=2.0,
    )
    env = np.log(m + 1e-9).mean(axis=1)
    return env


def cos_sim(a: np.ndarray, b: np.ndarray) -> float:
    a = (a - a.mean()) / (a.std() + 1e-9)
    b = (b - b.mean()) / (b.std() + 1e-9)
    return float(np.dot(a, b) / (np.linalg.norm(a) * np.linalg.norm(b) + 1e-9))


def read_wav_meta(p: Path) -> dict:
    info = sf.info(str(p))
    y, sr = load_mono(p)
    peak = float(np.abs(y).max()) if y.size else 0.0
    rms = float(np.sqrt((y.astype(np.float64) ** 2).mean())) if y.size else 0.0
    clip = int((np.abs(y) >= 0.999).sum())
    return {
        "path": str(p),
        "sr": sr,
        "sec": round(info.frames / info.samplerate, 2),
        "peak": round(peak, 4),
        "rms": round(rms, 4),
        "clip_samples": clip,
        "bands": {k: round(v, 4) for k, v in band_energy(y, sr).items()},
        "shape": {k: round(v, 1) for k, v in spectral_shape(y, sr).items()},
    }, y, sr


def run_infer(src: Path, model: str, out: Path, *, index_rate: float, protect: float,
              f0up: float, enhance: float, device: str) -> bool:
    """调 diffsinger-hutao/rvc_inference.py 生成一版输出。"""
    import subprocess

    py = ROOT / "diffsinger-env" / "Scripts" / "python.exe"
    script = ROOT / "diffsinger-hutao" / "rvc_inference.py"
    cmd = [str(py), str(script), "--input", str(src), "--output", str(out),
           "--model", model, "--index-rate", str(index_rate),
           "--protect", str(protect), "--f0up", str(f0up),
           "--enhance", str(enhance), "--device", device]
    print(f"  $ {' '.join(cmd[1:])}")
    r = subprocess.run(cmd, capture_output=True, text=True,
                       encoding="utf-8", errors="replace")
    tail = ((r.stdout or "") + (r.stderr or "")).strip().splitlines()[-6:]
    for ln in tail:
        print(f"    {ln}")
    return r.returncode == 0 and out.is_file()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True, help="输入干声（原唱人声轨）")
    ap.add_argument("--model", default="", help="跑推理用：模型名（rvc/models/<name>.pth）")
    ap.add_argument("--wav", action="append", default=[],
                    metavar="TAG=PATH", help="直接对比已有 wav，可多次")
    ap.add_argument("--refs", default="", help="目标音色 refs 目录（算 mel 包络相似度）")
    ap.add_argument("--out-dir", default=str(ROOT / "_probe" / "ab"))
    ap.add_argument("--index-rate", type=float, default=0.35)
    ap.add_argument("--protect", type=float, default=0.5)
    ap.add_argument("--f0up", type=float, default=0.0)
    ap.add_argument("--enhance", type=float, default=0.0)
    ap.add_argument("--device", default="cuda")
    ap.add_argument("--json", default="", help="把结果写到这个 json")
    a = ap.parse_args()

    src = Path(a.src).expanduser().resolve()
    if not src.is_file():
        print(f"❌ 输入不存在：{src}")
        return 2

    targets: list[tuple[str, Path]] = []
    for spec in a.wav:
        if "=" not in spec:
            print(f"❌ --wav 需要 TAG=PATH 形式：{spec}")
            return 2
        tag, p = spec.split("=", 1)
        targets.append((tag, Path(p).expanduser().resolve()))

    if a.model:
        out_dir = Path(a.out_dir)
        out_dir.mkdir(parents=True, exist_ok=True)
        out = out_dir / f"{a.model}.wav"
        print(f"\n[推理] {a.model} → {out}")
        ok = run_infer(src, a.model, out, index_rate=a.index_rate, protect=a.protect,
                       f0up=a.f0up, enhance=a.enhance, device=a.device)
        if ok:
            targets.append((a.model, out))
        else:
            print(f"  ⚠ 推理失败，跳过 {a.model}")

    if not targets:
        print("没有可对比的 wav（给 --model 或 --wav）")
        return 2

    print(f"\n源干声 {src.name}")
    src_meta, src_y, src_sr = read_wav_meta(src)
    src_f0, hop = f0_curve(src_y, src_sr)
    print(f"  sr={src_sr} sec={src_meta['sec']} peak={src_meta['peak']} rms={src_meta['rms']}")
    print("  分带：" + "  ".join(f"{k}={v}" for k, v in src_meta["bands"].items()))
    sh = src_meta["shape"]
    print(f"  centroid={sh['centroid_hz']:.0f}Hz rolloff85={sh['rolloff85_hz']:.0f}Hz")

    refs_env = []
    if a.refs:
        rdir = Path(a.refs)
        for rp in sorted(rdir.glob("*.wav")):
            ry, rsr = load_mono(rp)
            refs_env.append((rp.name, mel_envelope(ry, rsr),
                             {k: round(v, 4) for k, v in band_energy(ry, rsr).items()}))
        rb = mean_ref_bands(refs_env)
        print(f"  refs：{len(refs_env)} 条"
              + (f"  目标音色 1-3k={rb['b1_3k']:.3f} 3-6k={rb['b3_6k']:.3f}" if rb else ""))
    else:
        rb = None

    report = {"src": src_meta, "models": {}}
    for tag, p in targets:
        if not p.is_file():
            print(f"\n[{tag}] ❌ 不存在 {p}")
            continue
        meta, y, sr = read_wav_meta(p)
        f0, h2 = f0_curve(y, sr)
        # 两列对齐到共同长度（帧移不同则重采样到较短的）
        n = min(len(src_f0), len(f0))
        cd = cents_diff(src_f0[:n], f0[:n])
        rel = rel_metrics(meta, cd, src_meta, None)
        rm = ref_metrics(meta, rb)
        env = mel_envelope(y, sr)

        print(f"\n[{tag}] {p.name}")
        print(f"  sr={meta['sr']} sec={meta['sec']} peak={meta['peak']} rms={meta['rms']} "
              f"clip={meta['clip_samples']}")
        print("  分带：" + "  ".join(f"{k}={v}" for k, v in meta["bands"].items()))
        s2 = meta["shape"]
        print(f"  centroid={s2['centroid_hz']:.0f}Hz rolloff85={s2['rolloff85_hz']:.0f}Hz "
              f"rolloff20={s2['rolloff_20db']:.0f}Hz rolloff30={s2['rolloff_30db']:.0f}Hz")
        print(f"  dB: 200-500={s2['db_200_500']:+.1f} 500-1k={s2['db_500_1k']:+.1f} "
              f"2-4k={s2['db_2_4k']:+.1f} 4-6k={s2['db_4_6k']:+.1f} 6-8k={s2['db_6_8k']:+.1f}")
        print(f"  f0: median={cd['f0_median_hz']:.0f}Hz p95={cd['f0_p95_hz']:.0f}Hz "
              f"max={cd['f0_max_hz']:.0f}Hz（源 median={cd.get('ref_f0_median_hz', 0):.0f} "
              f"max={cd.get('ref_f0_max_hz', 0):.0f}）")
        print(f"  cents: median={cd['cents_median']:+.1f} std={cd['cents_std']:.1f} "
              f">50c={cd['abs_gt_50']:.1f}% >200c={cd['abs_gt_200']:.1f}% "
              f"八度错={cd['octave_err']:.1f}%")
        print(f"  有声：丢音={cd['drop_ratio']:.1f}% 伪有声={cd['ghost_ratio']:.1f}%")
        print(f"  源相对：cents_spread={rel['cents_spread']:.0f}c MAD={rel['cents_mad']:.0f}c "
              f"谱距={rel['spec_dist_db']:.1f}dB 1-3k×{rel['tone_1_3k']:.2f} "
              f"3-6k×{rel['air_ratio']:.2f}")
        if rm:
            print(f"  对目标音色：1-3k×{rm.get('tone_1_3k_vs_refs', 0):.2f} "
                  f"3-6k×{rm.get('air_3_6k_vs_refs', 0):.2f}（1.0=与 refs 一致）")

        verdict = []
        def judge(name, val, limit, better):
            bad = val > limit if better == "low" else val < limit
            verdict.append((name, val, limit, better, not bad))
            return "❌" if bad else "✅"

        def judge_range(name, val, lo, hi):
            bad = not (lo <= val <= hi)
            verdict.append((name, val, (lo, hi), "range", not bad))
            return "❌" if bad else "✅"

        print("  判据（绝对，对旧模型基线）：")
        print(f"   {judge('cents_std', cd['cents_std'], BASELINE['cents_std'], 'low')} "
              f"cents_std={cd['cents_std']:.1f}（旧 {BASELINE['cents_std']}）")
        print(f"   {judge('octave_err', cd['octave_err'], BASELINE['octave_err'], 'low')} "
              f"八度错={cd['octave_err']:.1f}%（旧 {BASELINE['octave_err']}%）")
        print(f"   {judge('drop_ratio', cd['drop_ratio'], BASELINE['drop_ratio'], 'low')} "
              f"丢音={cd['drop_ratio']:.1f}%（旧 {BASELINE['drop_ratio']}%）")
        print(f"   {judge('ghost_ratio', cd['ghost_ratio'], BASELINE['ghost_ratio'], 'low')} "
              f"伪有声={cd['ghost_ratio']:.1f}%（旧 {BASELINE['ghost_ratio']}%）")
        print("  判据（源相对，跨采样率可比）：")
        print(f"   {judge('cents_spread', rel['cents_spread'], REL_LIMITS['cents_spread'], 'low')} "
              f"cents_spread={rel['cents_spread']:.0f}c（门限 {REL_LIMITS['cents_spread']:.0f}）")
        print(f"   {judge('spec_dist_db', rel['spec_dist_db'], REL_LIMITS['spec_dist_db'], 'low')} "
              f"谱距={rel['spec_dist_db']:.1f}dB（门限 {REL_LIMITS['spec_dist_db']}）")
        print(f"   {judge('air_ratio', rel['air_ratio'], REL_LIMITS['air_ratio'], 'low')} "
              f"3-6k 相对源={rel['air_ratio']:.2f}×（门限 {REL_LIMITS['air_ratio']}）")
        if rm:
            print("  判据（音色目标，对 refs —— RVC 的正事就是换成目标音色）：")
            lo, hi = REF_LIMITS["tone_1_3k_vs_refs"]
            print(f"   {judge_range('tone_1_3k_vs_refs', rm.get('tone_1_3k_vs_refs', 0), lo, hi)} "
                  f"1-3k 对目标音色={rm.get('tone_1_3k_vs_refs', 0):.2f}×（门限 {lo}~{hi}，"
                  f"1.0=与胡桃 refs 一致）")
            lo2, hi2 = REF_LIMITS["air_3_6k_vs_refs"]
            print(f"   {judge_range('air_3_6k_vs_refs', rm.get('air_3_6k_vs_refs', 0), lo2, hi2)} "
                  f"3-6k 对目标音色={rm.get('air_3_6k_vs_refs', 0):.2f}×（门限 {lo2}~{hi2}）")

        sim = {}
        for rname, renv, _rb in refs_env:
            sim[rname] = round(cos_sim(env, renv), 3)
        if sim:
            best = max(sim.items(), key=lambda kv: kv[1])
            print(f"  音色：与 refs 最高 {best[1]:.3f}（{best[0]}）；"
                  f"均值 {np.mean(list(sim.values())):.3f}")

        f0_pub = {k: v for k, v in cd.items() if not k.startswith("_")}
        report["models"][tag] = {
            "meta": meta, "f0": f0_pub, "rel": rel, "ref": rm, "verdict": [
                {"name": n, "value": v, "limit": l, "better": b, "pass": ok}
                for n, v, l, b, ok in verdict
            ], "timbre_sim": sim,
        }

    print("\n" + "=" * 70)
    print("结论")
    print("=" * 70)
    for tag, d in report["models"].items():
        ok = sum(1 for v in d["verdict"] if v["pass"])
        print(f"  {tag:<16} 通过 {ok}/{len(d['verdict'])}")
        for v in d["verdict"]:
            if not v["pass"]:
                lim = v["limit"]
                if v["better"] == "range":
                    print(f"    ❌ {v['name']}={v['value']:.2f}（要求 {lim[0]}~{lim[1]}）")
                else:
                    print(f"    ❌ {v['name']}={v['value']:.2f}"
                          f"（要求{'≤' if v['better']=='low' else '≥'}{lim}）")

    if a.json:
        Path(a.json).write_text(json.dumps(report, ensure_ascii=False, indent=2),
                                encoding="utf-8")
        print(f"\n明细 → {a.json}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
