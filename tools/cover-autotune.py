# -*- coding: utf-8 -*-
"""逐首歌跑一遍「自动配平」，看同一套 pipeline 能不能把每首歌都配到 12/12。

为什么要有这个脚本（2026-11-19，用户的话：「我的追求是所有的歌尽量好，而不是翻唱某首歌最好」）：
    手工给《青花瓷》副歌调出来的常量（deScoop 6 / instLow 8 / 响度 −10.5），拿到《红昭愿》
    上就是 band_1_4k 0.498 / presence 0.632 的 10/12 —— 常量是「那一首歌」的解。
    配平逻辑已经移进 route_a.py 的 `--autotune N`（质检不过 → 按规则改旋钮 → 只重跑后处理），
    这个脚本只负责「拿一堆歌去撞它」并出一张表。

注意：--model 传的是**模型名**（hutao_p2），不是路径 —— rvc_inference.py 自己按
     `<models-dir>/<name>.pth` 拼。传成 abs 路径会得到 `hutao_p2.pth.pth` 的「模型不存在」，
    然后 RVC 静默跳过（人声直通），整张表量的其实是原唱 —— 这个坑踩过一次。

用法：
    diffsinger-env\\Scripts\\python.exe tools\\cover-autotune.py
    diffsinger-env\\Scripts\\python.exe tools\\cover-autotune.py 青花瓷 红昭愿
"""
from __future__ import annotations

import json
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HERE = ROOT / "diffsinger-hutao"
WORK = ROOT / "_regress" / "ai48zh"
MODEL = "hutao_ai48zh"

# route_a 必须用 diffsinger-env 的解释器：demucs 只装在这个 env 里，
# 用 rvc/py310 跑会「分离失败：没有拿到 vocals / no_vocals 两条轨」。
PY = ROOT / "diffsinger-env" / "Scripts" / "python.exe"
if not PY.exists():
    PY = Path(sys.executable)

# 每首歌的取样段（副歌附近）。dur 固定 30s，与之前的实测同口径。
SONGS = [
    ("青花瓷", "songs/raw/青花瓷 - 周杰伦.flac", 115.1),
    ("红昭愿", "songs/raw/红昭愿.m4a", 40.0),
    ("稻香", "songs/raw/稻香 - 周杰伦.flac", 62.0),
    ("晴天", "songs/raw/晴天-周杰伦.m4a", 78.0),
    ("孤勇者", "songs/raw/孤勇者 - 陈奕迅.mp3", 66.0),
    ("光年之外", "songs/raw/光年之外.m4a", 72.0),
    ("牵丝戏", "songs/raw/牵丝戏.wav", 60.0),
    ("夜曲", "songs/raw/夜曲 - 周杰伦_.mp3", 55.0),
]

DUR = 30.0
AUTOTUNE = 4

# 起点 = 2026-11-20 生产档（AI Hobbyist 48k 模型自带真高频，air 补偿全关）。
# V4 升级档：学旧 32k 模型的长处（少齿音、少颗粒、长句）——deess 0.65 / valley 1.2 /
# harm-smooth 70 / attack-soft 0.55 / index-rate 0.70 / median-filter 7，
# 青花瓷实测 sib −20.2（旧 −18.3）、flat 0.0031（旧 0.0040）、翻面 6.70（旧 7.57）、段中位 194.5ms（旧 180）。
BASE = dict(presence=5.0, mud=-6.0, air=0.0, deess=0.65,
            de_scoop=1.0, inst_low=6.0, air_max_db=0.0, air_scale=0.0,
            loudness_i=-10.5, loudness_tp=-0.3)


def fit_segment(src: Path, start: float, dur: float) -> tuple[float, float]:
    """源文件短于取样窗时把起点/时长收进来（夜曲 只有 5s，start=55 会解码失败）。"""
    try:
        import soundfile as sf
        total = float(sf.info(str(src)).duration)
    except Exception:
        return start, dur
    d = min(dur, max(4.0, total - 0.5))
    s = min(start, max(0.0, total - d - 0.2))
    return round(s, 2), round(d, 2)


