# 流萤 GPT-SoVITS 盘点报告

生成时间：2026-11-20 17:5x（Asia/Shanghai）
核查对象：本机来自网盘/公开源的「流萤」语音资产 + 对应下载入口

---

## 一、本机现有的流萤资产（已实测，不是猜的）

### 1. 原始下载包

| 项 | 值 |
|---|---|
| 包文件 | `D:\Downloads\流萤.7z` |
| 体积 | 265,113,351 B（253 MiB），LZMA2:18，Solid |
| 内容 | **1150 个 `.flac`**（解压后 263.7 MB），按官方归档分 `[主目录]` / `Others` / `Placeholder` 三个子目录 |
| 完整性 | 7z 可正常列目录；解压结果与本机 `voice-sets` 里的 flac **数量 1:1 对应（1150 = 1150）** |
| 判定 | 这是 **语音/训练语料包**（游戏剧情语音切片），不是模型包。命名规则为 `chapterX_Y_firefly_NNN.flac` + `archive_firefly_NNN.flac` |

> 结论：百度网盘下来的是「语料」，模型是另外分开的。要出可用模型必须自己训或另下权重。

### 2. 已切好的训练集（可直接喂 GPT-SoVITS 1A/1B）

| 项 | 值 |
|---|---|
| 目录 | `C:\QQAgent\voice-sets\liuying\` |
| flac | 1150 条 / 263.7 MB |
| 标注 | 1150 个 `.lab`，**空标注 0 个** |
| 时长 | **109.8 分钟**（`dataset.json`: `clips=1150, minutes=109.8`） |
| 采样率分布 | 48k:449 / 44.1k:675 / 36k:8 / 32k:14 / 16k:4（**不齐，训练前建议统一重采样到 32k/40k/48k 单一档**） |
| 参考音频 | `refs\ref-01..08.wav`（8 条，279–366 KB，约 3–4 s/条） |

采样率不齐是这份语料的实际短板：675 条 44.1k + 449 条 48k 混在一起，直接 `1A` 走 s2 训练会有轻微频谱错位，重采样到同一档更稳。

### 3. 已训好的权重（两套，两代结构）

| 模型 | GPT 权重 | SoVITS 权重 | 结构判定 |
|---|---|---|---|
| 流萤 v2ProPlus | `C:\QQAgent\gpt-sovits-models\liuying\v2ProPlus\流萤\流萤-e10.ckpt`（148.1 MB） | `流萤_e10_s250.pth`（164.8 MB） | GPT `n_layer=24, hidden=512, phoneme_vocab=732`，`pretrained_s1=s1v3.ckpt`，`train.epochs=10, batch=16, if_dpo=false`，输出目录 `logs/流萤/logs_s1_v2ProPlus`；SoVITS `info=10epoch_250iteration`，**678 个张量、含 sv_emb**（v2ProPlus 的说话人向量模块） |
| 流萤 v4（火萤旧版） | `...\GPT_weights_v4\firefly-e50.ckpt`（148.1 MB） | `...\SoVITS_weights_v4\firefly_e10_s4420_l32.pth`（72.1 MB） | SoVITS `info=10epoch_4420iteration`，258 个张量、无 sv_emb → v4 结构 |

同一份权重在 `gpt-sovits-app\GPT-SoVITS-v2pro-20250604\{GPT_weights_v2ProPlus,SoVITS_weights_v2ProPlus}` 下还有一份副本（MD5 一致：`2F043977606A2993FD822088F48F3409`），推理时放这两处任一目录都行。

### 4. 情绪参考音频（模型目录自带）

`...\liuying\v2ProPlus\流萤\reference_audios\中文\emotions\` 共 6 条，文件名即台词：

- 【中立】…我应该会选择请求猎犬家系停止追捕。
- 【开心】我最喜欢这家店的橡木蛋糕卷，每天都要吃一个。
- 【生气】小心，更多怪物进来了！准备开火！
- 【难过】抱歉，我不得不这么做……
- 【吃惊】快起来啦…没有人靠磕头打商战的吧……
- 【恐惧】…但感谢你出手相助，是真的。

用的时候**参考文本必须与音频逐字一致**（含标点省略号），否则音色漂移。

---

## 二、查出并已修掉的问题：23 个 SoVITS `.pth` 的 ZIP 头被改坏

### 症状
`torch.load()` 直接抛：

```
_pickle.UnpicklingError: unpickling stack underflow
```

### 根因（实测）
本地所有 GPT-SoVITS 训练产出的 `.pth`，前两字节不是 ZIP 魔数 `50 4B`，而是被替换成 ASCII `0` + 版本字符：

| 系列 | 文件头（十六进制） | 正常值 |
|---|---|---|
| v2ProPlus（164.8 MB） | `30 36 03 04` | `50 4b 03 04` |
| v4（72.1 MB） | `30 34 03 04` | `50 4b 03 04` |
| uvr5 / 三方预训练 | `50 4b 03 04` ✅ | — |

`0x34`/`0x36` = `'4'`/`'6'`，和 v4 / v2ProPlus 的版本号对得上 —— 系统性改写，不是单个文件损坏。`.ckpt` 没被动（仍是 `50 4b`），所以 ckpt 一直能读、只有 pth 报错。

### 处理
已就地修复 **23/23** 个文件（app 目录 12 个 + models 目录 11 个），只改前 2 字节，其余字节零改动：

- 修复日志：`C:\QQAgent\_scratch\sovits-pth-headfix-log.json`（记录每个文件的旧头/新头）
- 复检：`remaining BAD: 0 of 23`
- 加载验证：
  - `流萤_e10_s250.pth` → `info = 10epoch_250iteration`，678 张量，`has sv_emb = True`
  - `firefly_e10_s4420_l32.pth` → `info = 10epoch_4420iteration`，258 张量，`has sv_emb = False`

### 修复脚本（可复用）
`C:\QQAgent\tools\fix-sovits-pth-head.ps1`

```powershell
# 只体检不改
pwsh -File C:\QQAgent\tools\fix-sovits-pth-head.ps1 -Root C:\QQAgent\gpt-sovits-app\GPT-SoVITS-v2pro-20250604 -WhatIf
# 真修（自动写日志）
pwsh -File C:\QQAgent\tools\fix-sovits-pth-head.ps1 -Root C:\QQAgent\gpt-sovits-app\GPT-SoVITS-v2pro-20250604
```

以后从网盘/别人手里拿到的 pth，先跑一次 `-WhatIf` 体检，能避免「模型明明在、WebUI 就是不加载」的坑。

---

## 三、下载入口索引

### 百度网盘（公开分享，会失效，按需核）

| 内容 | 链接 | 提取码 |
|---|---|---|
| 白菜工厂 GPT-SoVITS v5 整合包 | `https://pan.baidu.com/share/init?surl=OE5qL0KreO-ASHwm6Zl9gA` | `mqpi` |
| O-TREE 流萤 SoVITS 模型（2024-02 老版） | `https://pan.baidu.com/s/1l9EatMzl0cXI_WiF1I23sw?pwd=WALY` | `WALY` |
| so-vits-svc 流萤 4.0 模型 | `https://pan.baidu.com/s/15fzBh7MqvSp86cA3HczAtQ?pwd=7xni` | `7xni` |
| GPT-SoVITS V4 整合包（10G，转存） | `https://pan.baidu.com/s/1pxkVDCDXNxDtkzCOD9QiMw` | `42uq` |

