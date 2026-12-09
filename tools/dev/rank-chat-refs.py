# -*- coding: utf-8 -*-
"""在一堆候选参考音频里，挑出真正能让人味变出来的那几条。

为什么不能只看参考音频自身的指标
------------------------------
参考音频"听起来像聊天"和"喂给 GSV 之后合成出来像聊天"是两件事。实测过一条
参考：它自己是 3.5s、起音 0.058s 的正常口语，但拿它合成同一句话，输出起音
拖到 0.436s、总长 7.4s —— 一句话被它拖成了念经。反过来也有：官方台词参考
反而把 dyn（能量起伏）带到 1.26，比聊天参考还高。

所以判据只能是**输出的分布**：拿一条固定文本，每条候选参考各合成一遍，
量输出的四个活性指标，再和"真人分布"（采集到的原始口语片段统计）比距离。
距离最小的那几条才是真·人味参考。

用法：python tools/dev/rank-chat-refs.py --top 5
"""
import argparse
import glob
import json
import os
import sys
import time

import librosa
import numpy as np
import requests
import soundfile as sf

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
GSV = "http://127.0.0.1:9880"
# 音色目录由 --voice 决定：hutao/liuying/... 各自一套 chat-refs 与权重
VOICE = "hutao"
CHATDIR = os.path.join(ROOT, "gpt-sovits-models", VOICE, "chat-refs")
HUTAO = os.path.join(ROOT, "gpt-sovits-models", VOICE, "v4", "胡桃_ZH")
POOL = os.path.join(ROOT, "cache", "chat-pool")
OUT = os.path.join(ROOT, "_scratch", "rank")

# 固定测试文本：两句、带语气词和问句，和真实通话里的话长度接近
PROBE_TEXT = "嗯？你今天回来得挺早啊。吃饭了没？"


def log(m):
    try:
        print(m, flush=True)
    except UnicodeEncodeError:
        enc = sys.stdout.encoding or "utf-8"
        print(m.encode(enc, "replace").decode(enc), flush=True)


def metrics(path):
    y, sr = sf.read(path, dtype="float32")
    if y.ndim > 1:
        y = y.mean(axis=1)
    dur = len(y) / sr
    f0 = librosa.pyin(y, fmin=80, fmax=600, sr=sr, frame_length=2048,
                      hop_length=int(sr * 0.01))[0]
    v = f0[~np.isnan(f0)]
    f0_std = float(np.std(12 * np.log2(v / np.median(v)))) if len(v) > 2 else 0.0
    rms = librosa.feature.rms(y=y, frame_length=1024, hop_length=256)[0]
    dyn = float(rms.std() / (rms.mean() + 1e-9))
    thr = np.abs(y).max() * 0.1
    nz = np.where(np.abs(y) > thr)[0]
    onset = float(nz[0] / sr) if len(nz) else 0.0
    # 语速代理：每秒有声帧数（去掉静音后的密度，越大越快）
    voiced_ratio = float((rms > rms.max() * 0.1).mean())
    return {"dur": round(dur, 2), "f0_std": round(f0_std, 2),
            "dyn": round(dyn, 2), "onset": round(onset, 3),
            "density": round(voiced_ratio / dur, 3)}


def human_reference():
    """真人分布的基准：素材池里原始口语片段的统计中位数。"""
    rows = []
    for line in open(os.path.join(POOL, "index.jsonl"), encoding="utf-8"):
        try:
            r = json.loads(line)
        except Exception:
            continue
        if "score" in r:
            rows.append(r)
    rows.sort(key=lambda r: -r["score"])
    sample = rows[:40]
    ms = []
    for r in sample:
        p = os.path.join(POOL, r["file"])
        if os.path.exists(p):
            try:
                ms.append(metrics(p))
            except Exception:
                pass
    keys = ("f0_std", "dyn", "density")
    base = {k: float(np.median([m[k] for m in ms])) for k in keys}
    base["onset"] = float(np.median([m["onset"] for m in ms]))
    base["n"] = len(ms)
    return base


