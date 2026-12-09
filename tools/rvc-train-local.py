
#!/usr/bin/env python
r"""Headless RVC 训练入口（不依赖 SVC Fusion 的 Qt/Gradio 界面）。

用途：把一套 voice-set 训练集（flac/wav + 同名 .lab）切成片段 → 生成 SVCFusion
形状的 resolved config.yaml → 依次跑 rvc.preprocess / rvc.train / rvc.index，
最终在 exp/workdir 下产出 model_<step>.pth 与 added.index。

必须用 SVC Fusion 的 conda 解释器运行，并且 cwd 必须是 project 根：

  "E:\SVC Fusion\project\.conda\python.exe" C:\QQAgent\tools\rvc-train-local.py ^
      --voice-set C:\QQAgent\voice-sets\sparkle --name sparkle --epochs 1 --batch 2 --limit 40

产物默认落 --out-root（默认 C:\QQAgent\rvc-train\runs\<name>）。
"""
from __future__ import annotations

import argparse
import json
import math
import os
import random
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

AUDIO_EXTS = (".wav", ".flac", ".mp3", ".m4a", ".ogg")

# ── RVC 底模（不加载底模 = 从零训，8 epoch 也出不来音质） ────────────────────────
# 来源 lj1995/VoiceConversionWebUI 的 pretrained_v2；huggingface.co 直连超时，
# 走 hf-mirror 镜像（2026-11-17 实测六个文件全部 HTTP 200）。
PRETRAIN_MIRROR = "https://hf-mirror.com/lj1995/VoiceConversionWebUI/resolve/main/pretrained_v2"
PRETRAIN_SIZES = {
    "32k": {"G": 73950049, "D": 142875703},
    "40k": {"G": 73106273, "D": 142875703},
    "48k": {"G": 75465569, "D": 142875703},
}

FP32_SLICE = {"x_pad": 1, "x_query": 6, "x_center": 38, "x_max": 41}
HALF_SLICE = {"x_pad": 3, "x_query": 10, "x_center": 60, "x_max": 65}
LOW_VRAM_SLICE = {"x_pad": 1, "x_query": 5, "x_center": 30, "x_max": 32}


def log(msg: str) -> None:
    print(msg, flush=True)


def parse_args(argv=None):
    ap = argparse.ArgumentParser(description="Headless RVC training (SVCFusion code, no GUI)")
    ap.add_argument("--voice-set", default="", help="训练集目录（递归找 flac/wav）")
    ap.add_argument("--audio-dir", default="", help="同 --voice-set，取先给的那个")
    ap.add_argument("--name", default="", help="实验名，默认取训练集目录名")
    ap.add_argument("--out-root", default=r"C:\QQAgent\rvc-train\runs")
    ap.add_argument("--project", default=r"E:\SVC Fusion\project", help="SVCFusion project 根")
    ap.add_argument("--version", default="v2", choices=["v1", "v2", "v3"])
    ap.add_argument("--sr", default="32k", choices=["32k", "40k", "48k"])
    ap.add_argument("--if-f0", type=int, default=1)
    ap.add_argument("--f0method", default="rmvpe", choices=["rmvpe", "fcpe", "pm", "harvest", "dio", "crepe"])
    ap.add_argument("--device", default="cpu", help="cpu 或 cuda:0（4GB 卡训练必 OOM，默认 cpu）")
    ap.add_argument("--is-half", action="store_true")
    ap.add_argument("--epochs", type=int, default=1)
    ap.add_argument("--batch", type=int, default=2)
    ap.add_argument("--save-every", type=int, default=1)
    ap.add_argument("--seg", type=float, default=4.0, help="切片长度（秒）")
    ap.add_argument("--min-seg", type=float, default=1.0)
    ap.add_argument("--limit", type=int, default=0, help="最多用多少个切片（0=全部）")
    ap.add_argument("--val-split", type=float, default=0.1)
    # ★ 默认 4：实测 16 个并行 worker 会让子进程在 llvmlite 加载时炸
    #   （OSError: Could not find/load shared object file -> audio worker exit 1）
    ap.add_argument("--workers", type=int, default=4, help="并行 worker 数（默认 4，>8 易撞 llvmlite 加载失败）")
    ap.add_argument("--stages", default="prepare,preprocess,train,index,finalize")
    ap.add_argument("--reset", action="store_true", help="清空已有的 run 目录")
    ap.add_argument("--timeout", type=int, default=0, help="单阶段超时秒（0=不限）")
    ap.add_argument("--export-dir", default=r"C:\QQAgent\rvc-train\exports",
                    help="finalize 阶段把成品 pth/index 复制到这里")
    ap.add_argument("--f0-max", type=float, default=1100.0,
                    help="写入成品 pth 的 f0_max_override（训练刻度是干净的 1100）")
    ap.add_argument("--skip-pretrain-download", action="store_true",
                    help="底模缺失时直接报错，不联网下载")
    return ap.parse_args(argv)


