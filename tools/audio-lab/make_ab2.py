# -*- coding: utf-8 -*-
"""B站缓存版 vs 本地 P2 定稿（v6 平台档）听感对比：对齐响度后前后拼接"""
import numpy as np, soundfile as sf

TARGET = -12.0  # dBFS RMS


def load(p):
    y, sr = sf.read(p, always_2d=True)
    assert sr == 44100, (p, sr)
    return y.mean(axis=1)


def gain_to(y, target_db):
    rms = np.sqrt((y ** 2).mean())
    return y * (10 ** ((target_db - 20 * np.log10(rms)) / 20))


a = gain_to(load(r'_cmp_qhc\青花瓷_00_B站缓存胡桃调音_副歌30s.wav'), TARGET)
b = gain_to(load(r'_cmp_qhc\I_p2v6_platform_30s.wav'), TARGET)
print('A( B站 ) rms', round(20*np.log10(np.sqrt((a**2).mean())), 2), 'peak', round(20*np.log10(np.abs(a).max()), 2))
print('B(定稿) rms', round(20*np.log10(np.sqrt((b**2).mean())), 2), 'peak', round(20*np.log10(np.abs(b).max()), 2))
gap = np.zeros(int(0.4 * 44100))
y = np.concatenate([a, gap, gap, b])
sf.write(r'_cmp_qhc\青花瓷_05_AB对比_B站前_新定稿后.wav', np.stack([y, y], axis=1), 44100, subtype='PCM_24')
print('总长', round(len(y) / 44100, 2), 's → _cmp_qhc/青花瓷_05_AB对比_B站前_新定稿后.wav')