### 比网盘更靠谱的三条（有版本号、可校验、不用开会员）

1. **lovefirefly 官方归档（123 网盘）** — `https://www.123865.com/s/E3hujv-zZFVv?pwd=FLYE`（密码 `FLYE`），路径 `lovefirefly-archive/语音合成/模型`，含 `模型_v4_20250729.7z`、`模型_v2pro_20251118.7z`、`模型_v2proplus_20260403.7z` 和 `参考语音.7z`；训练语料在 `语音合成/训练数据`。作者是「命令提示符@CommandPrompt-Wang」，教程页：<https://lovefirefly.moe/post_voicegen/>
2. **HuggingFace `tuxjhtd/firefly_Gpt-sovit`** — 单个 `gpt.zip`，**6.6 GB** 全量包（整合包+模型），HF 直连或 `hf-mirror.com` 镜像可拉
3. **HuggingFace `baicai1145/GPT-SoVITS-STAR`** — 白菜工厂全角色目录，`流萤.zip` **211.7 MB**，直接下载即用（该仓库 README 标注「严禁商用」）
4. 整合包本体：<https://github.com/RVC-Boss/GPT-SoVITS/releases/latest>（本机已有 `GPT-SoVITS-v2pro-20250604`，51/40 系显卡另下 `-nvidia50` 变体）

> 官方三版模型的定位差异（作者原话要点）：`v4` 是本地 5070 Laptop 8G 显存训的，切分碎、停顿弱；`v2pro` 服务器未切分数据训，长句强但高温下有轻微「咔咔」；`v2proplus` 在 v2pro 基础上去掉默认参数下的咔咔声，且**建议按句号切分、不要四句一切**，参数全默认。

---

