# -*- coding: utf-8 -*-
"""给 _dl/hutao/wav 里的片段打分，挑出适合做 GSV 参考音频的。
评分口径与 harvest-refs.py 保持一致：带宽/hf8/SNR/能量起伏/时长。
"""
import os, sys, json
import numpy as np, soundfile as sf, librosa

SRC = r"C:\QQAgent\_dl\hutao\wav"

def bw(mono, sr):
    sp = np.abs(np.fft.rfft(mono * np.hanning(len(mono))))
    f = np.fft.rfftfreq(len(mono), 1 / sr)
    db = 20 * np.log10(sp + 1e-12)
    db -= db.max()
    idx = np.where(db > -40)[0]
    return float(f[idx[-1]]) if len(idx) else 0.0

def hf8(mono, sr):
    sp = np.abs(np.fft.rfft(mono * np.hanning(len(mono)))) ** 2
    f = np.fft.rfftfreq(len(mono), 1 / sr)
    tot = sp.sum() + 1e-12
    return float(sp[f >= 8000].sum() / tot * 100)

def snr(mono):
    rms = librosa.feature.rms(y=mono, frame_length=1024, hop_length=256)[0]
    rms = rms + 1e-9
    hi = np.percentile(rms, 90); lo = np.percentile(rms, 10)
    return float(20 * np.log10(hi / lo)) if lo > 0 else 0.0

def dyn(mono):
    rms = librosa.feature.rms(y=mono, frame_length=1024, hop_length=256)[0]
    m = rms.mean() + 1e-9
    return float(rms.std() / m)

rows = []
for name in sorted(os.listdir(SRC)):
    if not name.endswith('.wav'): continue
    p = os.path.join(SRC, name)
    try:
        y, sr = sf.read(p, dtype='float32')
    except Exception as e:
        print('skip', name, e); continue
    if y.ndim > 1: y = y.mean(axis=1)
    dur = len(y) / sr
    if dur < 3.0 or dur > 12.0:
        continue
    peak = float(np.abs(y).max())
    if peak < 0.02:
        continue
    b = bw(y, sr); h = hf8(y, sr); s = snr(y); d = dyn(y)
    # 有效语音占比：能量高于 -35dB 的帧比例
    rms = librosa.feature.rms(y=y, frame_length=1024, hop_length=256)[0]
    voiced = float((20 * np.log10(rms + 1e-9) > -35).mean())
    score = (min(b, 16000) / 16000 * 3.0) + min(h / 3.0, 1.0) * 1.5 + min(max(s, 0) / 60, 1) * 1.5 \
            + min(max(d, 0) / 1.2, 1) * 2.0 + voiced * 1.0 + max(0, 1 - abs(dur - 7) / 5) * 0.5
    rows.append(dict(file=name, dur=round(dur, 2), bw=round(b), hf8=round(h, 2), snr=round(s, 1),
                     dyn=round(d, 2), voiced=round(voiced, 2), score=round(score, 2)))

rows.sort(key=lambda r: -r['score'])
print(f'候选 {len(rows)} 条（3~12s）。前 20：')
for r in rows[:20]:
    print(f"  {r['file']:<16} {r['score']:.2f}  {r['dur']:>5.2f}s bw={r['bw']:>5} hf8={r['hf8']:>5} snr={r['snr']:>5} dyn={r['dyn']:>4} v={r['voiced']}")
json.dump(rows, open(r"C:\QQAgent\cache\hutao-scores.json", "w", encoding="utf-8"), ensure_ascii=False, indent=1)
