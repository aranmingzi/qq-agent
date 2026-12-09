import sys, numpy as np, librosa
sys.path.insert(0, r"C:\QQAgent\diffsinger-hutao")
import sing_engine as se
notes = se.load_melody(r"C:\QQAgent\_cmp_qhc2\melody_qhc_f0.json", 0)
m = len(notes)
fitted = se.fit_melody_time(notes, m)
ys, sr = librosa.load(r"C:\QQAgent\_cmp_qhc2\ds_stems36\vocals.wav", sr=22050, mono=True)
f0, vf, _ = librosa.pyin(ys, fmin=65, fmax=1000, sr=sr, frame_length=2048, hop_length=256)
hop = 256.0/sr
slot = sum(d for _, d in notes)/m
t = np.arange(len(f0))*hop
d=[]
for i,(midi,dur) in enumerate(fitted):
    sel=(t>=i*slot)&(t<(i+1)*slot)&vf&np.isfinite(f0)&(f0>0)
    if sel.sum()<3: continue
    ref=69+12*np.log2(np.median(f0[sel])/440.0)
    d.append((midi-ref)*100)
d=np.abs(np.array(d))
print("谱面 vs 原唱: 中位 %.0f  p90 %.0f  ±50 内 %.0f%%  ±100 内 %.0f%%"%(np.median(d),np.percentile(d,90),(d<=50).mean()*100,(d<=100).mean()*100))
