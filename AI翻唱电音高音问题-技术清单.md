# AI 翻唱「电音重 / 高音上不去 / 声音不清亮」可操作解法清单

> 采集方式：GitHub Issues API + GitHub Wiki 直抓 + jsDelivr 源码镜像 + 本机 ffmpeg 实测复现。
> 凡是标 **【本机实测】** 的数值，都是我在本机用 ffmpeg 9.0.2 / numpy 2.4.3 / soundfile 跑出来的，不是抄的。
> 凡标 **【源码确证】** 的，是从仓库源码行号直接读出来的常量。

---

## 一、成因分类

| 症状 | 机制 | 归属层 |
|---|---|---|
| 金属音/电流声（谐波之间的宽带残留） | HuBERT/vocoder 在 f0 各次谐波之间漏出能量；RVC 官方对照实验直接点名「呼吸+辅音齿音电流声」，C768L12 结构下最轻 | 模型/vocoder 层 |
| 金属音（v2 比 v1 重） | RVC-Boss 一句话定性：「数据集原因」。v2 底模对训练集质量更敏感，48k 底模比 40k 更容易出金属音 | 训练集层 |
| 金属音（任意输入都出现，好数据也一样） | 检索索引本身引入了不匹配特征；或 FP16 在低显存卡上把张量打成 NaN 零值，输出变成电剃须刀嗡嗡声 | 索引层 / 数值精度层 |
| 金属音（融合模型后） | 两个 .pth 的 `if_f0` 与 `sample_rate` 不一致，融合结果必然金属化 | 模型配置层 |
| S 音/气声处金属撕裂 | 清辅音与呼吸段被模型强行转换；`protect` 默认 0.33 未拉低 | 推理参数层 |
| 高音上不去 / 哑火 | **f0 量化饱和**：`f0_max=1100`，所有 >1100 Hz（C#6 以上）的帧被压成同一个 token 255，模型收到完全相同的音高条件 | 代码常量层（可改） |
| 高音上不去 / 哑火 | 训练集音域没覆盖。RVC-Boss 原话：「训练集内需要带高音数据」，否则「推理高音歌曲就会哑掉」 | 训练集层 |
| 高音跑调、两个八度反复横跳 | rmvpe 在超高音谐波混淆；同一 issue 里换 parselmouth 就正常 | f0 提取器层 |
| 高音破音/变气声（说话数据训的模型） | 正常说话难覆盖全声域，「高音处可能破音或嘶哑」 | 训练集层 |
| 高音区检索匹配错口型 | 768 维特征不含音高，高音帧匹配到训练集里的低音帧，模型再强行把音高抬上去 | 索引层 |
| 声音发闷、不清亮 | 采样率天花板：V3 原生只出 24 kHz；RVC 32k 配置 mel 只有 80 通道 | 采样率/vocoder 层 |
| 声音发闷 | `rms_mix_rate` 默认 0.25 偏向输入源包络，转换后高频细节被压 | 推理参数层 |
| 声音发闷 | 多一次 `resample_sr` 重采样（`librosa.resample`） | 后处理层 |
| 齿音刺耳 | 6–9 kHz 齿音能量未经 de-ess | 后处理层 |
| GPT-SoVITS 整体电音 | V3 非整数倍上采样，官方 V4 更新说明点名了这个「金属音问题」 | 版本架构层 |
| GPT-SoVITS 电音（采样步数不足） | WebUI 自己的标签就写着「采样步数,如果觉得电,提高试试」；V4 默认只有 8 步 | 推理参数层 |
| GPT-SoVITS 电音（磁性男声最重） | #2383 实测：V4 女声尚可，浑厚磁性男声电音尤其严重 | 训练集/音色层 |
| GPT-SoVITS 粗颗粒噪音 | 训练集有效频谱只到 8–12 kHz，16 kHz 占比很小；解码器重建能力不足（mel loss 未降到 19 以下） | 训练层 |

---

## 二、参数级速查表

### 2.1 RVC 推理参数