def ensure_pretrained(pretrain_root: Path, sr: str, *, allow_download: bool = True) -> tuple[Path, Path]:
    """保证 <pretrain_root>/pretrained_v2/f0{G,D}<sr>.pth 存在，返回两个路径。

    训练器（rvc/rvc/train/runner.py:840-863）只在没有 G/D checkpoint 可恢复时
    才 load 底模，所以这两个文件是「有底模」与「从零训」的唯一开关。
    """
    sizes = PRETRAIN_SIZES[sr]
    out_dir = pretrain_root / "pretrained_v2"
    out_dir.mkdir(parents=True, exist_ok=True)
    paths: dict[str, Path] = {}
    for kind in ("G", "D"):
        name = f"f0{kind}{sr}.pth"
        dst = out_dir / name
        want = sizes[kind]
        if dst.is_file() and dst.stat().st_size == want:
            paths[kind] = dst
            log(f"[pretrain] {name} 已就绪 {want/1e6:.1f}MB")
            continue
        if not allow_download:
            raise SystemExit(f"底模缺失：{dst}（{want} 字节）；去掉 --skip-pretrain-download 以便下载")
        url = f"{PRETRAIN_MIRROR}/{name}"
        part = dst.with_suffix(dst.suffix + ".part")
        log(f"[pretrain] 下载 {url} → {dst}（{want/1e6:.1f}MB）")
        t0 = time.time()
        with urllib.request.urlopen(url, timeout=120) as resp, open(part, "wb") as fh:
            shutil.copyfileobj(resp, fh, length=1024 * 1024)
        got = part.stat().st_size
        if got != want:
            part.unlink(missing_ok=True)
            raise SystemExit(f"底模字节数不符：{name} 期望 {want} 实际 {got}")
        os.replace(part, dst)
        log(f"[pretrain] {name} 完成 {got/1e6:.1f}MB {time.time()-t0:.1f}s")
        paths[kind] = dst
    return paths["G"], paths["D"]


def collect_audio(root: Path) -> list[Path]:
    files = [p for p in root.rglob("*") if p.is_file() and p.suffix.lower() in AUDIO_EXTS]
    return sorted(files)


