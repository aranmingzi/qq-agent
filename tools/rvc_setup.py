#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""RVC 重训落地：阶段 0 —— 环境准备（代码 / 底模 / f0_max 两侧补丁）。

一键做完三件事，每件都可单独重跑（幂等）：
  1. 拉 RVC 训练代码（20240604 分支，含 infer/modules/train/ 全套）
  2. 下预训练底模（v2 48k，f0G/f0D；走 hf-mirror，实测 206 分段可用）
  3. 打 f0_max 两侧同步补丁（训练侧 extract_f0_rmvpe.py + 推理侧 root_pipe.py）

为什么必须两侧同步：训练侧决定「音高怎么被量化成 token」，推理侧决定
「token 怎么被反量化」，两边 f0_max 不一致就等于用一把尺子量、另一把尺子读。

用法：
  python tools/rvc_setup.py --check          # 只体检，不下载
  python tools/rvc_setup.py --all            # 全套准备
  python tools/rvc_setup.py --download-base  # 只下底模
  python tools/rvc_setup.py --patch          # 只打补丁
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import urllib.request
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(r"C:\QQAgent")
TRAIN = ROOT / "_rvc_train"
CODE = TRAIN / "Retrieval-based-Voice-Conversion-WebUI-20240604"
ASSETS = CODE / "assets"
PY = ROOT / "gpt-sovits-app" / "GPT-SoVITS-v2pro-20250604" / "runtime" / "python.exe"

MIRRORS = [
    "https://hf-mirror.com/lj1995/VoiceConversionWebUI/resolve/main",
    "https://huggingface.co/lj1995/VoiceConversionWebUI/resolve/main",
]
NEEDED = {
    # 训练用底模：v2 / 48k / 带 f0（hutao 是 v2-48k-f0=1，必须同规格）
    # ★ 落盘路径必须与代码里实际读的路径一致，否则会 FileNotFoundError：
    #   extract_f0_rmvpe.py 读 'assets/rmvpe/rmvpe.pt'（子目录）
    #   hubert 读 'assets/hubert/hubert_base.pt'（子目录）
    #   训练读 'assets/pretrained_v2/f0G48k.pth'（子目录）
    "pretrained_v2/f0G48k.pth": "G 生成器底模 48k f0（训练起点，必需）",
    "pretrained_v2/f0D48k.pth": "D 判别器底模 48k f0（训练起点，必需）",
    "hubert/hubert_base.pt": "HuBERT 内容特征提取（必需）",
    "rmvpe/rmvpe.pt": "RMVPE 音高提取（训练侧提 f0，必需）",
}
# 远端仓库里的原始路径（下载用），落盘路径见 NEEDED 的 key
REMOTE = {
    "pretrained_v2/f0G48k.pth": "pretrained_v2/f0G48k.pth",
    "pretrained_v2/f0D48k.pth": "pretrained_v2/f0D48k.pth",
    "hubert/hubert_base.pt": "hubert_base.pt",
    "rmvpe/rmvpe.pt": "rmvpe.pt",
}


def sh(cmd, **kw):
    return subprocess.run(cmd, capture_output=True, text=True, **kw)


# ── 1. 代码 ──────────────────────────────────────────────────────────────
def fetch_code():
    if (CODE / "infer" / "modules" / "train" / "train.py").is_file():
        print(f"[code] 已存在：{CODE.name}")
        return True
    TRAIN.mkdir(parents=True, exist_ok=True)
    url = ("https://codeload.github.com/RVC-Project/"
           "Retrieval-based-Voice-Conversion-WebUI/tar.gz/refs/heads/20240604")
    tgz = TRAIN / "rvc2024.tar.gz"
    print(f"[code] 下载 {url}")
    r = sh(["curl", "-sL", "-m", "300", "-o", str(tgz), url])
    if r.returncode != 0 or not tgz.is_file():
        print(f"[code] ❌ 下载失败：{r.stderr[-300:]}")
        return False
    r = sh(["tar", "xzf", str(tgz)], cwd=str(TRAIN))
    if r.returncode != 0:
        print(f"[code] ❌ 解压失败：{r.stderr[-300:]}")
        return False
    ok = (CODE / "infer" / "modules" / "train" / "train.py").is_file()
    print(f"[code] {'✅' if ok else '❌'} {CODE}")
    return ok


