import json, io
p = r'data\config.json'
d = json.load(io.open(p, encoding='utf-8'))
svc = d['audio']['svc']
print(json.dumps(svc, ensure_ascii=False, indent=1)[:800])