def slice_dataset(files, out_train: Path, out_val: Path, sr: int, seg: float, min_seg: float,
                  limit: int, val_split: float, seed: int):
    """把音频切成定长片段写入 out_train/out_val，返回 (train, val, seconds)。"""
    from rvc.utils.audio import load_audio
    import numpy as np
    from scipy.io import wavfile

    out_train.mkdir(parents=True, exist_ok=True)
    out_val.mkdir(parents=True, exist_ok=True)

    rng = random.Random(seed)
    seg_len = max(int(sr * seg), 2048)
    min_len = max(int(sr * min_seg), 1024)
    written = 0
    seconds = 0.0
    skipped = 0
    for src in files:
        try:
            audio = load_audio(str(src), sr)
        except Exception as exc:  # noqa: BLE001
            log(f"  ! 读不了 {src.name}: {type(exc).__name__}: {exc}")
            skipped += 1
            continue
        if audio is None or len(audio) < min_len:
            skipped += 1
            continue
        for start in range(0, len(audio), seg_len):
            chunk = audio[start:start + seg_len]
            if len(chunk) < min_len:
                continue
            peak = float(np.abs(chunk).max())
            if not math.isfinite(peak) or peak <= 1e-6:
                continue
            # 与 SVCFusion 一致的简单峰值归一，避免后续 norm 阶段吃掉动态
            chunk = (chunk / peak * 0.85).astype(np.float32)
            is_val = val_split > 0 and rng.random() < val_split
            target = (out_val if is_val else out_train) / f"slice_{written:06d}.wav"
            wavfile.write(target, sr, chunk)
            written += 1
            seconds += len(chunk) / sr
            if limit and written >= limit:
                return written, sum(1 for _ in out_val.glob("*.wav")), seconds
    return written, sum(1 for _ in out_val.glob("*.wav")), seconds


def pretrain_spk_dim(g_path: Path) -> int:
    """从底模的 emb_g.weight 读出说话人维度。

    ★ 官方 pretrained_v2 是按 109 个说话人训的，训练时必须沿用同一维度，
      否则 runner.py:846 的 load_state_dict 会因 emb_g (109,256) vs (1,256) 直接崩。
      单说话人训练时 sid 恒为 0，其余行梯度为零、保持底模原值，无副作用。
    """
    import torch

    ck = torch.load(str(g_path), map_location="cpu", weights_only=False)
    sd = ck.get("model", ck)
    w = sd.get("emb_g.weight")
    return int(w.shape[0]) if w is not None else 109


