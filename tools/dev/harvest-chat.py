# -*- coding: utf-8 -*-
"""从公开中文口语语料里采「聊天」素材（不是朗读），喂给 QQagent 的人味层。

为什么要它
----------
QQagent 现在的语音链路是 GSV 合成 → 可读性很好，但"人味"差在两点：
  1. 参考音频全是游戏台词（正式、字正腔圆），GSV 会连语气节奏一起模仿；
  2. 嗯/在呢/我想想 这些垫话是**现合成**的，每次音色和语气都飘。

真正像人的声音，来自"有人在聊天"的录音：含糊、有口水音、句子碎、
带笑音和叹气。本脚本从公开数据集里把这类片段挑出来落盘。

数据源（都是公开、非 gated、流式可读）
------------------------------------
* Vyvo-Research/Emilia-YODAS-ZH  —— YouTube 中文口播/访谈/游戏实况，最"聊天"
* Vyvo-Research/Emilia-ZH        —— 播客/财经/访谈，偏独白，量大
* BAAI/RealTalk-CN               —— 真人对聊 150h，gated（需在网页点同意）

走 hf-mirror.com（huggingface.co 直连在国内会 000 超时）。
tar 是 webdataset（<id>.json + <id>.mp3 成对），用 stream 模式边下边读，
不落整包，随时可以 Ctrl-C。

用法
----
    python tools/dev/harvest-chat.py scan --shards 4 --target 400
    python tools/dev/harvest-chat.py report

产出
----
    cache/chat-pool/raw/<category>/<id>.wav   16k 单声道，已归一化
    cache/chat-pool/index.jsonl               每条一行，带评分与分类
"""
import argparse
import io
import json
import os
import sys
import tarfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import numpy as np
import requests
import soundfile as sf

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
POOL = os.path.join(ROOT, "cache", "chat-pool")
MIRROR = "https://hf-mirror.com"

SOURCES = {
    "yodas": ("Vyvo-Research/Emilia-YODAS-ZH", ["ZH-B%06d.tar" % i for i in range(10)]),
    "emilia": ("Vyvo-Research/Emilia-ZH", ["ZH-B%06d.tar" % i for i in range(921)]),
}

SR = 16000
MIN_DUR, MAX_DUR = 0.55, 7.0
MIN_DNSMOS = 3.15

# 分类用的口语标记。命中越多越"像聊天"。
MARKERS = {
    "backchannel": ["嗯", "哦", "啊？", "对", "是", "好", "诶", "哎"],
    "filler": ["那个", "这个", "就是", "然后", "怎么说", "对吧", "你知道"],
    "laugh": ["哈哈", "嘿嘿", "呵呵", "笑"],
    "sigh": ["唉", "哎", "诶"],
    "question": ["？", "?", "吗", "呢", "吧"],
}
# 这些词一出现基本就是"念稿/播报"，直接丢
FORMAL = ["观众朋友们", "记者", "新闻", "报道", "尊敬的", "下面请", "本期节目", "欢迎大家收看"]
# 句子末尾的语气词，口语密度指标
TAIL = ["啊", "呀", "吧", "呢", "嘛", "啦", "哦", "了", "呗", "哈"]


def log(msg):
    # Windows 控制台默认 GBK，遇到生僻字（CJK 扩展 A）会直接抛 UnicodeEncodeError
    try:
        print(msg, flush=True)
    except UnicodeEncodeError:
        enc = sys.stdout.encoding or "utf-8"
        print(msg.encode(enc, "replace").decode(enc), flush=True)


# ---------------------------------------------------------------- 打分
def _bw(mono, sr):
    sp = np.abs(np.fft.rfft(mono * np.hanning(len(mono))))
    f = np.fft.rfftfreq(len(mono), 1 / sr)
    db = 20 * np.log10(sp + 1e-12)
    db -= db.max()
    idx = np.where(db > -40)[0]
    return float(f[idx[-1]]) if len(idx) else 0.0


def _hf8(mono, sr):
    sp = np.abs(np.fft.rfft(mono * np.hanning(len(mono)))) ** 2
    f = np.fft.rfftfreq(len(mono), 1 / sr)
    return float(sp[f >= 8000].sum() / (sp.sum() + 1e-12) * 100)


