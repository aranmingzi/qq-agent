r"""扩音域素材生成：pyworld 同时移 f0 与共振峰（formant），做"真高音"副本。

为什么不能只用 librosa.effects.pitch_shift：
  相位声码器式的 pitch shift 只挪 f0，共振峰（声道长度决定的谱包络）留在原位，
  得到的是「同样的嗓子捏着唱高音」——RVC 学这种样本，高音区会生成偏低的共振峰，
  听感是「高音发闷、上不去」。
  正确做法是 f0 与 sp（cheaptrick 谱包络，含共振峰）按同一比例上移：
  等于把一个更大的乐器搬到更高的音区，音色一致地变亮。

做法：
  harvest 取 f0 / cheaptrick 取 sp / d4c 取 ap
  sp 的频率轴按 r 拉伸（np.interp 重采样列方向）
  synthesize(f0*r, sp_shifted, ap)

用法:
  python tools\rvc_pitchaug.py --src <目录> --out <目录> --semis 2,4 --names _probe\p2_gentle.json
  python tools\rvc_pitchaug.py --probe <某个wav> --semis 2,4   # 只做单文件质量验证
"""
import argparse
import json
import shutil
from pathlib import Path

import numpy as np
import soundfile as sf
import pyworld as pw

ROOT = Path(__file__).resolve().parent.parent


def load(path):
    y, sr = sf.read(str(path), always_2d=True, dtype="float64")
    if y.shape[1] > 1:
        y = y.mean(axis=1)
    else:
        y = y[:, 0]
    return np.ascontiguousarray(y), int(sr)


def shift_formant(sp, ratio):
    """把 sp 的频率轴按 ratio 拉伸（ratio>1 = 共振峰上移）。"""
    n_band = sp.shape[1]
    xs = np.arange(n_band, dtype=np.float64)
    xd = xs / ratio
    out = np.empty_like(sp)
    for i in range(sp.shape[0]):
        out[i] = np.interp(xd, xs, sp[i])
    return out


def pitch_formant_shift(y, sr, semis, *, limit_db=-1.0):
    f0, t = pw.harvest(y, sr, f0_floor=50.0, f0_ceil=1100.0, frame_period=5.0)
    sp = pw.cheaptrick(y, f0, t, sr)
    ap = pw.d4c(y, f0, t, sr)
    r = 2.0 ** (semis / 12.0)
    sp2 = shift_formant(sp, r)
    y2 = pw.synthesize(f0 * r, sp2, ap, sr, frame_period=5.0)
    y2 = np.asarray(y2, dtype=np.float64)
    # 电平对齐到原素材（避免削波、也避免训练集电平漂移）
    g = np.sqrt(np.mean(y ** 2)) / max(1e-9, np.sqrt(np.mean(y2 ** 2)))
    y2 *= g
    peak = np.abs(y2).max()
    ceil = 10.0 ** (limit_db / 20.0)
    if peak > ceil:
        y2 *= ceil / peak
    return y2


def main():
    ap_ = argparse.ArgumentParser()
    ap_.add_argument("--src", default=str(ROOT / "voice-sets" / "hutao" / "raw"))
    ap_.add_argument("--out", default=str(ROOT / "voice-sets" / "hutao" / "aug"))
    ap_.add_argument("--names", default="", help="只处理这个 json 名单里的文件名")
    ap_.add_argument("--probe", default="", help="只做单文件验证，输出到 --out")
    ap_.add_argument("--semis", default="2,4")
    ap_.add_argument("--min-hi523", type=float, default=3.0)
    ap_.add_argument("--quality-cache", default=str(ROOT / "_probe" / "quality_cache.json"))
    args = ap_.parse_args()

    semis_list = [float(s) for s in str(args.semis).split(",") if s.strip()]
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)

    if args.probe:
        y, sr = load(args.probe)
        print("源 %s  %.2fs sr=%d" % (Path(args.probe).name, len(y) / sr, sr))
        for s in semis_list:
            y2 = pitch_formant_shift(y, sr, s)
            p = out_dir / ("%s_%+d.wav" % (Path(args.probe).stem, int(s)))
            sf.write(str(p), y2, sr, subtype="PCM_16")
            print("  %+d 半音 → %s  %.2fs peak %.3f" % (s, p.name, len(y2) / sr, np.abs(y2).max()))
        return

    q = json.loads(Path(args.quality_cache).read_text(encoding="utf-8"))
    names = None
    if args.names:
        names = json.loads(Path(args.names).read_text(encoding="utf-8"))
        names = set(names)

    src_dir = Path(args.src)
    todo = []
    for f in sorted(src_dir.glob("*.wav")):
        if names is not None and f.name not in names:
            continue
        v = q.get(f.name)
        if v is None:
            continue
        if v.get("hi523", 0.0) < args.min_hi523:
            continue
        todo.append((f, v))

    tot = sum(v["dur"] for _, v in todo) / 60
    print("母本 %d 条 / %.2f 分钟（hi523 >= %.1f%%）" % (len(todo), tot, args.min_hi523))
    done = 0
    for i, (f, v) in enumerate(todo, 1):
        try:
            y, sr = load(f)
        except Exception as e:
            print("  skip %s: %s" % (f.name, e))
            continue
        for s in semis_list:
            p = out_dir / ("%s_%+d.wav" % (f.stem, int(s)))
            if p.is_file():
                done += 1
                continue
            y2 = pitch_formant_shift(y, sr, s)
            sf.write(str(p), y2, sr, subtype="PCM_16")
            done += 1
        if i % 20 == 0:
            print("  %d/%d" % (i, len(todo)))
    print("✅ %s  %d 个文件" % (out_dir, len(list(out_dir.glob("*.wav")))))


if __name__ == "__main__":
    main()