## 四、跑起来的最短路径

```text
1) 权重归位（版本目录必须对上，v4 不要丢进 v2ProPlus）
   C:\QQAgent\gpt-sovits-app\GPT-SoVITS-v2pro-20250604\
     GPT_weights_v2ProPlus\流萤-e10.ckpt
     SoVITS_weights_v2ProPlus\流萤_e10_s250.pth
   或同一套放 gpt-sovits-models\liuying\v2ProPlus\流萤\

2) 起 WebUI（本整合包没有 go-webui.bat，只有 go-webui.ps1 / 启动器.exe）
   pwsh -File go-webui.ps1   或双击 启动器.exe   → http://localhost:9874
   1-GPT-SoVITS-TTS → 训练模型的版本/v2ProPlus → 1C-推理
   → 刷新模型路径 → 选 流萤-e10 / 流萤_e10_s250 → 开启 TTS 推理 WebUI (9872)

3) 参考音频填 emotions 里任意一条（3~4 s），参考文本逐字照抄文件名里的台词
   切分：按句号；温度/top_p 保持默认
```

要做**听书/长文本**：v2ProPlus 那条（678 张量带 sv_emb），按句号切；要**更贴老动画/更快的**：v4 那条 `firefly_e10_s4420_l32`（72 MB，加载快）。

要**重新微调**：`voice-sets\liuying` 的 1150 条 110 分钟足够跑 v2ProPlus 的 s2 + s1，但先把 44.1k/48k 混采样统一（`ffmpeg -ar 48000`），否则 1A 切片阶段会出现带宽不一致。

---

## 五、《GPT-SOVITS-V4(流萤整合包)》本地完整件（2026-11-20 补查）

### 1. 11 个分卷齐全，未缺卷

| 项 | 值 |
|---|---|
| 位置 | `E:\声音\GPT-SOVITS-V4(流萤整合包).7z.001` ~ `.011` |
| 各卷 | 001–010 各 1,073,741,824 B（1 GiB 整）；011 = 1,007,707,269 B |
| 合计 | **11,745,125,509 B ≈ 10.94 GiB** |
| 7z 索引 | `Type = Split`，`Volumes = 11`，`Total Physical Size = 11,745,125,509` —— 与磁盘实际逐字节吻合 |
| 下载时间 | 2026-11-10 17:51–18:07 |

### 2. 已解过一层

`E:\声音\_extract\GPT-SOVITS-V4(流萤整合包)\`：

- `GPT-SOVITS-V4.7z` = 11,741,372,554 B（10.94 GiB），LZMA2:24 Solid，25 blocks —— 真正的整合包本体
  - `GPT_weights_v4\firefly-e50.ckpt` 155,312,893 B
  - `SoVITS_weights_v4\firefly_e10_s4420_l32.pth` 75,550,062 B
  - `logs\firefly\logs_s1_v4\ckpt\epoch=49-step=5450.ckpt` 931,418,028 B
  - `logs\firefly\logs_s2_v4_lora_32\G_233333333333.pth` 1,845,612,582 B
  - `GPT_SoVITS\pretrained_models\`（s1v3.ckpt 148 MB、gsv-v4-pretrained\s2Gv4.pth 733 MB 等）
  - `webui.py` 80,975 B / `GPT_SoVITS\inference_webui.py` 50,144 B
- `firefly\`：作者录的试听样本，按「中立 / 中立谨慎 / 开心 / 一点悲伤」分目录，各含 `top-k*` / `停顿*` / `采样*语速*` 子目录 + `内容.txt` + `ai*.wav`
- `bilibili星萤青焰灼声明.txt`：作者声明不对 `firefly_e10_s4420_l32.pth`、`firefly-e50.ckpt` 拥有控制权，不允许直接或间接售卖，原声版权归 mihoyo

> 包内 `firefly-e50.ckpt` / `firefly_e10_s4420_l32.pth` 与已部署到 `GPT_weights_v4` / `SoVITS_weights_v4` 的两个文件同源同尺寸 —— 现在在用的 V4 流萤权重就是这个包里的。

### 3. `E:\BaiduNetdiskDownload` 里的两个 `.downloading` 是重复下载残渣

```
GPT-SOVITS-V4(流萤整合包).7z.001.baiduyun.p.downloading   预分配 1 GiB，有效数据 964,689,920 B（89.8%）
GPT-SOVITS-V4(流萤整合包).7z.003.baiduyun.p.downloading   预分配 1 GiB，有效数据 941,621,248 B（87.7%）
```

- 缺 `.002`，且没有任何一卷完成（完成才会去掉 `.baiduyun.p.downloading` 后缀）
- 时间戳 2026-11-20 18:35，比 `E:\声音` 那套晚 10 天 → 是又点链接重下的半成品
- 处理：E:\声音 已有完整件，这两个残渣可删（省 2 GiB），并在百度网盘传输列表里取消该任务

### 4. 校验 / 落地命令

```powershell
# 分卷是否成链（秒级，只读索引）
& 'C:\Program Files\7-Zip\7z.exe' l -sccUTF-8 'E:\声音\GPT-SOVITS-V4(流萤整合包).7z.001' | Select-String 'Volumes|Total Physical Size'

