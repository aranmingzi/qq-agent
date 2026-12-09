# -*- coding: utf-8 -*-
"""把 DiffSinger 唱出来的人声和原曲伴奏混成一段成品（沿用我们对齐 B站的母带口径）。

用法:
  python mix_ds.py VOCAL.wav STEMS_DIR OUT.wav [--vocal-lead 1.0]
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

import numpy as np
import soundfile as sf

FF = Path(r"C:\QQAgent\gpt-sovits-app\GPT-SoVITS-v2pro-20250604\bin\ffmpeg.exe")


def run(cmd: list[str]) -> str:
    p = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if p.returncode != 0:
        raise SystemExit(f"ffmpeg 失败: {' '.join(cmd[:6])}...\n{p.stderr[-800:]}")
    return p.stderr


def mean_db(path: Path) -> float:
    err = run([str(FF), "-hide_banner", "-i", str(path), "-af", "volumedetect", "-f", "null", "-"])
    m = re.findall(r"mean_volume:\s*(-?[\d.]+) dB", err)
    if not m:
        raise SystemExit(f"volumedetect 没给结果: {path}")
    return float(m[-1])


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("vocal")
    ap.add_argument("stems")
    ap.add_argument("out")
    ap.add_argument("--vocal-lead", type=float, default=1.0, help="人声相对伴奏高多少 dB")
    ap.add_argument("--target-i", type=float, default=-10.5)
    ap.add_argument("--target-tp", type=float, default=-0.5)
    ap.add_argument("--work", default="")
    a = ap.parse_args()

    vocal = Path(a.vocal)
    stems = Path(a.stems)
    out = Path(a.out)
    work = Path(a.work) if a.work else out.with_name(out.stem + "_work")
    work.mkdir(parents=True, exist_ok=True)

    # 1) 伴奏：bass+drums+other
    inst = work / "inst.wav"
    run([str(FF), "-hide_banner", "-loglevel", "error", "-y",
         "-i", str(stems / "bass.wav"), "-i", str(stems / "drums.wav"), "-i", str(stems / "other.wav"),
         "-filter_complex", "[0:a][1:a][2:a]amix=inputs=3:duration=longest:dropout_transition=0[o]",
         "-map", "[o]", "-ar", "44100", "-ac", "2", str(inst)])

    # 2) 人声：补一点 2–6k 与 9k 以上（DiffSinger 出声偏暗），轻微去齿音
    vox = work / "vox_eq.wav"
    run([str(FF), "-hide_banner", "-loglevel", "error", "-y", "-i", str(vocal),
         "-af", "highpass=f=80,equalizer=f=3500:width_type=o:width=1.4:g=2.5,"
                "treble=g=3.5:f=9000,deesser=i=0.4,"
                "aformat=sample_fmts=fltp:channel_layouts=stereo",
         "-ar", "44100", "-ac", "2", str(vox)])

    # 3) 电平配平：人声 = 伴奏 + lead
    v_db, i_db = mean_db(vox), mean_db(inst)
    gain = (i_db + a.vocal_lead) - v_db
    gain = max(-24.0, min(30.0, gain))
    premix = work / "premix.wav"
    run([str(FF), "-hide_banner", "-loglevel", "error", "-y",
         "-i", str(vox), "-i", str(inst),
         "-filter_complex", f"[0:a]volume={gain:.2f}dB[v];[v][1:a]amix=inputs=2:duration=longest:dropout_transition=0[o]",
         "-map", "[o]", "-ar", "44100", "-ac", "2", str(premix)])

    # 4) 母带：两遍 loudnorm + 限幅
    err = run([str(FF), "-hide_banner", "-y", "-i", str(premix),
               "-af", f"loudnorm=I={a.target_i}:TP={a.target_tp}:LRA=11:print_format=json",
               "-f", "null", "-"])
    m = re.findall(r"\{[^{}]*\"input_i\"[^{}]*\}", err, re.S)
    meas = json.loads(m[-1]) if m else None
    limit = 10 ** (a.target_tp / 20.0)
    loud_chain = (f"loudnorm=I={a.target_i}:TP={a.target_tp}:LRA=11:"
                  f"measured_I={meas['input_i']}:measured_TP={meas['input_tp']}:"
                  f"measured_LRA={meas['input_lra']}:measured_thresh={meas['input_thresh']}:"
                  f"offset={meas['target_offset']}:linear=true,") if meas else f"loudnorm=I={a.target_i}:TP={a.target_tp}:LRA=11,"
    run([str(FF), "-hide_banner", "-loglevel", "error", "-y", "-i", str(premix),
         "-af", loud_chain + f"alimiter=limit={limit:.3f}:level=0",
         "-ar", "44100", "-ac", "2", str(out)])

    y, sr = sf.read(out, always_2d=True)
    rms = 20 * np.log10(np.sqrt((y ** 2).mean()) + 1e-12)
    peak = 20 * np.log10(np.abs(y).max() + 1e-12)
    print(json.dumps({"out": str(out), "dur": round(len(y) / sr, 2), "rms_db": round(rms, 2),
                      "peak_db": round(peak, 2), "vocal_gain_db": round(gain, 2),
                      "vox_db": round(v_db, 2), "inst_db": round(i_db, 2)}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())