# ── 2. 底模 ──────────────────────────────────────────────────────────────
def head_ok(url):
    try:
        req = urllib.request.Request(url, method="HEAD")
        with urllib.request.urlopen(req, timeout=12) as r:
            return r.status in (200, 206)
    except Exception:
        return False


def fetch_file(rel, desc):
    dst = ASSETS / rel
    if dst.is_file() and dst.stat().st_size > 1e6:
        print(f"[base] 已有 {rel} ({dst.stat().st_size/1e6:.0f}MB)")
        return True
    dst.parent.mkdir(parents=True, exist_ok=True)
    remote = REMOTE.get(rel, rel)
    for base in MIRRORS:
        url = f"{base}/{remote}"
        if not head_ok(url):
            print(f"[base] 跳过不可达镜像 {base.split('/')[2]}")
            continue
        print(f"[base] 下载 {rel} ← {base.split('/')[2]}")
        tmp = dst.with_suffix(dst.suffix + ".part")
        r = sh(["curl", "-L", "-m", "1800", "--retry", "3", "-o", str(tmp), url])
        if r.returncode == 0 and tmp.is_file() and tmp.stat().st_size > 1e6:
            tmp.replace(dst)
            print(f"[base] ✅ {rel} ({dst.stat().st_size/1e6:.0f}MB) — {desc}")
            return True
        tmp.unlink(missing_ok=True)
        print(f"[base] ❌ 失败：{rel}")
    return False


def fetch_bases():
    ok = True
    for rel, desc in NEEDED.items():
        ok = fetch_file(rel, desc) and ok
    return ok


# ── 3. f0_max 两侧补丁 ───────────────────────────────────────────────────
PATCHES = [
    # 训练侧：特征提取时把 >f0_max 的帧截掉/置零
    dict(
        path=CODE / "infer" / "modules" / "train" / "extract" / "extract_f0_rmvpe.py",
        old="        self.f0_max = 1100.0",
        new="        self.f0_max = F0_MAX_HZ   # ★ f0_max 两侧同步：由 tools/rvc_setup.py 注入",
        desc="训练侧 extract_f0_rmvpe.py f0_max",
    ),
    dict(
        path=CODE / "infer" / "modules" / "train" / "extract" / "extract_f0_print.py",
        old="        self.f0_max = 1100.0",
        new="        self.f0_max = F0_MAX_HZ   # ★ f0_max 两侧同步",
        desc="训练侧 extract_f0_print.py f0_max",
    ),
    # 推理侧：本机实际用的包
    dict(
        path=ROOT / "diffsinger-env" / "Lib" / "site-packages" / "infer_rvc_python" / "root_pipe.py",
        old="        f0_max = float(getattr(self, \"f0_max_override\", None) or 1100)",
        new="        f0_max = float(getattr(self, \"f0_max_override\", None) or F0_MAX_HZ)",
        desc="推理侧 root_pipe.py f0_max 默认值",
    ),
]


def patch(f0_max=1600.0):
    """把 1100 改成 f0_max。插入 F0_MAX_HZ 常量，保证可回退。"""
    changed = 0
    for p in PATCHES:
        f = p["path"]
        if not f.is_file():
            print(f"[patch] 跳过（不存在）：{f.name}")
            continue
        s = f.read_text(encoding="utf-8", errors="surrogateescape")
        if "F0_MAX_HZ" in s and p["new"].split("#")[0].strip() in s:
            print(f"[patch] 已打过：{p['desc']}")
            continue
        if p["old"] not in s:
            print(f"[patch] ⚠ 找不到锚点，跳过：{p['desc']}")
            print(f"        期望：{p['old']!r}")
            continue
        # 备份一次（只备份原始版本）
        bak = f.with_suffix(f.suffix + ".orig1100")
        if not bak.is_file():
            shutil.copy2(f, bak)
        s = s.replace(p["old"], p["new"], 1)
        # 在文件顶部注入常量定义（若尚未有）
        if "F0_MAX_HZ = " not in s:
            lines = s.splitlines(keepends=True)
            ins = None
            for i, ln in enumerate(lines):
                if ln.startswith(("import ", "from ")):
                    ins = i + 1
            if ins is None:
                ins = 0
            lines.insert(ins, f"\nF0_MAX_HZ = {f0_max}  # ★ tools/rvc_setup.py 注入；回滚=删这行并还原 .orig1100\n")
            s = "".join(lines)
        f.write_text(s, encoding="utf-8", errors="surrogateescape")
        print(f"[patch] ✅ {p['desc']}")
        changed += 1
    print(f"[patch] 共修改 {changed} 个文件（备份后缀 .orig1100）")
    return changed >= 0


