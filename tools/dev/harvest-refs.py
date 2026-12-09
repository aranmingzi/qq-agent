# -*- coding: utf-8 -*-
"""从公开游戏语音数据集里挑高质量真人语音片段，作为 GPT-SoVITS 的情感参考音频。

用法：
  python harvest-refs.py scan-sr            # 扫星穹铁道数据集，看目标角色落在哪些 row group
  python harvest-refs.py list-gs           # 列出原神数据集索引里各角色条数
  python harvest-refs.py pull-gs <角色> [条数]
  python harvest-refs.py pull-sr <角色> [条数]

数据集（HF 镜像，均可远程只读 row group，不必整包下载）：
  原神  hanamizuki-ai/genshin-voice-v3.5-mandarin （只有部分角色）
  星铁  simon3000/starrail-voice
"""
import io, json, os, sys, time
import numpy as np
import fsspec
import pyarrow.parquet as pq
import soundfile as sf
import librosa

HF = "https://hf-mirror.com/datasets"
OUT = os.path.join(os.path.dirname(__file__), "..", "..", "cache", "refs-pool")
GS_REPO = "hanamizuki-ai/genshin-voice-v3.5-mandarin"
SR_REPO = "simon3000/starrail-voice"
FS = fsspec.filesystem("http", timeout=60)

# 角色 → 本项目的音色 key
TARGETS = {
    "纳西妲": "nahida", "神里绫华": "ayaka", "胡桃": "hutao",
    "三月七": "march7", "流萤": "liuying", "知更鸟": "robin",
    "花火": "sparkle", "遐蝶": "xiadie",
}


def index_path():
    return os.path.join(os.path.dirname(__file__), "..", "..", "cache", "gsv-dataset-index.json")


def open_pq(repo, rel):
    return FS.open(f"{HF}/{repo}/resolve/main/{rel}", "rb")


def score(y, sr):
    """给一段语音打分：带宽、信噪比、时长、能量起伏（越有起伏越像真人说话）。"""
    y = np.ascontiguousarray(y, dtype=np.float32)
    if y.ndim > 1:
        y = y.mean(axis=1)
    dur = len(y) / sr
    if dur < 3.0 or dur > 12.0:
        return None
    y = y / (np.max(np.abs(y)) + 1e-9) * 0.9
    n = min(len(y), sr * 15)
    S = np.abs(librosa.stft(y[:n], n_fft=2048, hop_length=512)) ** 2
    f = librosa.fft_frequencies(sr=sr, n_fft=2048)
    tot = S.sum() + 1e-12
    hf8 = float(S[f > 8000].sum() / tot)
    hf12 = float(S[f > 12000].sum() / tot)
    # 带宽 -40dB 回滚点
    P = S.mean(axis=1)
    db = 10 * np.log10(P / P.max() + 1e-20)
    idx = np.where(db > -40)[0]
    bw = float(f[idx[-1]]) if len(idx) else 0.0
    rms = librosa.feature.rms(y=y[:n], hop_length=512)[0]
    noise = float(np.percentile(rms, 10)) + 1e-9
    snr = 20 * np.log10((np.percentile(rms, 90) + 1e-9) / noise)
    # 能量起伏：RMS 的标准差 / 均值，真人说话抑扬顿挫明显更高
    dyn = float(np.std(rms) / (np.mean(rms) + 1e-9))
    # 有效语音占比（别选大段静音的）
    voiced = float(np.mean(rms > noise * 3))
    s = 0.0
    s += min(bw, 16000) / 16000 * 3.0        # 带宽最重要
    s += min(hf8 / 0.05, 1.0) * 1.5
    s += min(snr / 45.0, 1.0) * 1.5
    s += min(dyn / 1.2, 1.0) * 2.0           # 情绪起伏
    s += min(voiced / 0.85, 1.0) * 1.0
    # 时长偏好 5~9s
    s += (1.0 - abs(dur - 7.0) / 5.0) * 0.5
    return dict(score=round(s, 2), dur=round(dur, 2), sr=sr, bw=round(bw), hf8=round(hf8 * 100, 2),
                snr=round(snr, 1), dyn=round(dyn, 2), voiced=round(voiced, 2))


