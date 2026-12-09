# -*- coding: utf-8 -*-
"""看一眼 sing_engine 到底把歌词铺成了什么谱面：每个字分到几个音、每个音多长。

用法: python _cmp_qhc2/ds_score_probe.py "<歌词>" <melody名>
"""
from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(r"C:\QQAgent")
sys.path.insert(0, str(ROOT / "diffsinger-hutao"))

import sing_engine as se  # noqa: E402


def main() -> int:
    lyrics = sys.argv[1]
    melody = sys.argv[2] if len(sys.argv) > 2 else "青花瓷 - 周杰伦"
    key, bank_dir = se.resolve_bank("hutao")
    valid = se._valid_phoneme_factory(bank_dir)
    syls = se.build_syllables(lyrics, valid)
    notes = se.load_melody(melody, 0)
    print(f"声库 {key} / {bank_dir.name}  字数 {len(syls)}  谱面原始 {len(notes)} 音 / {sum(d for _, d in notes):.2f}s")
    after_trim = se.trim_to_lyrics(notes, len(syls))
    print(f"trim_to_lyrics → {len(after_trim)} 音 / {sum(d for _, d in after_trim):.2f}s (上限 {len(syls)*0.55:.2f}s)")
    after_thin = se.thin_notes(after_trim, len(syls))
    print(f"thin_notes     → {len(after_thin)} 音 / {sum(d for _, d in after_thin):.2f}s")
    lo, hi = se.VOICE_RANGE_HZ.get(key, se.DEFAULT_RANGE_HZ)
    shift = se.comfort_shift(after_thin, lo, hi)
    print(f"音域 {lo:.0f}~{hi:.0f}Hz 移调 {shift:+.0f} 半音")
    groups = se.align_notes_to_syllables(se.transpose_notes(after_thin, shift), len(syls))
    short = 0
    print("\n字 | 音数 | 各音时长(s) | 音素")
    for i, (syl, g) in enumerate(zip(syls, groups)):
        durs = [round(d, 3) for _, d in g]
        short += sum(1 for d in durs if d < 0.12)
        print(f"{i:02d} {''.join(str(x) for x in syl):6s} | {len(g)} | {durs} | {' '.join(syl)}")
    total = sum(d for g in groups for _, d in g)
    print(f"\n合计 {total:.2f}s，其中 <120ms 的碎音 {short} 个")
    return 0


if __name__ == "__main__":
    sys.exit(main())