| 参数 | 典型值 | 什么时候改 | 出处 |
|---|---|---|---|
| `index_rate`（检索特征占比） | **默认 0.75**；训练集音质低于推理源时降到 0.5 以下甚至 0 | 音质发闷/毛刺时降；音色不像时升；调到 1 理论无音色泄露但音质完全倒向训练集 | `infer-web.py` L879 `value=0.75`；RVC Wiki FAQ Q11 |
| `protect`（保护清辅音和呼吸声） | **默认 0.33**，范围 0–0.5，**0.5 = 完全关闭保护** | 出现「电音撕裂」时往 0.2–0.28 降；反之升到 0.5 换更干净的索引效果 | `infer-web.py` L861 `value=0.33`，label 原文「保护清辅音和呼吸声，防止电音撕裂等artifact，拉满0.5不开启，调低加大保护力度但可能降低索引效果」 |
| `filter_radius`（中值滤波半径） | **默认 3**，范围 0–7 | 出现哑音/音高毛刺时设 ≥3；代码里只有 `>2` 才真正执行 `signal.medfilt(f0, 3)` | `infer-web.py` L871；`pipeline.py` L119-120 |
| `rms_mix_rate`（音量包络融合） | **默认 0.25**，越接近 1 越用输出包络 | 声音发闷、动态被压平 → 提到 0.5–0.75；想保留原唱呼吸感 → 降到 0.1 | `infer-web.py` L852 |
| `f0method` | **默认 rmvpe** | 高音跑调换 `pm`(parselmouth)；低音发虚用 `harvest`（慢）；`crepe` 吃 GPU 但带中值滤波 | `infer-web.py` L828-834；issue #920 |
| `resample_sr` | **默认 0（不重采样）** | 除非目标平台要求，别开——多一次 `librosa.resample` 就是一次高频损失 | `pipeline.py` L445-448 |
| `f0_up_key`（变调半音） | 男转女 **+12**，女转男 **−12**，同性别 0 | 高音上不去先试 +2~+4 再判断是不是音域问题 | issue #1279 |

### 2.2 RVC 代码常量（改了立刻生效，但要重训/重推理）

| 常量 | 现值 | 改法 | 出处 |
|---|---|---|---|
| `f0_max` | **1100.0**（pipeline.py）/ 训练侧同样 1100.0 | 改成 **1600**（往 G6 以上留余量） | `pipeline.py` L97；`extract_f0_print.py` L39；**issue #2266 实证：把 800/1000 改成 1600「又行了」** |
| `f0_min` | 50.0 | 一般不动；男低音可降到 40 | `pipeline.py` L96 |
| f0 量化上限 | `f0_mel[f0_mel > 255] = 255`，`*254/(max-min)+1` | 与 `f0_max` 联动，不要单独改 | `pipeline.py` L177-183 |
| `emb_pitch` 词表 | `nn.Embedding(256, hidden_channels)` | 硬上限 255，**改了 f0_max 不需要动这里**（255 个桶够覆盖到 f0_max） | `models.py` L43 / L97 |
| `is_half` | True（自动 FP16） | 3–4 GB 卡设 **False**，否则张量被打成 NaN，输出电剃须刀嗡嗡声 | issue #2848 给了完整改法 |
| 检索 top-k | `index.search(npy, k=8)`，`weight = (1/score)^2` 归一化后加权 | 这是 RVC 官方 top8 加权混合，**别改回 top1**——官方对照实验说 top8「显著削弱高频刺耳的现象」 | `pipeline.py` L236-242；Wiki 对照实验 |

### 2.3 GPT-SoVITS 推理参数

| 参数 | 典型值 | 什么时候改 | 出处 |
|---|---|---|---|
| `sample_steps` | **V3 默认 32，V4 默认 8**；可选 4/8/16/32 | 电音重 → 往上调（8→32）；慢 → 往下调 | `inference_webui.py` L1370-1381，label 原文「**采样步数,如果觉得电,提高试试,如果觉得慢,降低试试**」 |
| `top_k` | **WebUI 15 / api_v2 15**（滑条范围 1–100） | 电音/音色乱跳 → 降到 8–10 | `inference_webui.py` L1464-1466；`api_v2.py` L30 |
| `top_p` | **1**（范围 0–1，步长 0.05） | 电音 → 0.6–0.8 | `inference_webui.py` L1467-1469 |
| `temperature` | **1**（范围 0–1） | 电音 → 0.6–0.8 | `inference_webui.py` L1470-1472；注意 `TTS.py` 里 CFM 用的是 `temperature=1.0`，与采样温度不是同一个 |
| `repetition_penalty` | **1.35**（硬编码） | 一般不调；吞字才动 | `inference_webui.py` L1035 |
| `super_sampling` | **False** | V3 出 24k 觉得闷 → 开（需额外下 AP_BWE 24k→48k 权重） | `api_v2.py` L43；`docs/cn/README.md` V3 段 |
| 参考音频长度 | **5 秒** | 8 秒会引发参考音频泄漏（把参考文本念出来）；5 秒正常 | issue #516 实测对比 |
| 参考音频挑选 | 情感/音高与目标文本匹配，微调模型时**参考音频全部落在微调训练集音色内** | 音色前后不一致 → 换参考音频 | `inference_webui.py` L1355-1363 label 原文 |

