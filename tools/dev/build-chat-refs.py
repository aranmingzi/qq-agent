# -*- coding: utf-8 -*-
"""把「真人聊天」的节奏搬进角色音色：RVC 变声 → 可直接当 GSV 参考音频。

为什么这一步是整条方案的关键
--------------------------
GPT-SoVITS 的参考音频同时决定**音色**和**韵律**。现在 hutao 的 6 条参考全是
游戏台词——演员在演，字正腔圆、句子完整、每句都收得很干净。GSV 会把这些
一起学走，所以合成出来"读"得很对，但不像在跟人说话。

反过来，如果把一条**真人在聊天**的录音喂给它当参考，音色不对（那是别人的嗓子），
但节奏是对的。RVC 正好补上音色：它只换音色，**原样保留时长、停顿、语气起伏、
口水音的位置**。于是：

    真人聊天片段  --RVC(hutao)-->  胡桃音色的聊天片段  --GSV 参考-->  聊天腔的胡桃

f0up 要对齐：实测口播女声 f0 中位 ~163Hz，胡桃参考 ~244Hz，
差 8 个半音（×1.59），所以默认 --f0up 8。命令行可以覆盖。

用法
----
    python tools/dev/build-chat-refs.py --voice hutao --limit 24 --f0up 8
    python tools/dev/build-chat-refs.py --report

产出
----
    gpt-sovits-models/<voice>/chat-refs/*.wav     16k/48k 皆可，GSV 自己会重采样
    gpt-sovits-models/<voice>/chat-refs/manifest.json
        [{file, text, cat, score, dur, src_id, f0_in, f0_out}, ...]
    manifest 里的 wav 可以直接写进 src/gpt-sovits.js 的 emotions/ref。
"""
import argparse
import io
import json
import os
import sys
import time

import librosa
import numpy as np
import requests
import soundfile as sf

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
POOL = os.path.join(ROOT, "cache", "chat-pool")
RVC = "http://127.0.0.1:3211"

# 挑参考音频的口味：宁可要"说了一半"的，不要一句完整的报幕
CAT_WEIGHT = {"filler": 1.0, "chat": 0.9, "question": 0.6, "sigh": 0.5, "laugh": 0.3}


def log(msg):
    try:
        print(msg, flush=True)
    except UnicodeEncodeError:
        enc = sys.stdout.encoding or "utf-8"
        print(msg.encode(enc, "replace").decode(enc), flush=True)


def f0_median(y, sr):
    f0 = librosa.pyin(y, fmin=60, fmax=700, sr=sr, frame_length=2048)[0]
    f0 = f0[~np.isnan(f0)]
    return float(np.median(f0)) if len(f0) else 0.0


def load_pool():
    p = os.path.join(POOL, "index.jsonl")
    if not os.path.exists(p):
        log("没有素材池，先跑 harvest-chat.py scan")
        return []
    seen, rows = set(), []
    for line in open(p, encoding="utf-8"):
        try:
            r = json.loads(line)
        except Exception:
            continue
        if "score" not in r or r["id"] in seen:
            continue
        seen.add(r["id"])
        rows.append(r)
    return rows


def pick(rows, limit, min_dur, max_dur):
    """轮转各分类，保证不止一种"说话形状"；同时对说话人限流。

    只用总排序不行：filler 类天然分高，结果 16 条全是"然后呢""这个呢"，
    参考音频全是一个调子，反而更单调。所以要按分类轮着取。
    """
    cand = [r for r in rows if min_dur <= r["dur"] <= max_dur]
    buckets = {}
    for r in cand:
        buckets.setdefault(r["cat"], []).append(r)
    for v in buckets.values():
        v.sort(key=lambda r: -r["score"])
    # 分类之间按"有多适合当参考"排先后（chat/question 优先于纯 filler）
    order = sorted(buckets, key=lambda c: (-CAT_WEIGHT.get(c, 0.5), -len(buckets[c])))
    out, per_spk, i = [], {}, 0
    while len(out) < limit and any(buckets[c] for c in order):
        c = order[i % len(order)]
        i += 1
        if not buckets[c]:
            continue
        r = buckets[c].pop(0)
        spk = r.get("speaker") or "?"
        if per_spk.get(spk, 0) >= 3:
            continue
        per_spk[spk] = per_spk.get(spk, 0) + 1
        out.append(r)
    return out


def convert(path, f0up, timeout=180):
    data = open(path, "rb").read()
    r = requests.post(
        f"{RVC}/convert",
        data=data,
        params={"format": "wav", "f0up": f0up, "method": "rmvpe",
                "indexRate": 0.6, "protect": 0.33, "enhance": 0.6},
        timeout=timeout,
    )
    r.raise_for_status()
    return r.content, r.headers.get("x-rvc-cost-ms")


