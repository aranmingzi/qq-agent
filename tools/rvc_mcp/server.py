# -*- coding: utf-8 -*-
"""rvc-mcp —— 把 QQagent 的换声（RVC）链路接成 MCP 服务器（stdio，newline-delimited JSON-RPC）。

为什么要它：调 RVC 的活（换模、试旋钮、量指标、跑回归）现在全散在 PowerShell 里，
每次都要手拼一长串 route_a.py 参数，Agent 和人都靠复制粘贴。接成 MCP 之后，
「换 48k 模型试一遍 / 同一个旋钮在三首歌上撞一遍 / 量一下跟 B站还差多少」都是一次调用。

设计约束（踩过的坑）：
  * route_a.py 必须用 diffsinger-env 的解释器跑（demucs 只装在那），不是本文件所在解释器；
  * --rvc-model 传**模型名**不传路径（传路径会得到 hutao_p2.pth.pth → RVC 静默跳过）；
  * 模型采样率从 .pth 的 config 里读，别信文件名（hutao.pth 名字叫 48k 其实是 32k 的教训）；
  * 指标一律 44.1k 全带宽 STFT，别在 22.05k 上算 16k+（会得到 −200dB 的假象）。

运行：由 DSH 的 MCP 客户端以 stdio 拉起（见同目录 cordis.patch.yml）。
单独调试：
    echo {"jsonrpc":"2.0","id":1,"method":"tools/list"} | rvc\\py310\\python.exe tools\\rvc_mcp\\server.py
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from pathlib import Path

SERVER_NAME = "rvc-mcp"
SERVER_VERSION = "1.0.0"
PROTOCOL_VERSION = "2024-11-05"

ROOT = Path(__file__).resolve().parents[2]
MODELS = ROOT / "rvc" / "models"
PY_ROUTE = ROOT / "diffsinger-env" / "Scripts" / "python.exe"
PY_AUDIT = sys.executable  # 本服务器就跑在带 torch/librosa 的解释器里
ROUTE_A = ROOT / "diffsinger-hutao" / "route_a.py"
WORK = ROOT / "_regress" / "mcp"
MAX_WAIT = 1800.0


def _err(msg, **extra):
    d = {"ok": False, "error": msg}
    d.update(extra)
    return d


def _run(cmd, cwd=None, timeout=MAX_WAIT):
    t0 = time.time()
    try:
        r = subprocess.run([str(c) for c in cmd], cwd=str(cwd or ROOT),
                           capture_output=True, text=True, encoding="utf-8",
                           errors="replace", timeout=timeout)
    except subprocess.TimeoutExpired:
        return None, None, timeout, f"超时 {timeout}s"
    return r.returncode, (r.stdout or "") + (r.stderr or ""), time.time() - t0, None


# ---------------------------------------------------------------- 模型
def model_info(path: Path) -> dict:
    """从 .pth 里读训练配置（采样率、f0、版本），读不到就退回文件信息。"""
    info = {"name": path.stem, "pth": str(path), "size_mb": round(path.stat().st_size / 1048576, 1),
            "mtime": time.strftime("%Y-%m-%d %H:%M", time.localtime(path.stat().st_mtime)),
            "index": (MODELS / f"{path.stem}.index").exists()}
    try:
        import torch
        ckpt = torch.load(str(path), map_location="cpu", weights_only=False)
        cfg = list(ckpt.get("config") or [])
        info["sr"] = cfg[-1] if cfg else None
        info["version"] = ckpt.get("version")
        info["f0"] = ckpt.get("f0")
        info["epochs"] = ckpt.get("epoch")
        extra = ckpt.get("info") or ""
        info["info"] = str(extra)[:120]
    except Exception as exc:  # noqa: BLE001
        info["error"] = f"{type(exc).__name__}: {exc}"
    return info


def tool_list_models():
    out = []
    for p in sorted(MODELS.glob("*.pth")):
        out.append(model_info(p))
    return {"ok": True, "count": len(out), "models": out,
            "hint": "route_a 的 --rvc-model 传 name（不带 .pth），不是路径"}


# ---------------------------------------------------------------- 渲染
def tool_render(src, start=0.0, dur=30.0, model="hutao_ai48zh", out=None,
                autotune=3, knobs=None, name=None):
    src_p = Path(src)
    if not src_p.is_absolute():
        src_p = ROOT / src_p
    if not src_p.exists():
        return _err(f"源文件不存在：{src_p}")
    WORK.mkdir(parents=True, exist_ok=True)
    tag = name or f"{src_p.stem[:12]}-{model}-{int(time.time()) % 100000}"
    out_p = Path(out) if out else (WORK / f"{tag}.wav")
    rep_p = WORK / f"{tag}.json"
    cmd = [PY_ROUTE, ROUTE_A, "--src", src_p, "--name", tag,
           "--start", str(start), "--dur", str(dur),
           "--rvc-mode", "rvc", "--rvc-model", model,
           "--index-rate", "0.65", "--protect", "0.33",
           "--separator", "htdemucs",
           "--autotune", str(autotune),
           "--out", out_p, "--report", rep_p]
    for k, v in (knobs or {}).items():
        flag = "--" + k.replace("_", "-")
        cmd += [flag, str(v)]
    rc, log, cost, terr = _run(cmd, cwd=ROUTE_A.parent)
    if terr or not rep_p.exists():
        return _err(f"渲染失败（rc={rc}）", log_tail=(log or "")[-800:])
    rep = json.loads(rep_p.read_text(encoding="utf-8"))
    qc = rep.get("qc") or {}
    q = {i["name"]: i["value"] for i in qc.get("items", [])}
    return {
        "ok": True, "wav": str(out_p), "report": str(rep_p), "seconds": round(cost, 1),
        "engine": (rep.get("rvc") or {}).get("engine"),
        "rvc_sr": (rep.get("rvc") or {}).get("sr"),
        "qc": {"passed": qc.get("passed"), "total": qc.get("total"),
               "failed": [i["name"] for i in qc.get("items", []) if not i["passed"]],
               "values": q},
        "autotune": rep.get("autotune"),
        "tuning": {k: q.get(k) for k in ("band_1_4k", "presence_2_6k", "mud_400_800",
                                          "band_40_80", "loudness", "peak_no_clip", "timbre_sane")},
        "log_tail": (log or "")[-400:],
    }


# ---------------------------------------------------------------- 指标
def _slice_loudest(path: str, seconds: float) -> str:
    """取最响的一段另存，便于跟人工试听的位置对齐。seconds<=0 原样返回。"""
    import numpy as np
    import soundfile as sf

    if not seconds or seconds <= 0:
        return path
    d, sr = sf.read(str(path), always_2d=True)
    if len(d) <= seconds * sr:
        return path
    win, hop = int(seconds * sr), int(0.5 * sr)
    best, bi = -1e9, 0
    for i in range(0, len(d) - win + 1, hop):
        e = float(np.mean(d[i:i + win] ** 2))
        if e > best:
            best, bi = e, i
    WORK.mkdir(parents=True, exist_ok=True)
    out = WORK / f"slice-{Path(path).stem[:16]}-{int(seconds)}s.wav"
    sf.write(str(out), d[bi:bi + win], sr)
    return str(out)


def tool_measure(path, seconds=30.0):
    """用历史沿用的同一把尺（_audio_analysis/bright.py + legato.py）量一段音频。

    为什么直接调那两个脚本而不是在这里重写：2026-11 以来所有「B站 vs 我方」的数字
    都是它们算出来的（22.05k STFT、n_fft 2048、hop 256、谐波谷只数 300–4000Hz）。
    自己重写一份就会出现「同一首歌量出两套数」，对比就废了。
    """
    p = Path(path)
    if not p.is_absolute():
        p = ROOT / p
    if not p.exists():
        return _err(f"文件不存在：{p}")
    sys.path.insert(0, str(ROOT / "_audio_analysis"))
    try:
        import bright
        import legato
    except Exception as exc:  # noqa: BLE001
        return _err(f"指标脚本不可用：{type(exc).__name__}: {exc}")
    target = _slice_loudest(str(p), float(seconds))
    out = {"ok": True, "file": str(p), "measured_on": target}
    try:
        out["bright"] = bright.analyze(target)
    except Exception as exc:  # noqa: BLE001
        out["bright_error"] = f"{type(exc).__name__}: {exc}"
    try:
        out["legato"] = legato.analyze(target)
    except Exception as exc:  # noqa: BLE001
        out["legato_error"] = f"{type(exc).__name__}: {exc}"
    out["baseline_bili"] = {"presence_2_6k": -4.9, "air_8_16k": -10.6, "sib_5_9k": -15.4,
                            "centroid": 1959, "roll95": 8215, "flat_1_8k": 0.0046,
                            "harm_valley_db": 5.5, "attack_p99": 4.9, "flips_per_s": 4.03}
    return out


# ---------------------------------------------------------------- 语料审计 / 训练
def tool_audit_voiceset(path, max_files=200, probe_sec=20.0):
    p = Path(path)
    if not p.is_absolute():
        p = ROOT / p
    script = ROOT / "tools" / "voice-set-audit.py"
    if not script.exists():
        return _err("缺 tools/voice-set-audit.py")
    rc, log, cost, terr = _run([PY_AUDIT, script, str(p), "--max-files", str(int(max_files)),
                                "--probe-sec", str(probe_sec)], timeout=1800)
    if terr:
        return _err("审计超时", log_tail=log[-800:] if log else "")
    return {"ok": rc == 0, "rc": rc, "seconds": round(cost, 1), "tail": (log or "")[-1500:]}


def tool_train(name, voice_set, sr="32k", epochs=20, stages="prepare,preprocess",
               device="cpu", extra=None):
    """只做短阶段（prepare/preprocess）；train 阶段很慢，建议在壳里自己跑并盯日志。"""
    script = ROOT / "tools" / "rvc-train-local.py"
    cmd = [PY_AUDIT, script, "--name", name, "--voice-set", voice_set,
           "--sr", sr, "--epochs", str(int(epochs)), "--device", device,
           "--stages", stages, "--skip-pretrain-download"]
    for k, v in (extra or {}).items():
        cmd += ["--" + k.replace("_", "-"), str(v)]
    rc, log, cost, terr = _run(cmd, timeout=3600)
    if terr:
        return _err("训练超时", log_tail=log[-800:] if log else "")
    return {"ok": rc == 0, "rc": rc, "seconds": round(cost, 1), "tail": (log or "")[-2000:]}


TOOLS = [
    {"name": "list_models",
     "description": "列出 rvc/models 下的换声模型，并从 .pth 里读出真实采样率/epoch/f0（别看文件名）。",
     "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False}},
    {"name": "render",
     "description": "用路线 A 渲染一段翻唱（分离→F0→RVC→母带→质检→自动配平）。knobs 里的键会变成 --kebab-case 参数，如 {\"h_arm_smooth\":60} 不合规，请写 {\"harm-smooth\":60} 之外的键名（下划线自动转连字符，如 de_scoop→--de-scoop）。",
     "inputSchema": {
         "type": "object",
         "properties": {
             "src": {"type": "string", "description": "源曲路径（相对 QQagent 根或绝对）"},
             "start": {"type": "number", "default": 0},
             "dur": {"type": "number", "default": 30},
             "model": {"type": "string", "default": "hutao_ai48zh", "description": "模型名，不带 .pth"},
             "out": {"type": "string", "description": "输出 wav 路径（默认 _regress/mcp/*.wav）"},
             "autotune": {"type": "integer", "default": 3, "description": "质检不过时自动改旋钮最多重跑几轮"},
             "knobs": {"type": "object", "additionalProperties": True,
                        "description": "额外旋钮，键名用下划线（presence/mud/de_scoop/air_max_db/loudness_i…）"},
             "name": {"type": "string"},
         },
         "required": ["src"], "additionalProperties": False}},
    {"name": "measure",
     "description": "跟 B站成品同一把尺量一段音频：presence/air/齿音/质心/平坦度/谐波谷/字头陡度/帧间翻面，并给出 B站基线。",
     "inputSchema": {
         "type": "object",
         "properties": {"path": {"type": "string"}, "seconds": {"type": "number", "default": 30}},
         "required": ["path"], "additionalProperties": False}},
    {"name": "audit_voiceset",
     "description": "审计一份语料：采样率分布、真实带宽天花板、SNR、pitch 覆盖、变调副本、重复率，按训练可用性给 PASS/FAIL。",
     "inputSchema": {
         "type": "object",
         "properties": {"path": {"type": "string"}, "max_files": {"type": "integer", "default": 200},
                         "probe_sec": {"type": "number", "default": 20}},
         "required": ["path"], "additionalProperties": False}},
    {"name": "train",
     "description": "跑训练前几段（prepare/preprocess 默认；train 很慢自己盯日志）。4GB 卡只能用 device=cpu。",
     "inputSchema": {
         "type": "object",
         "properties": {
             "name": {"type": "string"}, "voice_set": {"type": "string"},
             "sr": {"type": "string", "enum": ["32k", "40k", "48k"], "default": "32k"},
             "epochs": {"type": "integer", "default": 20},
             "stages": {"type": "string", "default": "prepare,preprocess"},
             "device": {"type": "string", "default": "cpu"},
             "extra": {"type": "object", "additionalProperties": True},
         },
         "required": ["name", "voice_set"], "additionalProperties": False}},
]

DISPATCH = {
    "list_models": lambda a: tool_list_models(),
    "render": lambda a: tool_render(**a),
    "measure": lambda a: tool_measure(**a),
    "audit_voiceset": lambda a: tool_audit_voiceset(**a),
    "train": lambda a: tool_train(**a),
}


def handle(req):
    method = req.get("method")
    msg_id = req.get("id")
    params = req.get("params") or {}
    if method == "initialize":
        return {"jsonrpc": "2.0", "id": msg_id, "result": {
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": {"tools": {"listChanged": False}},
            "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION}}}
    if method in ("notifications/initialized", "initialized"):
        return None
    if method == "ping":
        return {"jsonrpc": "2.0", "id": msg_id, "result": {}}
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": msg_id, "result": {"tools": TOOLS}}
    if method == "tools/call":
        name = params.get("name")
        args = params.get("arguments") or {}
        fn = DISPATCH.get(name)
        if fn is None:
            return {"jsonrpc": "2.0", "id": msg_id,
                    "error": {"code": -32602, "message": f"unknown tool: {name}"}}
        try:
            payload = fn(args)
        except TypeError as exc:
            payload = _err(f"参数错误：{exc}")
        except Exception as exc:  # noqa: BLE001
            payload = _err(f"工具执行异常：{type(exc).__name__}: {exc}")
        return {"jsonrpc": "2.0", "id": msg_id, "result": {
            "content": [{"type": "text", "text": json.dumps(payload, ensure_ascii=False, indent=2)}],
            "isError": not payload.get("ok", False)}}
    if msg_id is None:
        return None
    return {"jsonrpc": "2.0", "id": msg_id,
            "error": {"code": -32601, "message": f"method not found: {method}"}}


def main():
    out = sys.stdout
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            continue
        resp = handle(req)
        if resp is None:
            continue
        out.write(json.dumps(resp, ensure_ascii=False) + "\n")
        out.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())