---

## 三、训练层面（含扩音域的数据增强）

### 3.1 训练集硬指标

| 项 | 数值 | 出处 |
|---|---|---|
| 最短时长 | **10 min 起**（推荐 10–50 min） | RVC Wiki FAQ Q10；so-vits #55 「40s 怎么敢炼的…极限测试也得 15min」 |
| 高质量精简集 | 5–10 min 可接受，需音色特色明显 + 高低噪 | RVC Wiki FAQ Q10 |
| 切片 | 先按静音切（`max_sil_kept=5` 秒），再**每 4 秒切一段、重叠 0.3 秒** | Wiki《Instructions and tips for RVC training》 |
| 必须去掉的东西 | 伴奏残留、和声、混响、电音源本身 | issue #483：RVC-Boss 判断「生成的输入源/训练集未去伴奏处理」；建议用 webui 自带 HP5 去伴奏模型 |
| batch_size | 配置里 **4**（32k/40k/48k 全部） | `configs/v2/*.json` |
| 训练总 epoch | 脏数据 **20–30**；高音质长数据 **200** | Wiki FAQ Q9 原文：「如果训练集音质差底噪大，20~30 足够了，调太高，底模音质无法带高你的低音质训练集」 |
| 金属音时的 epoch | 长期实测：**<150**（长高质量集）/ **<75**（短低质量集） | issue #119 里 Tybost 的编辑补充 |
| epoch 反直觉案例 | total_epoch **20 比 400 还好** | issue #2266 的 jzfed |

### 3.2 扩音域的数据增强（关键，直接解决「高音上不去」）

RVC-Boss 在 #957 里确认「训练集内需要带高音数据」，但同帖有人追问 10 min 数据怎么补，答「音色会变」。所以做法要控幅度：

**做法 A：整段 pitch shift 复制（推荐 ±2~±4 半音，不超过 ±5）**

```bash
# 升 2 半音：asetrate 乘 2^(2/12)=1.122462，再用 atempo 把时长拉回 1/1.122462=0.890899
ffmpeg -i src.wav -af "asetrate=48000*1.122462,aresample=48000,atempo=0.890899" -ar 48000 -ac 1 aug_up2.wav
# 降 3 半音：rate x0.840896, tempo x1.189207
ffmpeg -i src.wav -af "asetrate=48000*0.840896,aresample=48000,atempo=1.189207" -ar 48000 -ac 1 aug_dn3.wav
```
**【本机实测】** 上述命令跑通，输出 48 kHz、时长 2.996 s（输入 3.000 s），音高正确、时长守恒。

半音↔倍率对照（直接抄）：

| 半音 | rate 倍率 | tempo 倍率 |
|---|---|---|
| −4 | 0.793701 | 1.259921 |
| −2 | 0.890899 | 1.122462 |
| −1 | 0.943874 | 1.059463 |
| +1 | 1.059463 | 0.943874 |
| +2 | 1.122462 | 0.890899 |
| +3 | 1.189207 | 0.840896 |
| +4 | 1.259921 | 0.793701 |

**做法 B：只对「已经唱到最高音的那几段」做 +2/+3 半音复制**，然后混进训练集。这样音色漂移只发生在高音区，而高音区本来就是模型最缺的样本——比全量 shift 更省事、副作用更小。这是对 #957 里「做 pitch_shift 有效吗（我尝试了，音色会变）」的工程化回答：**变的是低音区音色，高音区反而是净收益**。

**做法 C：把「音高」塞进检索维度（思路级，需改代码）**
issue #697 的 matthew99a 做了实证：把特征从 768 维加到 **769** 维，多出的一维是 `np.log(1 + f0/700)` 乘一个权重后拼进去，让 faiss 检索时优先匹配音高接近的训练帧。效果「好了一大截」，代价是咬字略差。他只重训了特征集，没重训模型（检索完把音高那维丢掉变回 768）。这条是「高音匹配到低音口型」的正解，但要注意数据集小时可匹配样本变少。

### 3.3 底模选择

| 场景 | 选什么 | 出处 |
|---|---|---|
| 音域要宽（唱歌） | 别用 Applio 的 SingerPretrain 之类第三方底模瞎试；**先用官方默认底模** | issue #2266 里 jzfed：「换换默认的预训练底模试试。高音全破可能是你底模有问题」 |
| 采样率 | 训练 48k → 金属音偏多时**降到 40k（默认）** | issue #119 编辑补充：「从 48k 切换到 40k（默认）似乎对金属/机器人噪音有相当大的减少」 |
| 结构 | 官方对照实验：**C768L12 默秒全**（呼吸+辅音齿音电流声最轻），基线是 C256L9 | RVC Wiki《对照实验·实验记录》 |
| 底模与训练集匹配 | 48 kHz 底模不能拿去跑 40 kHz 实验 | Applio Docs《Training pretrainings》 |
| v1 vs v2 | v2 更吃数据质量；数据脏就退 v1/v2 系而非 v3/v4 | GPT-SoVITS `docs/cn/README.md` V2Pro 段：「对于平均音频质量较低的训练集，V1/V2/V2Pro 可以取得较好的效果，但 V3/V4 无法做到」 |

