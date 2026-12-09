# -*- coding: utf-8 -*-
"""B站版音准：忽略八度级错误（wrap 到 ±600 音分），补偿 +2 半音后与周杰伦人声比"""
import json, numpy as np, soundfile as sf, librosa
SR, HOP = 22050, 256

def t(p):
    y, s = sf.read(p, always_2d=True, dtype="float32")
    y = y.mean(1)
    if s != SR:
        y = librosa.resample(y, orig_sr=s, target_sr=SR)
    f0 = librosa.pyin(y, fmin=90, fmax=1000, sr=SR, frame_length=2048, hop_length=HOP,
                      fill_na=np.nan)[0]
    return 1200*np.log2(np.where(np.isfinite(f0) & (f0 > 0), f0, np.nan)/440.0)

ref = t(r'_cmp_qhc\voc_O\vocals.wav')
a = t(r'_cmp_qhc\voc_A\vocals.wav')
b = t(r'_cmp_qhc\voc_B\vocals.wav')

def score(x, y, d, comp):
    n = min(len(x), len(y))
    if d >= 0:
        x1, y1 = x[d:n], y[:n-d]
    else:
        x1, y1 = x[:n+d], y[-d:n]
    y1 = y1 + comp*100
    m = np.isfinite(x1) & np.isfinite(y1)
    if m.sum() < 200:
        return None
    e = y1[m] - x1[m]
    w = (e + 600) % 1200 - 600
    ok = np.abs(w) < 200
    if ok.sum() < 100:
        return None
    return dict(within50=float(np.mean(np.abs(w[ok]) <= 50))*100,
                within25=float(np.mean(np.abs(w[ok]) <= 25))*100,
                med=float(np.median(np.abs(w[ok]))),
                usable=float(ok.mean()*100), frames=int(m.sum()))

best = None
for dt in np.arange(-4.0, 4.01, 0.05):
    r = score(ref, a, int(round(dt*SR/HOP)), 2.0)
    if r and (best is None or r["within50"] > best[0]["within50"]):
        best = (r, round(dt, 2))
res = {"bili": {"dt_s": best[1], **{k: round(v, 1) for k, v in best[0].items()}}}
for dt in (-3.1, -2.6, -3.6):
    r = score(ref, a, int(round(dt*SR/HOP)), 2.0)
    if r:
        res[f"bili_dt_{dt}"] = {k: round(v, 1) for k, v in r.items()}
res["p2_same_axis"] = {k: round(v, 1) for k, v in score(ref, b, 0, -2.0).items()}
print(json.dumps(res, ensure_ascii=False, indent=1))