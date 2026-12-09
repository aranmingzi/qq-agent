#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""voice-set-audit.py —— 语音/演唱语料体检（只读）

给训练集做「能不能用来训 32k / 40k / 48k 模型」的判定。判据都不是猜的，全部来自
2026-11 的实测：AAC 转码/变调副本会把高频砍掉或造出重采样伪影，这类语料训出来的
模型必然「假亮 + 沙哑 + 电音」。

用法：
  python tools/voice-set-audit.py voice-sets\\hutao48-native --json out.json
  python tools/voice-set-audit.py _probe\\bili --ext .m4a --probe-sec 40
  python tools/voice-set-audit.py "E:\\AnimeWwiseData\\Out\\genshin" --pattern "*hutao*.wav"

输出：终端表格 + JSON 报告。退出码 0=全部通过，2=有不合格项（方便串进脚本）。
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import re
import subprocess
import sys
from collections import Counter

import numpy as np
import soundfile as sf

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_FFMPEG = os.path.join(ROOT, "gpt-sovits-app", "GPT-SoVITS-v2pro-20250604", "bin", "ffmpeg.exe")

# 48k 语料通过线（写死在这，改它等于改判定标准，要连带改验收表）
GATE = {
    "hf20_rel_median": -55.0,  # 20–24k 相对 1–4k：原生 48k 实测 −23 ~ −43；AAC 转码 −98 ~ −102
    "ceiling_k": 19,           # 天花板：原生 48k 实测 21，AAC 44.1k 实测 15
    "snr_db": 35.0,
    "flat_1_8k_max": 0.85,     # 原声台词实测 0.65~0.75（口型/气声本身平坦），混音成品 0.22~0.73
    "total_min": 45.0,
    "pitch_p95_hz": 500.0,
    "dup_share": 0.05,
}


def decode(path: str, sr: int, start: float, dur: float, ffmpeg: str) -> np.ndarray:
    """用 ffmpeg 解码任意容器（m4a/mp3/flac/wav）到 f32 单声道，省去 libsndfile 的格式坑。"""
    cmd = [ffmpeg, "-v", "quiet", "-ss", f"{max(0.0, start):.3f}", "-t", f"{dur:.3f}", "-i", path,
           "-ac", "1", "-ar", str(sr), "-f", "f32le", "-"]
    raw = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout
    if not raw:
        return np.zeros(0, dtype=np.float32)
    return np.frombuffer(raw, dtype=np.float32).copy()


