import numpy as np, soundfile as sf, librosa, json, sys
sys.path.insert(0, r'C:\QQAgent\diffsinger-hutao')
SR=44100
def load(p):
    y,sr=sf.read(p,always_2d=True); m=y.mean(axis=1)
    if sr!=SR: m=librosa.resample(m,orig_sr=sr,target_sr=SR)
    return m
def bands(p,ref=None):
    m=load(p)
    P=np.abs(librosa.stft(m,n_fft=2048,hop_length=512))**2
    f=librosa.fft_frequencies(sr=SR,n_fft=2048)
    def e(lo,hi): return float(P[(f>=lo)&(f<hi)].sum()+1e-20)
    return {'b1_4k':e(1000,4000),'pres':e(2000,6000),'mud':e(400,800),'low':e(40,80)}
ref=bands(r'_cmp_qhc\青花瓷_03_原唱周杰伦_同段30s.wav')
for name,path in [('B站A',r'_cmp_qhc2\A_青花瓷B站30s.wav'),('J1',r'_cmp_qhc2\J1_ours_30s.wav'),
                  ('N1',r'_cmp_qhc2\N1_ours_30s.wav'),('N2',r'_cmp_qhc2\N2_ours_30s.wav'),
                  ('N3',r'_cmp_qhc2\N3_ours_30s.wav')]:
    b=bands(path)
    print(json.dumps({'v':name,'band_1_4k':round(b['b1_4k']/ref['b1_4k'],2),
      'presence':round(b['pres']/ref['pres'],2),'mud':round(b['mud']/ref['mud'],2),
      'low':round(b['low']/ref['low'],2)}))

