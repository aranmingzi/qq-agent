# -*- coding: utf-8 -*-
"""重建 chat-refs 的文本真值：原音频 + 数据集原文互相验证。

为什么这么做
-----------
上一版用 paraformer 转 RVC 后的音频去改文本，结果越改越错：
「要好好休息」被改成了「要好好上心」，「弥补」被改成「民补」。
原因是 RVC 变过调的女声本身就让 ASR 更吃力，ASR 的错不是真值。

正确姿势是三方对照：
  1. 数据集原文（Emilia 自己的 ASR 流水线产出，在原始 16k 音频上做的）
  2. 对**原始音频**再跑一次本机 paraformer
  3. 两者 CER 低 → 这段文本可信，可以配 RVC 后的音频用
     CER 高 → 说明这段原音频本身就糊/有重叠说话/切歪了，整条丢弃

用法：python tools/dev/align-chat-refs.py
"""
import argparse
import difflib
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
POOL = os.path.join(ROOT, "cache", "chat-pool")
# 音色目录由 --voice 决定：hutao/liuying/... 各自的 chat-refs 都要能查
VOICE = "hutao"
CHATDIR = os.path.join(ROOT, "gpt-sovits-models", VOICE, "chat-refs")
GSV = os.path.join(ROOT, "gpt-sovits-app", "GPT-SoVITS-v2pro-20250604")


def log(m):
    try:
        print(m, flush=True)
    except UnicodeEncodeError:
        enc = sys.stdout.encoding or "utf-8"
        print(m.encode(enc, "replace").decode(enc), flush=True)


def norm(s):
    return re.sub(r"[^\u4e00-\u9fff a-zA-Z0-9]", "", s or "").replace(" ", "").lower()


def cer(ref, hyp):
    r, h = norm(ref), norm(hyp)
    if not r:
        return 1.0
    sm = difflib.SequenceMatcher(None, r, h)
    return 1.0 - sum(b.size for b in sm.get_matching_blocks()) / len(r)


def main():
    global CHATDIR
    ap = argparse.ArgumentParser()
    ap.add_argument("--voice", default="hutao", help="音色目录名（gpt-sovits-models/<voice>）")
    ap.add_argument("--max-cer", type=float, default=0.30, help="超过这个 CER 就删掉，说明内容对不上")
    args = ap.parse_args()
    CHATDIR = os.path.join(ROOT, "gpt-sovits-models", args.voice, "chat-refs")
    # 原始文本从素材池索引恢复
    orig = {}
    for line in open(os.path.join(POOL, "index.jsonl"), encoding="utf-8"):
        try:
            r = json.loads(line)
        except Exception:
            continue
        if "score" in r:
            orig[r["id"]] = r
    man_path = os.path.join(CHATDIR, "manifest.json")
    man = json.load(open(man_path, encoding="utf-8"))

    sys.path.insert(0, GSV)
    os.chdir(GSV)
    from funasr import AutoModel
    model = AutoModel(
        model="tools/asr/models/speech_paraformer-large_asr_nat-zh-cn-16k-common-vocab8404-pytorch",
        vad_model="tools/asr/models/speech_fsmn_vad_zh-cn-16k-common-pytorch",
        punc_model="tools/asr/models/punc_ct-transformer_zh-cn-common-vocab272727-pytorch",
        disable_update=True,
    )

    keep = []
    for m in man:
        o = orig.get(m["src_id"])
        if not o:
            log(f"skip（池里找不到源）{m['file']}")
            continue
        src = os.path.join(POOL, o["file"])
        if not os.path.exists(src):
            log(f"skip（源文件没了）{m['file']}")
            continue
        # 用数据集原文，不用上次 ASR 改写过的
        text = o["text"]
        try:
            r = model.generate(input=src, batch_size_s=60, hotword="")
            hyp = r[0]["text"] if r else ""
        except Exception as exc:
            log(f"  ASR 挂了 {m['file']}: {type(exc).__name__}")
            hyp = ""
        e = cer(text, hyp)
        m["text"] = text
        m["cer"] = round(e, 3)
        m["asr_orig"] = hyp
        # 0.30 是经验线：低于它的基本都是标点/语气词差异，高于它就是内容对不上
        if e <= args.max_cer:
            keep.append(m)
            log(f"ok   cer={e:.2f}  {text[:38]}")
        else:
            log(f"DROP cer={e:.2f}  原文「{text[:34]}」 asr「{hyp[:34]}」")
            p = os.path.join(CHATDIR, m["file"])
            if os.path.exists(p):
                os.remove(p)

    json.dump(keep, open(man_path, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    log(f"\n保留 {len(keep)}/{len(man)} 条")


if __name__ == "__main__":
    main()
