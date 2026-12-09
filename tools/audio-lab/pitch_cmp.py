# -*- coding: utf-8 -*-
"""音准对比（修正版）：每条资本补偿量后看残差；B站版同时扫描时轴与移调"""
import sys, json, numpy as np, soundfile as sf, librosa

SR, HOP = 22050, 256

def f0track(p):
    y, s = sf.read(p, always_2d=True, dtype="float32")
    y = y.mean(1)
    if s != SR:
        y = librosa.resample(y, orig_sr=s, target_sr=SR)
    f0 = librosa.pyin(y, fmin=90, fmax=1000, sr=SR, frame_length=2048, hop_length=HOP,
                      fill_na=np.nan)[0]
    return 1200*np.log2(np.where(np.isfinite(f0) & (f0 > 0), f0, np.nan)/440.0)

def cmp(ref, tgt, dt=0, comp=0.0, tag=""):
    n = min(len(ref), len(tgt))
    if dt >= 0:
        a, b = ref[dt:n], tgt[:n-dt]
    else:
        a, b = ref[:n+dt], tgt[-dt:n]
    b = b + comp*100
    m = np.isfinite(a) & np.isfinite(b)
    if m.sum() < 50:
        return {"tag": tag, "frames": int(m.sum())}
    e = b[m] - a[m]
    gross = np.abs(e) > 400
    fine = np.abs(e[~gross])
    return {"tag": tag, "frames": int(m.sum()),
            "median_abs_cents": round(float(np.median(fine)), 1),
            "p90_abs_cents": round(float(np.percentile(fine, 90)), 1),
            "within_25c_pct": round(float(np.mean(fine <= 25)*100), 1),
            "within_50c_pct": round(float(np.mean(fine <= 50)*100), 1),
            "gross_pct": round(float(np.mean(gross)*100), 2),
            "bias_cents": round(float(np.median(e[~gross])), 1)}

ref = f0track(sys.argv[1])
tB = f0track(sys.argv[2]); tC = f0track(sys.argv[3]); tA = f0track(sys.argv[4])
out = []
out.append(cmp(ref, tB, 0, -2.0, "P2升2 补偿-2半音 vs 原唱"))
out.append(cmp(ref, tC, 0, 0.0, "P2原调 vs 原唱"))
best = None
for comp in (1.0, 1.5, 2.0, 2.5, 3.0):
    for dt in np.arange(-4.0, 4.01, 0.05):
        r = cmp(ref, tA, int(round(dt*SR/HOP)), comp, f"B站 dt={dt:.2f} 补偿{comp}")
        sc = r.get("within_50c_pct", 0) - 2*r.get("gross_pct", 0)
        if best is None or sc > best[0]:
            best = (sc, r)
out.append({"B站最佳": best[1]})
print(json.dumps(out, ensure_ascii=False, indent=1))