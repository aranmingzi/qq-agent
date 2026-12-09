# -*- coding: utf-8 -*-
"""对比实验：同一句话，用「游戏台词参考音频」vs「真人聊天参考音频」合成。

指标不看"好听"，看**像不像人在说话**：
  * f0 变化率（每 100ms 的音高起伏）—— 台词是"一条直线"，说话是"波浪"
  * 能量包络起伏（RMS 变异系数）—— 说话有轻重，念稿一条平
  * 首字起音时间 —— 真人不会啪一下开口
  * 停顿分布 —— 说话会在词中间断

用法：python tools/dev/ab-chat-refs.py
"""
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
GSV = "http://127.0.0.1:9880"
OUT = os.path.join(ROOT, "_scratch", "ab")
HUTAO = os.path.join(ROOT, "gpt-sovits-models", "hutao", "v4", "胡桃_ZH")
REFDIR = os.path.join(HUTAO, "reference_audios", "中文", "emotions")
CHATDIR = os.path.join(ROOT, "gpt-sovits-models", "hutao", "chat-refs")

TEXT = "诶，你回来啦。今天怎么样，有没有遇到什么好玩的事？"


def log(m):
    try:
        print(m, flush=True)
    except UnicodeEncodeError:
        enc = sys.stdout.encoding or "utf-8"
        print(m.encode(enc, "replace").decode(enc), flush=True)


def set_weights():
    gpt = os.path.join(HUTAO, "胡桃_ZH-e10.ckpt")
    sovits = os.path.join(HUTAO, "胡桃_ZH_e10_s860_l32.pth")
    r1 = requests.get(f"{GSV}/set_gpt_weights", params={"weights_path": gpt}, timeout=120)
    r2 = requests.get(f"{GSV}/set_sovits_weights", params={"weights_path": sovits}, timeout=120)
    log(f"权重切换 gpt={r1.status_code} sovits={r2.status_code}")


def tts(ref, prompt, text, tag):
    params = {
        "text": text,
        "text_lang": "zh",
        "ref_audio_path": ref,
        "prompt_text": prompt,
        "prompt_lang": "zh",
        "text_split_method": "cut5",
        "speed_factor": 1.0,
        "temperature": 0.9,
        "top_k": 12,
        "top_p": 0.85,
        "repetition_penalty": 1.35,
        "sample_steps": 24,
        "seed": 1234,
        "media_type": "wav",
        "streaming_mode": False,
    }
    t0 = time.time()
    r = requests.post(f"{GSV}/tts", json=params, timeout=300)
    if r.status_code != 200:
        log(f"  {tag} 失败 {r.status_code}: {r.text[:200]}")
        return None
    os.makedirs(OUT, exist_ok=True)
    p = os.path.join(OUT, f"{tag}.wav")
    open(p, "wb").write(r.content)
    log(f"  {tag} ok {len(r.content)/1024:.0f}KB {time.time()-t0:.1f}s")
    return p


def analyze(path):
    y, sr = sf.read(path, dtype="float32")
    if y.ndim > 1:
        y = y.mean(axis=1)
    dur = len(y) / sr
    # f0 轨迹（pyin 比 yin 稳，代价可以接受）
    f0, vflag, vprob = librosa.pyin(y, fmin=80, fmax=600, sr=sr,
                                    frame_length=2048, hop_length=int(sr * 0.01))
    voiced = f0[~np.isnan(f0)]
    # 音高变化率：相邻帧（10ms）之间的半音差，取中位的绝对值
    if len(voiced) > 2:
        semi = 12 * np.log2(voiced[1:] / voiced[:-1])
        f0_rate = float(np.median(np.abs(semi)))
        f0_std = float(np.std(12 * np.log2(voiced / np.median(voiced))))
    else:
        f0_rate = f0_std = 0.0
    # 能量包络
    rms = librosa.feature.rms(y=y, frame_length=1024, hop_length=256)[0]
    dyn = float(rms.std() / (rms.mean() + 1e-9))
    # 起音：首个超过峰值 10% 的位置
    thr = np.abs(y).max() * 0.1
    nz = np.where(np.abs(y) > thr)[0]
    onset = float(nz[0] / sr) if len(nz) else 0.0
    # 句内停顿：能量低于均值 12% 且持续 >80ms 的段数
    low = rms < rms.mean() * 0.12
    runs, cur = [], 0
    for flag in low:
        if flag:
            cur += 1
        else:
            if cur:
                runs.append(cur)
            cur = 0
    if cur:
        runs.append(cur)
    hop_s = 256 / sr
    pauses = [r for r in runs if r * hop_s > 0.08]
    return {
        "dur": round(dur, 2),
        "f0_med": round(float(np.median(voiced))) if len(voiced) else 0,
        "f0_rate": round(f0_rate, 3),      # 越大越"活"
        "f0_std": round(f0_std, 2),        # 音域宽度（半音）
        "dyn": round(dyn, 2),
        "onset": round(onset, 3),
        "pauses": len(pauses),
        "pause_ms": round(sum(pauses) * hop_s * 1000),
    }


def main():
    set_weights()
    cases = []
    # A: 官方游戏台词参考（现状）
    a_ref = os.path.join(REFDIR, "【中立】月相壮丽，想必是个好日子。待我一算。.wav")
    cases.append(("A_official", a_ref, "月相壮丽，想必是个好日子。待我一算。"))
    # B/C/D: 真人聊天参考
    man = json.load(open(os.path.join(CHATDIR, "manifest.json"), encoding="utf-8"))
    man.sort(key=lambda m: -m["score"])
    for i, m in enumerate(man[:3]):
        cases.append((f"B{i+1}_chat_{m['cat']}", os.path.join(CHATDIR, m["file"]), m["text"]))

    rows = []
    for tag, ref, prompt in cases:
        if not os.path.exists(ref):
            log(f"缺参考音频 {ref}")
            continue
        log(f"[{tag}] ref={os.path.basename(ref)[:30]}")
        p = tts(ref, prompt, TEXT, tag)
        if not p:
            continue
        a = analyze(p)
        a["tag"] = tag
        a["ref_cat"] = tag.split("_")[1] if "_" in tag else "?"
        rows.append(a)
        log(f"    {json.dumps(a, ensure_ascii=False)}")

    if rows:
        # 参考音频本身也量一遍（上限：真人是什么样）
        log("\n--- 参考音频自身（真人的样子）")
        for tag, ref, prompt in cases:
            if os.path.exists(ref):
                a = analyze(ref)
                log(f"  {tag:16s} {json.dumps(a, ensure_ascii=False)}")
        json.dump(rows, open(os.path.join(OUT, "ab.json"), "w", encoding="utf-8"),
                  ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()
