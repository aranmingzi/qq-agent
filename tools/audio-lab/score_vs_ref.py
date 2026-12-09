import sys, numpy as np, librosa
sys.path.insert(0, r"C:\QQAgent\diffsinger-hutao")
import sing_engine as se
lyr = "天青色等烟雨 而我在等你 月色被打捞起 晕开了结局 如传世的青花瓷自顾自美丽 你眼带笑意"
key, bank = se.resolve_bank("hutao"); valid = se._valid_phoneme_factory(bank)
syls = se.build_syllables(lyr, valid)
notes = se.load_melody("青花瓷 - 周杰伦", 0)
fitted = se.fit_melody_time(notes, len(syls))
ys, sr = librosa.load(r"C:\QQAgent\_cmp_qhc2\ds_stems36\vocals.wav", sr=22050, mono=True)
f0, vf, _ = librosa.pyin(ys, fmin=65, fmax=1000, sr=sr, frame_length=2048, hop_length=256)
hop = 256.0/sr
slot = sum(d for _, d in notes)/len(syls)
rows=[]
for i,(midi,dur) in enumerate(fitted):
    t0, t1 = i*slot, (i+1)*slot
    idx = (np.arange(len(f0))*hop >= t0) & (np.arange(len(f0))*hop < t1)
    f = f0[idx][vf[idx] & np.isfinite(f0[idx]) & (f0[idx] > 0)]
    if f.size < 3: continue
    ref_midi = 69 + 12*np.log2(np.median(f)/440.0)
    rows.append((i, midi, ref_midi, (midi-ref_midi)*100))
arr = np.array([[r[3]] for r in rows]).ravel()
print("槽位 %d / 谱面 %d" % (len(rows), len(fitted)))
print("谱面 midi - 原唱 midi（音分）: 中位 %.0f  p90 %.0f  ±50 内 %.1f%%  ±100 内 %.1f%%" % (
    np.median(np.abs(arr)), np.percentile(np.abs(arr),90), (np.abs(arr)<=50).mean()*100, (np.abs(arr)<=100).mean()*100))
for r in rows[:12]: print("  %02d 谱 %.1f -> 原唱 %.1f (%+.0f 音分)" % r)