def render(song: str, src: Path, start: float) -> tuple[dict, float, float]:
    out = WORK / f"{song}.wav"
    rep = WORK / f"{song}.json"
    start, dur = fit_segment(src, start, DUR)
    cmd = [str(PY), str(HERE / "route_a.py"),
           "--src", str(src), "--name", f"AT2{song}",
           "--start", str(start), "--dur", str(dur),
           "--rvc-mode", "rvc", "--rvc-model", MODEL,
           "--index-rate", "0.70", "--protect", "0.33", "--median-filter", "7",
           "--separator", "htdemucs",
           "--de-electro", "0", "--no-hf", "--de-bright", "0", "--tone-max-db", "0",
           "--air-max-db", str(BASE["air_max_db"]), "--air-scale", str(BASE["air_scale"]),
           "--mud", str(BASE["mud"]), "--presence", str(BASE["presence"]),
           "--air", str(BASE["air"]), "--deess", str(BASE["deess"]),
           "--de-scoop", str(BASE["de_scoop"]), "--inst-low", str(BASE["inst_low"]),
           "--loudness-i", str(BASE["loudness_i"]), "--loudness-tp", str(BASE["loudness_tp"]),
           "--valley-denoise", "1.2", "--valley-floor", "0.3",
           "--harm-smooth", "70", "--harm-smooth-db", "10",
           "--attack-soft", "0.55",
           "--autotune", str(AUTOTUNE),
           "--out", str(out), "--report", str(rep)]
    t0 = time.time()
    r = subprocess.run(cmd, cwd=str(HERE), capture_output=True, text=True,
                       encoding="utf-8", errors="replace")
    cost = time.time() - t0
    if not rep.exists():
        raise RuntimeError(f"{song} 没出报告：{(r.stderr or r.stdout)[-400:]}")
    return json.loads(rep.read_text(encoding="utf-8")), cost, start


def main() -> int:
    WORK.mkdir(parents=True, exist_ok=True)
    pick = [a for a in sys.argv[1:] if not a.startswith("-")]
    songs = [s for s in SONGS if not pick or s[0] in pick]
    rows = []
    for song, rel, start in songs:
        src = ROOT / rel
        if not src.exists():
            print(f"[skip] {song}: 缺 {src}")
            continue
        try:
            import soundfile as sf
            total = float(sf.info(str(src)).duration)
        except Exception:
            total = 1e9
        if total < 8.0:
            # 夜曲 - 周杰伦_.mp3 只有 5.0s（截断样本）：stereo_width、40–80Hz 这类
            # 需要成段音乐才成立的指标在这上面没有意义，硬调只会把旋钮拧到底。
            print(f"[skip] {song}: 源只有 {total:.1f}s，短于 8s 不纳入批量（不是配平问题）")
            continue
        d, cost, s0 = render(song, src, start)
        qc = d.get("qc") or {}
        eng = (d.get("rvc") or {}).get("engine", "?")
        at = d.get("autotune") or {}
        q = {i["name"]: i["value"] for i in qc.get("items", [])}
        passed, total_q = qc.get("passed"), qc.get("total")
        fails = [i["name"] for i in qc.get("items", []) if not i["passed"]]
        print(f"{song:<6} start={s0:<6} {cost:5.0f}s  引擎={eng}  "
              f"QC {passed}/{total_q}  轮数={at.get('attempt')}  "
              f"b14={q.get('band_1_4k', float('nan')):.2f} "
              f"pres={q.get('presence_2_6k', float('nan')):.2f} "
              f"mud={q.get('mud_400_800', float('nan')):.2f} "
              f"low={q.get('band_40_80', float('nan')):.2f}"
              + (f"  未过={fails}" if fails else "  ✓"))
        rows.append((song, passed, total_q, at.get("attempt"), at.get("params") or {}, eng, fails))

    print("\n=== 汇总：同一套 pipeline，各首歌自己走出来的参数 ===")
    print(f"{'歌':<7}{'QC':<8}{'轮':>3}{'deScoop':>9}{'instLow':>9}{'mud':>6}{'pres':>6}{'airMax':>8}")
    ok = 0
    for song, passed, total_q, attempt, p, eng, fails in rows:
        ok += 1 if (passed == total_q and eng and eng != "skipped") else 0
        print(f"{song:<7}{f'{passed}/{total_q}':<8}{attempt or 0:>3}"
              f"{p.get('de_scoop', 0):>9.0f}{p.get('inst_low', 0):>9.0f}"
              f"{p.get('mud', 0):>6.0f}{p.get('presence', 0):>6.0f}{p.get('air_max_db', 0):>8.0f}")
    print(f"\n全部通过：{ok}/{len(rows)}（引擎 skipped 的不算通过：那是人声直通）")
    print(f"产物：{WORK}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())