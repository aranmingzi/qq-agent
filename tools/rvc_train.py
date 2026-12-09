#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""RVC 重训落地：阶段 2 —— 训练执行。

★ 硬件实测结论（2026-11-13，本机 RTX 3050 4GB + torch 2.0.0+cu118）：
  **4GB 显存跑不了 RVC 训练**。逐档试过全部 OOM：
     48k / batch 2 / fp16 / seg 17280  → OOM（3.27GiB 后无空闲）
     48k / batch 1 / seg 12800         → OOM（3.36GiB）
     48k / batch 1 / seg 11520         → OOM（3.31GiB）
     32k / batch 2 / seg 12800         → OOM（3.29GiB）
     32k / batch 1 / seg 6400          → OOM（3.26GiB）
  segment 从 17280 砍到 6400（减 63%）显存只降 0.1GiB —— 说明瓶颈是
  **模型+优化器固定开销**（G+D 约 50M 参数 × (fp16 权重 + fp32 AdamW 双态 + 梯度)
  ≈ 0.6GiB）加上 cuDNN workspace 与 DDP bucket，不是激活值。
  4GB 的物理上限就在这里，调参救不回来。

★ 所以实际走 **CPU 训练**（`RVC_FORCE_CPU=1`）：
  · 实测 32k / batch 1 / fp16 关 / seg 6400 → 33 条样本 1 epoch 用 2 分 31 秒
  · 全量按 506 条算，约 38 分钟/epoch
  · 30 epochs ≈ 19 小时；建议 20~30 epoch（RVC 官方：脏数据 20~30 够，
    高音质长数据 200）
  · 产物正常：`assets/weights/<exp>.pth` 56MB，能直接推理

阶段（全部可单独重跑；每步产物落盘，可断点续）：
  s1 预处理 → s2 提 f0 → s3 提特征 → s3b 生成 filelist
  → s4 训练 → s5 建索引 → s6 导出小模型

用法：
  python tools/rvc_train.py --plan              # 打印命令与耗时估算
  python tools/rvc_train.py --all               # 全流程（默认 CPU）
  python tools/rvc_train.py --all --gpu         # 用 GPU（本机必然 OOM，留作他机用）
  python tools/rvc_train.py --train --epochs 30 # 只训练
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(r"C:\QQAgent")
CODE = ROOT / "_rvc_train" / "Retrieval-based-Voice-Conversion-WebUI-20240604"
PY = ROOT / "gpt-sovits-app" / "GPT-SoVITS-v2pro-20250604" / "runtime" / "python.exe"
DATA = ROOT / "_rvc_train" / "dataset" / "hutao" / "all_picked"  # 按 18h 预算精选，含全部 +7 高音
DATA_ALL = ROOT / "_rvc_train" / "dataset" / "hutao" / "all"
EXP = "hutao_1600"
LOGS = CODE / "logs" / EXP
ASSETS = CODE / "assets"
WEIGHTS = CODE / "assets" / "weights"
# 32k（不是 48k）：4GB 上 48k 连 CPU 训练都慢一倍，且 32k 高频靠后处理补
# （见 docs/胡桃唱功修复-电音高音清亮度-2026-11-13.md 的 hf_splice）
SR = "32k"
VERSION = "v2"
F0 = 1
# 32k: hop=320，segment_size 必须能被 hop 整除
SEGMENT = 6400        # = 20 帧；4GB/CPU 都吃得住
BATCH = 1


def sh(cmd, cwd=None, env_extra=None, timeout=None):
    env = dict(os.environ)
    env.update({
        "PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8",
        # OpenBLAS 默认按核数开缓冲，16 核机器上能吃掉 GB 级内存
        "OPENBLAS_NUM_THREADS": "4", "OMP_NUM_THREADS": "4", "MKL_NUM_THREADS": "4",
    })
    if env_extra:
        env.update(env_extra)
    return subprocess.run(cmd, cwd=str(cwd or CODE), capture_output=True, text=True,
                          encoding="utf-8", errors="replace", env=env, timeout=timeout)