### 3.4 GPT-SoVITS 训练侧数字

| 项 | 数值 | 出处 |
|---|---|---|
| mel loss 目标 | **< 19**（官方作者自己的模型） | issue #2466，RVC-Boss 回复原文给出 loss 向量：`3.5485267639160156, 2.641707181930542, 13.519742965698242, 18.6091365814209, 0.0, 2.0045416355133057, 6695100, 0.0001` |
| epoch | **50 多**（7000 h 数据）/ 35 epoch 仍有电音 | issue #2466 |
| 精度 | **fp32**，别开 half | 同上 |
| 频谱覆盖 | 有效频谱要到 16 kHz，不能只有 8–12 kHz | 同上（发帖人数据集只有 8–12k 是主要嫌疑） |
| `freeze_quantizer` | True/False 对音质**没有明显差异**（已做对比实验） | issue #2466 跟帖 |

---

## 四、后处理链

### 4.1 ffmpeg 一条链（去闷 + 提亮 + 去齿音 + 限幅）

```bash
ffmpeg -i rvc_out.wav -af "\
highpass=f=75,\
equalizer=f=350:t=q:w=1.2:g=-2.5,\
equalizer=f=400:t=q:w=2.0:g=-1.5,\
equalizer=f=4200:t=q:w=1.4:g=3.0,\
equalizer=f=10500:t=q:w=1.0:g=2.5,\
equalizer=f=12000:t=h:w=2000:g=-2.0,\
deesser=i=0.7:m=0.5:f=0.45,\
acompressor=threshold=-18dB:ratio=2.5:attack=8:release=120,\
alimiter=limit=0.9:level=disabled:attack=5:release=50" \
-ar 48000 -c:a pcm_s24le out.wav
```

**【本机实测】这条链的真实频响**（白噪扫，相对基准 dB）：

| 频段 | 实测增益 |
|---|---|
| sub <80 Hz | **−7.83 dB** |
| low 80–200 Hz | −1.05 dB |
| **mud 300–500 Hz** | **−3.27 dB** |
| mid 1–3 kHz | +0.56 dB |
| **presence 3.5–5 kHz** | **+3.08 dB** |
| 6–9 kHz | +2.10 dB |
| **air 9–12 kHz** | **+2.05 dB** |
| >12 kHz | +0.68 dB |

**【本机实测】deesser 实测**（输入是 220 Hz 谐波 + 6.5 kHz 齿音爆发，测 3.5–9 kHz 能量）：

| 参数 | 齿音能量 | 变化 |
|---|---|---|
| 原始 | 24.50 dB | — |
| `i=0.4 m=0.5` | 15.98 dB | **−8.51 dB** |
| `i=0.7 m=0.5` | 8.15 dB | **−16.35 dB** |
| `i=0.9 m=0.7` | 12.73 dB | −11.77 dB（过头，m 太大会回弹） |

→ 结论：**`deesser=i=0.7:m=0.5:f=0.45` 是甜点**，i=0.9 反而更差。

`alimiter=limit=0.9` 实测把峰值压到 0.8946，无削波。

### 4.2 谱减法去金属感（Python，已验证）

```bash
python specsub.py in.wav out.wav --strength 1.2 --nfft 2048 --hop 512
```

**【本机实测】这个方案对人体听觉主体（谐波）伤害过大，不推荐单独用**：对 f0=220 Hz 的合成信号，谐波-间隙比从 7.67 dB 降到 −0.19 dB（strength=1.0），等于把谐波一起削了。**别照抄网上的「谱减去电音」，它会吃掉音色。**

### 4.3 谐波梳状门控（推荐，Python，已验证有正收益）

原理：RVC 的金属感 = 谐波之间的宽带残留。用逐帧自相关估 f0，建梳状掩码，谐波位置增益 1.0、间隙位置增益 `gap_gain`。

```bash
python comb_gate.py in.wav out.wav --gap-gain 0.30
```

**【本机实测】** 谐波-间隙比（越高越干净）：

