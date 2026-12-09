import sys, numpy as np, librosa
sys.path.insert(0, r"C:\QQAgent\diffsinger-hutao")
import sing_engine as se
notes = se.load_melody(r"C:\QQAgent\_cmp_qhc2\melody_qhc_f0.json", 0)
fitted = se.fit_melody_time(notes, len(notes))
y, sr = librosa.load(r"C:\QQAgent\_cmp_qhc2\ds_sing_f0.wav", sr=22050, mono=True)
f0, vf, _ = librosa.pyin(y, fmin=65, fmax=1000, sr=sr, frame_length=2048, hop_length=256)
hop = 256.0/sr; slot = sum(d for _, d in notes)/len(notes); t = np.arange(len(f0))*hop
d=[]; z=[]
for i,(midi,dur) in enumerate(fitted):
    sel=(t>=i*slot)&(t<(i+1)*slot)&vf&np.isfinite(f0)&(f0>0)
    if sel.sum()<3: continue
    m_out = 69+12*np.log2(np.median(f0[sel])/440.0)
    d.append((m_out-midi)*100); z.append((i, midi, round(m_out,2)))
d=np.array(d)
print("输出 vs 谱面: 有符号中位 %+.0f  绝对中位 %.0f  p90 %.0f  ±50 内 %.0f%%"%(np.median(d),np.median(np.abs(d)),np.percentile(np.abs(d),90),(np.abs(d)<=50).mean()*100))
print("前 10 槽 谱/输出:", z[:10])
