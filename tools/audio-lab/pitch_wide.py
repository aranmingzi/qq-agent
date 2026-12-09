import sys, numpy as np, librosa
sys.path.insert(0,r"C:\QQAgent\_cmp_qhc2")
import ds_pitch_check as pc
f_o,v_o,hop=pc.f0track(sys.argv[1]); f_r,v_r,_=pc.f0track(sys.argv[2])
t_o=np.arange(len(f_o))*hop; t_r=np.arange(len(f_r))*hop
best=None
for dt in np.arange(-2.0,2.001,0.02):
    fr=np.interp(t_o-dt,t_r,f_r); vr=np.interp(t_o-dt,t_r,v_r.astype(float))>0.5
    m=v_o&vr&np.isfinite(f_o)&np.isfinite(fr)&(f_o>0)&(fr>0)
    if m.sum()<200: continue
    c=np.abs(pc.cents(f_o[m],fr[m])); med=float(np.median(c))
    if best is None or med<best[1]: best=(dt,med,float(np.percentile(c,90)),float((c<=35).mean()),float((c>300).mean()),int(m.sum()))
print("dt %+.2f med %.0f p90 %.0f w35 %.1f%% gross %.1f%% n %d"%(best[0],best[1],best[2],best[3]*100,best[4]*100,best[5]))
