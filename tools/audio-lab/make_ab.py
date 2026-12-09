# -*- coding: utf-8 -*-
"""拼 A/B 试听文件：A(B站缓存) → 1s 静音 → B(本地P2升2)，两边对齐到同一 RMS"""
import numpy as np, soundfile as sf, sys

def load(p, sr=44100):
    y, s = sf.read(p, always_2d=True, dtype="float32")
    if s != sr:
        import librosa
        y = np.stack([librosa.resample(y[:, i], orig_sr=s, target_sr=sr) for i in range(y.shape[1])], 1)
    return y, sr

def to_stereo(y):
    return y if y.shape[1] == 2 else np.repeat(y, 2, axis=1)

def rms_db(y):
    return 20*np.log10(np.sqrt(np.mean(y**2)) + 1e-12)

a, sr = load(sys.argv[1]); b, sr2 = load(sys.argv[2])
a, b = to_stereo(a), to_stereo(b)
n = min(len(a), len(b)); a, b = a[:n], b[:n]
target = -14.0
ga = 10**((target - rms_db(a))/20); gb = 10**((target - rms_db(b))/20)
a, b = a*ga, b*gb
# 峰值保护
m = max(np.abs(a).max(), np.abs(b).max())
if m > 0.89:
    a *= 0.89/m; b *= 0.89/m
gap = np.zeros((int(1.0*sr), 2), dtype="float32")
out = np.concatenate([a, gap, b], 0)
sf.write(sys.argv[3], out, sr, subtype="PCM_16")
print("wrote", sys.argv[3], round(len(out)/sr, 2), "s | gain A", round(20*np.log10(ga), 1),
      "dB | gain B", round(20*np.log10(gb), 1), "dB")
print("A rms", round(rms_db(a), 2), "B rms", round(rms_db(b), 2))