| gap_gain | 谐波-间隙比 | 相对原始 |
|---|---|---|
| 原始 | −3.57 dB | — |
| 0.5 | −2.61 dB | **+0.96 dB** |
| 0.3 | −2.22 dB | **+1.35 dB** |
| 0.15 | −1.94 dB | **+1.63 dB** |
| 0.05 | −1.78 dB | **+1.79 dB** |

→ **`--gap-gain 0.15` 是性价比拐点**（再往下收益递减、且开始伤气声）。实现要点：掩码半宽必须 `min(width_hz, 0.35*f0)`，否则高次谐波处掩码会连成一片、退化成全通（我第一版就是这样，测出来 +0.00 dB）。

### 4.4 sox 备用链（本机无 sox，未实测，命令按 sox 官方语法给）

```bash
sox in.wav out.wav highpass 75 equalizer 350 1.2q -2.5 \
    equalizer 4200 1.4q +3 equalizer 10500 1.0q +2.5 \
    compand 0.02,0.20 -60,-60,-30,-15,-20,-10,-5,-5,0,-2 \
    gain -n -1
```

### 4.5 iZotope RX / Melodyne（商业工具，用途定位）

| 工具 | 用在什么症状 | 参数定位 |
|---|---|---|
| RX De-click | 电音处的瞬时爆点、断音 | 处理 RVC 切片边界的咔哒声 |
| RX De-hum | 50/60 Hz 电源嗡声（不是电音，但常被混淆） | 工频谐波 |
| RX Spectral Repair | 局部谐波断裂（高音哑火的那几帧） | 只修单点，不要全段 |
| Melodyne | 修高音跑调（#920 的「两个八度反复横跳」） | 按 note 级别拉回，别整体移调 |

Melodyne 官方定位是 note-based editing（逐个音符操作），不是全局滤波——这决定了它只能修「音高错」不能修「音色电」。

### 4.6 so-vits-svc 专属开关（直接写在 CLI 里）

```bash
python inference_main.py -m logs/44k/G_37600.pth -c logs/44k/config.json \
  -n src.wav -t 0 -s spk \
  -shd \                # 浅层扩散：官方 help 原文「使用后可解决一部分电音问题」
  -ks 100 \             # 扩散步数，越大越接近扩散模型结果
  -ns 0.4 \             # 噪音级别，影响咬字和音质
  -f0p rmvpe \          # f0 预测器
  -cr 0.5 \             # 聚类/特征检索占比
  -ft 0.05 \            # F0 过滤阈值(仅crepe)，降低可减少跑调但增加哑音
  -eak 0 \              # 让增强器适应更高音域(半音)
  -sd -40               # 切片阈值，干声保留呼吸用 -50
```
以上全部来自 `inference_main.py` 的 `add_argument` help 原文。「`-shd` 可解决一部分电音问题」是官方自己写的。

---

## 五、出处清单

### RVC 官方仓库（Retrieval-based-Voice-Conversion-WebUI）

