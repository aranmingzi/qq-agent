import json, io
p = r'C:\QQAgent\data\config.json'
d = json.load(io.open(p, encoding='utf-8')); s = d['audio']['svc']
s.update({'vocalPresence': 4, 'vocalMud': -9, 'tiltDb': 1.5})
json.dump(d, io.open(p, 'w', encoding='utf-8'), ensure_ascii=False, indent=2)
print({k: s[k] for k in ['vocalMud','vocalPresence','tiltDb','deScoop','deess','airMaxDb','airScale','instLow','autotune','vocalLead','deBright']})
