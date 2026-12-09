#!/usr/bin/env node
/**
 * GPT-SoVITS 4GB 显卡补丁（RTX 3050 4G 这类小显存必须打）
 *
 * 背景：本机 4GB 显存，GSV 主模型常驻就吃掉 ~2.7GB。原版引擎在三个地方会
 * 额外吃显存 / 不释放显存，表现为「换音色后没声」或「某些音色第一次合成必 400」：
 *
 *  1. TTS.py init_vits_weights / init_t2s_weights 是「先建新模型再赋值」，
 *     旧模型在被覆盖前一直占显存 → 同进程换音色必 OOM。
 *  2. 按版本切换时不释放用不上的模块：v4 留下的 self.vocoder(Generator)、
 *     v2ProPlus 留下的 self.sv_model(ERes2NetV2) 都不回收 →
 *     v2ProPlus → v4 换色只差 20MiB 就 OOM（反方向没事）。
 *  3. 多音字消歧的 g2pW ONNX 默认走 CUDA，会额外建一个 ~1.2GB 的 CUDA context →
 *     启动后只剩 7MiB 空闲，任何音色的首次合成都会 [ONNXRuntimeError] CUDA failure。
 *     g2pW 只处理几个汉字，CPU 推理毫秒级。
 *
 * 用法：node tools/dev/patch-gsv-4gb.mjs [--check]
 *   --check 只体检不写盘；退出码 0 = 四项全部就位，1 = 有缺失。
 *
 * 幂等：按「代码特征」判断是否已打补丁（不看注释文字），所以重复执行安全。
 * 重要：gpt-sovits-app 引擎目录是可再生的（不在 asset-vault 保护名单里），
 * 重新下载整合包后必须重跑本脚本，否则小显存机器会立刻复发第 3 条。
 */
import fs from 'node:fs';
import path from 'node:path';

const APP = path.join('gpt-sovits-app', 'GPT-SoVITS-v2pro-20250604');
const TTS = path.join(APP, 'GPT_SoVITS', 'TTS_infer_pack', 'TTS.py');
const G2PW = path.join(APP, 'GPT_SoVITS', 'text', 'g2pw', 'onnx_api.py');
const checkOnly = process.argv.includes('--check');

