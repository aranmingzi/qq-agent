import numpy as np, soundfile as sf, librosa, glob, os, json
SR=44100
def load(p):
    y,sr=sf.read(p,always_2d=True); m=y.mean(axis=1).astype(np.float32)
    if sr!=SR: m=librosa.resample(m,orig_sr=sr,target_sr=SR)
    return m
def flat(m):
    f=librosa.fft_frequencies(sr=SR,n_fft=1024); sel=(f>=1000)&(f<8000)
    S=np.abs(librosa.stft(m,n_fft=1024,hop_length=256))
    return round(float(np.median(librosa.feature.spectral_flatness(S=S[sel])[0])),4)
def db(m): return round(float(20*np.log10(np.sqrt((m**2).mean())+1e-12)),2)
dirs=sorted(glob.glob('cache/route_a_cache/stems-v2-*'), key=os.path.getmtime, reverse=True)[:6]
for d in dirs:
    v=os.path.join(d,'vocals.wav')
    if not os.path.exists(v): continue
    m=load(v)
    if abs(len(m)/SR-30)>1.0: continue
    print(d, 'len', round(len(m)/SR,2))
    inst=None
    for n in os.listdir(d):
        if n.endswith('.wav') and 'voc' not in n:
            x=load(os.path.join(d,n)); print('  ',n, db(x), flat(x))
            inst = x if inst is None else inst+x
    print('  vocals', db(m), flat(m))
    if inst is not None:
        mix=(m*0.5+inst*0.5)
        print('  plain amix', db(mix), flat(mix))
    break
