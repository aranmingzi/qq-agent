# -*- coding: utf-8 -*-
"""把两版 30s 成品各自分离出人声，给「吐字连贯性」的测量用。

用法（必须用 diffsinger-env 的解释器，demucs 只装在那里）：
    python _cmp_qhc2/sep2.py in1.wav out_dir1 in2.wav out_dir2 ...
"""
import sys
from pathlib import Path

import numpy as np
import soundfile as sf


def main() -> int:
    args = sys.argv[1:]
    if len(args) % 2:
        print("参数要成对：in.wav out_dir")
        return 2
    from demucs.api import Separator

    sep = Separator(model="htdemucs", device="cpu", progress=False)
    for i in range(0, len(args), 2):
        src, dst = Path(args[i]), Path(args[i + 1])
        dst.mkdir(parents=True, exist_ok=True)
        x, sr = sf.read(str(src), always_2d=True)
        _orig, stems = sep.separate_tensor(
            __import__("torch").from_numpy(x.T.astype("float32")), sr)
        for name, ten in stems.items():
            arr = ten.detach().cpu().numpy().T
            sf.write(str(dst / f"{name}.wav"), arr, sr)
        print("sep:", src.name, "→", dst)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())