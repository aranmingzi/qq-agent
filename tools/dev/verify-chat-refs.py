# -*- coding: utf-8 -*-
"""校验 chat-refs 的 prompt_text 和音频是否对得上。

为什么必须校验
------------
GPT-SoVITS 的参考音频是"音频 + 逐字对应的文本"一起用的：它把文本编成语义
token，再和音频的 hubert token 对齐。文本只要差几个字、多一个标点，对齐就歪，
合成出来会拖音、吞字、或者莫名重读。

我们的 chat-refs 文本是数据集自带的 ASR 结果，转写不一定准（标点、口语语气词
经常丢）。所以用本机的 paraformer 重新转一遍，和原文本算字符错误率：
CER < 0.25 认为可信；超了就换文本或换片段。

用法：python tools/dev/verify-chat-refs.py [--fix]
      --fix 会把 CER 达标的条目文本替换成 ASR 结果（ASR 与音频必然自洽）
"""
import argparse
import difflib
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
CHATDIR = os.path.join(ROOT, "gpt-sovits-models", "hutao", "chat-refs")
GSV = os.path.join(ROOT, "gpt-sovits-app", "GPT-SoVITS-v2pro-20250604")


def log(m):
    try:
        print(m, flush=True)
    except UnicodeEncodeError:
        enc = sys.stdout.encoding or "utf-8"
        print(m.encode(enc, "replace").decode(enc), flush=True)


def norm(s):
    """只留汉字和字母数字 —— 标点、空格不参与比较（ASR 不输出标点）。"""
    return re.sub(r"[^\u4e00-\u9fff a-zA-Z0-9]", "", s).replace(" ", "").lower()


def cer(ref, hyp):
    r, h = norm(ref), norm(hyp)
    if not r:
        return 1.0
    sm = difflib.SequenceMatcher(None, r, h)
    same = sum(b.size for b in sm.get_matching_blocks())
    return 1.0 - same / max(len(r), 1)


def load_asr():
    sys.path.insert(0, GSV)
    os.chdir(GSV)
    from funasr import AutoModel  # noqa: E402
    m = AutoModel(
        model="tools/asr/models/speech_paraformer-large_asr_nat-zh-cn-16k-common-vocab8404-pytorch",
        vad_model="tools/asr/models/speech_fsmn_vad_zh-cn-16k-common-pytorch",
        punc_model="tools/asr/models/punc_ct-transformer_zh-cn-common-vocab272727-pytorch",
        disable_update=True,
    )
    return m


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--fix", action="store_true", help="用 ASR 文本覆盖 CER 达标的条目")
    ap.add_argument("--max-cer", type=float, default=0.25)
    args = ap.parse_args()

    man_path = os.path.join(CHATDIR, "manifest.json")
    man = json.load(open(man_path, encoding="utf-8"))
    if not man:
        log("manifest 空")
        return
    model = load_asr()

    keep, drop, fixed = [], [], 0
    for m in man:
        p = os.path.join(CHATDIR, m["file"])
        if not os.path.exists(p):
            continue
        try:
            r = model.generate(input=p, batch_size_s=60, hotword="")
            hyp = r[0]["text"] if r else ""
        except Exception as exc:
            log(f"  ASR 失败 {m['file']}: {type(exc).__name__}: {exc}")
            keep.append(m)
            continue
        e = cer(m["text"], hyp)
        flag = "ok  " if e <= args.max_cer else "DROP"
        log(f"{flag} cer={e:.2f} 原文「{m['text'][:26]}」")
        log(f"          asr「{hyp[:26]}」")
        if e <= args.max_cer:
            m["cer"] = round(e, 3)
            m["asr"] = hyp
            if args.fix and norm(hyp) != norm(m["text"]):
                m["text"] = hyp
                fixed += 1
            keep.append(m)
        else:
            m["cer"] = round(e, 3)
            drop.append(m)

    json.dump(keep, open(man_path, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    log(f"\n保留 {len(keep)} 条，剔除 {len(drop)} 条，改写文本 {fixed} 条")
    if drop:
        log("剔除明细：")
        for m in drop:
            log(f"  {m['file']} cer={m.get('cer')} 原文「{m['text'][:30]}」")


if __name__ == "__main__":
    main()
