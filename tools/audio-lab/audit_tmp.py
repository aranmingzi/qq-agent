import numpy as np, subprocess, glob, os, sys
FF = r"gpt-sovits-app\GPT-SoVITS-v2pro-20250604\bin\ffmpeg.exe"
def load(path, start=0.0, dur=40.0, sr=44100):
    cmd=[FF,"-v","quiet","-ss",str(start),"-t",str(dur),"-i",path,"-ac","1","-ar",str(sr),"-f","f32le","-"]
    raw=subprocess.run(cmd,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL).stdout
    return np.frombuffer(raw,dtype=np.float32).copy()
def bands(x, sr=44100, n=2048, hop=512):
    if len(x)<n: return {}
    win=np.hanning(n); nf=1+(len(x)-n)//hop
    S=np.abs(np.fft.rfft(np.stack([x[i*hop:i*hop+n]*win for i in range(nf)]),axis=1))**2
    f=np.fft.rfftfreq(n,1/sr)
    P=S.mean(axis=0)
    def e(a,b):
        m=(f>=a)&(f<b); return 10*np.log10(P[m].sum()+1e-20) if m.any() else -200
    ref=e(1000,4000)
    out={f"{a//1000}-{b//1000}k":round(e(a,b)-ref,1) for a,b in [(8000,12000),(12000,16000),(16000,18000),(18000,21000)]}
    # codec ceiling: highest 1k band above -50dB rel
    hi=None
    for a in range(8000,21000,1000):
        if e(a,a+1000)-ref > -50: hi=a//1000
    out["ceiling_k"]=hi
    out["flat_1_8k"]=round(float(np.exp(np.mean(np.log(P[(f>=1000)&(f<8000)]+1e-12)))/ (np.mean(P[(f>=1000)&(f<8000)])+1e-12)),4)
    return out
print("== B站缓存混音（取各自 40% 处 40s 段）==")
for p in sorted(glob.glob(r"_probe\bili\*.m4a")):
    d=float(subprocess.run([FF,"-hide_banner","-i",p],stderr=subprocess.PIPE,stdout=subprocess.DEVNULL).stderr.decode("utf8","ignore").split("Duration: ")[1].split(",")[0].split(":")[2])
    x=load(p,start=max(0,d*0.4),dur=40)
    print(f"{os.path.basename(p)[:34]:36s} {bands(x)}")
print("== 已分离干声（B站源）==")
for p in [r"_cmp_qhc2\v_bili\vocals.wav", r"_cmp_qhc2\v_qhc_bili\vocals.wav", r"_cmp_qhc2\v_ours\vocals.wav"]:
    if os.path.exists(p):
        x=load(p,dur=30); print(f"{os.path.basename(os.path.dirname(p)):14s} {bands(x)}")
print("== voice-sets\\hutao 抽样 12 个（48k 原生？）==")
fs=sorted(glob.glob(r"voice-sets\hutao\**\*.wav",recursive=True))[:12]
for p in fs:
    x=load(p,sr=48000,dur=8); print(f"{os.path.basename(p)[:26]:28s} {bands(x,48000)}")
