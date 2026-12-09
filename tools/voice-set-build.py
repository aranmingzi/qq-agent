# -*- coding: utf-8 -*-
"""把「原生解包干声」合并成一份干净的 32k 训练集。

来源：
  1. E:\\AnimeWwiseData\\Out\\genshin 里 *hutao* 的文件（52.7 min，真实带宽 15k）
  2. HF simon3000/genshin-voice 解包 _probe\\hf\\Hu_Tao（42.7 min，真实带宽 14k）
两台来源都是同一批游戏解包再分发的产物，重叠很多，所以必须去重。

处理链（每个文件）：
  ffmpeg 解码成 48k mono float → 掐头尾静音（-45dB）→ 时长/SNR/峰值筛 →
  截到 20s → 频谱指纹去重（跨来源、也去自己内部的近似重复）→ 写 32k mono PCM_16

用法：
  python tools/voice-set-build.py --out voice-sets/hutao32-native
"""
from __future__ import annotations

import argparse
import glob
import importlib.util
import io
import json
import os
import subprocess
import sys
import time
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
FFMPEG = ROOT / "gpt-sovits-app" / "GPT-SoVITS-v2pro-20250604" / "bin" / "ffmpeg.exe"

SOURCES = [
    (r"E:\AnimeWwiseData\Out\genshin", "*hutao*.wav"),
    (str(ROOT / "_probe" / "hf" / "Hu_Tao"), "*.wav"),
]

MIN_SEC = 1.2
MAX_SEC = 20.0
MIN_SNR = 26.0
PEAK_LIMIT = 0.995        # 超过则按峰值降到 -3.5dBFS 再来，不再直接丢
TARGET_SR = 32000
DUP_COS = 0.985           # 只在时长接近（±8%）时比对，避免把不同台词并掉

_audit = None


def audit_mod():
    """复用 tools/voice-set-audit.py 里的 decode / snr_estimate。"""
    global _audit
    if _audit is None:
        spec = importlib.util.spec_from_file_location(
            "vsa", str(ROOT / "tools" / "voice-set-audit.py"))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        _audit = mod
    return _audit


def decode_mono48(path: str) -> np.ndarray:
    """整段解码成 48k mono float32，并掐掉头尾静音（-45dB, 至少 120ms 静音）。"""
    a = audit_mod()
    x = a.decode(path, 48000, 0.0, 0.0, str(FFMPEG))
    if x is None or len(x) == 0:
        return np.array([], dtype=np.float32)
    # 掐静音：按 20ms 帧算 RMS，找首个/末个 > -45dBFS 的帧
    hop = 960
    n = len(x) // hop
    if n < 2:
        return np.array([], dtype=np.float32)
    rms = np.sqrt(np.mean(x[: n * hop].reshape(n, hop) ** 2, axis=1) + 1e-12)
    db = 20 * np.log10(rms + 1e-12)
    idx = np.where(db > -45.0)[0]
    if len(idx) == 0:
        return np.array([], dtype=np.float32)
    # 前后各留 60ms 余量
    lo = max(0, idx[0] * hop - 2880)
    hi = min(len(x), (idx[-1] + 1) * hop + 2880)
    return x[lo:hi]


def fingerprint(x: np.ndarray) -> np.ndarray:
    """16 帧 × 24 频带的对数能量指纹（取前 8s，按时序去均值），用于近似重复判定。"""
    seg = x[: 8 * 48000]
    if len(seg) < 48000:
        return np.zeros(16 * 24, dtype=np.float32)
    hop, n = 2048, 2048
    frames = 1 + (len(seg) - n) // hop
    win = np.hanning(n)
    freqs = np.fft.rfftfreq(n, 1 / 48000)
    edges = np.geomspace(60, 16000, 25)
    band_idx = [np.where((freqs >= edges[k]) & (freqs < edges[k + 1]))[0] for k in range(24)]
    mat = np.zeros((frames, 24), dtype=np.float32)
    for i in range(frames):
        mag = np.abs(np.fft.rfft(seg[i * hop:i * hop + n] * win))
        for k in range(24):
            mat[i, k] = mag[band_idx[k]].mean() if len(band_idx[k]) else 0.0
    # 压到 16 帧
    idx = np.linspace(0, frames - 1, 16).astype(int)
    mat = np.log10(mat[idx] + 1e-9)
    mat = mat - mat.mean(axis=0, keepdims=True)     # 去掉整体亮度/增益的影响
    v = mat.reshape(-1)
    return v / (np.linalg.norm(v) + 1e-9)