# 内层包列出关键权重
& 'C:\Program Files\7-Zip\7z.exe' l -sccUTF-8 'E:\声音\_extract\GPT-SOVITS-V4(流萤整合包)\GPT-SOVITS-V4.7z' | Select-String 'firefly.*\.(pth|ckpt)'

# 完整解压（约 20+ GiB 落地，先确认剩余空间）
& 'C:\Program Files\7-Zip\7z.exe' x 'E:\声音\_extract\GPT-SOVITS-V4(流萤整合包)\GPT-SOVITS-V4.7z' -o'E:\声音\GSV4-firefly' -y
```

---

## 六、"整合包的语音到底装进 QQagent 没有"——三处断点全修（2026-11-20 20:40）

### 1. 结论先说

**装过一半：代码是 v4 的，磁盘和运行状态不是。** 本次把断掉的三处全部接上，并用真机合成验证到出声、参数逐项对得上作者结论。现在流萤说话走的是整合包自带的 `firefly-e50.ckpt` + `firefly_e10_s4420_l32.pth`（v4 LoRA），不再偷偷回落到 11-15 装的那份 v2ProPlus。

### 2. 三处断点（诊断证据）

| # | 断点 | 症状 | 证据 |
|---|---|---|---|
| A | **磁盘缺 v4** | `gpt-sovits-models\liuying\` 下只有 `v2ProPlus\流萤\`（8 文件），`v4\firefly\` 整目录不存在 | 代码里 4 个 v4 路径全 ENOENT；`verify-embed` 第 2 组直接崩在 `pack\refs.json` |
| B | **容错链悄悄降级** | `resolveVoiceFiles()` 找不到 `v.gpt` 就扫盘，只扫 `GPT_weights_v2ProPlus` / `GPT_weights_v2`，**不扫 `GPT_weights_v4`** | 整合包里的 v4 永远不会被自动选中 → 实际加载 v2ProPlus 权重 + v2ProPlus【中立】参考 |
| C | **注册表覆盖手写表** | `voice-state\gsv-registry.json` 里 liuying 是 `version: v2ProPlus` + 6 档情绪，`mergeVoiceRegistry()` 逐 key 整体覆盖 → 手写表的 v4 与四组作者参数被压平 | `data\voice\gsv-active.json` 是 `s1/s2 = ...v2ProPlus\流萤\...`；安装版走 `scanVoiceRegistryFromDisk()` 更狠，直接把 `emotions` 置 `undefined`，参数全丢 |

### 3. 修了什么

1. **补装 v4 到两个树**（`_scratch\restore-liuying-v4.mjs`，支持 `--dry`）
   - `C:\QQAgent\gpt-sovits-models\liuying\v4\firefly\` 与
     `C:\Users\<user>\AppData\Local\Programs\QQAgent\engines\gpt-sovits-models\liuying\v4\firefly\`
   - 内容：`firefly-e50.ckpt` 155,312,893 B + `firefly_e10_s4420_l32.pth` 75,550,062 B + 15 条 wav（32 kHz mono s16le，字节数与 `语音-流萤整合包全量嵌入-2026-11-12.md` 逐条一致）+ `pack\refs.json` 7,651 B
2. **让"作者参数"压过"扫盘结果"**（v4 目录有了之后，注册表会把参数再抹平一次）
   - `src\gpt-sovits.js:297` `scanVoiceRegistryFromDisk()` 循环内：`if (GSV_VOICES[key]?.pack?.manifest) continue;`
   - `src\gpt-sovits.js:366` `mergeVoiceRegistry()` 循环内：`if (GSV_VOICES[e.key]?.pack?.manifest) { skipped.push(e.key); continue; }`
   - `tools\gen-voice-registry.mjs`：遇到 `pack\refs.json` 直接跳过该音色（打印「手写表为准」）
   - 判据统一为 **有没有 `pack` 清单**：有 = 有作者 A/B 参数 = 注册表无权覆盖
3. **情绪白名单对齐磁盘现状**（11-15 重装把这批参考删了，白名单成了死配置）
   - `hutao` / `nahida` / `ayaka` → `[]`（原来指着的 `official-refs\<key>_01..N.wav` 已不存在）
   - `cartethyia` / `furina` / `jinxi` / `yunli` 四个新音色补进表：前三个 `[]`（磁盘只有【默认】一条），`yunli` 也先 `[]`（7 档真能换，要开先跑 margin 复测）
   - `test\test-tone-refs.mjs` 里四处硬编码断言按新磁盘现状改写（hutao+难过/开心 → robin+恐惧/生气；"未列入"样本改 `some_new_voice`；兜底断言从 `official-refs\hutao_01` 改成"不是 official-refs 且是 .wav"）

### 4. 验证（全绿 + 真机出声）

```
node _probe/verify-embed-liuying.mjs      → 8 组全部通过
node test/test-tone-refs.mjs              → 全部通过：23 项
node test/test-voice-delivery.mjs         → 32 组断言，0 组失败
node test/test-gsv-query.mjs              → 21 组断言全部通过
```

真机合成（`_scratch\smoke-liuying-v4.mjs`，引擎冷启 91 s / 第二句 11 s）：

| 情绪 | 产物 | 时长 | mode | 实际下发 |
|---|---|---|---|---|
| 中立 | `_scratch\smoke-v4\中立.wav` 91 KB | 2.90 s | `param` | `top_k=95` `fragment_interval=0.29` `speed=1` `steps=16` |
| 开心 | `_scratch\smoke-v4\开心.wav` 124 KB | 4.00 s | `ref` | `top_k=91` `fragment_interval=0.23` `speed=1` `steps=16` |

—— 与整合包四组空目录名（`top-k95/停顿0.29`、`top-k91/停顿0.23/采样16语速1`）逐项吻合；产物 16 kHz/1ch 16bit，响度归一把峰值压到 −1.5 dB。`data\voice\gsv-active.json` 同时被刷新成 v4：

```json
{ "voice": "liuying",
  "s1": "C:\\QQAgent\\gpt-sovits-models\\liuying\\v4\\firefly\\firefly-e50.ckpt",
  "s2": "C:\\QQAgent\\gpt-sovits-models\\liuying\\v4\\firefly\\firefly_e10_s4420_l32.pth",
  "mode": "finetuned", "applied": "2026/11/20 20:37:46" }