def _rms_frames(mono, sr):
    hop = 256
    n = max(1, (len(mono) - 1024) // hop + 1)
    if n <= 0:
        return np.array([1e-9])
    idx = np.arange(1024)[None, :] + hop * np.arange(n)[:, None]
    idx = idx[idx[:, -1] < len(mono)]
    frames = mono[idx]
    return np.sqrt((frames ** 2).mean(axis=1) + 1e-12)


def measure(y, sr):
    """和 tools/dev/score-hutao.py 同口径，方便横向比较。"""
    rms = _rms_frames(y, sr)
    hi, lo = np.percentile(rms, 90), np.percentile(rms, 10)
    snr = 20 * np.log10(hi / lo) if lo > 0 else 0.0
    dyn = float(rms.std() / (rms.mean() + 1e-9))
    voiced = float((20 * np.log10(rms + 1e-9) > -35).mean())
    return {
        "bw": _bw(y, sr),
        "hf8": _hf8(y, sr),
        "snr": float(snr),
        "dyn": dyn,
        "voiced": voiced,
    }


def text_score(text):
    """文本层面的"聊天度"：口语标记多、书面词少、句子短。"""
    t = text.strip()
    if not t:
        return 0.0, "chat"
    if any(w in t for w in FORMAL):
        return -99.0, "formal"
    hits = {k: sum(1 for w in ws if w in t) for k, ws in MARKERS.items()}
    chat = sum(hits.values())
    tail = sum(1 for c in TAIL if t.endswith(c) or (len(t) > 2 and t[-2:-1] in TAIL))
    # 带逗号断句说明是碎句，不是整段念
    commas = t.count(",") + t.count("，")
    per_char = chat / max(1, len(t))
    s = per_char * 12 + (1.0 if tail else 0.0) + min(commas, 3) * 0.4
    if len(t) <= 12:
        s += 0.8  # 短句天然更像对话
    if len(t) > 40:
        s -= 1.0
    cat = "chat"
    if hits["laugh"]:
        cat = "laugh"
    elif hits["sigh"]:
        cat = "sigh"
    elif len(t) <= 6 and hits["backchannel"]:
        cat = "backchannel"
    elif hits["filler"]:
        cat = "filler"
    elif t.endswith(("?", "？")) or hits["question"]:
        cat = "question"
    return s, cat


def score_clip(meta, y, sr):
    m = measure(y, sr)
    dur = len(y) / sr
    txt_s, cat = text_score(meta.get("text", ""))
    if txt_s < -50:
        return None, None
    dns = float(meta.get("dnsmos") or 0)
    score = (
        min(m["bw"], 16000) / 16000 * 2.0
        + min(m["hf8"] / 3.0, 1.0) * 1.5
        + min(max(m["snr"], 0) / 40, 1) * 1.0       # 对话录音 SNR 天然低，权重下调
        + min(max(m["dyn"], 0) / 1.2, 1) * 2.0      # 语气起伏才是人味
        + m["voiced"] * 1.0
        + min(max(dns - 3.0, 0) / 0.6, 1) * 1.5     # 数据集自带的质量分
        + min(txt_s, 3.0) * 1.2                     # 聊天度
        + (0.8 if 0.8 <= dur <= 4.0 else 0.0)
    )
    return round(score, 3), cat


# ---------------------------------------------------------------- 抓取
def process_pair(meta, mp3_bytes):
    """一条 json+mp3 → 打分 → 落盘。返回 index 行或 None。"""
    dur = float(meta.get("duration") or 0)
    if not (MIN_DUR <= dur <= MAX_DUR):
        return None
    dns = float(meta.get("dnsmos") or 0)
    if dns < MIN_DNSMOS:
        return None
    try:
        y, sr = sf.read(io.BytesIO(mp3_bytes), dtype="float32", always_2d=False)
    except Exception:
        return None
    if y.ndim > 1:
        y = y.mean(axis=1)
    if len(y) < SR * 0.5:
        return None
    peak = float(np.abs(y).max())
    if peak < 0.02:
        return None
    y = y / peak * 0.89  # 统一峰值，方便后续 RVC / GSV 吃
    # 重采样到 16k（RVC 输入就是 16k）
    if sr != SR:
        import soxr
        y = soxr.resample(y, sr, SR)
        sr = SR
    score, cat = score_clip(meta, y, sr)
    if score is None:
        return None
    cid = meta.get("_id") or f"clip_{int(time.time() * 1000)}"
    safe = "".join(c if c.isalnum() or c in "-_" else "_" for c in cid)
    out_dir = os.path.join(POOL, "raw", cat)
    os.makedirs(out_dir, exist_ok=True)
    out = os.path.join(out_dir, safe + ".wav")
    sf.write(out, y, SR, subtype="PCM_16")
    return {
        "id": cid,
        "file": os.path.relpath(out, POOL).replace("\\", "/"),
        "cat": cat,
        "score": score,
        "dur": round(len(y) / SR, 2),
        "dnsmos": round(dns, 3),
        "speaker": meta.get("speaker"),
        "text": meta.get("text", ""),
        "src": meta.get("_src"),
    }


def scan_shard(source, shard, stop_at, sink, lock, seen):
    owner, files = SOURCES[source]
    name = files[shard]
    url = f"{MIRROR}/datasets/{owner}/resolve/main/{name}"
    log(f"[{name}] 开始流式读取")
    got = 0
    try:
        r = requests.get(url, stream=True, timeout=90,
                         headers={"User-Agent": "Mozilla/5.0"})
        r.raise_for_status()
        r.raw.decode_content = True
        tf = tarfile.open(fileobj=r.raw, mode="r|")
        pending = None
        for m in tf:
            if not m.isfile():
                continue
            data = tf.extractfile(m).read()
            if m.name.endswith(".json"):
                try:
                    pending = json.loads(data)
                    pending["_src"] = f"{source}:{name}"
                except Exception:
                    pending = None
            elif m.name.endswith(".mp3") and pending:
                meta, pending = pending, None
                with lock:
                    if len(seen) >= stop_at:
                        break
                row = process_pair(meta, data)
                if row:
                    with lock:
                        sink.append(row)
                        seen.add(row["id"])
                    got += 1
        r.close()
    except Exception as exc:
        log(f"[{name}] 中断：{type(exc).__name__}: {exc}")
    log(f"[{name}] 完成 +{got} 条")
    return got


def cmd_scan(args):
    os.makedirs(POOL, exist_ok=True)
    index_path = os.path.join(POOL, "index.jsonl")
    sink, lock, seen = [], threading.Lock(), set()
    if os.path.exists(index_path):
        for line in open(index_path, encoding="utf-8"):
            try:
                seen.add(json.loads(line)["id"])
            except Exception:
                pass
        log(f"已有 {len(seen)} 条，本次不重复")

    shards = [int(s) for s in args.shard.split(",")] if args.shard else list(
        range(len(SOURCES[args.source][1])))
    stop_at = len(seen) + args.target
    t0 = time.time()
    with ThreadPoolExecutor(max_workers=args.workers) as ex:
        futs = [ex.submit(scan_shard, args.source, s, stop_at, sink, lock, seen)
                for s in shards[:args.workers * 2]]
        for f in futs:
            f.result()

    if sink:
        sink.sort(key=lambda r: -r["score"])
        with open(index_path, "a", encoding="utf-8") as fh:
            for row in sink:
                fh.write(json.dumps(row, ensure_ascii=False) + "\n")
    log(f"新增 {len(sink)} 条，用时 {time.time() - t0:.0f}s → {index_path}")
    cmd_report(args)


def cmd_report(args):
    index_path = os.path.join(POOL, "index.jsonl")
    if not os.path.exists(index_path):
        log("还没有素材，先跑 scan")
        return
    rows = [json.loads(l) for l in open(index_path, encoding="utf-8")]
    logs = [r for r in rows if "log" in r]
    rows = [r for r in rows if "score" in r]
    rows.sort(key=lambda r: -r["score"])
    from collections import Counter
    cats = Counter(r["cat"] for r in rows)
    log(f"\n池子共 {len(rows)} 条，{len(logs)} 条录日志")
    log("分类：" + "  ".join(f"{k}={v}" for k, v in cats.most_common()))
    by_spk = Counter(r.get("speaker") for r in rows)
    log(f"说话人 {len(by_spk)} 个，Top5：" +
        "  ".join(f"{(k or '?')[-14:]}={v}" for k, v in by_spk.most_common(5)))
    log("\nTop 15：")
    for r in rows[:15]:
        log(f"  {r['score']:5.2f} [{r['cat']:11s}] {r['dur']:4.1f}s "
            f"dns={r['dnsmos']} {r.get('text', '')[:46]}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["scan", "report"])
    ap.add_argument("--source", default="yodas", choices=list(SOURCES))
    ap.add_argument("--shard", default="", help="逗号分隔的分片号，默认从 0 开始")
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--target", type=int, default=300, help="本次新增目标条数")
    args = ap.parse_args()
    if args.cmd == "scan":
        cmd_scan(args)
    else:
        cmd_report(args)


if __name__ == "__main__":
    main()