def unpatch():
    n = 0
    for p in PATCHES:
        f = p["path"]
        bak = f.with_suffix(f.suffix + ".orig1100")
        if bak.is_file():
            shutil.copy2(bak, f)
            print(f"[patch] 已回滚：{f.name}")
            n += 1
    print(f"[patch] 回滚 {n} 个文件")
    return True


# ── 体检 ─────────────────────────────────────────────────────────────────
def check():
    rows = []
    rows.append(("训练代码", CODE.is_dir() and
                 (CODE / "infer/modules/train/train.py").is_file(), str(CODE)))
    rows.append(("CUDA torch", _cuda(), str(PY)))
    for rel, desc in NEEDED.items():
        f = ASSETS / rel
        ok = f.is_file() and f.stat().st_size > 1e6
        sz = f"{f.stat().st_size/1e6:.0f}MB" if f.is_file() else "-"
        rows.append((f"底模 {rel}", ok, sz))
    # 素材
    hz = Path(r"E:\AnimeWwiseData\Out\genshin")
    rows.append(("胡桃素材", hz.is_dir(), str(hz)))
    # f0_max 一致性
    tr = _f0max_of(CODE / "infer/modules/train/extract/extract_f0_rmvpe.py")
    inf = _f0max_of(ROOT / "diffsinger-env/Lib/site-packages/infer_rvc_python/root_pipe.py")
    rows.append(("f0_max 训练侧", tr is not None, str(tr)))
    rows.append(("f0_max 推理侧", inf is not None, str(inf)))
    rows.append(("f0_max 两侧一致", tr == inf and tr is not None, f"{tr} vs {inf}"))

    print(f"\n{'项目':<26}{'状态':<6}详情")
    print("-" * 76)
    for name, ok, detail in rows:
        print(f"{name:<26}{'✅' if ok else '❌':<6}{detail}")
    bad = [r[0] for r in rows if not r[1]]
    print("-" * 76)
    print(f"{'全部就绪' if not bad else '待补：' + '、'.join(bad)}")
    return 0 if not bad else 1


def _cuda():
    if not PY.is_file():
        return False
    r = sh([str(PY), "-c", "import torch;print(torch.cuda.is_available())"])
    return "True" in (r.stdout or "")


def _f0max_of(p):
    if not p.is_file():
        return None
    s = p.read_text(encoding="utf-8", errors="surrogateescape")
    if "F0_MAX_HZ" in s:
        import re
        m = re.search(r"F0_MAX_HZ\s*=\s*([\d.]+)", s)
        return float(m.group(1)) if m else "F0_MAX_HZ"
    if "1100" in s:
        return 1100.0
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--download-base", action="store_true")
    ap.add_argument("--patch", action="store_true")
    ap.add_argument("--unpatch", action="store_true")
    ap.add_argument("--f0-max", type=float, default=1600.0)
    a = ap.parse_args()

    if a.unpatch:
        return 0 if unpatch() else 1
    if a.check or not any([a.all, a.download_base, a.patch]):
        return check()
    if a.all or a.patch:
        fetch_code()
        patch(a.f0_max)
    if a.all or a.download_base:
        fetch_bases()
    print()
    return check()


if __name__ == "__main__":
    sys.exit(main())
