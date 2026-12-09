#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成 RVC 训练用的 filelist.txt。

★ 每行 5 段（不是 6 段），而且第 2 段是**特征 npy**，不是 wav：
    wav|feature_npy|pitch_npy|pitchf_npy|speaker_id

这一条是读源码读出来的，不是猜的。`data_utils.py:get_audio_text_pair()`：
    wav_path, phone, pitch, pitchf, dv = audiopath_and_text
    spec, wav = self.get_audio(wav_path)          ← 第 1 段：0_gt_wavs（训练用高采样率）
    phone, pitch, pitchf = self.get_labels(phone, pitch, pitchf)
而 `get_labels()` 里：
    phone = np.load(phone); phone = np.repeat(phone, 2, axis=0)
    phone = phone[:n_num, :]                      ← 必须是 2D (frames, 768)
2a_f0 / 2b-f0nsf 是 1D (frames,)，feature 才是 2D。

踩过的两个错：
  1. 写 6 段 → `ValueError: too many values to unpack (expected 5)`
  2. 把 16k wav 放第 2 段 → `IndexError: too many indices for array:
     array is 1-dimensional, but 2 were indexed`（拿 wav 路径当特征 npy 去 np.load）

为什么需要单独一个脚本：`utils.get_hparams()` 把 training_files 写死成
`<exp_dir>/filelist.txt`，但 20240604 分支里**没有任何代码负责生成它**
（原版是 WebUI 点「一键训练」时顺手写的）。命令行直接调 train.py 会
FileNotFoundError。这里补上。

用法：python tools/rvc_filelist.py --exp smoke --root <RVC代码根>
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")


def build(logs: Path, out: Path | None = None):
    gt = logs / "0_gt_wavs"
    f0 = logs / "2a_f0"
    f0nsf = logs / "2b-f0nsf"
    feat = logs / "3_feature768"
    if not feat.is_dir():
        feat = logs / "3_feature256"
    if not feat.is_dir():
        print(f"❌ 找不到特征目录（3_feature768 / 3_feature256）于 {logs}")
        return 1

    rows, missing = [], 0
    # 以 gt wav 为主索引（训练时读它拿高采样率音频；16k 那份是提特征用的中间产物）
    for wav in sorted(gt.glob("*.wav")):
        stem = wav.stem
        parts = [
            wav,
            feat / f"{stem}.npy",          # ← 第 2 段是特征（2D），不是 wav
            f0 / f"{stem}.wav.npy",
            f0nsf / f"{stem}.wav.npy",
        ]
        if not all(p.is_file() for p in parts):
            missing += 1
            continue
        rows.append("|".join([p.as_posix() for p in parts] + ["0"]))

    if not rows:
        print(f"❌ 没有可用的完整样本（缺 {missing} 个）")
        return 1
    dst = out or (logs / "filelist.txt")
    dst.write_text("\n".join(rows) + "\n", encoding="utf-8")
    print(f"✅ {dst}  {len(rows)} 行（5 段：wav|feat|f0|f0nsf|sid）"
          + (f"，跳过不完整 {missing}" if missing else ""))
    print(f"   示例：{rows[0]}")
    return 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", default=r"C:\QQAgent\_rvc_train\Retrieval-based-Voice-Conversion-WebUI-20240604")
    ap.add_argument("--exp", default="smoke")
    ap.add_argument("--out", default="")
    a = ap.parse_args()
    logs = Path(a.root) / "logs" / a.exp
    return build(logs, Path(a.out) if a.out else None)


if __name__ == "__main__":
    sys.exit(main())