def weights_of(voice):
    """每个音色的权重与参考目录布局不一样，从 voices.json 里读，别猜。"""
    vp = os.path.join(ROOT, "_scratch", "voices.json")
    if os.path.exists(vp):
        v = json.load(open(vp, encoding="utf-8")).get(voice)
        if v and v.get("gpt") and v.get("sovits"):
            return os.path.join(ROOT, v["gpt"]), os.path.join(ROOT, v["sovits"])
    return (os.path.join(HUTAO, "胡桃_ZH-e10.ckpt"),
            os.path.join(HUTAO, "胡桃_ZH_e10_s860_l32.pth"))


def set_weights():
    gpt, sovits = weights_of(VOICE)
    requests.get(f"{GSV}/set_gpt_weights", params={"weights_path": gpt}, timeout=120)
    requests.get(f"{GSV}/set_sovits_weights", params={"weights_path": sovits}, timeout=120)


def official_ref():
    """官方台词参考 = 该音色的【中立】那条（没有中立就用第一条）。"""
    vp = os.path.join(ROOT, "_scratch", "voices.json")
    if os.path.exists(vp):
        v = json.load(open(vp, encoding="utf-8")).get(VOICE) or {}
        emo = v.get("emotions") or {}
        e = emo.get("中立") or next(iter(emo.values()), None)
        if e:
            p = e["ref"] if os.path.isabs(e["ref"]) else os.path.join(ROOT, e["ref"])
            return p, e.get("prompt", "")
    return (os.path.join(HUTAO, "reference_audios", "中文", "emotions",
                         "【中立】月相壮丽，想必是个好日子。待我一算。.wav"),
            "月相壮丽，想必是个好日子。待我一算。")


def synth(ref, prompt, tag):
    params = {
        "text": PROBE_TEXT, "text_lang": "zh",
        "ref_audio_path": ref, "prompt_text": prompt, "prompt_lang": "zh",
        "text_split_method": "cut5", "speed_factor": 1.0,
        "temperature": 0.9, "top_k": 12, "top_p": 0.85,
        "repetition_penalty": 1.35, "sample_steps": 24, "seed": 1234,
        "media_type": "wav", "streaming_mode": False,
    }
    r = requests.post(f"{GSV}/tts", json=params, timeout=300)
    if r.status_code != 200:
        return None
    d = os.path.join(OUT, VOICE)
    os.makedirs(d, exist_ok=True)
    p = os.path.join(d, tag + ".wav")
    open(p, "wb").write(r.content)
    return p


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--top", type=int, default=5)
    ap.add_argument("--max-dist", type=float, default=0.45,
                    help="合成输出离真人分布的归一化距离上限（越小越严）")
    ap.add_argument("--voice", default="hutao", help="音色目录名（gpt-sovits-models/<voice>）")
    ap.add_argument("--cached", action="store_true",
                    help="直接用上次的 rank.json，不重新合成（改挑选规则时用）")
    args = ap.parse_args()
    global VOICE, CHATDIR, HUTAO
    VOICE = args.voice
    CHATDIR = os.path.join(ROOT, "gpt-sovits-models", VOICE, "chat-refs")
    HUTAO = os.path.join(ROOT, "gpt-sovits-models", VOICE, "v4", "胡桃_ZH")

    cache_p = os.path.join(OUT, VOICE, "rank.json")
    if args.cached and os.path.exists(cache_p):
        saved = json.load(open(cache_p, encoding="utf-8"))
        emit(args, saved["rows"], saved["base"])
        return

    base = human_reference()
    log(f"真人基准（{base['n']} 条原始口语的中位）："
        f"f0_std={base['f0_std']} dyn={base['dyn']} "
        f"onset={base['onset']} density={base['density']}")

    man = json.load(open(os.path.join(CHATDIR, "manifest.json"), encoding="utf-8"))
    man.sort(key=lambda m: -m["score"])
    set_weights()

    rows = []
    # 先放一条官方台词参考当对照组
    official, official_prompt = official_ref()
    cases = [("ZZ_official", official, official_prompt, None)]
    for m in man:
        cases.append((m["file"][:-4], os.path.join(CHATDIR, m["file"]), m["text"], m))

    for name, ref, prompt, m in cases:
        if not os.path.exists(ref):
            continue
        t0 = time.time()
        p = synth(ref, prompt, name)
        if not p:
            log(f"  {name} 合成失败")
            continue
        try:
            o = metrics(p)
        except Exception as exc:
            log(f"  {name} 测量失败 {type(exc).__name__}")
            continue
        # 距离：三项归一化后求欧氏距离（onset 单位是秒，单独放大）
        d = (((o["f0_std"] - base["f0_std"]) / max(base["f0_std"], 1e-6)) ** 2
             + ((o["dyn"] - base["dyn"]) / max(base["dyn"], 1e-6)) ** 2
             + ((o["density"] - base["density"]) / max(base["density"], 1e-6)) ** 2) ** 0.5
        rows.append({"name": name, "cat": (m or {}).get("cat", "official"),
                     "dist": round(d, 3), **o, "cost": round(time.time() - t0, 1)})
        log(f"  {('★' if name.startswith('ZZ') else ' ')} {name[:34]:34s} "
            f"dist={d:.2f} dur={o['dur']:4.1f} f0_std={o['f0_std']:4.1f} "
            f"dyn={o['dyn']:4.2f} onset={o['onset']:.2f}")

    emit(args, rows, base)


