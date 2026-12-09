import sys, numpy as np, soundfile as sf
sys.path.insert(0, r'C:\QQAgent\diffsinger-hutao')
import route_a as R, shutil
from pathlib import Path
work = Path(r'C:\QQAgent\cache\route_a\青花瓷-L1-clear-1795096600')
old = Path(r'C:\QQAgent\cache\route_a\青花瓷-L1-clear-1795096600')
def db(p):
    y,sr = sf.read(p, always_2d=True); m=y.mean(axis=1)
    return 20*np.log10(np.sqrt((m**2).mean())+1e-12)
t = Path(r'C:\QQAgent\_cmp_qhc2\probe2'); t.mkdir(exist_ok=True)
# 原唱人声轨：用 cache 里的 stems（分离产物）
import glob
src = None
for c in glob.glob(r'C:\QQAgent\cache\route_a_cache\stems-v2\*\vocals.wav'):
    src = Path(c); break
print('src vocals', src, db(src) if src else None)
cur = Path(work)/'rvc.wav'
shutil.copy2(cur, t/'cur.wav'); cur = t/'cur.wav'
print('start', round(db(cur),2))
steps = [
 ('residual', lambda p: R.residual_stage(p, src, t, ratio=2.4)),
 ('texture',  lambda p: R.voiced_texture_stage(p, src, t, amount=0.10)),
 ('micro',    lambda p: R.harmonic_micro_stage(p, src, t, amount=0.0)),
 ('uv',       lambda p: R.unvoiced_blend_stage(p, src, t, silence_db=38.0, breath_min_voiced=0.35, gate_db=0.0)),
 ('hf_splice',lambda p: R.hf_splice(p, src, 0.0, t)),
 ('air',      lambda p: R.air_restore_stage(p, src, t, lo_hz=8000.0, max_db=2.5, scale=0.4)),
]
prev = db(cur)
for nm, fn in steps:
    out, info = fn(cur)
    v = db(out); print(f'{nm:10s} {v:7.2f}  delta {v-prev:+7.2f}  {Path(out).name}')
    prev = v; cur = Path(out)