def spec_stats(x: np.ndarray, sr: int, n: int = 2048, hop: int = 512) -> dict:
    """频段能量（相对 1–4k）、天花板、平坦度。n_fft 2048 是全区统一口径。"""
    if len(x) < n * 2:
        return {}
    win = np.hanning(n)
    nf = 1 + (len(x) - n) // hop
    frames = np.stack([x[i * hop:i * hop + n] * win for i in range(nf)])
    P = (np.abs(np.fft.rfft(frames, axis=1)) ** 2).mean(axis=0)
    f = np.fft.rfftfreq(n, 1.0 / sr)

    def e(a, b):
        m = (f >= a) & (f < b)
        return 10.0 * np.log10(P[m].sum() + 1e-20) if m.any() else -200.0

    ref = e(1000, 4000)
    out = {f"b{a // 1000}_{b // 1000}k": round(e(a, b) - ref, 1)
           for a, b in [(8000, 12000), (12000, 16000), (16000, 18000), (18000, 21000), (20000, 24000)]}
    ceil_k = None
    for a in range(8000, min(24000, sr // 2000 * 1000), 1000):
        if e(a, a + 1000) - ref > -50.0:
            ceil_k = a // 1000
    out["ceiling_k"] = ceil_k
    band = P[(f >= 1000) & (f < 8000)]
    out["flat_1_8k"] = round(float(np.exp(np.mean(np.log(band + 1e-12))) / (np.mean(band) + 1e-12)), 4)
    return out


def snr_estimate(x: np.ndarray, sr: int, hop: int = 512, n: int = 2048) -> float | None:
    """有声帧能量 vs 静音帧能量的比 —— 办公/室内录音通常 35dB+，混音成品明显更低。"""
    if len(x) < n * 4:
        return None
    frame_db = np.array([20 * np.log10(np.sqrt(np.mean(x[i:i + n] ** 2)) + 1e-12)
                         for i in range(0, len(x) - n, hop)])
    if frame_db.size < 10:
        return None
    loud = float(np.percentile(frame_db, 90))
    quiet = float(np.percentile(frame_db, 5))
    return round(loud - quiet, 1)


def pitch_stats(x: np.ndarray, sr: int) -> dict:
    """p5/p50/p95 音高（Hz）。librosa 只在可用时导入，避免拖慢纯带宽审计。"""
    try:
        import librosa
    except Exception:
        return {}
    y = x if sr == 22050 else librosa.resample(x, orig_sr=sr, target_sr=22050)
    f0 = librosa.yin(y, fmin=65, fmax=1000, sr=22050, frame_length=1024, center=False)
    f0 = f0[(f0 > 65) & (f0 < 1000)]
    if f0.size < 10:
        return {}
    return {"pitch_p5": round(float(np.percentile(f0, 5)), 1),
            "pitch_p50": round(float(np.percentile(f0, 50)), 1),
            "pitch_p95": round(float(np.percentile(f0, 95)), 1)}


def ffmpeg_duration(path: str, ffmpeg: str) -> float:
    """libsndfile 打不开（m4a/mp3 等）时用 ffmpeg 读时长。"""
    txt = subprocess.run([ffmpeg, "-hide_banner", "-i", path], stderr=subprocess.PIPE,
                         stdout=subprocess.DEVNULL).stderr.decode("utf8", "ignore")
    if "Duration: " not in txt:
        return 0.0
    hh, mm, ss = txt.split("Duration: ")[1].split(",")[0].strip().split(":")
    return int(hh) * 3600 + int(mm) * 60 + float(ss)


def collect(path: str, pattern: str, ext: str) -> list[str]:
    if os.path.isfile(path):
        return [path]
    pat = pattern or f"*{ext}"
    hits = glob.glob(os.path.join(path, "**", pat), recursive=True)
    return sorted(hits)


def main() -> int:
    ap = argparse.ArgumentParser(description="语音/演唱语料体检（只读）")
    ap.add_argument("path", help="目录或单个文件")
    ap.add_argument("--pattern", default="", help="目录下的匹配串，如 *hutao*.wav；缺省用 --ext")
    ap.add_argument("--ext", default=".wav", help="缺省扩展名（配合 --pattern 为空时）")
    ap.add_argument("--probe-sec", type=float, default=20.0, help="每个文件取中段多少秒做频谱统计")
    ap.add_argument("--max-files", type=int, default=0, help="只抽查前 N 个（0=全部）")
    ap.add_argument("--pitch-files", type=int, default=24, help="取前 N 个算音高分布（0=不算）")
    ap.add_argument("--json", default="", help="报告落盘路径")
    ap.add_argument("--ffmpeg", default=DEFAULT_FFMPEG)
    a = ap.parse_args()

    files = collect(a.path, a.pattern, a.ext)
    if a.max_files:
        files = files[:a.max_files]
    if not files:
        print(f"没有匹配文件：{a.path} / {a.pattern or '*'+a.ext}")
        return 1

    rows, sr_ct, suffix = [], Counter(), Counter()
    total_s, total_hf_s, snr_list = 0.0, 0.0, []
    shift_s, dup_hashes = 0.0, Counter()
    for idx, p in enumerate(files):
        name = os.path.basename(p)
        shifted = bool(re.search(r"_\+\d+(?=\.)", name))
        suffix["变调副本" if shifted else "原始"] += 1
        try:
            info = sf.info(p)
            sr, ch, dur = info.samplerate, info.channels, info.frames / info.samplerate
        except Exception:
            sr = ch = None
            dur = ffmpeg_duration(p, a.ffmpeg)
        sr_ct[(sr, ch)] += 1
        total_s += dur
        if shifted:
            shift_s += dur
        start = max(0.0, dur * 0.5 - a.probe_sec / 2)
        x = decode(p, sr or 48000, start, min(a.probe_sec, max(1.0, dur)), a.ffmpeg)
        st = spec_stats(x, sr or 48000)
        row = {"file": p, "sr": sr, "ch": ch, "sec": round(dur, 2), "shifted": shifted, **st}
        if x.size:
            row["snr_db"] = snr_estimate(x, sr or 48000)
            if row["snr_db"] is not None:
                snr_list.append(row["snr_db"])
            hf = st.get("b20_24k")
            # 20–24k 相对 1–4k 高于门限才算「真 48k」（原生 −23~−43，AAC −98~−102）
            if hf is not None and hf > GATE["hf20_rel_median"]:
                total_hf_s += dur
            if x.size > 22050 * 2:
                q = np.round(np.abs(np.fft.rfft(x[: 22050]))[:64], 3)
                dup_hashes[hash(q.tobytes())] += 1
        rows.append(row)
        if idx and idx % 50 == 0:
            print(f"  …{idx}/{len(files)}", file=sys.stderr)

    agg = {}
    if a.pitch_files:
        pstats = []
        for p in files[:a.pitch_files]:
            x = decode(p, 48000, 0.0, 12.0, a.ffmpeg)
            ps = pitch_stats(x, 48000)
            if ps:
                pstats.append(ps)
        if pstats:
            agg = {k: round(float(np.median([d[k] for d in pstats])), 1) for k in pstats[0]}

    n = len(rows)
    tot_min = total_s / 60.0
    dup = sum(c - 1 for c in dup_hashes.values() if c > 1)
    med = lambda k: round(float(np.median([r[k] for r in rows if r.get(k) is not None])), 1) \
        if any(r.get(k) is not None for r in rows) else None
    summary = {
        "path": a.path, "files": n,
        "sr_dist": {f"{k[0]}/{k[1]}ch": v for k, v in sr_ct.most_common(6)},
        "total_min": round(tot_min, 1),
        "shifted_files": suffix["变调副本"], "shifted_min": round(shift_s / 60.0, 1),
        "hf20_min": round(total_hf_s / 60.0, 1),
        "hf20_share": round(total_hf_s / max(total_s, 1e-9), 3),
        "ceiling_k_median": med("ceiling_k"),
        "hf20_rel_median": med("b20_24k"),
        "flat_1_8k_median": med("flat_1_8k"),
        "snr_db_median": round(float(np.median(snr_list)), 1) if snr_list else None,
        "snr_p10": round(float(np.percentile(snr_list, 10)), 1) if snr_list else None,
        "dup_extra": dup, "dup_share": round(dup / max(n, 1), 3),
    }
    if agg:
        summary.update(agg)

    print(json.dumps(summary, ensure_ascii=False, indent=2))

    fails = []
    if summary["hf20_share"] < 0.95:
        fails.append(f"20–24k 达标时长占比 {summary['hf20_share']:.0%} < 95%（48k 训练要原生高频）")
    if summary["ceiling_k_median"] is not None and summary["ceiling_k_median"] < GATE["ceiling_k"]:
        fails.append(f"频谱天花板 {summary['ceiling_k_median']}k < {GATE['ceiling_k']}k（转码砍高频）")
    if summary["snr_db_median"] is not None and summary["snr_db_median"] < GATE["snr_db"]:
        fails.append(f"SNR 中位 {summary['snr_db_median']}dB < {GATE['snr_db']}dB")
    if summary["flat_1_8k_median"] is not None and summary["flat_1_8k_median"] > GATE["flat_1_8k_max"]:
        fails.append(f"1–8k 平坦度 {summary['flat_1_8k_median']} > {GATE['flat_1_8k_max']}（混音/噪声多）")
    if summary["total_min"] < GATE["total_min"]:
        fails.append(f"总时长 {summary['total_min']}min < {GATE['total_min']}min")
    if summary.get("pitch_p95") and summary["pitch_p95"] < GATE["pitch_p95_hz"]:
        fails.append(f"pitch p95 {summary['pitch_p95']}Hz < {GATE['pitch_p95_hz']}Hz（演唱音域不够）")
    if summary["shifted_files"]:
        fails.append(f"{summary['shifted_files']} 个是变调副本（{summary['shifted_min']}min），不算原生语料")
    if summary["dup_share"] > GATE["dup_share"]:
        fails.append(f"重复率 {summary['dup_share']:.0%} > {GATE['dup_share']:.0%}")

    print("通过线：", "✅ 全部达标" if not fails else "")
    for f in fails:
        print("  ✗", f)

    if a.json:
        os.makedirs(os.path.dirname(os.path.abspath(a.json)), exist_ok=True)
        with open(a.json, "w", encoding="utf-8") as fh:
            json.dump({"summary": summary, "gate": GATE, "fails": fails, "rows": rows}, fh,
                      ensure_ascii=False, indent=1)
        print("报告 →", a.json)
    return 0 if not fails else 2


if __name__ == "__main__":
    raise SystemExit(main())