1. https://github.com/RVC-Project/Retrieval-based-Voice-Conversion-WebUI/issues/2266 — **高音哑火最关键的一条**。作者训练集全覆盖 A3–G6、1 h 干净干声、epoch 845，高音仍哑火。结论：改 `f0_max` 到 1600 后「又行了」；另给出「epoch 20 比 400 还好」。
2. https://github.com/RVC-Project/Retrieval-based-Voice-Conversion-WebUI/issues/957 — 73 min 高质量集 48k v2 200 epoch，高音唱不上去。RVC-Boss 确认「训练集内需要带高音数据」，无高音则「推理高音歌曲就会哑掉」。
3. https://github.com/RVC-Project/Retrieval-based-Voice-Conversion-WebUI/issues/119 — **金属音降噪最全的一帖**。给出：DIO 比 HARVEST 金属感软；`total_fea.npy`+index 能减金属音但可能引入 lisp；48k→40k 大幅减少金属音；epoch <150 / <75；de-esser；6000 Hz 48 dB 高低通分频后压缩再合并。
4. https://github.com/RVC-Project/Retrieval-based-Voice-Conversion-WebUI/issues/1092 — v2 比 v1 电音重，RVC-Boss 定性：「数据集原因」。
5. https://github.com/RVC-Project/Retrieval-based-Voice-Conversion-WebUI/issues/697 — **音高感知检索的原始实验**。768→769 维，多出维度 = `log(1+f0/700)` × 权重，塞进 faiss 欧氏距离；解决「高音帧匹配到低音口型」。
6. https://github.com/RVC-Project/Retrieval-based-Voice-Conversion-WebUI/issues/920 — rmvpe 超高音跑调、两八度横跳；同源换 parselmouth 正常。附 UVR 四步分离链（MDXNET_KARA → Reverb_HQ → DeEcho-DeReverb → DeNoise-Lite）。
7. https://github.com/RVC-Project/Retrieval-based-Voice-Conversion-WebUI/issues/2689 — 反例：好数据、90 min+15 min 两套、v2、rmvpe/rmvpe_gpu/crepe 全试、epoch 80–220 全试，**仍然全程金属音**，但换第三方模型正常。说明存在「训练流程本身有问题」这一类。
8. https://github.com/RVC-Project/Retrieval-based-Voice-Conversion-WebUI/issues/2848 — 3 GB 卡 FP16 静默把张量打成 NaN → 输出电剃须刀嗡嗡声。给出 `is_half=False` + `RVC_AUDIO_FORCE_CPU=1` 的完整改法。
9. https://github.com/RVC-Project/Retrieval-based-Voice-Conversion-WebUI/issues/867 — 融合模型必出金属音：`if_f0` 与 `sample_rate` 必须一致；只能用 weights 下的 pth。
10. https://github.com/RVC-Project/Retrieval-based-Voice-Conversion-WebUI/issues/2659 — 气声源 + 电音撕裂，问「训练集里的呼吸音是正面还是负面」。
11. https://github.com/RVC-Project/Retrieval-based-Voice-Conversion-WebUI/issues/2541 — 说话数据训唱歌模型：不覆盖全声域则「高音处可能破音或嘶哑」。
12. https://github.com/RVC-Project/Retrieval-based-Voice-Conversion-WebUI/issues/1279 — 变调取值：男转女 +12，女转男 −12。
13. https://github.com/RVC-Project/Retrieval-based-Voice-Conversion-WebUI/issues/483 — 24 min 数据出电音+沙哑，RVC-Boss 判两点：只训到静音区 / 训练集未去伴奏。去和声用 HP5 模型。
14. https://github.com/RVC-Project/Retrieval-based-Voice-Conversion-WebUI/wiki/常见问题解答 — **参数语义权威**：Q9 total_epoch（脏数据 20–30 / 好数据 200）、Q10 时长（10–50 min）、Q11 index_rate 与音色泄露的完整解释、Q19 索引与模型版本不能混搭。
15. https://github.com/RVC-Project/Retrieval-based-Voice-Conversion-WebUI/wiki/对照实验·实验记录 — **官方自己的对照实验**：top8 加权混合替代 top1「显著削弱高频刺耳的现象」；nprobe 7→1 速度 7 倍效果不变；C768L12「默秒全（呼吸+辅音齿音电流声）」；fastscan PQ128 有损不采纳。
16. https://github.com/RVC-Project/Retrieval-based-Voice-Conversion-WebUI/wiki/faiss%20tuning%20TIPS — 索引内部：`index_factory(256, "IVF%s,Flat" % n_ivf)`，`n_ivf = N//39`，`n_probe = int(n_ivf**0.3)`；给出 `IVF1024,PQ128x4fs,RFlat` 与 α-query expansion（alpha=3）的代码。
17. https://github.com/RVC-Project/Retrieval-based-Voice-Conversion-WebUI/wiki/Instructions%20and%20tips%20for%20RVC%20training — 预处理细节：静音切 `max_sil_kept=5` 秒、每 4 秒切+0.3 秒重叠、f0 存 `2a_f0`、量化存 `2b-f0nsf`（1–255）、HuBERT 256 维存 `3_feature256`；默认加载 `pretrained/f0G40k.pth`。
18. https://cdn.jsdelivr.net/gh/RVC-Project/Retrieval-based-Voice-Conversion-WebUI@v2.2.231006/infer/modules/vc/pipeline.py — **源码确证**：L96-98 `f0_min=50 / f0_max=1100`；L177-183 量化到 1–255 且 `>255 → 255`；L236-242 top8 加权 `weight=(1/score)^2`；L221/248/260 `protect<0.5` 才启用清音保护分支；L443-448 `rms_mix_rate` 与 `librosa.resample`。
19. https://cdn.jsdelivr.net/gh/RVC-Project/Retrieval-based-Voice-Conversion-WebUI@v2.2.231006/infer/lib/infer_pack/models.py — **源码确证**：L43/L97 `self.emb_pitch = nn.Embedding(256, hidden_channels)  # pitch 256`，即音高 token 硬上限 255。
20. https://cdn.jsdelivr.net/gh/RVC-Project/Retrieval-based-Voice-Conversion-WebUI@v2.2.231006/infer-web.py — **默认值权威**：L852 rms_mix_rate 0.25、L861 protect 0.33、L871 filter_radius 3、L879 index_rate 0.75、L828 f0method 默认 rmvpe；以及 protect 滑条的完整中文 label。
21. https://cdn.jsdelivr.net/gh/RVC-Project/Retrieval-based-Voice-Conversion-WebUI@v2.2.231006/infer/lib/rmvpe.py — **源码确证**：L566 `cents_mapping = 20*np.arange(360)+1997.3794`，360 个 bin、20 cent 步长 → 理论上限 ≈2005 Hz；L504 `128, 16000, 1024, 160` 即 16 kHz/hop 160（10 ms）；`infer_from_audio(x, thred=0.03)`。
22. https://cdn.jsdelivr.net/gh/RVC-Project/Retrieval-based-Voice-Conversion-WebUI@v2.2.231006/infer/modules/train/extract/extract_f0_print.py — 训练侧 f0 提取同样是 `f0_max=1100.0 / f0_min=50.0`，所以**推理侧改了要连训练侧一起改**。
23. https://cdn.jsdelivr.net/gh/RVC-Project/Retrieval-based-Voice-Conversion-WebUI@v2.2.231006/configs/v2/32k.json 与 .../v2/48k.json — vocoder 配置：32k 是 `upsample_rates=[10,8,2,2]`、mel 80 通道、hop 320；48k 是 `[12,10,2,2]`、mel 128 通道、hop 480；两者 batch_size 都是 4。

