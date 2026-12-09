import sys, json
sys.path.insert(0, r'C:\QQAgent\diffsinger-hutao')
import route_a as R
def shares(p):
    d,sr = R.read_audio(p)
    return R._band_shares(d, sr)
ref = shares(r'C:\QQAgent\_cmp_qhc\青花瓷_03_原唱周杰伦_同段30s.wav')
rows = []
for name, p in [('B站A', r'C:\QQAgent\_cmp_qhc2\A_青花瓷B站30s.wav'),
                ('N5', r'C:\QQAgent\_cmp_qhc2\N5_ours_30s.wav'),
                ('N6', r'C:\QQAgent\_cmp_qhc2\N6_ours_30s.wav'),
                ('PROD', r'C:\QQAgent\out\青花瓷-生产档-配平_路线A_30s.wav')]:
    s = shares(p)
    rows.append({'v': name,
      'b1_4k': round(s['1_4k']/max(ref['1_4k'],1e-9), 2),
      'pres': round(s['2_6k']/max(ref['2_6k'],1e-9), 2),
      'mud': round(s['400_800']/max(ref['400_800'],1e-9), 2),
      'low': round(s['40_80']/max(ref['40_80'],1e-9), 2)})
print(json.dumps(rows, ensure_ascii=False, indent=1))