def emit(args, rows, base):
    """排序 + 落池。抽出来的原因：--cached 要跳过昂贵的合成，只重跑挑选。"""
    man = json.load(open(os.path.join(CHATDIR, "manifest.json"), encoding="utf-8"))
    rows = sorted(rows, key=lambda r: r["dist"])
    log("\n按'合成结果离真人分布最近'排序：")
    for r in rows[:args.top + 3]:
        log(f"  {r['dist']:.2f}  [{r['cat']:9s}] {r['name']}")
    os.makedirs(os.path.join(OUT, VOICE), exist_ok=True)
    json.dump({"base": base, "rows": rows},
              open(os.path.join(OUT, VOICE, "rank.json"), "w", encoding="utf-8"),
              ensure_ascii=False, indent=1)

    # ── 落成运行时能直接读的池子 ────────────────────────────────────
    # 只收 dist <= --max-dist 的，且同一 cat 最多 2 条：
    # 全是 filler 会让每次开口都是"那个…就是…"，语气单一反而更像机器。
    picked, by_cat = [], {}
    for r in rows:
        if r["name"].startswith("ZZ_"):        # 官方台词参考不进池（它是要被替换的东西）
            continue
        if r["dist"] > args.max_dist:
            continue
        if by_cat.get(r["cat"], 0) >= 2:
            continue
        m = next((x for x in man if x["file"][:-4] == r["name"]), None)
        if not m:
            continue
        by_cat[r["cat"]] = by_cat.get(r["cat"], 0) + 1
        picked.append({
            "file": m["file"],
            "text": m["text"],
            "cat": m["cat"],
            "dist": r["dist"],
            "dur": r["dur"],
            "cer": m.get("cer"),
        })
        if len(picked) >= args.top:
            break

    pool = {
        "voice": VOICE,
        "base": base,
        "probe": PROBE_TEXT,
        "note": "按'合成结果与真人口语分布的距离'排序；dist 越小越像人在说话。由 tools/dev/rank-chat-refs.py 生成。",
        "refs": picked,
    }
    json.dump(pool, open(os.path.join(CHATDIR, "pool.json"), "w", encoding="utf-8"),
              ensure_ascii=False, indent=1)
    log(f"\n入选 {len(picked)} 条 → {os.path.join(CHATDIR, 'pool.json')}")
    for p in picked:
        log(f"  {p['dist']:.2f} [{p['cat']:9s}] {p['file']}")


if __name__ == "__main__":
    main()
