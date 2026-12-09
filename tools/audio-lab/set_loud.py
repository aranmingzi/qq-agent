# -*- coding: utf-8 -*-
"""临时改母带响度档位（独立进程写，避开 node 侧 getConfig 进程内缓存）"""
import json, sys

p = 'data/config.json'
d = json.load(open(p, encoding='utf-8'))
svc = d['audio']['svc']
if sys.argv[1] == 'platform':
    svc['loudnessI'] = -10.5
    svc['loudnessTp'] = -0.3
    print('→ 平台档 -10.5/-0.3')
else:
    svc.pop('loudnessI', None)
    svc.pop('loudnessTp', None)
    print('→ 还原留档档（缺省 -14/-1.5）')
open(p, 'w', encoding='utf-8', newline='\n').write(json.dumps(d, ensure_ascii=False, indent=2) + '\n')
print(json.dumps({k: svc.get(k) for k in ('loudnessI', 'loudnessTp', 'deScoop', 'airMaxDb', 'airScale', 'vocalPresence', 'vocalAir', 'deess')}, ensure_ascii=False))