def write_32k(x: np.ndarray, out_path: Path) -> None:
    """把 48k float 波形写成 32k mono PCM_16（ffmpeg 重采样）。"""
    p = subprocess.Popen(
        [str(FFMPEG), "-hide_banner", "-loglevel", "error", "-y",
         "-f", "f32le", "-ar", "48000", "-ac", "1", "-i", "pipe:0",
         "-ar", str(TARGET_SR), "-ac", "1", "-c:a", "pcm_s16le", str(out_path)],
        stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    p.communicate(x.astype(np.float32).tobytes())


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(ROOT / "voice-sets" / "hutao32-native"))
    ap.add_argument("--max-per-source", type=int, default=0)
    ap.add_argument("--sample", type=int, default=0, help="每个来源随机抽几首（诊断用）")
    ap.add_argument("--max-files", type=int, default=0, help="调试用：最多处理多少文件")
    a = ap.parse_args()

    out_dir = Path(a.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    for old in out_dir.glob("*.wav"):
        old.unlink()

    files: list[tuple[str, str]] = []
    for src, pat in SOURCES:
        hits = sorted(glob.glob(os.path.join(src, "**", pat), recursive=True))
        if a.sample:
            rng = np.random.default_rng(20261120)
            hits = list(rng.choice(hits, size=min(a.sample, len(hits)), replace=False)) if hits else hits
        if a.max_per_source:
            hits = hits[: a.max_per_source]
        tag = Path(src).name
        print(f"[来源] {src} / {pat} → {len(hits)} 个文件")
        for h in hits:
            files.append((h, tag))
    if a.max_files:
        files = files[: a.max_files]

    kept: list[tuple[np.ndarray, float]] = []
    rows: list[dict] = []
    stat = {"seen": 0, "empty": 0, "short": 0, "long_ok": 0, "snr": 0, "dup": 0, "normalized": 0}
    t0 = time.time()

    for i, (path, src_tag) in enumerate(files, 1):
        stat["seen"] += 1
        x = decode_mono48(path)
        if len(x) == 0:
            stat["empty"] += 1
            continue
        dur = len(x) / 48000.0
        if dur < MIN_SEC:
            stat["short"] += 1
            continue
        if dur > MAX_SEC:
            x = x[: int(MAX_SEC * 48000)]
            dur = MAX_SEC
            stat["long_ok"] += 1
        snr = audit_mod().snr_estimate(x, 48000)
        snr = float(snr) if snr is not None else 0.0
        peak = float(np.max(np.abs(x)))
        if snr < MIN_SNR:
            stat["snr"] += 1
            continue
        if peak > PEAK_LIMIT:
            x = x * (10 ** (-3.5 / 20) / peak)
            peak = float(np.max(np.abs(x)))
            stat["normalized"] += 1
        fp = fingerprint(x)
        is_dup = False
        for prev_fp, prev_dur in kept:
            if abs(dur - prev_dur) <= max(0.12, 0.08 * prev_dur) and float(np.dot(fp, prev_fp)) >= DUP_COS:
                is_dup = True
                break
        if is_dup:
            stat["dup"] += 1
            continue
        kept.append((fp, dur))
        out_name = f"hutao32_{len(rows) + 1:05d}.wav"
        write_32k(x, out_dir / out_name)
        rows.append({"file": out_name, "source": src_tag, "src_path": path,
                     "sec": round(dur, 3), "snr_db": round(snr, 1), "peak": round(peak, 3)})
        if i % 25 == 0:
            el = time.time() - t0
            print(f"  {i}/{len(files)} 收 {len(rows)}  {sum(r['sec'] for r in rows) / 60:.1f}min  {el:.0f}s")

    total_min = sum(r["sec"] for r in rows) / 60.0
    with open(out_dir / "manifest.tsv", "w", encoding="utf-8") as f:
        f.write("file\tsource\tsec\tsnr_db\tpeak\tsrc_path\n")
        for r in rows:
            f.write(f"{r['file']}\t{r['source']}\t{r['sec']}\t{r['snr_db']}\t{r['peak']}\t{r['src_path']}\n")
    summary = {"out": str(out_dir), "kept": len(rows), "total_min": round(total_min, 2),
               "sr": TARGET_SR, "stats": stat,
               "by_source": {t: round(sum(r["sec"] for r in rows if r["source"] == t) / 60, 2)
                             for t in sorted({r["source"] for r in rows})},
               "sec_elapsed": round(time.time() - t0, 1)}
    with open(out_dir / "build.json", "w", encoding="utf-8") as f:
        json.dump(summary, f, ensure_ascii=False, indent=2)
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())