def build_config(args, run_dir: Path, project: Path) -> dict:
    import yaml

    base = yaml.safe_load((project / "configs" / "rvc.yaml").read_text(encoding="utf-8"))
    version, sample_rate = args.version, args.sr
    variants = (base.get("variants") or {}).get(version) or {}
    if sample_rate not in variants:
        raise SystemExit(f"variant {version}/{sample_rate} 不在 configs/rvc.yaml 里")
    variant = variants[sample_rate]

    train = {k: v for k, v in (base.get("train") or {}).items()}
    data = {k: v for k, v in (base.get("data") or {}).items()}
    model = {k: v for k, v in (base.get("model") or {}).items()}
    train.update(variant.get("train") or {})
    data.update(variant.get("data") or {})
    model.update(variant.get("model") or {})

    is_half = bool(args.is_half and args.device.startswith("cuda"))
    train["fp16_run"] = is_half
    train["epochs"] = args.epochs
    train["batch_size"] = args.batch
    train["save_every_epoch"] = max(1, min(args.save_every, args.epochs))
    train["max_keep_weights"] = 5

    root = run_dir.as_posix()
    workdir = f"{root}/exp/workdir"
    data_root = f"{root}/data"
    preprocess_train_dir = f"{data_root}/train/rvc"
    preprocess_val_dir = f"{data_root}/val/rvc"
    pretrain_root = (project / "pretrain").as_posix()

    # ★ 底模：以前写死空串 → runner 走「从零训」，这是音质塌的直接原因之一。
    g_path, d_path = ensure_pretrained(Path(pretrain_root), sample_rate,
                                      allow_download=not getattr(args, "skip_pretrain_download", False))
    train["pretrainG"] = g_path.as_posix()
    train["pretrainD"] = d_path.as_posix()

    # ★ 官方 pretrained_v2 是按 109 个说话人预训练的，spk_embed_dim 必须跟底模对齐；
    #   配置里默认是 1，会导致 runner.py:846 load_state_dict 因 emb_g (109,256) vs (1,256) 崩掉。
    model["spk_embed_dim"] = pretrain_spk_dim(g_path)

    hubert = Path(pretrain_root) / "hubert" / "hubert_base.pt"
    if not hubert.exists():
        hubert = Path(pretrain_root) / "contentvec" / "checkpoint_best_legacy_500.pt"

    paths = {
        "work_dir": workdir,
        "ckpt_dir": workdir,
        "train_dir": workdir,
        "export_dir": workdir,
        "index_dir": workdir,
        "data_root": data_root,
        "ckpt_root": f"{root}/exp",
        "pretrain_root": pretrain_root,
        "dataset_dir": f"{data_root}/train/audio",
        "validation_dataset_dir": f"{data_root}/val/audio",
        "preprocess_train_dir": preprocess_train_dir,
        "preprocess_val_dir": preprocess_val_dir,
        "preprocess_dir": preprocess_train_dir,
        "hubert_path": hubert.as_posix(),
        "rmvpe_path": f"{pretrain_root}/rmvpe/model.pt",
        "training_files": f"{preprocess_train_dir}/filelist.txt",
        "validation_files": f"{preprocess_val_dir}/filelist.txt",
        "preprocess_log_path": f"{preprocess_train_dir}/preprocess.log",
        "feature_log_path": f"{preprocess_train_dir}/extract_f0_feature.log",
        "final_model_name": "model.pth",
        "final_index_name": "added.index",
        "final_index_path": f"{workdir}/added.index",
    }
    data["training_files"] = paths["training_files"]
    data["validation_files"] = paths["validation_files"]

    slice_tier = LOW_VRAM_SLICE if (args.device.startswith("cuda")) else FP32_SLICE
    if is_half:
        slice_tier = HALF_SLICE

    runtime = {
        "device": args.device,
        "disable_tf32": False,
        "is_half": is_half,
        "n_cpu": args.workers or (os.cpu_count() or 4),
        "slice": dict(slice_tier),
    }

    preprocess = {
        "f0method": args.f0method,
        "noparallel": False,
        "validation_seed": 1234,
        "validation_split": args.val_split,
    }

    resolved = {
        "model_type_index": base.get("model_type_index", 5),
        "spks": [args.name or "speaker0"],
        "name": "model",
        "selectors": {"version": version, "sample_rate": sample_rate, "if_f0": int(args.if_f0)},
        "paths": paths,
        "runtime": runtime,
        "preprocess": preprocess,
        "data": data,
        "model": model,
        "train": train,
    }
    return resolved


def run_stage(label: str, cmd: list[str], cwd: Path, timeout: int, env: dict):
    log(f"\n=== {label} ===\n$ {' '.join(cmd)}")
    t0 = time.time()
    proc = subprocess.run(cmd, cwd=str(cwd), env=env, timeout=timeout or None,
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                          encoding="utf-8", errors="replace")
    tail = "\n".join([ln for ln in (proc.stdout or "").splitlines() if ln.strip()][-25:])
    log(tail)
    log(f"--- {label} exit={proc.returncode} {time.time() - t0:.1f}s")
    return proc.returncode, tail


def _step_of(p: Path) -> int:
    """model_<step>.pth → step；解析不出给 -1。"""
    parts = p.stem.split("_")
    for tok in reversed(parts):
        if tok.isdigit():
            return int(tok)
    return -1


