r"""量「唱音度」：从念白素材里找出接近"唱"的段落有多少。

问题背景：
  voice-sets\hutao\raw 的 1040 条、89 分钟全部来自游戏语音包（念白）。
  念白的特征是**每个字之间有明显停顿**（连续有声段 0.2~0.5 秒），
  而唱一句是**连续有声 2~6 秒**、音高有滑音与颤音。
  RVC 训练时学的是「把音素映射成念白谐波」，所以唱起来会规则化 → 电音。

  「筛干净」（flatness / roll99）只能去掉噪声大的条目，**造不出唱音**。
  真正接近唱的，是念白里的拖音、语气词、感叹（"啊～"、"嗯～"、"哼"）。

判据：
  voiced run = 连续 f0>0 的帧（10ms 网格），允许 <=3 帧（30ms）的断裂
  统计每条素材的：
    run_max      最长连续有声段（秒）
    run_ge12     >=1.2s 的段合计时长（秒）  <- "像唱"的代理
    run_ge08     >=0.8s 的段合计时长
    runs          段数

用法:
  python tools\rvc_singness.py --scan [--limit N]
"""
import argparse
import json
import sys
from pathlib import Path

import numpy as np
import soundfile as sf

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "voice-sets" / "hutao" / "raw"
CACHE = ROOT / "_probe" / "singness_cache.json"
RMVPE_PATH = ROOT / "rvc" / "pretrain" / "rmvpe" / "rmvpe_e2e.pt"

HOP_SEC = 0.01
GAP_FRAMES = 3          # 允许 30ms 断裂（换气/辅音）
MIN_RUN_SEC = 0.10      # 太短的抖动不算段

_model = None


def _rmvpe():
    global _model
    if _model is None:
        from infer_rvc_python.lib.rmvpe import RMVPE
        _model = RMVPE(str(RMVPE_PATH), is_half=False, device="cpu")
    return _model


def read_mono(path):
    y, sr = sf.read(str(path), always_2d=True, dtype="float32")
    return y.mean(axis=1).astype("float32"), int(sr)


def f0_of(m, sr):
    n = int(round(len(m) * 16000 / sr))
    y16 = np.interp(np.linspace(0, 1, n, endpoint=False),
                    np.linspace(0, 1, len(m), endpoint=False), m).astype("float32")
    return np.asarray(_rmvpe().infer_from_audio(y16, thred=0.03), dtype="float32")


def runs_of(f0):
    """把 f0>0 的帧聚成段，容忍 GAP_FRAMES 以内的断裂。"""
    v = (f0 > 0).astype(np.int8)
    n = len(v)
    # 填小洞
    i = 0
    while i < n:
        if v[i] == 0:
            j = i
            while j < n and v[j] == 0:
                j += 1
            if i > 0 and j < n and (j - i) <= GAP_FRAMES:
                v[i:j] = 1
            i = j
        else:
            i += 1
    # 找连续 1 的区间
    out = []
    i = 0
    while i < n:
        if v[i]:
            j = i
            while j < n and v[j]:
                j += 1
            out.append(((j - i) * HOP_SEC, i * HOP_SEC, j * HOP_SEC))
            i = j
        else:
            i += 1
    return [r for r in out if r[0] >= MIN_RUN_SEC]


def stats_of(m, sr):
    f0 = f0_of(m, sr)
    rs = runs_of(f0)
    lens = np.array([r[0] for r in rs]) if rs else np.zeros(1)
    return dict(
        dur=round(len(m) / sr, 3),
        runs=len(rs),
        run_max=round(float(lens.max()), 3),
        run_med=round(float(np.median(lens)), 3),
        run_ge08=round(float(sum(l for l in lens if l >= 0.8)), 2),
        run_ge12=round(float(sum(l for l in lens if l >= 1.2)), 2),
        run_ge20=round(float(sum(l for l in lens if l >= 2.0)), 2),
        voiced=round(float((f0 > 0).mean()), 3),
    )


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--scan", action="store_true")
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--report", action="store_true")
    args = ap.parse_args()

    db = {}
    if CACHE.is_file():
        db = json.loads(CACHE.read_text(encoding="utf-8"))

    if args.scan:
        files = sorted(RAW.glob("*.wav"))
        if args.limit:
            files = files[: args.limit]
        todo = [f for f in files if f.name not in db]
        print("扫描 %d 条（已缓存 %d 条）" % (len(files), len(files) - len(todo)))
        for i, f in enumerate(todo, 1):
            m, sr = read_mono(f)
            db[f.name] = stats_of(m, sr)
            if i % 50 == 0:
                CACHE.write_text(json.dumps(db, ensure_ascii=False), encoding="utf-8")
                print("  %d/%d" % (i, len(todo)))
        CACHE.write_text(json.dumps(db, ensure_ascii=False), encoding="utf-8")
        print("✅ cache %s  %d 条" % (CACHE, len(db)))
        return

    if args.report and db:
        print("=" * 78)
        print("唱音度统计（%d 条，%0.1f 分钟）" % (len(db), sum(v["dur"] for v in db.values()) / 60))
        print("=" * 78)
        for k in ("dur", "runs", "run_max", "run_med", "run_ge08", "run_ge12", "run_ge20", "voiced"):
            vals = np.array([v[k] for v in db.values()])
            print("  %-10s p10 %8.2f  p50 %8.2f  p90 %8.2f  max %8.2f" % (
                k, np.percentile(vals, 10), np.percentile(vals, 50),
                np.percentile(vals, 90), vals.max()))
        print()
        print("分级（按 run_ge12 = 累计 >=1.2s 连续有声段）：")
        for lo, hi, name in [(0, 0.01, "完全没有"), (0.01, 1, "<1s"), (1, 3, "1~3s"),
                             (3, 8, "3~8s"), (8, 1e9, ">8s")]:
            sub = [v for v in db.values() if lo <= v["run_ge12"] < hi]
            mins = sum(v["dur"] for v in sub) / 60
            ge12 = sum(v["run_ge12"] for v in sub) / 60
            print("  %-9s %4d 条 / %5.1f 分钟（其中连续有声 %4.1f 分钟）" % (
                name, len(sub), mins, ge12))
        tot12 = sum(v["run_ge12"] for v in db.values()) / 60
        tot20 = sum(v["run_ge20"] for v in db.values()) / 60
        tot08 = sum(v["run_ge08"] for v in db.values()) / 60
        print()
        print("全集累计：>=0.8s 连续有声 %.1f 分钟 / >=1.2s %.1f 分钟 / >=2.0s %.1f 分钟"
              % (tot08, tot12, tot20))
        print()
        print("★ 按 run_ge12 排序 top 20：")
        for k in sorted(db, key=lambda k: -db[k]["run_ge12"])[:20]:
            v = db[k]
            print("  %-42s dur %4.1fs runs %3d max %4.2fs >=1.2s %5.2fs voiced %.2f" % (
                k[:42], v["dur"], v["runs"], v["run_max"], v["run_ge12"], v["voiced"]))


if __name__ == "__main__":
    main()