def show(tag, r, tail_n=12):
    out = ((r.stdout or "") + (r.stderr or "")).strip().splitlines()
    print(f"  [{tag}] exit={r.returncode}  {len(out)} 行输出")
    for ln in out[-tail_n:]:
        print(f"    {ln}")


# ── 步骤 ─────────────────────────────────────────────────────────────────
def step_pre():
    """s1 预处理：切片 + 归一化。

    ★ preprocess.py 需要 6 个位置参数（对着源码抄，少一个就 IndexError）：
        inp_root  sr  n_p  exp_dir  noparallel  per(静音切片阈值秒)
    ★ 第 2 个参数 sr 必须与训练的 -sr 一致（48k 模型就给 48000），
      否则训练时 get_audio() 直接 ValueError: 40000 SR doesn't match target 48000 SR。
    """
    print(f"\n[s1] 预处理 {DATA}（目标 {SR}）")
    sr_num = {"48k": "48000", "40k": "40000", "32k": "32000"}[SR]
    cmd = [str(PY), str(CODE / "infer/modules/train/preprocess.py"),
           str(DATA), sr_num, "4", str(LOGS), "False", "3.7"]
    r = sh(cmd, timeout=3600)
    show("pre", r)
    return r.returncode == 0


def step_f0():
    """s2 提音高。★ 这一步的 f0_max 已由 rvc_setup.py 改成 1600。

    extract_f0_rmvpe.py 位置参数：n_part i_part i_gpu exp_dir is_half
    """
    print(f"\n[s2] 提取音高（f0_max 应已是 1600）")
    ok = True
    for i in range(4):
        cmd = [str(PY), str(CODE / "infer/modules/train/extract/extract_f0_rmvpe.py"),
               "4", str(i), "0", str(LOGS), "True"]
        r = sh(cmd, timeout=3600, env_extra={"CUDA_VISIBLE_DEVICES": "0"})
        if r.returncode != 0:
            ok = False
            show(f"f0-{i}", r)
    print(f"  [f0] {'✅' if ok else '⚠ 有分片失败（可重跑）'}")
    return ok


def step_feat():
    """s3 提 HuBERT 内容特征。

    extract_feature_print.py 位置参数（7 个才走短分支）：
        device n_part i_part exp_dir version is_half
    """
    print(f"\n[s3] 提取特征")
    cmd = [str(PY), str(CODE / "infer/modules/train/extract_feature_print.py"),
           "cuda:0", "1", "0", "0", str(LOGS), VERSION, "True"]
    r = sh(cmd, timeout=5400)
    show("feat", r)
    return r.returncode == 0


