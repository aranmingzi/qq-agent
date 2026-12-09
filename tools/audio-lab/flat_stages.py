import numpy as np, soundfile as sf, librosa, glob, os, json
def flat(p):
    y,sr=sf.read(p,always_2d=True); m=y.mean(axis=1).astype(np.float32)
    if sr!=22050: m=librosa.resample(m,orig_sr=sr,target_sr=22050)
    S=np.abs(librosa.stft(m,n_fft=1024,hop_length=256))
    f=librosa.fft_frequencies(sr=22050,n_fft=1024)
    sel=(f>=1000)&(f<8000)
    fl=librosa.feature.spectral_flatness(S=S[sel])
    return round(float(np.median(fl[0])),4)
d=sorted(glob.glob('cache/route_a/*N5*'))[-1]
print(d)
for f in ['rvc.wav','de-electro.wav','unvoiced.wav','residual.wav','premix.wav']:
    p=os.path.join(d,f)
    if os.path.exists(p): print(f'{f:20s} flat={flat(p)}')
for p in [r'_cmp_qhc2\v_qhc_bili\vocals.wav', r'_cmp_qhc2\A_青花瓷B站30s.wav', r'_cmp_qhc2\N5_ours_30s.wav']:
    print(f'{os.path.basename(p):24s} flat={flat(p)}')