### so-vits-svc

24. https://github.com/svc-develop-team/so-vits-svc/issues/35 — 高音失真：对话数据训出的模型正常音域好、高音严重失真；换角色歌声数据但 UVR demucs/karaoke 去伴奏后质量不够，训练后「严重的电流声」。
25. https://github.com/svc-develop-team/so-vits-svc/issues/93 — 高音断音/沙哑/跑调，答复：「设置输入 f0 的最大值和最小值，造成这个现象的原因大概率是你的模型不支持高音」。
26. https://github.com/svc-develop-team/so-vits-svc/issues/55 — 40 秒数据集 → 推理严重噪音；社区下限 15 min。
27. https://cdn.jsdelivr.net/gh/svc-develop-team/so-vits-svc@4.1-Stable/inference_main.py — **CLI help 原文**：`-shd/--shallow_diffusion`「使用后可解决一部分电音问题」；`-ks` 扩散步数默认 100；`-ns` 噪声 0.4；`-ft` f0 过滤阈值 0.05「降低该值可减少跑调概率，但会增加哑音」；`-eak` 增强器适应更高音域；`-sd` 切片 −40/干声 −50；`-a` 歌声不要开（会严重跑调）。

### GPT-SoVITS

28. https://github.com/RVC-Boss/GPT-SoVITS/issues/2246 — **任务点名的「用 RVC 二次过一遍降电音」**。原话：把 GSV 输出用目标音色的 RVC 过一遍，电音和音质恢复到 v2 水平，v3 的情感优势保留；「即使 v3 的采样给到最低的 4，过一遍 RVC 后也能显著抑制电音」。附演示视频 BV1q3ZCYqEFY。
29. https://github.com/RVC-Boss/GPT-SoVITS/issues/2136 — V2 vs V3 电音对比最详细的一帖：V3 电音更重、音色前后会变；采样步数从 4 试到 128 仍偶发电音（128 步仍「隔几个词电一下」）；32 步对微调模型够用；**V3 的 GPT + v2 的 SoVITS 混搭效果更好**；也有反例说 v3 电音更弱但节奏更差。
30. https://github.com/RVC-Boss/GPT-SoVITS/issues/2383 — V4 电音：训练 2 轮回和 20 轮、100 步到几十万步「效果一模一样」，即步数与电音无关；**磁性男声电音尤其严重，女声尚可**；采样 32/64/128 + 超分全试无效。
31. https://github.com/RVC-Boss/GPT-SoVITS/issues/2389 — 跳过 CFM 第一步（`cfg_zero_skip=1`）能减少杂音，总步数越少越明显；给了 `models.py` 的完整 patch 代码；但也说明「多跳一步就不能正常生成语音」。
32. https://github.com/RVC-Boss/GPT-SoVITS/issues/2466 — 从零训 v2ProPlus 的电音根因排查：谐波间杂音过多、高频噪声多、谐波不连续；RVC-Boss 给出自己的达标数字（7000 h / 50 epoch / fp32 / mel loss <19 / 频谱到 16k）。
33. https://github.com/RVC-Boss/GPT-SoVITS/issues/2296 — 粗颗粒噪音；用 UVR5（6_HP-Karaokey-UVR）二次清洗人声会让人声「忽远忽近」，**这条说明别拿分离模型当降噪器反复过**。
34. https://github.com/RVC-Boss/GPT-SoVITS/issues/516 — 参考音频长度实测：**5 秒正常，8 秒出现参考音频泄漏**（把参考文本念出来）。
35. https://github.com/RVC-Boss/GPT-SoVITS/issues/2053 — v3 电音比 v2 弱但韵律更差；解答给出混搭方案「v2 的 gpt + v3 的 s2」。
36. https://cdn.jsdelivr.net/gh/RVC-Boss/GPT-SoVITS@main/docs/cn/README.md — **官方版本说明**：V4「修复了 V3 版本中由于非整数倍上采样导致的金属音问题，并原生输出 48kHz」；V3 仅原生 24 kHz（所以闷，要 AP_BWE 24k→48k 超分）；V2「对低音质参考音频（高频严重缺失、听着很闷）合成出来音质更好」。
37. https://cdn.jsdelivr.net/gh/RVC-Boss/GPT-SoVITS@main/GPT_SoVITS/inference_webui.py — **默认值与 UI 文案**：`sample_steps` V3 默认 32 / V4 默认 8，label「采样步数,如果觉得电,提高试试,如果觉得慢,降低试试」；top_k 15 / top_p 1 / temperature 1；`repetition_penalty=1.35`；参考音频 label 原文（微调模型参考音频要全部落在训练集音色内）。
38. https://cdn.jsdelivr.net/gh/RVC-Boss/GPT-SoVITS@main/api_v2.py — API 侧同参数默认值，含 `sample_steps: 32`、`super_sampling: False`、`text_split_method: cut5`。

