# -*- coding: utf-8 -*-
"""把四份 voice-audit 报告并成一张判定表（只读）。"""
import json
import os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
NAMES = [
    ("voice-audit-bili", "B站缓存 6 首胡桃翻唱（混音）"),
    ("voice-audit-hutaoset", "voice-sets/hutao（变调副本）"),
    ("voice-audit-genshin-hutao", "E: genshin 胡桃原始"),
    ("voice-audit-hf-hutao", "HF simon3000/genshin-voice 胡桃"),
]
rows = []
for key, label in NAMES:
    p = os.path.join(ROOT, "_cmp_qhc2", key + ".json")
    if not os.path.exists(p):
        continue
    s = json.load(open(p, encoding="utf-8"))["summary"]
    rows.append({
        "label": label, "files": s["files"], "min": s["total_min"],
        "sr": ",".join(list(s["sr_dist"].keys())[:2]),
        "ceil": s["ceiling_k_median"], "hf20": s["hf20_rel_median"],
        "flat": s["flat_1_8k_median"], "snr": s["snr_db_median"],
        "shift": s["shifted_files"], "p95": s.get("pitch_p95"),
    })

hdr = f"{'素材':34s} {'文件':>5s} {'分钟':>6s} {'天花板':>6s} {'20-24k':>8s} {'平坦度':>7s} {'SNR':>6s} {'变调':>5s} {'p95':>6s}"
print(hdr)
print("-" * len(hdr))
for r in rows:
    print(f"{r['label'][:34]:34s} {r['files']:5d} {r['min']:6.1f} {str(r['ceil']):>6s} "
          f"{str(r['hf20']):>8s} {str(r['flat']):>7s} {str(r['snr']):>6s} {r['shift']:5d} {str(r['p95']):>6s}")

ok = [r for r in rows if (r["ceil"] or 0) >= 19 and (r["hf20"] or -999) > -55 and not r["shift"]]
print()
print("能直接用于 48k 训练的素材：", [r["label"] for r in ok] or "无")
usable32 = [r for r in rows if (r["ceil"] or 0) >= 13 and not r["shift"]]
print("可用于 32k 训练的原生素材：", [(r["label"], r["min"]) for r in usable32])