/** 每项：name / 已打补丁的特征 / 原文锚点 / 替换文本 */
const EDITS = {
  [TTS]: [
    {
      name: 'vits 释放旧权重',
      detect: 'old_vits = getattr(self, "vits_model", None)',
      from: `    def init_vits_weights(self, weights_path: str):\n        self.configs.vits_weights_path = weights_path`,
      to: `    def init_vits_weights(self, weights_path: str):
        # QQAgent 4GB patch 1 (2026-11-08): 原版「先建新模型再赋值」，旧模型在被覆盖前
        # 一直占显存，4GB 卡同进程换音色必 CUDA OOM。这里先挪 CPU + 释放 + 清缓存。
        old_vits = getattr(self, "vits_model", None)
        if old_vits is not None:
            try:
                old_vits.cpu()
            except Exception:
                pass
            self.vits_model = None
            del old_vits
            self.empty_cache()
        self.configs.vits_weights_path = weights_path`,
    },
    {
      name: 't2s 释放旧权重',
      detect: 'old_t2s = getattr(self, "t2s_model", None)',
      from: `    def init_t2s_weights(self, weights_path: str):\n        print(f"Loading Text2Semantic weights from {weights_path}")\n        self.configs.t2s_weights_path = weights_path`,
      to: `    def init_t2s_weights(self, weights_path: str):
        print(f"Loading Text2Semantic weights from {weights_path}")
        # QQAgent 4GB patch 1b (2026-11-08): 同 init_vits_weights，先释放旧 t2s 再建新的。
        old_t2s = getattr(self, "t2s_model", None)
        if old_t2s is not None:
            try:
                old_t2s.cpu()
            except Exception:
                pass
            self.t2s_model = None
            del old_t2s
            self.empty_cache()
        self.configs.t2s_weights_path = weights_path`,
    },
    {
      name: '切换版本释放 vocoder/sv_model',
      detect: 'old_voc = getattr(self, "vocoder", None)',
      from: `        version, model_version, if_lora_v3 = get_sovits_version_from_path_fast(weights_path)\n`,
      to: `        version, model_version, if_lora_v3 = get_sovits_version_from_path_fast(weights_path)

        # QQAgent 4GB patch 2 (2026-11-08): 只释放 vits 不够。v4 会在 GPU 上留
        # self.vocoder(Generator)，v2ProPlus 会留 self.sv_model(ERes2NetV2)；
        # 切到用不上它们的版本时原版从不释放，于是 v2ProPlus→v4 在 4GB 卡上必 OOM。
        if model_version not in {"v3", "v4"}:
            old_voc = getattr(self, "vocoder", None)
            if old_voc is not None:
                try:
                    old_voc.cpu()
                except Exception:
                    pass
                self.vocoder = None
                del old_voc
                self.empty_cache()
        if "Pro" not in model_version:
            old_sv = getattr(self, "sv_model", None)
            if old_sv is not None:
                try:
                    old_sv.cpu()
                except Exception:
                    pass
                self.sv_model = None
                del old_sv
                self.empty_cache()
`,
    },
  ],
  [G2PW]: [
    {
      name: 'g2pW 强制 CPU 推理',
      detect: 'g2pW 模型很小',
      from: `        if "CUDAExecutionProvider" in onnxruntime.get_available_providers():
            self.session_g2pw = onnxruntime.InferenceSession(
                onnx_path,
                sess_options=sess_options,
                providers=["CUDAExecutionProvider", "CPUExecutionProvider"],
            )
        else:
            self.session_g2pw = onnxruntime.InferenceSession(
                onnx_path,
                sess_options=sess_options,
                providers=["CPUExecutionProvider"],
            )`,
      to: `        # QQAgent 4GB patch 3 (2026-11-08): g2pW 模型很小，却在 CUDA 上额外建一个
        # ~1.2GB 的 context；4GB 卡上 GSV 主模型已占 2.7GB，这里一建就只剩几 MiB，
        # 任何音色的首次合成都 [ONNXRuntimeError] CUDA failure。g2pW 只处理几个汉字，
        # CPU 推理毫秒级，强制 CPU。
        self.session_g2pw = onnxruntime.InferenceSession(
            onnx_path,
            sess_options=sess_options,
            providers=["CPUExecutionProvider"],
        )`,
    },
  ],
};

const results = [];
for (const [file, edits] of Object.entries(EDITS)) {
  if (!fs.existsSync(file)) {
    results.push({ file, name: '(引擎缺失)', state: 'engine-missing' });
    continue;
  }
  let s = fs.readFileSync(file, 'utf8');
  let dirty = false;
  for (const e of edits) {
    if (s.includes(e.detect)) { results.push({ file, name: e.name, state: 'already' }); continue; }
    if (!s.includes(e.from)) { results.push({ file, name: e.name, state: 'anchor-missing' }); continue; }
    s = s.replace(e.from, e.to);
    dirty = true;
    results.push({ file, name: e.name, state: checkOnly ? 'would-patch' : 'patched' });
  }
  if (dirty && !checkOnly) fs.writeFileSync(file, s, 'utf8');
}

for (const r of results) console.log(`${r.state.padEnd(14)} ${r.name}`);
const bad = results.filter((r) => r.state === 'anchor-missing' || r.state === 'engine-missing');
const pending = results.filter((r) => r.state === 'would-patch');
if (bad.length) console.log(`\n${bad.length} 项无法应用（引擎版本不同或未安装）`);
else if (pending.length) console.log(`\n${pending.length} 项待打补丁（去掉 --check 即写入）`);
else console.log('\n4GB 补丁全部就位');
process.exit(bad.length || pending.length ? 1 : 0);