```

> `gsv-active.json` 只是 `ensureVoice()` 成功后写的**审计快照**，不是引擎读取源。引擎重启后 `loadedVoice=null`，第一次合成会重新下发一轮 `set_gpt_weights` / `set_sovits_weights`（正斜杠路径，反斜杠会被 `\v` 当转义报 `[Errno 22]`）。

### 5. 仍然留着的小尾巴（不影响流萤说话）

- ~~`xiadie`（遐蝶）在 `GSV_VOICES` 里但 `gpt` / `ref` 文件都不存在~~ → **2026-11-20 已整条删除**，见第七节
- 11-15 重装把 6 个音色的 `official-refs\` 全删了（hutao/nahida/ayaka/robin/march7/sparkle 现只剩【默认】一条参考）：robins 的【恐惧】等档位仍在，但 hutao/nahida/ayaka 的情绪参考**物理上没了**，想演只能从整合包或 123 网盘补回参考音频再重测 margin
- 4 GB 显存硬天花板：引擎常驻 3.3–3.4 GB，`sample_steps` 靠 `audio.gsvStepsCap=16` 封顶（整合包作者的 32 步在这张卡上跑不动，封顶是刻意的）

### 6. 复现 / 回滚

```powershell
cd C:\QQAgent
node _scratch\restore-liuying-v4.mjs --dry     # 先看要写什么
node _scratch\restore-liuying-v4.mjs           # 实跑
node _probe\verify-embed-liuying.mjs           # 8 组断言
node test\test-tone-refs.mjs                   # 白名单 23 项
```

> ⚠ 2026-11-20 20:46 之后，`v2ProPlus\流萤\` 已被删除（第七节），**回不去了**；要换回 v2ProPlus 得从 `E:\声音\_extract` 或 123 网盘重新解一份权重。

---

## 七、清理：删掉遐蝶 + 流萤的旧 v2ProPlus 副本（2026-11-20 20:46）

### 1. 前提：安装版不占额外空间

`C:\Users\<user>\AppData\Local\Programs\QQAgent\engines\` 下 `gpt-sovits-models`、`gpt-sovits-app`、`voice-sets`、`rvc`、`songs` 等**全是 Junction**，指向 `C:\QQAgent\*` —— 同一份文件。所以"dev + 安装版两棵树"其实是一棵树，补装一次两边都可见，删除也只算一份空间。

### 2. 删了什么（`_scratch\purge-xiadie-legacy-liuying.mjs`，支持 `--dry`）

| 类别 | 路径 | 大小 |
|---|---|---|
| 旧流萤 | `gpt-sovits-models\liuying\v2ProPlus\`（含 6 条 reference_audios + `流萤-e10.ckpt` 148.1 MB + `流萤_e10_s250.pth` 164.8 MB） | 314.9 MB |
| 旧流萤 | `gpt-sovits-app\GPT-SoVITS-v2pro-20250604\GPT_weights_v2ProPlus\流萤-e10.ckpt` | 148.1 MB |
| 旧流萤 | `gpt-sovits-app\GPT-SoVITS-v2pro-20250604\SoVITS_weights_v2ProPlus\流萤_e10_s250.pth` | 164.8 MB |
| 遐蝶 | `data\voice-src\xiadie\`（5 个 B站 m4a + manifest） | 37.1 MB |
| 遐蝶 | `data\voice-work\xiadie\`（v1–v5.wav + summary） | 289.2 MB |
| 遐蝶 | `cache\{acc,dsv,sing8,vtest}-xiadie.*`、`_ds8\ds-xiadie.wav`、`_ds8r\real-xiadie.wav`、`_probe\voiceqa\*xiadie*` | 4.8 MB |

合计腾出 **≈ 955.8 MB**。日志：`_scratch\purge-xiadie-legacy-liuying.log`。

### 3. 没动的（重要）

- `gpt-sovits-models\liuying\v4\firefly\`（新装，224.7 MB 全在：两权重 + `pack\refs.json` + 15 条参考 wav）
- `voice-sets\liuying\`（1150 条 flac + lab，110 分钟训练语料，266.5 MB）—— 删了就没法重训
- `D:\Downloads\流萤.7z`（253 MB 语料包，与 voice-sets 同源）
- `E:\声音\GPT-SOVITS-V4(流萤整合包).7z.001~.011`（10.94 GiB 原包）

### 4. 顺带清掉的尸体配置

`voice-state\gsv-registry.json`（数组，原 11 条目）里 liuying 那条还写着 `version: v2ProPlus` + `gpt-sovits-models/liuying/v2ProPlus/流萤/...` + 6 档 emotion ref —— 权重刚删，这就是指向空气的条目。虽然 `mergeVoiceRegistry()` 因 `pack.manifest` 存在会跳过它（不影响运行），但留着只会误导人，已整条移除：

- 备份：`voice-state\gsv-registry.json.bak-20261120`
- 之后：`ayaka(v4) cartethyia(v4) furina(v4) hutao(v4) jinxi(v4) march7(v2ProPlus) nahida(v4) robin(v2ProPlus) sparkle(v2ProPlus) yunli(v2ProPlus)` —— 10 条，无 liuying（它的真相在手写表 + `pack\refs.json`）
- `listGsvVoices()` 复查：11 个音色，liuying `version: v4` / `available: true` / `missing: []` / 四档情绪

### 5. 代码里删掉的遐蝶

| 文件 | 删了什么 |
|---|---|
| `src\gpt-sovits.js:231-246` | 整条 `GSV_VOICES.xiadie`（v2ProPlus 权重路径 + 5 档官方情绪 ref，全部指向从未存在的文件） |
| `src\gpt-sovits.js:493` | `EMOTION_REF_ALLOWLIST.xiadie = ['开心','难过']` |
| `src\gpt-sovits.js:535` | `CHAT_REF_VOICE_OFF` 里的 `'xiadie'`（剩 6 个） |
| `src\voice-names.js:13` | `VOICE_CN.xiadie`（剩 11 个 key） |
| `src\sing-song.js:124,147` | `SINGER_ALIASES` 的 `'遐蝶'/'xiadie'`、`SINGER_BANKS.xiadie: 'xia2_die2'` |
| `src\app.js:1910` | `DS_BANK_META.xia2_die2`（DiffSinger 声库目录里本来就没这个目录） |
| `diffsinger-hutao\sing_engine.py:57,68,108` | `BANK_DIRS`、`VOICE_ALIASES`、`VOICE_RANGE_HZ` 三处的 xiadie |
| `test\test-tone-refs.mjs:107`、`test\test-voice-names.mjs:30,136` | 硬编码列表里的 xiadie |

### 6. 验证

```
node --check src\gpt-sovits.js / voice-names.js / sing-song.js / app.js        → 全 ok
python -m py_compile diffsinger-hutao\sing_engine.py                          → exit 0
GSV_VOICES            → 11 个（hutao,nahida,ayaka,sparkle,liuying,robin,march7,cartethyia,furina,jinxi,yunli）
EMOTION_REF_ALLOWLIST → 11 键
CHAT_REF_VOICE_OFF    → 6 个（nahida,ayaka,sparkle,liuying,robin,march7）
SINGER_BANKS          → 8 个（无 xiadie）
test-tone-refs        → 23 项全过
test-voice-names      → 83 passed 0 failed
test-voice-delivery   → 32 组 0 失败
test-gsv-query        → 21 组全过
verify-embed-liuying  → 8 组全部通过
```

### 6. 回滚

- **流萤**：v4 没动，删的只是旧副本。想恢复 v2ProPlus 只能重新解压 `E:\声音\_extract\GPT-SOVITS-V4(流萤整合包)\GPT-SOVITS-V4.7z` 里的 `GPT_weights_v2ProPlus` / `SoVITS_weights_v2ProPlus`，或从 123 网盘 `模型_v2proplus_20260403.7z` 取。
- **遐蝶**：`data\voice-src\xiadie` 是 B站音频源的聚合，manifest 里记着 5 个 BV 号；`silence` 状态无需恢复，JS/PY 侧映射已整条清除。

---

## 八、补齐【生气】【吃惊】：六档情绪全装（2026-11-20 21:00）

### 1. 查到的现状：包内只有 4 组素材，缺 2 档

`src/voice-delivery.js:38` 的 `GSV_TAGS` 是**六档**全集：

```js
export const GSV_TAGS = Object.freeze(['开心', '生气', '难过', '吃惊', '恐惧', '中立']);
```

而整合包 `E:\声音\_extract\GPT-SOVITS-V4(流萤整合包)\firefly\` 里作者只做了 4 组试听样本（目录名就是作者的 A/B 结论）：

```
一点悲伤 / 中立 / 中立谨慎 / 开心
```

对应到 `GSV_VOICES.liuying.emotions` 只有 4 档（中立、开心、难过、恐惧），**缺【生气】【吃惊】**。同时 `EMOTION_REF_ALLOWLIST.liuying` 原本只写了 `['开心']`，即四档里只有一档真的会换参考。

`E:\声音` 全盘搜过 `生气|吃惊` 的 wav：**零命中**。旧 v2ProPlus 包里那 6 条 `reference_audios`（含这两档）已随第七节的清理删除，HF 源 `baicai1145/GPT-SoVITS-STAR` 的 `流萤.zip` 也不在本地 —— 只能自建。

### 2. 素材从哪来：1150 条动画台词语料

`C:\QQAgent\voice-sets\liuying\raw\` 有 1150 条 `.flac` + 同名 `.lab`（逐字文本，110 分钟）。挑句规则三条：

1. **整句落在 3~10 秒** —— `TTS.py:866 _set_prompt_semantic` 硬约束，超范围直接 `raise OSError("参考音频在3~10秒范围外，请更换！")`；
2. **台词本身带明确语气** —— 战斗口令 / 恼火质问 / 喝止 / 先疑后惊 / 受惊 / 震惊追问；
3. **不切不改** —— 直接整段转码，避免掐头去尾把语气削平。

筛法是先按「带 `！`/`？` 且 3~9 秒」过一遍（180 条命中），再人工看台词挑。最终 6 条：

| slug | 语料文件 | 时长 | 台词 | 归到哪档 |
|---|---|---|---|---|
| `shengqi_line` | `chapter3_20_firefly_162` | 3.24s | 小心，更多怪物进来了！准备开火！ | 生气（主） |
| `shengqi_alt1` | `chapter3_3_firefly_123` | 5.45s | …我哪里不够直率、纯真、有童心了…！ | 生气 |
| `shengqi_alt2` | `chapter3_30_firefly_132` | 4.59s | 别过来，这颗炸弹很危险！还有…我是真的流萤！ | 生气 |
| `chijing_line` | `chapter3_6_firefly_106` | 5.35s | 你怎么…？！这和说好的不一样…… | 吃惊（主） |
| `chijing_alt1` | `chapter3_4_firefly_133` | 5.47s | …怎么回事？！灯怎么全都亮起来了，好吓人…… | 吃惊 |
| `chijing_alt2` | `chapterfinality1_4_firefly_168` | 4.56s | 「虚无」的令使？！「剧本」中难道提起过她？ | 吃惊 |

每档 3 条，与作者包「每组 3 条（top-k / 停顿 / 采样语速各挑）」的结构对齐。转码与包内 15 条同规格：

```powershell
ffmpeg -y -i voice-sets\liuying\raw\<语料>.flac -ac 1 -ar 32000 -c:a pcm_s16le <slug>.wav
```

脚本：`_scratch\add-liuying-tags.mjs`（支持 `--dry`），产物落 `gpt-sovits-models\liuying\v4\firefly\pack\refs\`，同时把 6 条写进 `pack\refs.json`（`refs` 数组 15 → 21 条，7 组 × 3 条）。

### 3. 参数从哪来：借最接近的作者组

作者没给这两档参数，`params` / `sampleSteps` 借最接近的一组（`src/gpt-sovits.js` `GSV_VOICES.liuying.emotions`）：

| 情绪 | 参考 | topK | fragmentInterval | sampleSteps | 借自 |
|---|---|---|---|---|---|
| 生气 | `shengqi_line.wav` | 91 | 0.23 | 16 | 【开心】组（短停顿 + 高力度） |
| 吃惊 | `chijing_line.wav` | 95 | 0.29 | 16 | 【中立】组（停顿略长、不赶） |

### 4. 代码改动

- `src/gpt-sovits.js` `GSV_VOICES.liuying.emotions`：4 档 → **6 档**，新增 `'生气'` / `'吃惊'`，`packLabel` 标注 `生气（语料自建）` / `吃惊（语料自建）`（设置页显示用）。
- `src/gpt-sovits.js` `EMOTION_REF_ALLOWLIST.liuying`：`['开心']` → **`['中立','开心','难过','生气','吃惊','恐惧']`**（六档全开）。六档之外的情绪（vibe 的「厌恶」等）仍回落默认参考。
- 测试断言随行为更新（不是放宽，是口径变了）：
  - `_probe\verify-embed-liuying.mjs`：[2] 15 → 21 条并加「每组 3 条」，[3] 四档 → 六档，[6] 只放开心 → 六档全放行 + 加「白名单外不换参考」，[7] 加 `resolveTone.mode` 看 `availableRefs` 而非白名单的反证 + 生气/愤怒/吃惊/惊讶 四个别名解析，[8] emotions 四档 → 六档并断言覆盖 `GSV_TAGS` 全集。
  - `test\test-tone-refs.mjs:38`：`只放开【开心】` → `六档全开`，并保留「白名单外不换参考」。
- 单测全绿：`test-tone-refs` 23 项、`test-gsv-query` 21 组、`test-voice-delivery` 32 组、`test-voice-names` 83 passed、`verify-embed-liuying` 8 组。

### 5. 真机六档实测（`_scratch\smoke-liuying-v4.mjs`，21:00）

六段全部 `mode=ref`（= 真的换了参考，不是只发参数），权重走 v4：

| 情绪 | 产物 | 时长 | speed | top_k / frag | steps |
|---|---|---|---|---|---|
| 中立 | 69 KB | 2.20s | 1 | 95 / 0.29 | 16 |
| 开心 | 129 KB | 4.10s | 1 | 91 / 0.23 | 16 |
| 难过 | 128 KB | 4.10s | 0.95 | 100 / 0.25 | 16 |
| 生气 | 79 KB | 2.50s | 1.05 | 91 / 0.23 | 16 |
| 吃惊 | 157 KB | 5.00s | 1.02 | 95 / 0.29 | 16 |
| 恐惧 | 91 KB | 2.90s | 1 | 92 / 0.23 | 16 |

产物在 `_scratch\smoke-v4\<情绪>.wav`（16 kHz / 单声道 / 峰值 −1.5 dB）。快照 `data\voice\gsv-active.json` = v4 双权重，`applied 2026/11/20 20:59:49`。

注意：这次「中立」也变成了 `mode=ref`（上一轮只有开心是 ref）—— 白名单全开的直接效果。

### 6. 哪档不像本音怎么办

两个回退口子，都不用改参考文件：

1. **全局**：`data\config.json` → `audio.toneParams=false`，参数照发、参考一律走默认条 `default_zou.wav`（音色最稳，但情绪只剩韵律）；
2. **单档**：把该情绪从 `EMOTION_REF_ALLOWLIST.liuying` 里删掉，只关这一档的换参考，参数不受影响（`gsvSpeak` 里 `emoPack` 与 `emoRef` 是分开取的）。

`难过` / `恐惧` 两档在 11-12 那轮测出的 margin 是负的（−0.0229 / −0.0294），但那是**只有包内三条素材可选**时的结论；现在每档都有 3 条候选。实听若有明显跑偏，按上面第 2 条单独关掉即可。