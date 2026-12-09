# -*- coding: utf-8 -*-
"""用 demucs API（本地已缓存权重，不联网）分离人声，soundfile 落盘"""
import sys, os
import soundfile as sf
from demucs.api import Separator

def main(src, outdir, model="htdemucs"):
    os.makedirs(outdir, exist_ok=True)
    sep = Separator(model=model, device="cpu", progress=False)
    _, separated = sep.separate_audio_file(src)
    sr = sep.samplerate
    for name, wav in separated.items():
        dst = os.path.join(outdir, f"{name}.wav")
        sf.write(dst, wav.detach().cpu().numpy().T, sr, subtype="PCM_16")
        print("wrote", dst, wav.shape)

if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])