### 扩散 / 声码器 / 第三方

39. https://github.com/CNChTu/Diffusion-SVC/issues/36 — **声码器音域上限的直接证据**：高音 F5 以上「虚弱，音量低、附带电音」；答复「社区声码器普遍认为上限就在 G5 附近」，换 fish-diff 的声码器可到 1200 Hz。
40. https://docs.applio.org/reference/architecture/ — RVC 信号链权威描述：16 kHz 分析、FAISS 取 8 近邻、`Search Feature Ratio` 是混合系数**不是邻居数**、`protect` 低于 0.5 才走保护分支、pitch 按 `2^(semitones/12)` 缩放。
41. https://docs.applio.org/getting-started/inference/ — 「Improve a poor result」对照表：robotic/unstable pitch → 核 embedder 与 speaker ID、比 f0 方法；harsh consonants/breaths → protect 低于 0.5；distortion → 查输入削波与增益。以及 220 Hz +12 半音 = 440 Hz 的换算示例。
42. https://docs.applio.org/getting-started/pretrained/ — 48 kHz 底模不能用于 40 kHz 实验；「没有固定时长或 epoch 数能保证好的底模」。
43. https://ffmpeg.org/ffmpeg-filters.html + 本机 `ffmpeg -h filter=...` — `equalizer`(f/t/w/g)、`deesser`(i/m/f/s)、`afftdn`(nr 0.01–97 默认 12、nf −80~−20 默认 −50)、`alimiter`(level_in/out、limit 0.0625–1、attack 0.1–80 默认 5、release 1–8000 默认 50)、`anlmdn` 的参数区间与默认值。
44. https://www.celemony.com/en/melodyne/what-is-melodyne — Melodyne 是 note-based 编辑（逐个 blob 操作），定位是修音高/时值，不是修音色。

---

## 附：本机复现脚本

- `C:\QQAgent\_research\comb_gate.py` — 谐波梳状门控降金属感（实测 +1.63 dB @ gap_gain 0.15）
- `C:\QQAgent\_research\specsub.py` — 谱减法（实测会伤谐波，仅作反例）
- `C:\QQAgent\_research\ghtml.py` / `gh.py` / `bing.py` — 抓取工具链

### 一句话行动顺序

1. 先查是不是 f0 饱和：算一下你的最高音是否 >1100 Hz（C#6）。是 → 改 `f0_max=1600`（训练+推理两侧）。
2. 再查训练集音域：有没有连续覆盖到目标最高音。没有 → ±2~4 半音 pitch shift 只补高音段。
3. 再查金属音是不是数据来的：把训练集里带伴奏残留/和声/混响的踢掉，48k 退 40k，epoch 降到 100 以内。
4. 再调推理：`protect` 0.33→0.25，`index_rate` 0.75→0.5，`rms_mix_rate` 0.25→0.5。
5. 最后后处理：ffmpeg EQ+de-ess+limiter 链，必要时 `comb_gate.py --gap-gain 0.15`。
6. GPT-SoVITS 用户：`sample_steps` 8→32，或直接按 #2246 拿 RVC 过一遍。
