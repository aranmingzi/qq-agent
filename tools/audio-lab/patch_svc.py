import json, io
p = r'C:\QQAgent\data\config.json'
d = json.load(io.open(p, encoding='utf-8'))
s = d['audio']['svc']
s.update({
 'vocalMud': -7, 'vocalPresence': 5, 'vocalAir': 2, 'deess': 0.55,
 'deScoop': 0, 'airMaxDb': 1.5, 'airScale': 0.3, 'instLow': 6,
 'loudnessI': -10.5, 'loudnessTp': -0.3, 'autotune': 3,
 'vocalLead': 1, 'tiltDb': 2.5, 'deBright': 4, 'attackSoft': 0, 'voxSpace': 0,
})
json.dump(d, io.open(p, 'w', encoding='utf-8'), ensure_ascii=False, indent=2)
print({k: s[k] for k in ['vocalMud','vocalPresence','vocalAir','deess','deScoop','airMaxDb','airScale','instLow','loudnessI','loudnessTp','autotune','vocalLead','tiltDb','deBright']})
