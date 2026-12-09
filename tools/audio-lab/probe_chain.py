import sys, numpy as np, soundfile as sf
sys.path.insert(0, r'C:\QQAgent\diffsinger-hutao')
import route_a as R
from pathlib import Path
work = Path(r'C:\QQAgent\cache\route_a\青花瓷-L1-clear-1795096600')
def db(p):
    y, sr = sf.read(p, always_2d=True)
    m = y.mean(axis=1)
    return 20*np.log10(np.sqrt((m**2).mean())+1e-12), sr, y.shape
cur = Path(work)/'rvc.wav'
print('rvc', db(cur))
import shutil, tempfile
from types import SimpleNamespace
args = SimpleNamespace(de_bright=0, de_electro=6, hf_air=0, air_lo=8000.0,
                       air_max_db=2.5, air_scale=0.4, tone_max_db=0, no_tone=False,
                       de_scoop=2.0, no_uv_blend=True, deess=0.5, body=2.0, tone_eq_scale=1.0,
                       mud=-7.0, presence=4.0, air=3.0, vox_space=0.0, attack_soft=0.0)
t = Path(r'C:\QQAgent\_cmp_qhc2\probe_chain'); t.mkdir(exist_ok=True)
prev = db(cur)[0]
print('start', prev)
for nm, fn, kw in [
    ('de_scoop', lambda p: R.de_scoop_stage(p, 2.0, t), {}),
    ('de_electro', lambda p: R.de_electro_stage(p, 6.0, t), {}),
    ('air', lambda p: R.air_restore_stage(p, cur, t, lo_hz=8000.0, max_db=2.5, scale=0.4), {}),
    ('tone', lambda p: R.tone_correct(p, cur, 0.0, t), {}),
]:
    out, info = fn(cur)
    v = db(out)[0]
    print(f'{nm:12s} {v:7.2f} dB  delta {v-prev:+7.2f}  path={Path(out).name}')
    prev = v; cur = Path(out)