def finalize(args, run_dir: Path, cfg: dict) -> dict:
    """把训练产物收成可直接给推理用的 pth + index。

    两件事在这里补，缺一件线上就重演旧模型的问题：
      1. `rvc/rvc/train/checkpoint_export.py` 的导出 payload 只有
         weight/config/info/sr/f0/version，**不带 f0_max_override**。
         推理侧 `infer_rvc_python/root_pipe.py:10` 默认 F0_MAX_HZ=1600，
         与训练的 1100 刻度错配 → 高音 token 全部算错。这里把刻度写进 pth，
         自描述、不动全局常量、不影响旧模型和语音链路。
      2. 成品改名成 <name>.pth / <name>.index 并复制到 --export-dir，
         顺手保证翻唱侧能找到索引（rvc_inference.py 只查模型同级 .index）。
    """
    import torch

    workdir = run_dir / "exp" / "workdir"
    export_dir = Path(args.export_dir)
    export_dir.mkdir(parents=True, exist_ok=True)

    cands = [p for p in workdir.glob("model_*.pth") if _step_of(p) >= 0]
    if not cands:
        log("[finalize] 没有 model_*.pth，跳过")
        return {"ok": False, "reason": "no model_*.pth"}
    latest = max(cands, key=_step_of)
    log(f"[finalize] 选中最新的 {latest.name}（step={_step_of(latest)}）")

    ck = torch.load(str(latest), map_location="cpu", weights_only=False)
    if not isinstance(ck, dict) or "weight" not in ck:
        return {"ok": False, "reason": f"unexpected checkpoint layout: {type(ck)}"}

    prev_override = ck.get("f0_max_override")
    ck["f0_max_override"] = float(args.f0_max)
    ck["f0_sync"] = "none"
    ck.setdefault("info", f"{cfg['train']['epochs']}epoch")

    name = args.name or run_dir.name
    out_pth = export_dir / f"{name}.pth"
    tmp = out_pth.with_suffix(".pth.tmp")
    torch.save(ck, str(tmp))
    os.replace(tmp, out_pth)
    log(f"[finalize] {out_pth}  {out_pth.stat().st_size/1e6:.1f}MB  "
        f"f0_max={ck['f0_max_override']}（原 {prev_override}）  "
        f"sr={ck.get('sr')} version={ck.get('version')} info={ck.get('info')}")

    out_idx = None
    src_idx = workdir / "added.index"
    if src_idx.is_file():
        out_idx = export_dir / f"{name}.index"
        shutil.copy2(src_idx, out_idx)
        log(f"[finalize] {out_idx}  {out_idx.stat().st_size/1e6:.1f}MB")
    else:
        log(f"[finalize] 没有 added.index（index 阶段没跑？）")

    return {
        "ok": True,
        "finalModel": str(out_pth),
        "finalIndex": str(out_idx) if out_idx else "",
        "step": _step_of(latest),
        "f0MaxOverride": ck["f0_max_override"],
        "pretrainG": cfg["train"].get("pretrainG", ""),
        "pretrainD": cfg["train"].get("pretrainD", ""),
    }


