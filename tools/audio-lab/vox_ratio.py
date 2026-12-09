import numpy as np, soundfile as sf, librosa, json
SR=22050; HOP=512
def load(p):
    y,sr=sf.read(p,always_2d=True); y=y.mean(axis=1)
    return librosa.resample(y,orig_sr=sr,target_sr=SR)
for d in ['_cmp_qhc2/v_qhc_bili','_cmp_qhc2/v_qhc_ours']:
    v=load(f'{d}/vocals.wav')
    inst=sum(load(f'{d}/{n}.wav') for n in ['bass','drums','other'])
    n=min(len(v),len(inst)); v=v[:n]; inst=inst[:n]
    f0,vf,_=librosa.pyin(v,fmin=65,fmax=1000,sr=SR,frame_length=2048,hop_length=HOP)
    V=librosa.feature.rms(y=v,frame_length=2048,hop_length=HOP)[0]
    I=librosa.feature.rms(y=inst,frame_length=2048,hop_length=HOP)[0]
    m=min(len(V),len(I),len(vf)); V,I,vf=V[:m],I[:m],vf[:m]
    voiced=vf&np.isfinite(f0[:m])
    dv=20*np.log10(V[voiced]+1e-9); di=20*np.log10(I[voiced]+1e-9)
    ratio=dv-di
    print(json.dumps({'dir':d,'voiced%':round(100*voiced.mean(),1),
      'voc_rms':round(float(20*np.log10(np.sqrt((V[voiced]**2).mean())+1e-9)),1),
      'inst_rms':round(float(20*np.log10(np.sqrt((I[voiced]**2).mean())+1e-9)),1),
      'v_minus_i_med':round(float(np.median(ratio)),1),
      'v_minus_i_p25':round(float(np.percentile(ratio,25)),1)}))