def ensure_config(batch=BATCH):
    """生成 <exp>/config.json（train.py 必需，预处理步骤不会创建它）。

    ★ 踩过：只跑 --pre --f0 --feat 再单独启 train.py，会
      FileNotFoundError: './logs\<exp>\config.json'。
      因为 config 原本只在 step_train() 里写，跳过 train 就没有。
      现在前置到 filelist 阶段，任何路径都不会缺。
    """
    cfg = LOGS / "config.json"
    src = CODE / "configs" / VERSION / f"{SR}.json"
    if cfg.is_file():
        return True
    if not src.is_file():
        print(f"  ❌ 找不到模板 {src}")
        return False
    import json as _j
    c = _j.loads(src.read_text(encoding="utf-8"))
    c.setdefault("train", {})
    c["train"]["batch_size"] = batch
    c["train"]["segment_size"] = SEGMENT
    c["train"]["fp16_run"] = False      # CPU 必须关（见文件头）
    LOGS.mkdir(parents=True, exist_ok=True)
    cfg.write_text(_j.dumps(c, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"  ✅ {cfg.name}: sr={SR} batch={batch} seg={SEGMENT} fp16=False")
    return True


def step_filelist():
    """s3b 生成 filelist.txt。

    ★ 这一步必须单独做：`utils.get_hparams()` 把 training_files 写死成
      `<exp_dir>/filelist.txt`，但 20240604 分支里没有任何代码负责生成它
      （原版是 WebUI 点「一键训练」时顺手写的）。命令行直接调 train.py 会
      FileNotFoundError。格式与坑见 tools/rvc_filelist.py 的注释。
    """
    print("\n[s3b] 生成 filelist")
    r = sh([str(PY), str(ROOT / "tools" / "rvc_filelist.py"),
            "--root", str(CODE), "--exp", EXP], cwd=ROOT)
    show("filelist", r)
    return (LOGS / "filelist.txt").is_file()


def step_train(epochs=30, batch=BATCH, save_every=10, cache_gpu=0, force_cpu=True):
    """s4 训练。默认 CPU（4GB GPU 实测必 OOM，见文件头）。

    ★ 参数表必须对着 infer/lib/train/utils.py 的 get_hparams() 抄：
        -e 实验名  -sr 采样率  -f0 1  -bs batch  -g 0  -te 总epoch
        -se 存储间隔  -pg/-pd 底模  -l 1  -c 是否缓存到显存  -sw 1  -v v2
    """
    print(f"\n[s4] 训练 epochs={epochs} batch={batch} "
          f"{'CPU（RVC_FORCE_CPU=1）' if force_cpu else 'GPU'}")
    g = ASSETS / "pretrained_v2" / f"f0G{SR}.pth"
    d = ASSETS / "pretrained_v2" / f"f0D{SR}.pth"
    if not g.is_file() or not d.is_file():
        print(f"  ❌ 底模缺失：{g.name} / {d.name}（先跑 rvc_setup.py --download-base）")
        return False

    # 训练配置：从模板复制并按本机能力改写
    cfg = LOGS / "config.json"
    src = CODE / "configs" / VERSION / f"{SR}.json"
    if not src.is_file():
        print(f"  ❌ 找不到模板 {src}（v2 只有 32k/48k）")
        return False
    import json as _j
    c = _j.loads(src.read_text(encoding="utf-8"))
    c.setdefault("train", {})
    c["train"]["batch_size"] = batch
    c["train"]["segment_size"] = SEGMENT
    # ★ fp16 在 CPU 上会让 torch.cuda.amp.GradScaler 仍走 CUDA 路径 → 报 CUDA OOM
    #   （实测：RVC_FORCE_CPU=1 + fp16_run=True 依然 OOM，关掉才过）
    c["train"]["fp16_run"] = not force_cpu
    cfg.write_text(_j.dumps(c, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"  配置 {cfg.name}: sr={SR} batch={batch} segment={SEGMENT} "
          f"fp16={c['train']['fp16_run']}")

    cmd = [str(PY), str(CODE / "infer/modules/train/train.py"),
           "-e", EXP, "-sr", SR, "-f0", str(F0),
           "-bs", str(batch), "-g", "0", "-te", str(epochs),
           "-se", str(save_every), "-pg", str(g), "-pd", str(d),
           "-l", "1", "-c", str(cache_gpu), "-sw", "1", "-v", VERSION]
    print("  " + " ".join(cmd[1:]))
    env = {"RVC_FORCE_CPU": "1"} if force_cpu else None
    r = sh(cmd, timeout=None, env_extra=env)
    show("train", r, tail_n=20)
    # CPU 训练会在 stderr 里打 "NO GPU DETECTED"，那是正常提示不是错误
    ok = r.returncode == 0 and (WEIGHTS / f"{EXP}.pth").is_file()
    print(f"  [train] {'✅ 产出 ' + str(WEIGHTS / (EXP + '.pth')) if ok else '❌ 未产出模型'}")
    return ok


def step_index():
    """s5 建 FAISS 检索索引。"""
    print(f"\n[s5] 建索引")
    script = CODE / "infer/modules/train/train_index.py"
    if not script.is_file():
        # 20240604 分支把建索引合进 train.py 末尾；这里直接调工具
        print("  ⚠ 无独立 train_index.py，索引在训练末尾自动建（看训练日志里的 added_*）")
        return True
    r = sh([str(PY), str(script), EXP, VERSION, str(LOGS), "cuda:0"], timeout=1800)
    show("index", r)
    return r.returncode == 0


def step_export():
    """s6 导出推理用小模型（60MB 级 pth）+ 索引进 rvc/models。"""
    print(f"\n[s6] 导出小模型")
    src = WEIGHTS / f"{EXP}.pth"
    if not src.is_file():
        cands = sorted(WEIGHTS.glob("*.pth")) if WEIGHTS.is_dir() else []
        print(f"  ⚠ 找不到 {src.name}；weights 目录现有：{[c.name for c in cands][:6]}")
        return False
    dst_dir = ROOT / "rvc" / "models"
    dst_dir.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, dst_dir / f"{EXP}.pth")
    print(f"  ✅ 模型 → {dst_dir/(EXP+'.pth')}")
    idxs = sorted(LOGS.glob("added_*.index"))
    if idxs:
        shutil.copy2(idxs[-1], dst_dir / f"{EXP}.index")
        print(f"  ✅ 索引 → {dst_dir/(EXP+'.index')}（{idxs[-1].name}）")
    else:
        print("  ⚠ 没找到 added_*.index")
    return True


# ── 计划 ─────────────────────────────────────────────────────────────────
def estimate_minutes():
    import soundfile as sf
    n = t = 0
    # 优先用合并集 all/（clean+aug+aug7）；没有就分别统计三个子集
    dirs = [DATA] if (DATA / "clean").parent == DATA and any(DATA.glob("*.wav")) else [
        DATA.parent / "clean", DATA.parent / "aug", DATA.parent / "aug7"]
    for d in dirs:
        if not d.is_dir():
            continue
        for f in d.glob("*.wav"):
            try:
                i = sf.info(str(f)); n += 1; t += i.duration
            except Exception:
                pass
    return n, t / 60


def plan(epochs, batch, gpu=False):
    n, mins = estimate_minutes()
    bar = "=" * 66
    print("")
    print(bar)
    print("RVC 重训计划: %s  (%s / %s / f0=%d)" % (EXP, VERSION, SR, F0))
    print(bar)
    print("素材      %d 个  %.1f 分钟" % (n, mins))
    if mins < 10:
        print("          [!] 少于 RVC 推荐的 10 分钟，先跑 rvc_dataset.py --run")
    print("")
    print("硬件      RTX 3050 4GB . torch 2.0.0+cu118")
    print("          实测: 48k/32k x batch 1~2 x seg 6400~17280 全部 GPU OOM")
    mode = "GPU" if gpu else "CPU (RVC_FORCE_CPU=1)"
    print("训练模式  %s" % mode)
    print("参数      batch=%d  segment=%d  fp16=%s" % (batch, SEGMENT, "on" if gpu else "off"))
    if not gpu:
        # ★ 时间 ∝ 样本**条数**，不是素材总分钟数（实测 33 条 = 151 秒，
        #   与这 33 条各自多长无关 —— RVC 每个 epoch 过一遍全部片段）。
        per_epoch = n * (151.0 / 33.0) / 60.0
        total = per_epoch * epochs
        print("")
        print("耗时估    33 条实测 2m31s -> %d 条约 %.1f 分钟/epoch" % (n, per_epoch))
        # total 的单位是「分钟」（per_epoch 分钟 × epochs），转小时要 /60
        print("          %d epochs = %.1f 小时 (+预处理/提特征约 1 小时)"
              % (epochs, total / 60.0))
        if total / 60.0 > 12:
            print("          [!] 跨夜跑; 产在 assets/weights/%s.pth, 可断点续" % EXP)
    else:
        print("")
        print("耗时估    GPU 若显存够: 约 %.1f 分钟/epoch" % (mins * 0.05))
        print("          [!] 本机 4GB 必 OOM(已实测), 仅他机可用")
    print("")
    print("产物      %s" % (WEIGHTS / (EXP + ".pth")))
    print("          %s/added_*.index" % LOGS)
    print("")
    print("验收      python tools/rvc_train.py --verify")
    print(bar)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--plan", action="store_true")
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--pre", action="store_true")
    ap.add_argument("--f0", action="store_true")
    ap.add_argument("--feat", action="store_true")
    ap.add_argument("--filelist", action="store_true")
    ap.add_argument("--gpu", action="store_true",
                    help="用 GPU 训练（本机 4GB 必 OOM，留作他机用）")
    ap.add_argument("--data", default="",
                    help="覆盖素材目录（如 sing 用唱歌素材 / all_picked 用精选集）")
    ap.add_argument("--exp", default="",
                    help="覆盖实验名（默认 hutao_1600）")
    ap.add_argument("--train", action="store_true")
    ap.add_argument("--index", action="store_true")
    ap.add_argument("--export", action="store_true")
    ap.add_argument("--verify", action="store_true")
    ap.add_argument("--epochs", type=int, default=30)
    ap.add_argument("--batch", type=int, default=BATCH)
    ap.add_argument("--save-every", type=int, default=10)
    ap.add_argument("--cache-gpu", type=int, default=0)
    a = ap.parse_args()

    global DATA, EXP, LOGS
    if a.data:
        DATA = ROOT / "_rvc_train" / "dataset" / "hutao" / a.data
    if a.exp:
        EXP = a.exp
    LOGS = CODE / "logs" / EXP
    LOGS.mkdir(parents=True, exist_ok=True)

    if a.verify:
        return verify()
    if a.plan or not any([a.all, a.pre, a.f0, a.feat, a.filelist,
                          a.train, a.index, a.export]):
        plan(a.epochs, a.batch, a.gpu)
        return 0

    t0 = time.time()
    steps = []
    if a.all or a.pre:
        steps.append(("pre", step_pre))
    if a.all or a.f0:
        steps.append(("f0", step_f0))
    if a.all or a.feat:
        steps.append(("feat", step_feat))
    if a.all or a.feat or a.filelist:
        steps.append(("filelist", step_filelist))
    if a.all or a.train:
        steps.append(("train", lambda: step_train(a.epochs, a.batch,
                                                  a.save_every, a.cache_gpu,
                                                  force_cpu=not a.gpu)))
    if a.all or a.index:
        steps.append(("index", step_index))
    if a.all or a.export:
        steps.append(("export", step_export))

    ok = True
    for name, fn in steps:
        try:
            if not fn():
                ok = False
                print(f"\n⚠ 步骤 {name} 未成功，后续步骤继续（可单独重跑）")
        except Exception as e:
            ok = False
            print(f"\n❌ 步骤 {name} 异常：{type(e).__name__}: {e}")
    print(f"\n总耗时 {(time.time()-t0)/60:.1f} 分钟  "
          f"{'✅ 全流程完成' if ok else '⚠ 有步骤未完成'}")
    return 0 if ok else 1


def verify():
    """验收：新模型能不能唱到 466Hz 以上 + 正常音域有没有退化。"""
    print(f"\n{'='*64}\n验收 {EXP}\n{'='*64}")
    mdl = ROOT / "rvc" / "models" / f"{EXP}.pth"
    if not mdl.is_file():
        print(f"❌ 模型不存在：{mdl}\n   先跑 --train --export")
        return 1
    print(f"模型 {mdl.name}  {mdl.stat().st_size/1e6:.0f}MB")

    probe = ROOT / "_probe"
    cases = [
        ("音域内 20s", probe / "sweep" / "g3" / "h_base.wav"),
        ("高音 18s", probe / "highsong.wav"),
        ("超高音 8s", probe / "ultra_real.wav"),
    ]
    py = PY
    ok = True
    for tag, wav in cases:
        if not wav.is_file():
            print(f"  ⚠ 缺素材 {wav.name}")
            continue
        out = probe / "sweep" / f"verify_{EXP}_{tag.split()[0]}.wav"
        r = sh([str(py), str(ROOT / "diffsinger-hutao" / "rvc_inference.py"),
                "--input", str(wav), "--output", str(out),
                "--model", EXP, "--f0up", "0", "--device", "cuda"], timeout=1800)
        got = out.is_file()
        print(f"  {tag:<12} {'✅' if got else '❌'} {r.returncode}  {out.name}")
        if not got:
            ok = False
            show("infer", r, 6)
    print(f"\n下一步：用 _probe/sweep/f0_verify.py 和 shape_dist.py 量指标")
    print(f"  对照基线：466Hz 上限、谱形距离 3.76dB（见 docs/胡桃唱功修复-*.md）")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