def main(argv=None) -> int:
    args = parse_args(argv)
    src = args.voice_set or args.audio_dir
    if not src:
        log("缺少 --voice-set")
        return 2
    src_dir = Path(src)
    if not src_dir.is_dir():
        log(f"训练集目录不存在: {src_dir}")
        return 2

    project = Path(args.project)
    if not (project / "rvc").is_dir():
        log(f"project 根不对（找不到 rvc/）: {project}")
        return 2
    os.chdir(project)
    sys.path.insert(0, str(project))

    name = args.name or src_dir.name
    run_dir = Path(args.out_root) / name
    stages = [s.strip() for s in args.stages.split(",") if s.strip()]

    if "prepare" in stages:
        if args.reset and run_dir.exists():
            shutil.rmtree(run_dir)
        for sub in ("data/train/audio", "data/val/audio", "exp/workdir"):
            (run_dir / sub).mkdir(parents=True, exist_ok=True)
        files = collect_audio(src_dir)
        if not files:
            log(f"{src_dir} 下没有音频")
            return 2
        log(f"[prepare] {len(files)} 个源文件 → 切片中（seg={args.seg}s, limit={args.limit or '∞'}）")
        train_n, val_n, seconds = slice_dataset(
            files,
            run_dir / "data/train/audio",
            run_dir / "data/val/audio",
            int(args.sr.rstrip("k")) * 1000,
            args.seg, args.min_seg, args.limit, args.val_split, 1234,
        )
        log(f"[prepare] 切片 {train_n + val_n} 个（train {train_n - val_n} / val {val_n}）≈ {seconds / 60:.1f} 分钟")
        if train_n < 4:
            log("[prepare] 片段太少（<4），训练会失败")
            return 2

    cfg = build_config(args, run_dir, project)
    cfg_path = run_dir / "exp" / "workdir" / "config.yaml"
    cfg_path.parent.mkdir(parents=True, exist_ok=True)
    import yaml
    tmp = cfg_path.with_suffix(".yaml.tmp")
    tmp.write_text(yaml.safe_dump(cfg, allow_unicode=True, sort_keys=False), encoding="utf-8")
    os.replace(tmp, cfg_path)
    log(f"[config] {cfg_path}  version={cfg['selectors']['version']}/{cfg['selectors']['sample_rate']} "
        f"device={cfg['runtime']['device']} epochs={cfg['train']['epochs']} batch={cfg['train']['batch_size']}")

    py = sys.executable
    env = dict(os.environ)
    env["PYTHONPATH"] = str(project) + os.pathsep + env.get("PYTHONPATH", "")
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUNBUFFERED"] = "1"
    cfg_arg = str(cfg_path)
    report = {"ok": False, "name": name, "runDir": str(run_dir), "config": str(cfg_path),
              "version": cfg["selectors"]["version"], "sampleRate": cfg["selectors"]["sample_rate"],
              "device": cfg["runtime"]["device"], "epochs": cfg["train"]["epochs"], "stages": []}

    try:
        if "preprocess" in stages:
            stages_arg = "audio,f0,features,filelist"
            cmd = [py, "-X", "utf8", "-m", "rvc.preprocess", "--config", cfg_arg,
                   "--stages", stages_arg, "--f0method", args.f0method, "--device", args.device]
            if args.workers:
                cmd += ["--workers", str(args.workers)]
            code, tail = run_stage("preprocess", cmd, project, args.timeout, env)
            report["stages"].append({"stage": "preprocess", "code": code})
            if code != 0:
                report["error"] = f"preprocess failed ({code})"
                report["tail"] = tail
                print(json.dumps(report, ensure_ascii=False))
                return 1

        if "train" in stages:
            cmd = [py, "-X", "utf8", "-m", "rvc.train", "--config", cfg_arg,
                   "-te", str(args.epochs), "-bs", str(args.batch),
                   "-se", str(max(1, min(args.save_every, args.epochs)))]
            code, tail = run_stage("train", cmd, project, args.timeout, env)
            report["stages"].append({"stage": "train", "code": code})
            workdir = run_dir / "exp" / "workdir"
            report["checkpoints"] = sorted(p.name for p in workdir.glob("*.pth"))
            if code != 0:
                report["error"] = f"train failed ({code})"
                report["tail"] = tail
                print(json.dumps(report, ensure_ascii=False))
                return 1

        if "index" in stages:
            cmd = [py, "-X", "utf8", "-m", "rvc.index", "--config", cfg_arg]
            code, tail = run_stage("index", cmd, project, args.timeout, env)
            report["stages"].append({"stage": "index", "code": code})
            idx = run_dir / "exp" / "workdir" / "added.index"
            report["index"] = {"path": str(idx), "bytes": idx.stat().st_size if idx.exists() else 0}

        if "finalize" in stages:
            fin = finalize(args, run_dir, cfg)
            report["stages"].append({"stage": "finalize", "code": 0 if fin.get("ok") else 1})
            report.update(fin)

        workdir = run_dir / "exp" / "workdir"
        report["checkpoints"] = sorted(p.name for p in workdir.glob("*.pth"))
        report["ok"] = bool(report["checkpoints"]) if "train" in stages else True
    except subprocess.TimeoutExpired as exc:
        report["error"] = f"timeout: {exc}"
        print(json.dumps(report, ensure_ascii=False))
        return 1

    print(json.dumps(report, ensure_ascii=False))
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