def cmd_build(args):
    rows = load_pool()
    if not rows:
        return
    picks = pick(rows, args.limit, args.min_dur, args.max_dur)
    out_dir = os.path.join(ROOT, "gpt-sovits-models", args.voice, "chat-refs")
    os.makedirs(out_dir, exist_ok=True)
    man_path = os.path.join(out_dir, "manifest.json")
    manifest = []
    if os.path.exists(man_path):
        try:
            manifest = json.load(open(man_path, encoding="utf-8"))
        except Exception:
            manifest = []
    done = {m["src_id"] for m in manifest}

    log(f"候选 {len(picks)} 条 → {out_dir}  目标 f0={args.target_f0:.0f}Hz")
    for i, r in enumerate(picks, 1):
        if r["id"] in done:
            continue
        src = os.path.join(POOL, r["file"])
        try:
            y_in, sr_in = sf.read(src, dtype="float32")
            if y_in.ndim > 1:
                y_in = y_in.mean(axis=1)
            fin = f0_median(y_in, sr_in)
            if fin < 70:
                log(f"  [{i}] 跳过（f0 测不出/太低）：{r['id']}")
                continue
            # 每条自己算要移几个半音。语料里男女老少都有（实测 89~452Hz），
            # 固定 --f0up 只能对齐其中一半，另一半会变男声或尖叫。
            up = float(np.round(12 * np.log2(args.target_f0 / fin)))
            up = float(np.clip(up, args.min_up, args.max_up))
            t0 = time.time()
            blob, cost = convert(src, up)
            y_out, sr_out = sf.read(io.BytesIO(blob), dtype="float32")
            if y_out.ndim > 1:
                y_out = y_out.mean(axis=1)
            # RVC 输出可能带长尾静音，裁到 -45dB 之内，GSV 参考不要前后空白
            thr = 10 ** (-45 / 20)
            idx = np.where(np.abs(y_out) > thr)[0]
            if len(idx):
                y_out = y_out[max(0, idx[0] - int(0.05 * sr_out)):idx[-1] + int(0.15 * sr_out)]
            peak = float(np.abs(y_out).max()) or 1.0
            y_out = y_out / peak * 0.92
            fout = f0_median(y_out, sr_out)
            name = f"{r['cat']}_{r['score']:.1f}_{r['id'][-10:]}.wav"
            name = "".join(c if c.isalnum() or c in "-_." else "_" for c in name)
            sf.write(os.path.join(out_dir, name), y_out, sr_out, subtype="PCM_16")
            manifest.append({
                "file": name,
                "text": r["text"],
                "cat": r["cat"],
                "score": r["score"],
                "dur": round(len(y_out) / sr_out, 2),
                "src_id": r["id"],
                "speaker": r.get("speaker"),
                "f0_in": round(fin),
                "f0up": up,
                "f0_out": round(fout),
            })
            log(f"  [{i}/{len(picks)}] {r['cat']:9s} {r['dur']:4.1f}s "
                f"f0 {fin:.0f}→{fout:.0f}Hz (+{up:.0f}) {time.time() - t0:.1f}s  {r['text'][:28]}")
        except Exception as exc:
            log(f"  [{i}] 失败 {r['id']}: {type(exc).__name__}: {exc}")
        if i % 5 == 0:
            json.dump(manifest, open(man_path, "w", encoding="utf-8"),
                      ensure_ascii=False, indent=1)

    json.dump(manifest, open(man_path, "w", encoding="utf-8"),
              ensure_ascii=False, indent=1)
    log(f"共 {len(manifest)} 条 → {man_path}")
    cmd_report(args)


def cmd_report(args):
    out_dir = os.path.join(ROOT, "gpt-sovits-models", args.voice, "chat-refs")
    man_path = os.path.join(out_dir, "manifest.json")
    if not os.path.exists(man_path):
        log("还没有 chat-refs")
        return
    man = json.load(open(man_path, encoding="utf-8"))
    if not man:
        log("manifest 是空的")
        return
    from collections import Counter
    log(f"\n{len(man)} 条聊天参考音频")
    log("分类：" + "  ".join(f"{k}={v}" for k, v in Counter(m["cat"] for m in man).most_common()))
    f0s = [m["f0_out"] for m in man if m["f0_out"]]
    if f0s:
        log(f"f0 中位 {np.median(f0s):.0f}Hz（胡桃参考基准 ~244Hz）")
    durs = [m["dur"] for m in man]
    log(f"时长 {min(durs):.1f}~{max(durs):.1f}s  中位 {np.median(durs):.1f}s")
    log("\n最适合当参考的 8 条（4~7s、评分高）：")
    good = [m for m in man if 4.0 <= m["dur"] <= 7.0]
    good.sort(key=lambda m: -m["score"])
    for m in good[:8]:
        log(f"  {m['score']:5.2f} {m['dur']:4.1f}s [{m['cat']:9s}] {m['text'][:38]}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", nargs="?", default="build", choices=["build", "report"])
    ap.add_argument("--voice", default="hutao")
    ap.add_argument("--limit", type=int, default=24)
    ap.add_argument("--target-f0", type=float, default=244.0,
                    help="把每条原声的 f0 中位搬到这个频率（胡桃参考实测中位 244Hz）")
    ap.add_argument("--min-up", type=float, default=-6.0, help="半音下限，防止压成男声")
    ap.add_argument("--max-up", type=float, default=14.0, help="半音上限，防止尖叫")
    ap.add_argument("--min-dur", type=float, default=3.2)
    ap.add_argument("--max-dur", type=float, default=7.0)
    args = ap.parse_args()
    if args.cmd == "build":
        cmd_build(args)
    else:
        cmd_report(args)


if __name__ == "__main__":
    main()