def save_clip(name, key, y, sr, text, meta):
    d = os.path.join(OUT, key)
    os.makedirs(d, exist_ok=True)
    p = os.path.join(d, f"{name}.wav")
    sf.write(p, y, sr, subtype="PCM_16")
    with open(os.path.join(OUT, "index.jsonl"), "a", encoding="utf-8") as fh:
        fh.write(json.dumps(dict(key=key, file=p, text=text, **meta), ensure_ascii=False) + "\n")
    return p


def pull_gs(name, want=8):
    key = TARGETS.get(name)
    if not key:
        print("未知角色", name)
        return
    idx = json.load(open(index_path(), encoding="utf-8"))
    locs = idx.get(name) or []
    if not locs:
        print(f"{name} 在原神数据集里没有")
        return
    got = 0
    for rel, rgi, rows, nbytes in locs:
        if got >= want:
            break
        url_rel = os.path.join("data", rel).replace("\\", "/")
        print(f"[{name}] 拉取 {rel} rg{rgi}（{rows} 行 / {nbytes/1e6:.0f}MB 未压缩）", flush=True)
        t0 = time.time()
        try:
            with open_pq(GS_REPO, url_rel) as f:
                pf = pq.ParquetFile(f)
                tbl = pf.read_row_group(rgi, columns=["audio", "text", "npcName", "type"])
        except Exception as e:
            print("  失败:", e)
            continue
        print(f"  下载 {time.time()-t0:.1f}s", flush=True)
        d = tbl.to_pydict()
        for i, nm in enumerate(d["npcName"]):
            if nm != name or got >= want:
                continue
            raw = (d["audio"][i] or {}).get("bytes")
            if not raw:
                continue
            try:
                y, sr = sf.read(io.BytesIO(raw), dtype="float32")
            except Exception:
                continue
            m = score(y, sr)
            if not m or m["score"] < 3.5:
                continue
            if y.ndim > 1:
                y = y.mean(axis=1)
            p = save_clip(f"{key}-gs-{got:02d}", key, y, sr, (d["text"][i] or "").strip(), m)
            print(f"  ✓ {os.path.basename(p)} score={m['score']} {m['dur']}s bw={m['bw']} snr={m['snr']} dyn={m['dyn']}", flush=True)
            got += 1
    print(f"{name}: 收了 {got} 条")


def scan_sr():
    files = sorted(f["path"] for f in json.loads(
        FS.open(f"{HF}/{SR_REPO}/resolve/main/.hf_index.json", "rb").read() or b"[]")) if False else None
    import urllib.request
    api = f"https://hf-mirror.com/api/datasets/{SR_REPO}/tree/main?recursive=true"
    files = sorted(x["path"] for x in json.loads(urllib.request.urlopen(api, timeout=60).read())
                   if x["type"] == "file" and x["path"].endswith(".parquet"))
    print(f"星铁数据集共 {len(files)} 个 parquet")
    want = set(TARGETS)
    hits = {}
    for rel in files:
        try:
            with open_pq(SR_REPO, rel) as f:
                pf = pq.ParquetFile(f)
                md = pf.metadata
                for rgi in range(md.num_row_groups):
                    rg = md.row_group(rgi)
                    for ci in range(rg.num_columns):
                        cc = rg.column(ci)
                        if cc.path_in_schema != "speaker" or cc.statistics is None:
                            continue
                        lo, hi = str(cc.statistics.min), str(cc.statistics.max)
                        for w in want:
                            # statistics 只能给区间，用前缀粗筛 + 精确读列
                            hits.setdefault(w, set()).add((rel, rgi))
        except Exception as e:
            print("ERR", rel, e, flush=True)
        print("scanned", rel, flush=True)
    json.dump({k: sorted(list(v)) for k, v in hits.items()}, open(os.path.join(OUT, "sr-candidates.json"), "w"),
              ensure_ascii=False, indent=1)
    for k, v in hits.items():
        print(k, len(v), "个 row group")


if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True)
    cmd = sys.argv[1] if len(sys.argv) > 1 else "list-gs"
    if cmd == "list-gs":
        idx = json.load(open(index_path(), encoding="utf-8"))
        for n in TARGETS:
            v = idx.get(n) or []
            print(f"{n:6s} -> {sum(x[2] for x in v):5d} 条  {[ (x[0],x[1],round(x[3]/1e6)) for x in v ]}")
    elif cmd == "pull-gs":
        pull_gs(sys.argv[2], int(sys.argv[3]) if len(sys.argv) > 3 else 8)
    elif cmd == "scan-sr":
        scan_sr()
    else:
        print(__doc__)
