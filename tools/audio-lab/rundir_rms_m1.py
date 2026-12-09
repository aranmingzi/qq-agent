import numpy as np, soundfile as sf, librosa, glob, os
SR=44100
def rms_db(p):
    y,sr=sf.read(p,always_2d=True); y=y.mean(axis=1)
    if sr!=SR: y=librosa.resample(y,orig_sr=sr,target_sr=SR)
    return 20*np.log10(np.sqrt((y**2).mean())+1e-12)
for d in sorted(glob.glob('cache/route_a/*M1*')):
    print(d)
    for f in sorted(os.listdir(d)):
        if f.endswith('.wav'):
            print(f'  {f:26s} {rms_db(os.path.join(d,f)):7.2f} dB')
