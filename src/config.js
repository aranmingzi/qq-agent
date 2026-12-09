// 配置管理：data/config.json，UI 可写。所有字段都有默认值。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PERSONAS } from './personas.js';
import { readJsonDetailed } from './json-store.js';
import { writeJsonAtomic } from './atomic-write.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');
// 测试/便携场景可重定向数据目录
export const DATA_DIR = process.env.QQ_AGENT_DATA_DIR || path.join(ROOT, 'data');
export const CONFIG_FILE = path.join(DATA_DIR, 'config.json');

/**
 * 引擎根目录：rvc / svc / ddsp-svc / diffsinger 系列 / gpt-sovits 系列 / songs / background_music。
 *
 * 为什么要单独拎一个根：版本化安装之后，程序目录是 `<安装根>/versions/<版本>/app`，
 * **升级一版就换一个目录**。引擎合计约 47GB（含三个 Python 环境 + 模型权重），
 * 不可能每升一版复制一份；之前的做法是往「当前版本目录」里建 junction，
 * 结果每次升级都要人工补一遍 —— 忘了就是「重启后语音、唱歌全哑」，
 * 而日志里只会写「找不到 Python」，看起来像引擎坏了。
 *
 * 现在引擎统一放在安装根下的共享目录 `<安装根>/engines`，所有版本共用，
 * 升级只换 app 目录，引擎原地不动。
 *
 * 优先级：QQAGENT_ENGINE_ROOT（launcher 注入）> `<安装根>/engines`（真的存在才用）> 程序目录。
 * 「安装根」先认 QQAGENT_INSTALL_ROOT，没有就从程序目录形状反推
 * （`<安装根>/versions/<版本>/app`），这样绕过启动器直接双击 exe 也能找到引擎。
 * 开发树不设任何变量时 ENGINE_ROOT === ROOT，行为与从前完全一致。
 */
function resolveEngineRoot() {
  const explicit = String(process.env.QQAGENT_ENGINE_ROOT || '').trim();
  if (explicit) return path.resolve(explicit);
  const bases = [];
  const installRoot = String(process.env.QQAGENT_INSTALL_ROOT || '').trim();
  if (installRoot) bases.push(installRoot);
  // 环境变量缺失时（直接双击 runtime\electron\QQ Agent.exe、没经过 launcher，
  // 或 /api/restart 走 Electron app.relaunch 换进程）从目录形状反推安装根：
  //   ROOT = <安装根>/versions/<版本>/app
  // 只认这个精确形状；开发树（C:\QQAgent）反推不出来，自然回退 ROOT。
  // 少了这一步，绕过启动器启动时 ENGINE_ROOT 会落回版本目录，
  // 又变成「找不到 Python」，等于把这次的 bug 重新引回来。
  const versionDir = path.dirname(ROOT);
  const versionsDir = path.dirname(versionDir);
  const looksVersioned =
    path.basename(ROOT).toLowerCase() === 'app' &&
    path.basename(versionsDir).toLowerCase() === 'versions';
  if (looksVersioned) bases.push(path.dirname(versionsDir));
  for (const base of bases) {
    const shared = path.join(base, 'engines');
    try {
      if (fs.statSync(shared).isDirectory()) return shared;
    } catch { /* 这个候选没有共享引擎目录：看下一个 */ }
  }
  return ROOT;
}
export const ENGINE_ROOT = resolveEngineRoot();

/**
 * config.json 的 schema 版本（2026-10-26）。
 *
 * 以前这个文件没有版本概念：字段改名/搬家只能靠"读的时候猜"（比如 `?? 默认值`），
 * 猜错了就是静默降级 —— 和密钥掩码被回写覆盖是同一类事故。
 * 现在：没有 `schema` 字段的旧文件视为 0，逐级跑到当前版本；
 * 读到**比自己新**的版本说明程序比配置旧，要喊出来（否则新字段会被老程序悄悄丢掉）。
 */
export const CONFIG_SCHEMA = 1;

export const DEFAULT_CONFIG = {
  schema: CONFIG_SCHEMA,
  // OpenAI 兼容 API（必填才能跑）
  api: {
    baseUrl: 'http://127.0.0.1:8787/v1',   // 例如本机 buddy2api 网关或任何 OpenAI 兼容端点
    apiKey: '',
    model: '',                              // UI 里选择/填写
    complexModel: '',                       // 复杂任务可选的更强模型
    routing: {
      enabled: true,
      auto: true,
      allowModelEscalation: true
    },
    provider: '',                           // 当前模型所属提供商（多提供商目录的选中项）
    vision: true,                           // 模型是否支持图片输入（关掉则移除看图工具）
    temperature: 0.8,
    maxRounds: 6,                           // 单次运行的最多工具轮数
    thinkingMode: 'auto',                    // auto=正常开思考，被截断时自动改走"不思考"兜底；off=从不发思考
    maxOutputTokens: 1200,                   // 普通聊天单次模型调用的输出上限（推理模型的思考也计入此额度）
    complexMaxOutputTokens: 4000,            // 复杂任务模型单次调用的输出上限（写代码/推理这类要留足思考）
    timeoutMs: 180000,
    // ── 上下文窗口感知（2026-10-31）────────────────────────────────
    // 在这之前全仓上限都是**字符数**，没人知道模型窗口多大。三个新字段：
    //   contextWindow: 模型窗口 token 数。0 = 不知道（会先问 /models，还拿不到就按
    //                  128K 估，且**只警告不压缩**）。手配优先于自动探测——
    //                  /models 返回的窗口字段各家五花八门，不一定可信。
    //   charsPerToken: 字符→token 的换算倍率。本仓中文为主，实测 1 字 ≈ 1 token
    //                  （data/sessions 里 calls===1 的 13 个样本校准，见 src/token-meter.js）。
    //   compactThreshold: 用量到窗口的这个比例才动手清理工具结果。0.82 借 AstrBot 实测值。
    contextWindow: 0,
    charsPerToken: 1.0,
    compactThreshold: 0.82,
    //   contextProbeFloor: 探模型窗口的门槛（token）。低于这个量级的轮次不去 /models
    //                  探窗口 —— 探测是一次额外 HTTP，走的是回复链路，而真机 p90
    //                  单次 prompt 才 1.5 万 token，探了也用不上（详见 token-meter.js）。
    contextProbeFloor: 32000,
    // 旁路整理用模型（往事摘要/事实抽取/记忆整理/反思）。留空 = 沿用 model，行为完全不变。
    // 对齐 Letta 的 sleep-time agent：整理活儿可以换更便宜或更强的模型，
    // 反正它不在用户等回复的链路上。
    utilityModel: '',
    // 展示用单价（元 / 百万 token），不参与任何请求
    priceInputPerM: 0,
    priceOutputPerM: 0
  },
  // 出站网络：海外域名走代理、国内直连（见 src/net-proxy.js）。
  // 留空 = 先读环境变量，再自动探测本机常见代理端口（7897/7890/10809/10808/2080）。
  // ⚠️ proxyHosts 留空表示用内置名单；写成数组就**整体替换**，不是追加。
  net: {
    enabled: true,
    proxyUrl: '',
    proxyHosts: []
  },
  // 多提供商模型目录（设置页手动维护）
  providers: [],
  providersSourceYaml: '',
  providersImported: true,
  // 联网搜索
  //   provider: 'auto'      = 有 AnySearch key 就用它，失败自动回退 Bing（推荐）
  //             'anysearch' = 只用 AnySearch（需配置 key，结果更全）
  //             'bing'      = 只用 Bing 网页抓取（无需 key）
  webSearch: {
    enabled: true,
    provider: 'auto',
    searchUrl: 'https://cn.bing.com/search',
    maxResults: 6,
    // AnySearch 的 API key（可选；也可用环境变量 ANYSEARCH_API_KEY / _2 注入，env 优先）
    // 支持多个 key 轮换：某个 key 返回 429 时自动换下一个
    anysearchKeys: []
  },
  // 安全例外（默认全部关闭）
  security: {
    allowPrivateImageHosts: false           // true 时图片下载允许内网地址（仅本地测试/自建图床）
  },
  // 识图模式：native=主模型原生多模态；qwen=独立 Qwen-VL 分析后把文字交给主模型
  vision: {
    mode: 'native',
    // GIF 动图拆成几张静帧再交给视觉模型（0 = 不拆，原样发 image/gif）。
    // 模型只吃 jpeg/png/webp，QQ 的动图表情/转发动图几乎全是 GIF，不拆就是「看不见」。
    // 3 帧够表现动作前/中/后；每多一帧就多一份视觉 token，且容易让模型当成张数更多的图。
    gifFrames: 3,
    // 通道选择（见 src/vision-client.js 顶部）：auto = 表情包走 deepseek、其余走千问。
    // 两家各有硬伤：deepseek 便宜快但小字 OCR 弱；千问小字准但跨帧比较会编。
    route: 'auto',
    qwen: {
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKey: '',
      model: 'qwen3-vl-plus',
      timeoutMs: 60000,
      maxTokens: 1200,
      maxImages: 4
    },
    deepseek: {
      enabled: true,
      baseUrl: 'https://api.deepseek.com',
      // 留空 = 复用 providers 里 api.deepseek.com 那把 Key（不把密钥复制成两份）。
      apiKey: '',
      model: 'deepseek-flash',
      timeoutMs: 30000,
      // 识图输出本来就压到 120 字，400 够用。
      // ⚠️ 必须靠 thinking-dialect 关思考，否则这点预算会被思维链吃光、正文空。
      maxTokens: 400,
      // low = 缩到 512×512（更省更糊）；auto = 原图
      detail: 'auto'
    }
  },
  // 语音（文字转语音发 QQ 语音消息）。apiKey 留空 = 用 vision.qwen 那把 DashScope Key。
  audio: {
    enabled: true,
    apiKey: '',
    baseUrl: 'https://dashscope.aliyuncs.com/api/v1',
    model: 'qwen-audio-3.0-tts-plus',
    voice: '',                 // 留空 = 用该模型的默认音色（plus → longanlingxin）
    instruction: '',          // 默认语气/情绪指令（qwen-audio-3.0-tts 用 instruction；留空不指定）
    format: 'wav',             // 无损 wav：避免 mp3→RVC→mp3 的多重有损，QQ 端再转 silk
    maxChars: 150,             // 单条语音最多合成多少字（超出截断）
    timeoutMs: 60000,
    sendAsBase64: false,       // true = 以 base64 内联发给协议端（NapCat 在另一台机器时用）
    transcodeFormat: 'mp3',    // 收语音时让协议端转成什么格式再送去识别（NapCat get_record out_format）
    // 角色本音：默认用谁的声音说话（GPT-SoVITS 本地微调模型）
    //   可选 hutao / nahida / sparkle / liuying / furina / ayaka，见 src/gpt-sovits.js 的 GSV_VOICES。
    //   ★ 这是「设置 → 语音音色 → 角色本音」选的那一个，是实际发声音色的唯一真相源。
    //     gsvAllowModelPick=false（默认）时模型传的 voice 会被忽略，避免音色自己乱跳。
    gsvVoice: 'hutao',
    // 允许模型在单次回复里临时换音色（传了 voice 就用它的）。
    //   false = 上面 gsvVoice 说了算 —— 设置里选了谁，就一直是谁；这是默认，符合直觉。
    //   true  = 模型可以按语境换人（比如"模仿胡桃说话"），但容易导致音色乱跳。
    gsvAllowModelPick: false,
    // 角色本音服务（api_v2.py，127.0.0.1:9880）没在跑时，发语音前自动拉起。
    //   ★ 关掉这项的后果：服务没开 → 所有音色都静默降级成千问 TTS →
    //     换哪个音色听起来都一样，看着像"切换不生效"。
    gsvAutoStart: true,
    // 随语气自动调速（src/prosody.js）：按标点/语气词给语速乘一个 0.88~1.26 的倍率。
    //   ★ 关掉它的后果：每个音色一个固定语速 —— 同一句话"好呀～"和"快点！！"念出来
    //     节奏完全一样，听久了像播报。这是声音层面的机器感，比措辞更难被发现。
    //   基准速度仍由音色决定（如神里绫华 1.15），这里只做乘法；工具里手动传 speed 时不介入。
    prosodyAuto: true,
    // 人声后处理链（src/voice-postchain.js）：合成出口统一过
    // highpass→降噪→去齿音→3kHz 提亮，把不同来源的音色频谱对齐；响度由
    // voice-postchain.js 里的确定性峰值归一负责（-1.5 dBFS）。学自小鱼训练工程的
    // 合成出口链，但**去掉了 loudnorm**：ffmpeg n4.3.2 的 loudnorm 在短语音上会把
    // LRA 测成 0 然后反向衰减 20dB（2026-11-08 真机事故，约 1/3 的语音条几乎没声）。
    // false = 完全关掉（裸 16k 直发）。
    postChain: true,
    // 真人聊天参考音频（src/chat-refs.js）：合成时随机挑一条真人口语片段（经 RVC
    // 换成角色音色）当参考，而不是那条字正腔圆的游戏台词。
    //   ★ 为什么这一项最关键：GPT-SoVITS 的参考音频**同时**决定音色和韵律。台词参考
    //     是演员在演、句子完整、每个字都咬得死，模型会把这份"念"的节奏一起学走 ——
    //     这是"AI 味"最大的来源，比参数、音质、换多贵的 TTS 都更明显。
    //     聊天参考保留了真人的停顿和语气起伏：节奏来自人，音色来自角色。
    //   关闭后完全退回旧行为（台词参考），音色不会有任何变化。
    chatRefs: true,
    // 每句都换会让音色在两套韵律之间跳；隔几句换一次反而更像人。
    // 0 = 永远不用聊天参考（等同 chatRefs:false），1 = 每句都用。
    chatRefProbability: 0.85,
    // 聊天参考配套的韵律参数（src/gpt-sovits.js 的 chatRefTune）。
    //
    //   ★ 默认关闭，而且 reasons 值得记下来 —— 这是一条被实测推翻的假设。
    //     在**裸合成**上（不过后处理链）压温度确实有效：
    //       台词参考+默认 0.371 / 台词参考+temp0.58 0.313 / 聊天参考+默认 0.268 /
    //       聊天参考+temp0.58 0.157
    //     但真实链路在 gsvSpeak 出口还有 voice-postchain（降噪/去齿音/峰值归一），
    //     它本身就在压动态范围。两件事叠加就**压过头**：
    //       端到端 n=6  聊天参考+默认 0.240（dyn 0.90、dens 0.134）
    //                   聊天参考+temp0.58 0.343（dyn 0.75 ← 真人 0.93，明显过平）
    //     端到端网格扫 temp 0.74~1.00 × frag 0.10~0.30，**全部不如默认**：
    //       1.00/0.30 → 0.267 ★   0.82/0.20 → 0.288   0.90/0.20 → 0.293
    //       0.90/0.10 → 0.372      0.74/0.10 → 0.370
    //     结论：聊天参考已经把收益拿到了，参数再动只会把 dyn 压穿。
    //     留着开关是因为换个音色/换条后处理链，最优值可能不同 —— 但改之前必须
    //     用**端到端**口径复测（_scratch/ab-node3.mjs + measure-node3.py），
    //     不要拿裸合成的数字当依据。
    chatRefTune: false,           // true = 追加下面两个参数（默认不下发）
    chatRefTemperature: 1.0,      // 裸合成上 0.58 最优；含后处理时 1.0 最优
    chatRefFragmentInterval: 0.3, // 裸合成上 0.10 最优；含后处理时 0.30 最优
    // 哪些音色**不吃**聊天参考。
    //
    //   ★ 2026-11-10 八角色统一重测（原名单 ['nahida','ayaka','xiadie']）。
    //     判据：g = 官方参考余弦 − chat 参考余弦，σ = 该角色 GT 簇 LOO 余弦 sd。
    //     逐句随机换参考时音色是"整段跳过去再跳回来"，跳幅就是 g、跟 p 无关：
    //       hutao  0.026 = 0.3σ                    → 听不出，保留
    //       liuying 0.079 = 1.6σ  robin 0.125 = 2.1σ
    //       xiadie 0.273 = 3.5σ   sparkle 0.210 = 3.8σ  march7 0.188 = 4.0σ
    //       nahida 0.270 = 5.6σ   ayaka 0.268 = 6.8σ    → 明显换人，关
    //     实机 n=8 配对 t：hutao 2.1 / liuying 6.5 / robin 17.2，后两个是真差。
    //     ⚠️ 必须按**线上真实会用到的条目**算：pickChatRef() 无情绪走
    //     DEFAULT_CATS=['filler','chat'] 优先 filler，不是 8 条全池平均。
    //     按全池平均算会低估 g 0.01~0.05，把 liuying/robin 误判成"白拿"。
    //     名单只剩 hutao 后 p 可开大（p=.85：音色 0.812 / 韵律 +0.032 / 最大损失 0.022 = 0.3σ）。
    //     数据链：docs/语音-chat参考决策-8角色-2026-11-10.md。
    // 想全开：chatRefVoiceOff: []。
    //
    // ★ 2026-11-13 起默认全开。上面那组 σ 是在**旧池**（真人播客经 RVC 换声）上测的：
    //   参考音频 vs 官方质心余弦只有 0.539~0.788，f0 差 0.05~7.73 半音 ——
    //   参考本身就是"半个别人"，所以 7 个角色越界是必然的。
    //   现在池子换成了 B 站角色原声（同 CV，已过说话人筛选 + 滑窗纯度 + ASR），
    //   实测余弦 0.781~0.888（均值 0.649→0.851，+31%），f0 差中位 1.96→0.93 半音。
    //   参考音频本身不再带偏音色，这份名单就没有存在的理由了。
    //   数据链：docs/chat-refs重建-2026-11-13.md。
    chatRefVoiceOff: [],
    // 人味层（src/voice-humanize.js）：合成出口补一口气、把 7kHz 以上压一点、首尾做淡入淡出。
    //   ★ 关掉它的后果：开口是"啪"一下从第一个字开始、说完立刻断 —— 这是"AI 在念"
    //     最明显的两个特征，换多贵的 TTS 都一样。
    //   概率是逐条掷的：同一句话两次发出来不完全一样，这一点本身也像真人。
    humanize: {
      enabled: true,
      breathProbability: 0.5,   // 开头吸气的概率（0=永不，1=每条都吸）
      exhaleProbability: 0.25,  // 句尾带一点呼气的概率
      breathDb: -26,            // 吸气音量（dBFS），再大就像对着麦克风吹气
      exhaleDb: -31,
      leadMs: 200,              // 开头留白（吸气占掉的时间）
      tailMs: 450,              // 结尾额外留白（让呼气散完）
      warmthDb: -1.5,           // 7.2kHz 以上压多少，负值=更暖、更不像电容麦
      fadeInMs: 6,
      fadeOutMs: 24,
      minSeconds: 0.35,         // 比这短的（"嗯""在"）什么都不加
      textureMinSeconds: 0.7,   // 比这短的不呼吸，只做淡入淡出
      maxSeconds: 60            // 超长的不加，避免一顿一顿
    },
    // ── 按语境换语气（src/voice-delivery.js）──────────────────────────────
    // 把「此刻情绪」翻译成一次合成的**表演参数**：参考音频 + 语速偏置 + 韵律参数
    //   + 给模型看的一句写法提示。以前发语音的语气完全靠模型自由发挥，结果是
    //   同一个音色在开心/难过/生气时听起来一模一样，流萤那 6 条情绪参考音频
    //   几乎没被真正切过（模型不知道参考音频标签长什么样）。
    //   ★ 关掉它的后果：回到"模型自己写一句 style"，音色不换、参数不动。
    toneAuto: true,
    // 情绪参考音频的取舍口径（2026-11-08）：
    //   'measured'（默认）= 只用实测比【默认】参考更像本音的那几条（白名单见
    //                       src/gpt-sovits.js 的 EMOTION_REF_ALLOWLIST，含逐条 margin 数据）；
    //   'all'      = 老行为，情绪命中就换参考。实测 45 条里 23 条不如默认条 →
    //                "除了胡桃都不像本音"的主因，别轻易开回去；
    //   'off'      = 全程用【默认】参考，只靠参数调语气（最稳，但情绪起伏变弱）。
    toneRefMode: 'measured',
    // 情绪强度 0~1.5。0 = 完全按老样子（等于关），1 = 正常，1.5 = 演得夸张些。
    // 情绪底色低（mood.score ≤ 39）时会自动收敛 20%，免得"刚被怼完还笑得跟没事一样"。
    toneStrength: 1,
    // 是否把 temperature / top_k / top_p / fragment_interval / repetition_penalty
    // 一起下发给 api_v2。关掉 = 只用 speed_factor（老行为），出爆音时可以一键回退。
    toneParams: true,
    // ── 合成速度/可复现（api_v2 的 sample_steps 与 seed）────────────────────
    // CFM 扩散步数。32 = 官方默认；调低合成更快、单调音质下降，调高更慢更稳。
    //   ★ 只对 v4 音色生效（hutao / nahida / furina / ayaka / 流萤）。
    //     流萤 2026-11-12 已从 v2ProPlus 换成整合包 v4 LoRA（firefly-e50.ckpt +
    //     firefly_e10_s4420_l32.pth），这个值**现在对流萤生效**。
    //     花火（sparkle）仍是 v2ProPlus，走另一条解码路径，对它完全没作用 ——
    //     切到花火觉得"调了没反应"是这个原因，不是坏了。
    //   ★ 另有一条更高优先的来源：整合包按情绪给的步数（emotions[emo].sampleSteps，
    //     开心/中立 16、中立谨慎/一点悲伤 32）。这里显式配了非 32 的值就以这里为准，
    //     = 32（或不配）时才用情绪自带的。见 gpt-sovits.js buildTtsQuery 的 sample_steps 段。
    //   改之前先跑 node rvc/train/bench_gsv.mjs --voice=<音色> 量一下耗时/RTF/音质，别凭感觉定。
    //   ★ 2026-11-12 实测（RTX 3050 Laptop 4GB / v4 liuying）：32 步一句 14 字要
    //     26~58s，而且经常直接把引擎打崩（onnxruntime BFCArena 申请 196MB 失败 →
    //     400 / 连接重置）；10 步稳定 5~6s，音质损失可接受。所以默认从 32 改 10。
    //     想要更高质量自己调回 16~20（每 +1 步约 +0.4s/句）。
    gsvSampleSteps: 10,
    // 情绪预设步数的安全上限。整合包作者给「中立谨慎/一点悲伤」标的是 32 步，
    // 但这台 4GB 卡上 32 步会把引擎打到 OOM（见上条实测），所以默认封顶 16：
    // 情绪预设（16/16/32/32）实际下发成 16/16/16/16。
    // 换了大显存卡想听满血 32 步：设 32 或更大即可。
    gsvStepsCap: 16,
    // 随机种子。-1 = 每次随机（当前行为，同一句话听感会略有不同）。
    //   固定成某个整数 = 同句同参数出同一条音频，方便 A/B 和复现"这条怎么念成这样"。
    gsvSeed: -1,
    // RVC 音色转换（本地 Python 服务）：把 TTS 的声音换成训练好的自定义音色
    //   服务端脚本 rvc\\rvc_service.py；改完设置需要重启 RVC 服务（或整机重启 QQ Agent）
    rvc: {
      enabled: false,            // 打开后 send_voice 会先过 RVC 再发
      autoStart: true,           // 没在跑就自动拉起 Python 服务
      url: 'http://127.0.0.1:3211',
      model: '',                  // rvc\\models 里的模型名（不带 .pth）；留空 = 自动检测（优先 hutao）
      device: 'auto',            // auto / cpu:0 / cuda:0
      f0upKey: 0,                // 升降调半音数（男声→女声常用 +12）
      method: 'rmvpe',           // rmvpe / harvest / pm / crepe
      timeoutMs: 180000,         // 单次转换超时
      startTimeoutMs: 150000,    // 启动并加载模型的等待上限
      fallbackToRaw: true,       // RVC 失败就用 TTS 原始音色发出去
      protect: 0.5,              // 0~0.5，越大越保留清辅音/呼吸声（活人感）
      enhance: 1.0,              // 人声后处理强度：压掉声码器编造的超高频，减金属感
      silk: true,                // true=对输出做 SILK 预适配（16kHz+预加重），缓解 QQ 语音模糊；听感不满意可关
      preferOverGsv: false       // true=说话不用 GPT-SoVITS 角色本音，统一走「TTS→RVC」（知更鸟没 GSV 模型时用）
    },
    // DDSP-SVC 歌声转换（知更鸟）：把唱歌干声换成角色音色，比 RVC 更像原唱
    //   服务端 ddsp-svc/ddsp_service.py；模型 ddsp-svc/models/<名字>/
    ddsp: {
      enabled: false,            // 打开后唱歌（歌词/翻唱）优先走 DDSP
      autoStart: true,           // 没在跑就自动拉起 Python 服务
      // ★ 3213 是 Seed-VC（零样本换声）。DDSP 曾经也默认 3213，两个服务同时开着时
      // 请求会打到错误的服务上，失败信息还像「模型没加载」。DDSP 固定 3214。
      url: 'http://127.0.0.1:3214',
      model: 'zhigengniao',      // ddsp-svc/models 里的目录名
      device: 'auto',            // auto / cpu / cuda:0
      steps: 20,                 // RectifiedFlow 采样步数（越大越细，越慢）
      maxSeconds: 240,           // 单次转换最长音频
      timeoutMs: 600000,
      startTimeoutMs: 180000
    },
    // 唱歌（歌词真唱走 DiffSinger；原曲翻唱走 route_a + RVC/DDSP）
    svc: {
      singDry: false,            // 「唱：歌词」默认带伴奏；true=只要干声（群友说「清唱/别加伴奏」时才用）
      coverDry: false,           // 按原曲翻唱默认混伴奏（成品）；true=只要干声
      // 原曲翻唱的人声分离后端（route_a.py --separator）。四个值以外 route_a 会直接退出码 2，
      // 归一化在 svc-voice.js::svcConfig()，非法值回落 htdemucs。
      //   htdemucs    Meta Demucs v4 混合版，默认，速度正常（约 1× 实时）
      //   htdemucs_ft 微调版，人声更干净但慢约 4 倍
      //   mdx_kim     UVR MDX-Net「Kim Vocal 2」，密集编曲人声泄漏更少（audio-separator）
      //   mdx_vocft   UVR MDX-NET Voc_FT，同上，风格不同
      separator: 'htdemucs',
      // Demucs 位移平均次数（--shifts）：1=原速；2=更干净但耗时 ×2。
      // 合成混音实测 SI-SDR 29.92dB（1）→ 31.25dB（2）。伴奏一直盖着人声的密集编曲
      // 值得开 2；普通流行歌 1 就够，别为了 1.3dB 让每首歌多等一倍时间。
      sepShifts: 1,
      // 没有旋律来源（曲库没原曲、旋律库没谱、群友也没发音频）时，还让不让唱。
      // false=不唱（如实说「没有调我不乱唱，发段音频或哼一句」）—— 现编的调听着就是乱唱；
      // true=用算法现编的旋律唱，并在回执里说明「调是我现编的」。
      allowImprovise: false,
      // 默认曲目：群友只说「唱首歌」「你来一首」但没点名唱哪首时，就唱这首。
      // 填的是歌名（不是文件路径），必须在曲库（songs/raw 或点歌台缓存）里能查到；
      // 留空 = 老行为（反问对方唱什么）。
      defaultSong: '我的悲伤是token做的',
      vcEngine: 'rvc',           // 唱歌换音色引擎：rvc / ddsp
      // ── 清亮度（2026-11-12 加）──
      // 用户反馈「音色不够清亮」：RVC 出来的干声 2–6k 偏低、400–800Hz 偏多，混上伴奏就糊。
      // 这三个值直接透传给 route_a 的人声整形：mud=420Hz 衰减，presence=4.2k(+半量 6.5k)，air=9.5k。
      // 齿音刺耳就把 air 调到 0.5~1；嫌闷就把 presence 加到 4（再往上会像收音机）。
      vocalMud: -3,              // 420Hz 浑音（dB，负=削）
      vocalPresence: 3,          // 4.2kHz 明亮度（dB）
      vocalAir: 2,               // 9.5kHz 空气感（dB）
      // 音域适配（2026-11-12）：胡桃这类女声 RVC 模型的稳定发声上限实测≈466Hz（A#4），
      // 源曲顶到 640Hz 时输出只跟到 542Hz、有声帧 84%→67%、6k 以上 +45% —— 听感就是
      // 「高音上不去、发哑」。打开后：p90 超上限就整首降调（最多 maxDown 个半音），
      // 剩下零星越界的音折一个八度（真人换假声的同一招）。数据见 docs/高音-2026-11-12.md。
      autoKey: true,             // false = 老行为（原样顶上去）
      topHz: 0,                  // 0 = 用内置实测值；换音色模型后可显式填（Hz）
      maxDown: 4,                // 自动降调最多几个半音
      medianFilter: 5,           // RVC F0 中值滤波帧数：3=老默认，5 更抗高音抖
      deess: 0.35,               // 齿音/嘶声抑制（母带链 deesser，0=关）
      coverEngine: 'rvc',        // 原曲翻唱换音色引擎：rvc / ddsp
      // 唱歌目标音色（RVC 模型名）。★ 这是「翻唱用谁的声音」的**唯一真相源**，
      //   和 audio.rvc.model（说话音色）是两套，界面上是两个不同的下拉。
      //   ★ ddsp 引擎下它不生效 —— 那时换声模型由 audio.ddsp.model 决定。
      voiceModel: 'hutao'
    },
    autoAsr: 'direct',         // 'direct'=私聊/@我/叫名时自动把语音转成文字；'off'=不自动（模型自己调 voice_to_text）；'all'=所有语音都自动转
    autoAsrMaxPerMessage: 1,   // 一条消息最多自动转写几段语音
    // 语音识别（听懂群友的语音）：默认沿用同一把 DashScope Key
    asr: {
      enabled: true,
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      // ⚠️ 必须是专用 ASR 模型。填 qwen3-omni-flash 会把音频当素材**点评**——
      // 实测 61 秒音频返回 1783 字"你这段文字简直是语言混搭艺术的巅峰…"。
      // 别用带日期的快照名（qwen3-asr-flash-2025-07-15 是 404）。
      model: 'qwen3-asr-flash',
      prompt: '把这段语音逐字转成中文文字，只输出文字本身；听不清的地方用「？」代替，不要编造。',
      maxBytes: 8388608,
      language: 'zh',      // asr_options.language，留空则让模型自己判
      enableItn: true,     // 数字规范化：把"三十斤"输出成"30斤"
      // 兜底转写（2026-10-31）：主模型失败（网络/4xx/5xx/空返回）时自动回落第二家。
      // OpenAI 兼容 /audio/transcriptions 接口；留空 apiKey = 不启用兜底（行为同以前）。
      // 硅基流动的 SenseVoiceSmall 极便宜，注册就有免费额度：https://siliconflow.cn
      fallback: {
        baseUrl: 'https://api.siliconflow.cn/v1',
        apiKey: '',
        model: 'FunAudioLLM/SenseVoiceSmall'
      }
    }
  },
  // 语音通话（在控制台里像打电话一样对话；QQ 客户端里的真实语音通话协议层不支持）
  voice: {
    enabled: true,
    // 通话总时长上限（毫秒）。默认 10 分钟 —— 再长多半是忘了挂断，
    // 而每一秒都可能在下一次说话时重新烧一遍提示词。
    maxCallMs: 600000,
    // 一次通话最多几轮。到了就发 closed 让前端收尾，避免无意识的长跑。
    maxTurns: 40,
    // 断句用的能量阈值（RMS）。安静房间 0.012 够用；吵的地方可以调高。
    vadThreshold: 0.012,
    // 连续有声多久才算「开始说话」——挡住键盘声、关门声。
    vadMinSpeechMs: 250,
    // 连续无声多久才算「说完了」——调小会更跟手，但容易把你换气的停顿当成说完了。
    vadSilenceMs: 700,
    // 它说话时你一开口就打断（停播放）。关掉的话就只能等它说完。
    bargeIn: true,
    // 一句话最多念多少字。电话里说太长没人听，也会让 TTS 等很久。
    replyMaxChars: 120,
    // 记住最近多少轮对话（一轮 = 一问一答）。
    historyTurns: 12,
    // 合成音频的格式，直接回传给浏览器解码。
    ttsFormat: 'mp3',
    // ── 通话用哪个引擎说话（2026-11-08 接入角色本音）───────────────────
    // true = 正文走 GPT-SoVITS 角色本音，false = 全部走千问 TTS。
    // 实测差距（dist 越小越像人，真人基准见 docs/语音人味-聊天参考音频落地-2026-11-08.md）：
    //   GSV+聊天参考 平均 0.311（7/18/15 字三句：0.519 / 0.275 / 0.140）
    //   千问 TTS     平均 0.808（1.232 / 0.508 / 0.684）
    // 差在语调起伏：千问 f0_std 6.5~12.1，真人 3.24 —— 听着就是念稿。
    // 代价是延迟高（1.7~5.7s vs ~1s），所以垫话/接话词**始终**走千问，不受这个开关影响
    // （短音存在的意义就是立刻填沉默，等 2 秒就没意义了）。
    gsvTts: true,
    // 正文单句最多等角色本音多久（毫秒）。超时不算错，静默回落千问。
    // 默认 15s：v4 权重切换角色要 15~20s，但那只是第一次；正常合成 1~3s。
    // 真超到 15s 说明服务卡死了，再等只会让用户听到空白。
    gsvTimeoutMs: 15000,
    // 通话建立时预热角色本音（拉起服务 + 合成一句"在呢"）。
    // 预热不是优化，是必需的：服务"健康"≠"这个音色的权重已加载"，
    // 不预热的话接通后第一句话要等 15~20s，现象是"电话接通了但它不说话"。
    // 预热失败不影响通话（正文会回落千问），只是第一句的声音会不一样。
    gsvWarmup: true,
    // 多久没收到任何音频就自动挂断（毫秒）。
    idleTimeoutMs: 60000,
    // ── 通话体验（对标 LiveKit / Pipecat，见 docs/语音通话对标-2026-11-07.md）──
    // 分句流式：模型边写边按句合成，第一句成型就出声。
    sentenceMaxChars: 42,
    // 最多提前合成几句（2 = 当前这句 + 下一句）。
    ttsMaxInFlight: 2,
    // 语义断句：识别完发现尾巴是"因为/然后"这类词就再等一会儿。
    eotHold: true,
    eotExtendMs: 900,
    eotMaxHolds: 2,
    // 自适应打断：抢话判定挪到识别之后，"嗯/好/对"不当抢话。
    smartBargeIn: true,
    // 模型多久还没出声就垫一句"嗯…"（0 = 关闭）。
    fillerAfterMs: 1200,
    // 你在说话、它听着的时候偶尔"嗯"一声（接话词）。
    backchannel: true,
    backchannelAfterMs: 1400,
    backchannelProbability: 0.8,
    // 自适应噪声底（按房间底噪抬阈值）。默认关：老行为更可预测。
    vadAdaptive: false,
    // 语气标签（实验性）：模型在句首写 [soft]/[warm]，TTS 换一种读法。默认关。
    toneTags: false
  },
  // QQ 通话（真的 QQ 客户端里的语音通话，不是控制台里的那个 voice）
  // 三步：手（UIA 自动接听）→ 耳朵（Electron loopback 录 QQ 声音）→ 嘴（虚拟声卡）
  // ⚠️ 默认全关：替用户接电话是高风险动作，必须显式打开。
  call: {
    enabled: false,
    // 只探测和通知（emit qq-call 事件），不真的点「接听」。
    // 想让 agent 自己接，把 autoAnswer 也打开。
    autoAnswer: false,
    // 多久扫一次 UIA 窗口树。600ms 是 ohwhale 的值；再快没意义（QQ 元素树本身要几百毫秒）。
    scanIntervalMs: 600,
    // 同一通电话重复点击的冷却。600ms 一轮，30 秒的电话会被扫到 50 次。
    answerCooldownMs: 20000,
    // 只在标题含这个词的窗口里找按钮。ohwhale 的实测：全树扫一轮 >20 秒会错过来电。
    windowPattern: '通话',
    // 接听类按钮名（来自 ohwhale 的 ANSWER_PAT）。QQ 改版改了名字就在这里改。
    answerPattern: '接听|接受|接起',
    // 挂断类按钮名（来自 ohwhale 的 REJECT_PAT）。这些**永远不能**被当成接听。
    rejectPattern: '挂断|拒绝|关闭',
    // 是否接视频电话。默认 false：会开摄像头，且这条链路原作者自己都没验证通过。
    preferVideo: false,
    // 耳朵：用 Electron 的系统声音环回（Windows 专用）录 QQ 正在播放的声音。
    loopbackEnabled: true,
    // 断句参数照搬 ohwhale 的实测值（它是在 WASAPI+VB-Cable 链路上调的，本机可能要再调）：
    // 静音 900ms —— 注释原话「0.55 太急，一句话中间换气就被截断」，700 也偏急。
    vadSilenceMs: 900,
    // 预录 450ms —— 不留的话第一个字永远丢。
    vadPreRollMs: 450,
    // 尾部 300ms —— 静音判定到点后还要留一点尾音。
    vadKeepTailMs: 300,
    // 打断倍率：对方要有多响才算"抢话"。ohwhale：「2.0 时环境噪音就误触发」。
    bargeInRatio: 3.0,
    // 嘴：TTS 播到哪个设备。空 = 系统默认（对方听不到）。
    // 装了 VB-Cable / VoiceMeeter 之后在这里填 CABLE Input 的 deviceId。
    //
    // ⚠️ 这个 deviceId 是**浏览器**的（enumerateDevices 给的），不是系统的端点 id。
    // 而且它是按 origin 加盐哈希的 —— 换端口/换协议就变，所以它只适合当"上次用的那个"
    // 这种一次性记忆，真正的持久化用下面的 outputLabel（按名字重新认）。
    outputDeviceId: '',
    // 面板上显示的提示名，用于从设备列表里自动认出来（大小写不敏感）。
    outputHint: 'CABLE Input',
    // 上次在面板里手动选中的设备**标签**（如 "CABLE Input (VB-Audio Virtual Cable)"）。
    // 为什么存标签而不是 id：见上面那条 —— deviceId 换个端口就失效，存了等于没存；
    // 标签是驱动给的固定名字，重启、换端口都能重新认回来。
    outputLabel: ''
  },
  // 点歌台：把 B站缓存里的音乐整理成歌单，群友用 #点歌 直接点播原曲（不是翻唱）
  playlist: {
    enabled: true,
    roots: [],                 // B站缓存根目录；留空=自动探测 %USERPROFILE%\Videos\bilibili
    autoRebuildMinutes: 30,    // 歌单缓存有效期（分钟）；0=每次点歌都重扫
    pageSize: 10,              // #歌单 每页条数
    cooldownSec: 5,            // 同一人同一会话的点播冷却（秒）
    maxFileMb: 120,            // 单个音频文件上限（超过拒绝发送）
    transcodeBitrate: '192k',  // 转 mp3 的码率
    snippetSec: 45,            // 语音条试听时长（QQ 语音上限 60s）
    sendMode: 'file'           // file=整首发文件；auto=≤55s 发语音条；voice=总是语音条
  },
  // 看视频：群友甩视频链接 → 抓标题/简介/章节/字幕/弹幕/热评 → 让模型说清大概讲了什么
  // （详见 docs/视频理解-2026-10-22.md；判据与抓取都在 src/video-intel.js）
  video: {
    enabled: true,             // 总闸：关了就不再自动看链接（工具也不可用）
    autoReply: true,           // 解析完自动把总结发回群里；false=只记进上下文，让模型自己决定说不说
    keyframes: false,          // true=必要时下载视频看画面（要下整个视频，默认关；false 时由语音密度自动决定）
    maxFrameDurationSec: 900,  // 超过这个时长就不抽帧（防一个链接拖进来几百 MB）
    frameCount: 4,             // （旧参数，已由 storyboardCells 取代；保留只为老配置兼容）
    storyboardCells: 16,       // 分镜图每张拼几格（4~36）：16=4×4，一格约 60 秒，替代散帧
    maxSheets: 4,              // 分镜图最多几张：4 张 × 16 格 ≈ 覆盖 64 分钟
    maxChars: 6000,            // 喂给模型的材料上限（长视频弹幕上万条，不裁会爆 token）
    cacheHours: 12,            // 同一个链接多久内直接复用上次的总结；0=不缓存
    danmakuTop: 12,            // 高频弹幕取几条
    commentTop: 8,             // 热评取几条
    summaryMaxChars: 400,      // 总结的目标长度（只是给模型的字数要求，不硬截）
    quietFromHour: 0,          // 这个时间段不自动开口（0-6 点）
    quietToHour: 6,
    perChatCooldownMs: 60000,  // 同一会话两次自动看视频的最小间隔
    maxPerHour: 4,             // 同一会话一小时内最多自动看几个
    timeoutMs: 30000,          // 单次"看视频"的总超时（含抓材料 + 模型总结）
    // 语音转写：讲解类视频的内容 90% 在嘴里，标题/弹幕只能猜方向。
    // 走 DashScope qwen3-asr-flash（跟识图共用一把 key），详见 src/video-transcript.js。
    // 2026-10-31 实测：136 秒视频 → 2 片 → 6.5 秒 → 238 字，成本约 0.003 元。
    transcript: {
      enabled: true,           // 总闸：关了只靠标题/弹幕/字幕
      chunkSec: 75,            // 每片时长：太短请求暴涨，太长模型开始编（20~300）
      concurrency: 3,          // 并行几路（1~6）
      maxDurationSec: 1800,    // 超过 30 分钟不转写，防群里一个长直播链接拖垮
      maxChunks: 40,           // 片数硬上限（1800/75≈24）
      minSpeechCharsPerMin: 15,// 语音密度低于这个 → 判定"内容在画面里"，自动补关键帧
      keepAudio: false         // true=保留下载的音轨和切片（调试用）
    }
  },
  // B站登录态（可选）：粘浏览器里完整的 Cookie 字符串（至少含 SESSDATA）。
  // 用途：官方 AI 字幕 / AI 总结 / 高清流 —— 匿名拿不到（need_login_subtitle）。
  // 建议**小号**；只存在本地 data/config.json，别提交到仓库。
  bilibili: {
    cookie: ''
  },
  // SnowLuma / OneBot v11
  snowluma: {
    dir: '',                   // SnowLuma 程序目录；留空 = 自动探测项目内 ./snowluma
    qqPath: '',                // QQ.exe 路径；留空 = 自动探测（注册表 + 常见安装目录）。
                               // 要给协议端用第二份 QQ 安装（和电脑版 QQ 共存）时，填那一份的 QQ.exe
    onQQConflict: 'block',     // 预检发现"电脑版 QQ 与协议端是同一份安装"时怎么办：
                               //   block（默认）= 不启动，把"已启动但一直离线"挡在门外
                               //   warn         = 只写日志、照常启动（临时放行用）
    autoLaunch: false,         // 应用启动时自动拉起 SnowLuma（未运行时）
    wsUrl: 'ws://127.0.0.1:3001',
    httpUrl: 'http://127.0.0.1:3000',
    accessToken: '',           // WebSocket 令牌
    httpAccessToken: '',       // HTTP API 令牌（SnowLuma 可与 WS 不同；留空沿用 accessToken）
    accountQQ: ''              // 机器人小号 QQ 号：启动 NapCat 时用 -q 快速登录（免扫码）；留空=扫码登录
  },
  // 人设与行为
  persona: {
    botName: '小鲸鱼',
    selfNickname: '',                       // 在群里的展示名（留空用 QQ 昵称）
    roleText: PERSONAS.xiaojingyu.text,     // 默认人设：原版"小鲸鱼"角色卡（适配版）
    // 角色设定进 system 前缀缓存区（prompt.js::buildSystemBundle / context-budget.js SYSTEM_ORDER.role）。
    // system 是逐字节稳定前缀，官方 DeepSeek 前缀缓存命中价是输入价的 1/50；
    // 人设约 2.5K 字符，留在 user 里等于每轮全价重发。搬过来内容一字不改，只是位置。
    roleInSystem: true,
    participation: 'medium',                // low | medium | high —— 参与度参考
    customRules: '',                        // 追加自定义规则（可选）
    masterQQ: ''                  // 主人 QQ
  },
  // 用户自定义人设库（保存在配置里，可在设置页添加/选择）
  customPersonas: [],
  // 多身份：按会话绑定人设。key = chatKey（可含模式后缀，如 private:123456789:tutor），
  // value = 人设 id（'builtin:xxx' 内置 / 'persona:<name>' 自定义人设名，见 resolvePersona）
  personaBindings: {},
  // 身份模式（学习模式等）：按会话记录当前激活的身份
  // { "<chatKey>": { "mode": "tutor"|"assistant", "personaRef": "...", "switchedAt": 123 } }
  personaModes: {},
  // 身份模式定义：每个模式一套完整配置（人设 + 工具 + 提示注入）
  identityModes: {
    // 示例（默认留空，由实际项目配置填充）：
    // tutor: { label: '教师模式', personaRef: '', extraPrompt: '', masterOnly: true }
  },
  // 接入白名单
  allow: { groups: [], private: [] },
  deny: { groups: [], private: [] },
  allowAllWhenEmpty: false,
  // 群聊未提及机器人时的触发概率（0.05 = 5%；@/提及/图片/提问必触发）
  groupMentionProbability: 0.05,
  // 运行节奏
  wakeDelayMs: 1800,        // 普通群聊防抖窗口
  directWakeDelayMs: 500,   // 私聊/@/引用/点名时的快速响应窗口
  drainDelayMs: 800,        // 一次运行结束后发现还有未读，到下一次运行的间隔
  // 多人并发（判据在 src/crowd.js，窗口在 src/waiting.js）
  //   一批未读里有 ≥2 个人在等它时，别"一人回一条"，合并成一句/两条说完。
  //   wakeDelayMs  这时候的合并窗口 —— 必须够长，否则第二个人的话还落进下一轮；
  //   maxWaitMs    硬顶：一群人轮流 @ 它时，不能每句都把计时器重置到天荒地老；
  //   maxAskers    提示词里最多详列几个人（超出的只报"还有 N 个"）；
  //   enabled=false 退回旧行为（谁先触发谁跑，各回各的）。
  crowd: {
    enabled: true,
    wakeDelayMs: 2600,
    maxWaitMs: 6000,
    maxAskers: 4
  },
  maxConcurrentRuns: 2,     // 全局同时进行的 agent 运行数
  // 等待与垫话（判据在 src/waiting.js）
  // 合并窗口沿用上面两个 wakeDelayMs / directWakeDelayMs，**不在这里另立一套数字**。
  waiting: {
    holdText: '',           // 慢任务垫话文案；空 = 关闭（例："我想想…"）
    holdMs: 6000,           // 超过这么久还没出结果才垫（要明显大于正常生成耗时）
    // 锚点式防抖（改 #4，2026-11-20）：已经在等的那批又来了一条消息 —— 窗口要不要重新计？
    //   旧行为=每来一条都重置成完整窗口，于是群里正常一问一答会把她一直往后推
    //   （实测入站→首条 p50 5.26s / p90 9.62s，其中相当一部分是窗口被顺延，不是模型慢）。
    //   现在按"谁在说"分档（学 MaiBot turn_trigger 的「续发 2s / 换人 0.5s」）：
    //     同一个人续发 → 完整窗口（他那句没说完，等他说完）
    //     换了个人说话 → otherSpeakerMs 短窗，让这句落进这一批就进场
    //   enabled=false 退回旧行为（每条都重置）。
    //   ⚠️ 缩短窗口不会让她刷屏：跑不跑由闸门（gate）+ reply-budget 在每条入站时决定。
    anchor: {
      enabled: true,
      otherSpeakerMs: 500
    }
  },
  // 发送保护
  send: {
    minGapMs: 1000,         // 相邻两条消息最小间隔（也是节奏的下限）
    maxGapMs: 3000,         // 最大间隔
    byLengthMs: 20,         // 按字数附加的间隔（毫秒/字）——旧字段，保留兼容
    maxPerMinute: 0,   // 0 = 不限速（已取消频率限制）
    maxPerHour: 0,    // 0 = 不限速（已取消频率限制）
    // 私聊独立每分钟额度：一对一对话里用户连发、她分条回，和群里"别刷屏"不是一回事。
    // 不配 = 沿用 maxPerMinute（历史行为）；配 0 = 私聊完全不限速。
    // 起因见 sender.js #checkRate 的注释（整轮被限流吞掉 → 模型补一句"我走神了你说啥"）。
    maxPerMinutePrivate: undefined,
    // 发送额度的**前置**感知（2026-10-29 第 3 轮）：开跑前先问一句"这一分钟还发得出去吗"，
    // 已经满了就不花那一整轮模型调用。实测 78 个零发送轮次烧掉 7.77% 的 prompt tokens，
    // 且每个都在开跑前额度就已满 —— 详见 src/send-quota.js 顶部。
    // 设 false = 回到老行为（只在发送时才判限流）。
    preflightQuota: true,
    // 限流等待：`rateWaitFirstMs` 用于"这一轮真正的那句回应"（private 私聊常常只差几秒就滑出窗口，
    // 等一等远好过让她说'你说啥'）；`rateWaitMs` 用于分条的第 2 条起（等不到就安静省略）。
    rateWaitFirstMs: 12000,
    rateWaitMs: 2500,
    hardSplitAt: 4000,      // QQ 硬限制切分（0 = 不限制）
    // ── 说完即收尾（2026-11-20，改 #1）───────────────────────────────
    // 以前：send_message 发出去以后，循环还要再问模型一次"要不要收尾"。
    // 实测每个 run 平均 2.25 次模型往返（p90 = 3），每轮输入 ~9.6K token，
    // 而第二轮几乎不产出任何东西 —— 纯损耗，直接体现在首条延迟 p50 5.26s 上。
    // 提示词里早就写着"调用成功就等于说完""不用再调 finish 收尾"，
    // 代码却反着要求她再调一次 finish。现在让代码对齐提示词。
    // 关掉（false）= 回到老行为（send_message 不结束循环）。
    stopAfterSend: true,
    // 一轮最多几个文字气泡（改 #2）。分条的正确表达是**一次调用传数组**，
    // 不是连调 N 次 —— 连调时每一批都从 i=0 开始，条间节流全部失效，
    // 实测自我连发间隔 <1000ms 占 63.0%（打字机效果就来自这里）。
    // 超过这个数、且都是短句时，工具会驳回让模型合并到一次数组里。
    maxBubblesPerRun: 6,
    // 拟人节奏（rhythm.js）：首条走"总延迟预算"，条间走随机抖动。
    // enabled=false 时完全回落到 minGapMs~maxGapMs 的旧行为。
    pace: {
      enabled: true,
      minMs: 1000,          // 条间最小间隔
      maxMs: 3000,          // 条间最大间隔
      perCharMs: 20,        // 每字附加（毫秒）
      // 读对方那条消息要花的基量（rhythm.readingDelayMs）：
      // 以前首条延迟只看"自己要发多长"，不看"对方说了多长" ——
      // 对方写三行和只回一个字，等的时间一模一样，这是很明显的机器特征。
      reading: {
        baseMs: 350,        // 任何消息都要先看一眼睛的固定开销
        perCharMs: 25,      // 对方每多一个字多看一会儿
        maxMs: 3500         // 一千字长文也只多等这么多（人不会盯着屏幕发呆）
      },
      // 深夜放慢：只放大"读 + 打"那两段，**不放大目标区间本身** ——
      // 真人的深夜是"该回还是回，只是手上慢一点"，不是"回复变慢"。
      night: {
        enabled: true,
        fromHour: 23,
        toHour: 7,
        factor: 1.5
      }
    },
    // 发送前复核：白名单/暂停/预算在"判定之后、发送之前"可能已经变了
    // （中间夹着一次完整的模型生成）。关掉它 = 回到"入站放行过就一直发"。
    recheckBeforeSend: true,
    // 出站空格分句纠正（src/space-split.js）：
    //   把「中文 + 空格 + 中文」里当逗号用的空格换成「，」，但只对 ≥despaceMinChars 字的整段生效。
    //   短气泡（<10 字）不动 —— 人类那个长度里几乎不用标点（逗号率 2.1%），
    //   「那行 给你配了」是真实写法，一律换逗号会让她比人还规整。
    //   关掉它 = 回到 65.6% 的空格分句（提示词里的【空格不是分句符号】实测拦不住）。
    despaceSplit: true,
    despaceMinChars: 10,    // 低于这个字数不动（人类短气泡几乎不用标点）
    despaceMaxChars: 30,    // 达到这个字数不动（人类 30+ 空格率 84.8%，她 9.1%，本来就比人干净）
    // 出站软拆条（src/soft-split.js）：
    //   提示词写了"单条尽量短，多数 ≤30 字"，实测长气泡占 40%+（rule-audit long-bubble 目标 8%）。
    //   与其每轮花上下文叮嘱，不如在出站闸门按句末拆 —— 模型写小作文，用户看到几条短句。
    //   0 = 关闭（回到"整段照发"）。
    softSplitAt: 60,         // 达到这个字数才拆（60 以下算正常长度，不插手）
    softSplitTargetAt: 40,   // 拆的目标段长：切点取这个长度内最后一个句末
    // 出站括号动作剥除（src/paren-action.js）：
    //   「（笑）」「（叹气）」这类写进正文的动作描写，是 AI 感的主要来源之一。
    //   提示词叮嘱过"不写括号动作"，落地改成闸门直接摘 —— 省一段提示词，且 100% 生效。
    stripParenAction: true,
  },
  // 连续对话（学自 Estrella「拟人对话逻辑」v1.4.2 的 talk-session）
  //   她刚回过谁，谁在这段时间内继续说 → 直接接住，不掷概率。
  //   windowMs=0 等于关掉这个机制（退回"每句都走概率"）。
  talk: {
    enabled: true,
    windowMs: 20000,          // 接话窗口（20 秒）
    // 续命上限（m00001，2026-11-05）：锚点每发一句真文字，接话窗口从他这句重新起算
    // （真人打字 30~60 秒很正常，20 秒窗口会被打字速度吃掉 → "聊着聊着不 @ 她就断"）。
    // 但离她上一次回复超过这个上限的迟到消息不救活 —— 那是新开场，该走新开场的判定。
    // 0 = 关掉续命（回到只认 windowMs 的旧行为）。
    sustainMs: 300000,        // 5 分钟
    stickerTolerant: true,    // 文字后 2.5 秒内补的表情不结束对话
    // 口头禅抑制（src/phrase-guard.js）：量出"她最近是不是在重复自己"。
    // 起因：群友玩"付钱"梗 → 她接梗 → 写进日记 → 日记每天注入 → 变成口头禅。
    // 提示词里一句"别复读梗"挡不住，因为模型看不见自己说过几次；必须外部量出频率再喂回去。
    // watch 里的 pattern 是正则字符串（写坏了只作废那一簇，不会崩）。
    phraseGuard: {
      enabled: true,
      windowMessages: 30,     // 只看最近多少条自己的发言
      windowHours: 12,        // 且只算这么久之内的（昨天的话不算口癖）
      minCount: 3,            // 语义簇命中 >= 几条不同消息才提醒
      minRepeat: 4,           // 通用复读：同一个 3-gram 出现在 >= 几条不同消息
      watch: [
        {
          id: 'money',
          label: '讨钱/开价那一套（钱、转账、红包）',
          pattern: '(给|打|付|收|转|掏|发|要|赚)钱|转账|红包|开价|收费|收钱|几个币|扫码|先付|五块|十块|一块钱|几毛'
        }
      ]
    },
    // 自我节奏（src/self-rhythm.js）：量她**自己**最近怎么说话。
    // 与 phraseGuard 同源同时机（读过去的自己 → 矫偏），区别是一个管用词、一个管句式。
    // 起因：提示词写了"反问十句里一两次"，实测拦不住——模型看不见自己说过几次。
    // 量出来再喂回去，每轮 0 次模型调用。false = 关掉（回到只靠提示词叮嘱）。
    selfRhythm: {
      enabled: true,
      windowMessages: 20,     // 只看最近多少条自己的发言
      minSamples: 6,          // 少于这个条数不判定（一句反问就会是 50%，样本不足别乱说）
      askRatioWarn: 0.45,     // 反问占比达到这个值提醒（真人闲聊 15~25%）
      longRatioWarn: 0.5      // 长条（≥send.softSplitAt）占比达到这个值提醒
    }
  },
  // 拍一拍 / @（现实里的"肢体动作"，判据在 src/gesture.js）
  gesture: {
    enabled: true,
    othersWake: false,        // 别人之间的拍一拍要不要叫醒它（默认不要——那是群里的背景动静）
    maxPokePerRun: 1,         // 一轮最多拍几次
    pokeCooldownMs: 45000,    // 同一会话两次拍一拍的间隔
    pokeTargetCooldownMs: 1200000,  // 同一个人 20 分钟内不重复拍
    quietFromHour: 0,         // 这个时间段不主动拍人（0-6 点）
    quietToHour: 6,
    sadMoodBelow: 35,         // 心情低于这个分数就不主动招惹人
    maxAtPerRun: 1,           // 一轮最多 @ 几个人
    atTargetCooldownMs: 600000,
    // 别人拍我 → 自动回拍：同一个人多久内只回一次（挡"隔十来秒戳一下"的逗弄）。
    // 0 = 每次被拍都回（只受 8 秒手速限制）
    pokeBackSameTargetMs: 60000,
    // 连戳炸毛：同一个会话同一个人，间隔在这之内算"同一串"；数到第 N 下就不回拍了
    // （真人被连戳会烦，一直乖乖回拍像个弹簧）。炸毛后不自动发台词，交给模型自己哼。
    pokeStreakResetMs: 300000,
    pokeAngryAt: 4
  },
  // 主动开话题（可选）
  proactive: {
    enabled: false,
    checkIntervalMinMs: 1800000,
    checkIntervalMaxMs: 5400000,
    idleThresholdMs: 1800000,   // 群里静默多久才算"冷场"
    probability: 0.25,
    // ── 收敛（2026-10-29 第 2 轮，学自 MaiBot 的 idle_backoff 设计）──────
    // 问题：idleThresholdMs 是个"只会越来越真"的条件 —— 没人说话的时间只会变长。
    // 于是没人搭理的群会被反复投骰子，每次烧一整轮的钱，结果永远是 noreply。
    // 连败只对**连续**计数：群里一有人说话（正常对话跑完一轮）立刻清零，
    // 否则"越冷场越沉默"会滚成雪球，最后机器人对这个群永久闭嘴 —— 那是坏掉不是收敛。
    backoffEnabled: true,
    backoffBaseMs: 600000,      // 连败到起点后第一次等多久（10 分钟）
    backoffCapMs: 21600000,     // 退避上限（6 小时）—— 群三天后可能重新热起来，别睡死
    backoffStartCount: 2,       // 连败几次开始退避（前两次照常试）
    cooldownMs: 1800000         // 主动说完一句、还没人接时的冷却（30 分钟）
  },
  // 表情包
  sticker: {
    enabled: true,
    promptMaxStickers: 10,
    collectEnabled: true,
    maxCollectPerHour: 10,
    maxPerRun: 1,            // 同一轮处理最多发几张表情（硬约束）
    // 表情自己的一分钟额度（**不占** send.maxPerMinute 的文本名额）。
    // 实测 14/62 次表情死在「这一分钟发得太多了」——额度被前几轮文字吃光。
    // 缺省 1；显式 0 = 不限。
    maxPerMinute: 1,
    // 同一会话两次表情的最小间隔。2026-10-28 从 3 分钟降到 2 分钟：她要"用表情回话"，
    // 3 分钟一张在活跃群里等于半小时才敢发两张。
    // ⚠️ 改这个数必须同步 stickers.js 策略段里那句"2 分钟内只能发一张"（提示词与实现脱钩过一次）。
    cooldownMs: 120000,
    // 同一张图多少天内不再自动选（0 = 只按 dailyPerIdCap 限制当天）。
    // 近 3 天 28 次发送里 7 张各发了 2 次、全是隔天复发 —— 用户要"不要同一张反复发"。
    reuseCooldownMs: 259200000,
    recentWindow: 40,        // 去重时回看多少条自己的发言
    // 同一张表情一天最多发几次。2 的结果是"招牌三张"轮着刷（36/21/11 次），降成 1 逼她换图。
    dailyPerIdCap: 1,
    // 这段时间内发过的图不进「本轮候选」（6 小时）。这是"用得更丰富"的唯一硬机制：
    // 提示词劝"别总用同一张"从来无效（模型只认摆在眼前的 id），把发过的藏起来才有效。
    // 候选窗口与 reuseCooldownMs 对齐（3 天，2026-10-28）：
    // 6 小时的时候，昨天发过的图还会出现在「本轮候选」里，模型点了才发现发不出 ——
    // 提示词写着"最近几天发过的不会再进候选"，实现却只挡 6 小时，又是一次文实脱钩。
    candidateCooldownMs: 259200000
  },
  // 唤醒闸门：宿主层先判断"这一批消息值不值得叫醒模型"（省调用、更像人）
  //   enabled=false → 完全按老行为（每条消息都跑模型）
  //   dryRun=true   → 只记日志"本来会跳过哪些"，不真跳（建议先挂一周看日志再关）
  gate: {
    enabled: true,
    dryRun: true,
    probability: 0.05,       // 非必回消息的唤醒概率（基线）
    keywords: [],            // 命中即必回的词
    activeWindowMs: 1200000, // 自己刚在这个会话说过话 → 提权（默认 20 分钟）
    activeBoost: 3,
    coldGapMs: 1800000,      // 群里冷了很久 → 降权（默认 30 分钟）
    coldFactor: 0.3,
    // 群里被拍一拍之后「顺手说句话」的概率。注意：**回拍是必然的**（app.js 入站直接拍，
    // 见 gesture.pokeBackSameTargetMs），这里只管要不要顺带开一次模型去接话。
    // 1 = 每次被拍都应一句；0 = 只回拍、从不为这个开模型。
    pokeReplyProb: 0.6,
    // 寻址（addressee.js）：群友之间说话时，她只是旁人。
    //   toOtherFactor  这条明着是对别人说的（@别人 / 引用别人的话）→ 概率乘这个。
    //   sideTalkFactor 最后两条来自两个不同的人（那两个人在对谈）→ 概率乘这个。
    // 都不是"禁止"，想彻底不接就写 0。enabled=false 则整套寻址判定停用（退回旧行为）。
    addressee: {
      enabled: true,
      toOtherFactor: 0.08,
      sideTalkFactor: 0.35
    },
    // 分寸（reply-gate.js 的 selfTalkMul，2026-11-04）：窗口内自我发言占比 → 概率乘数。
    // 前面几个判据回答的都是"这条值不值得接"，这一项回答"还轮不轮得到我说"：
    // 群里连着五轮都是它在自我接话 → 收一收；整晚没它开的口 → 主动一点。
    //   minWindow     窗口（一般最近 30 条）不足这个数就不判断 —— 样本少时 3 条里 2 条是自己，
    //                 可能只是刚打了个招呼
    //   highRatio     ≥ 这个占比算"我话太多" → 乘 highFactor
    //   lowRatio      ≤ 这个占比算"全场就我没开口" → 乘 lowFactor
    //   lowMinWindow  "全场就我没开口"需要更长的窗口才成立（30 分钟没人说话后的第一句，
    //                 多半是该接的，不该被"我好久没说了"硬顶上去）
    // ⚠️ 只作用在概率路；@/点名/引用/私聊/被拍/关键词/连续对话在乘数之前就放行了。
    selfTalk: {
      enabled: true,
      minWindow: 8,
      highRatio: 0.5,
      highFactor: 0.6,
      lowMinWindow: 20,
      lowRatio: 0.08,
      lowFactor: 1.4
    },
    // 随机回复几率 · 像人（reply-chance.js，2026-11-10）：把「这一刻想不想说话」当成一个
    // **有记忆的慢变量**，而不是每条消息独立掷一次同一个骰子。
    // 前面几项管的是"这条值不值得接"，这一项管的是"她此刻话多还是话少"：
    //   ① hourCurve  作息曲线（24 档，本地小时）。用之前做均值归一 —— 调曲线只改
    //                "什么时候说"，不改"一天说多少"（总量仍归 replyBudget 管）。
    //   ② drift      兴致漂移：同一个群连着回几句会越来越高，连着跳过会慢慢回落，
    //                隔久了向 1 衰减。这才是"聊一阵 → 潜水一晚上"的来源。
    //                状态落 data/reply-chance.json，重启后还认得这个群。
    //   ③ refractory 刚说完话的短冷却：45 秒内被叫到照样回（必回不走这里），
    //                但主动抢话的意愿只有 0.4 倍 —— 人不会上一句刚落就抢下一句。
    //   ④ recover    连续跳过 N 批 → 缓慢回温，封顶 recoverMax。防"永远装死"。
    // 关掉（enabled=false）就退回旧行为：概率只由 probability + 既有判据决定。
    humanChance: {
      enabled: true,
      hourCurve: [
        0.55, 0.45, 0.35, 0.30, 0.30, 0.35, // 0–5 凌晨：还醒着，但话少
        0.45, 0.65, 0.85, 0.95, 1.00, 0.95, // 6–11 起床 / 通勤 / 上班
        1.15, 1.10, 0.85, 0.85, 0.90, 1.00, // 12–17 午休一小波，下午最忙
        1.15, 1.25, 1.30, 1.30, 1.20, 0.85  // 18–23 晚上是聊天高峰
      ],
      drift: {
        min: 0.55,        // 再没兴致也不会低于这个（否则概率路径等于关掉）
        max: 1.9,         // 再兴奋也有上限（否则热群里会变成刷屏）
        up: 0.09,         // 回了一句 → ×1.09
        down: 0.055,      // 跳过一批 → ×0.945
        noise: 0.045,     // 每次再叠 ±4.5% 抖动，别让漂移走得整整齐齐
        halfLifeMin: 90   // 90 分钟没动静 → 与 1 的差距衰减一半
      },
      refractoryMs: 45000,
      refractoryFactor: 0.4,
      recoverStep: 0.12,
      recoverMax: 2.0,
      minMul: 0.15,
      maxMul: 2.6
    },
    // 唤醒预判（wake-gate.js，省钱层移植）：弱触发的概率唤醒先用一次极小请求判「这句要不要接」，
    // 判不接就整轮不跑。默认 **关**（新装不额外多一次往返）；打开后只在群聊 + 弱触发路径生效，
    // 被@/私聊/点名/关键词这些必回一律不预判，调用失败按「接」处理（fail-open）。
    //   messages  预判时带最近多少条消息（越小越省，太少判不准）
    cheapWakeGate: {
      enabled: false,
      messages: 12,
      // 本地先手（localGateVerdict，2026-11-20）：预判提示词里那两条铁律
      // （"行末标了（对某某说）→ 直接判不接" / "（聊到我，没叫我）→ 也判不接"）
      // 本来就是 addressee.js 算出来的事实，模型只能照抄 —— 花一次 300~600 token 的往返
      // 去问它是纯粹的延迟 + 钱。本地能判「不接」的先判掉，判不了才问模型。
      //   toOtherSkip     最后一条明确是对别人说的（@别人 / 引用别人的话）→ 本地不接
      //                   （预判提示词自己写着"直接判不接"，这条是照抄规则，默认开）
      //   sideTalkSkip    最后两条来自两个不同的人（A 问 B 答）→ 默认 **关**：
      //                   她已经用 sideTalkFactor 0.35 降过权了，再本地硬拦就等于
      //                   "群里两个人一对话她就永远插不上嘴" —— 那是把她变哑巴，不是省钱
      //   mentionOnlySkip 整窗都只是"聊到它"（mentionSelf 但没叫它）→ 默认 **关**：
      //                   "小鲸鱼今天怎么没来"这种它完全接得上
      // ⚠️ 本地规则只许判「不接」：本地判「接」等于绕过模型，会去接一堆接不上的话。
      local: {
        enabled: true,
        toOtherSkip: true,
        sideTalkSkip: false,
        mentionOnlySkip: false
      }
    },
    // 回复率闭环（reply-budget.js）：把「这个群一小时该回几条」当成控制目标，
    // 而不是让 gate.probability 一个常数同时对 200 人热群和 3 人死群负责。
    // 它只作用在**概率放行的那一条路**上；@/私聊/点名这类必回不经过它（只占额度）。
    replyBudget: {
      enabled: true,
      // dryRun 默认跟着 gate.dryRun 走（现在是 true = 只记账不真拦）。
      // 想单独放开先看一周 skip-log 的 reply-budget 行，再把 gate.dryRun 关掉。
      dryRun: undefined,        // undefined = 继承 gate.dryRun
      windowSec: 3600,          // 滑窗长度
      perHourTarget: 6,         // 每窗口目标回复数（含强制轮折算后的占用）
      minWindowSamples: 20,     // 少于这么多已评分批次就退回静态表
      virtualRoundSec: 40,      // 40 秒内到达的消息算同一批，只计一次需求
      maxCountedIds: 2000
    }
  },
  // 存储
  store: {
    maxMessagesPerChat: 2000,   // 单群 JSON 最大保留条数（0 = 无限）
    // 裁内存前先归档（2026-10-26）：按天分片写 data/archive/<会话>/<日期>.jsonl，
    // 只追加、不自动删。关掉它就退回"超过 2000 条直接丢"的旧行为。
    archiveHistory: true,
    pastStateLimit: 24,         // 提示词里"过去状态"最多带多少条（私聊）
    pastStateMaxChars: 2400,    // "过去状态"文本预算（私聊）
    // 群聊单独一份：群里噪声占比高（多人交错、寒暄），同样字数换到的有用信息更少。
    // ⚠️ 这两项必须显式登记：没登记时 windowLimitsOf 会回落到私聊值（= 不缩小）。
    pastStateGroupLimit: 20,
    pastStateGroupMaxChars: 2000,
    // 语义关键词保护（2026-10-31「开盒事故」）：命中这些词的短消息 value 一律不判 low。
    // 起因：「挖槽，盒」3 个字被 valueOf 的 ≤4 字 low 判据丢掉，而它正是下一轮
    // 「把调戏你的开盒了」的消歧现场——没了它，"开别人"被理解成"开盒主人"。
    // 长度封顶 12 字：防长句里偶然带关键词就整条免检。
    pastKeywordGuard: ['盒', '开盒', '人肉', '挂人', '实名', '住址', '身份证'],
    // 保护项（P1）：@我 / @全体 / 提到我 的消息及其前后各 N 条，淘汰时**最后**才丢。
    // 0 = 关掉保护（退回纯时间窗口）。判据在 past-window.js。
    pastProtectRadius: 2,
    pastProtectMaxHits: 3,      // 只保最近的 3 处 @（全保会把最近的对话挤出去）
    pastProtectMax: 6,          // 保护项总条数上限（实测：不限的话活跃群 20 条里 12 条都是保护项）
    pastProtectScan: 60,        // 为找保护项额外回看多少条（只花 CPU，不花 token）
    // 刷屏折叠（P1，仅群聊）：同一人连续 ≥minRun 条、每条 ≤maxChars 字的消息合并成一条。
    // 关掉它的理由通常只有一个：想让提示词里保留原样的单条节奏。
    pastFloodFold: true,
    pastFloodMinRun: 4,
    pastFloodMaxChars: 10,
    // 自己的旧发言降采样（P2，仅群聊）：最近 keepRecent 条原样留，更早的并成**一行**片段。
    // 实测群窗口里她自己的消息占 40% 条数 / 42.6% 字数 —— 每轮有一半注意力在读自己说过的话，
    // 这是"复读自我强化"的物理来源。**私聊不受影响**（那里逐句原话就是语感）。
    // 只按"连续连发"折叠是无效的（她多为交替发言，实测只 -26%），必须按总量压。
    pastSelfFold: true,
    pastSelfKeepRecent: 3,      // 最近 3 句原样保留（语感/口癖的强化源）
    pastSelfFragChars: 10,      // 更早的每句只留 10 字片段（够看出"聊过什么"，拿不到可复读的整句）
    pastSelfLineMaxChars: 80,   // 合并行总长上限（防 10 句片段拼成一坨）
    // 低价值行截短（P3，仅群聊）：**只在窗口装不下时**把 low/mid 的行截成片段（不删除）。
    // 判据从"时间 + 保护"二值升级为"时间 + 保护 + 价值"三级（学 fast-jev 的 keep/截断/删除）。
    // 敢压的底气：search_messages 能按关键词捞回原文 —— Jev 那条"可重取吗"在这里恒为真。
    pastValueFold: true,
    pastValueFragChars: 14,     // 被截的行留多少个字（够看出"这句在说什么"）
    pastValueMinGainChars: 120, // 单次截短至少省这么多字才动手：省 50 字丢半句话不划算
    keepSessionFiles: 300       // 保留最近多少个会话记录文件
  },
  // 往事摘要（past-summary.js，P2）：热窗口之外的历史压成**条目**，增量更新。
  //   这是"中间那层对话流记忆"——memory 是条目、facts 是按人、diary 是按天，都不管这个。
  //   失败不阻塞聊天：连续 failThreshold 次就停用该会话，退回纯窗口。
  pastSummary: {
    enabled: true,
    maxLines: 8,        // 摘要最多几条（与 context-budget 的 pastSummary 配额 800 字对齐）
    maxChars: 800,
    // 槽位化（P4）：输出分成「谁在要什么 / 答应了什么 / 定了什么 / 发生了什么」四块，
    // 超预算时**按块丢**（先丢"发生了什么"），而不是从末尾整条丢。
    // 依据：anchored iterative 的量化 —— 多留 0.7% 的 token 换 0.35 质量分（3.35→3.70）。
    // 关掉就退回一坨无差别的条目（旧摘要照样读得回，只是没分类）。
    slotMode: true,
    // 每槽条数上限（P4.1，2026-10-26 真机修的）：0 = 不限。
    // ⚠️ 不设的话「谁在要什么」一个人一条就能把 maxLines 吃满 ——
    //   实测某个群的生产摘要只剩这一个槽，承诺/决定/事实一条不剩。
    perSlotMax: 3,
    // 带来源（2026-11-04）：渲染进提示词时，每条尾部补「（张三说）」。
    // 数据一直都在 —— applyEdits 的 sources 把来源消息本地 id 存进了条目的 src，
    // 只是渲染侧从来没读过它。它只影响**提示词文本**，磁盘上的 summary 不动。
    // 关掉 = 退回无人称的会议纪要（旧行为），认不出来的人一律不加，绝不写"（某人）"。
    withSource: true,
    minPending: 12,     // 窗口外攒够多少条才值得压一次
    maxBatch: 60,       // 单次最多压多少条
    minIntervalMs: 1800000,  // 同一会话最快 30 分钟压一次（别跟主流程抢钱）
    failThreshold: 3,
    // 增量编辑（2026-10-31，学自 ACE）：true = 只让模型对**已有条目 id** 做
    // ADD / EDIT / REMOVE，禁止把整份摘要重写一遍。
    // 为什么：整体重写有两个必然损伤 —— brevity bias（追简洁丢细节）与
    // context collapse（重写摧毁积累）。ACE 实测 1.8 万 token 的上下文被
    // "总结压缩"到 122 token 后，性能从正常水平跌到 57.1%。
    // 关掉就退回旧的"合并重写"路径（`buildSummaryMessages` 仍在，可随时回退）。
    editMode: true
  },
  // 时段摘要（time-digest.js，m00209）：把"刚才那半小时"按 15 分钟切片压成一行行大概。
  //   为什么要单独一层：past-window 是**按条数**的滑窗（群里热闹时 20 条只覆盖 40 秒），
  //   past-summary 是**跨时间的存量**（要攒 12 条 + 隔 30 分钟才动）。中间那段
  //   "刚刚聊完、已经滑出窗口"的历史以前直接消失 —— 于是"八点聊了十五分钟，八点十五
  //   才有人叫她"这种情况，她对前面那段一无所知。
  //   token 规矩：只在真有人叫她的那一轮现压、一片只压一次（片键永久有效）、只压
  //   滑出热窗口的片、本地先挑代表句再送模型。默认每片 160 字，一轮最多补 2 片。
  digest: {
    enabled: true,
    groupsOnly: true,        // 私聊本来就没有"滑出窗口"的问题（一轮一问一答）
    slotMs: 900000,          // 15 分钟一格
    slots: 4,                // 回看最近 4 格（= 1 小时）
    minMessages: 3,          // 一片少于 3 条不值得压（压出来也只有"说了两句话"）
    maxPerWake: 2,           // 一次唤醒最多新压几片（别为了一段背景连打 4 次小模型）
    maxChars: 700,           // 整段上限（与 context-budget 侧不登记配额配套，见该文件注释）
    perSlotChars: 160,       // 每片上限：大约 3~5 行
    maxLines: 5,
    pickLines: 12,           // 本地挑给模型的代表句条数
    keepSlots: 96,           // 磁盘上每个会话最多留多少片（96 × 15 分钟 = 24 小时）
    timeoutMs: 9000,         // 回复链路上的硬超时：超了本轮就不带，下次再压
    failThreshold: 3
  },
  // 工具结果预算（tool-result-budget.js）
  //   超上限时保留开头 + 结尾，中间换成省略标记。
  //   ⚠️ 以前这两个值只能手改 data/config.json 才生效（代码里 `|| 12000` 兜底），
  //   面板上看不到、也不知道有这回事 —— 属于"配置项存在但不可见"。
  tools: {
    toolResultMaxChars: 12000,  // 单条工具结果字符上限
    toolResultHeadRatio: 0.4,   // 头占多少（其余给尾巴；结论通常在末尾）
    // 按场景装载工具包（tool-scene.js，仅群聊）。46 个工具定义 18,072 字符，
    // 比整个人格提示词还大一倍，而实测只有 5 个工具做了 95% 的活。
    // false = 退回"每轮全挂"（改动前的行为），用于排查"她说自己不会唱歌"这类问题。
    sceneTrim: true,
    // 动作级工具权限（tool-policy.js，2026-10-31 的同赛道对标 P0-1）
    //   以前"能不能做这个动作"只有一行判断：masterOnly && !isMaster，
    //   而 masterOnly 只标了 3 个工具（schedule_task / send_file / dsh_task）。
    //   于是 dsh_task 之外真正能碰本机的、能改记忆的、能联网抓网页的，
    //   对所有白名单用户全开 —— 主人号一旦被盗等于把整台机器交出去。
    //   同类项目把这件事做成产品特性：dsh-qqbot 有 approval-channel + restrictPaths，
    //   qq-agent 的 allowSend 默认 false。这里把默认改回来的落点。
    //
    //   ⚠️ 默认值刻意等于"今天的行为"：deny/allow 都是空数组时，
    //   判定结果与改动前的 switchAllowed 逐条一致（test/test-tool-policy.mjs 有 41×6 的等价锁）。
    //   出问题的时候 `enabled:false` 就是一键回到昨天。
    policy: {
      enabled: true,
      // 未登记的工具（插件）默认放行并记一次日志；true = 反过来，默认拒绝。
      denyByDefault: false,
      // 黑名单：最高优先级，主人也不例外（表达"这个动作谁都别做"）。
      deny: [],
      // 非空 = 白名单模式，只放行列出的工具。
      allow: [],
      // true = 主人触发时可以无视 where（群聊专属动作在私聊里也放行）。
      // needs 永远生效 —— 没配视觉模型，主人来了也看不了图。
      masterOverride: false
    }
  },
  // 失败可见化（src/error-reply.js，2026-10-29 学自 AstrBot 的 persona_error_reply）
  //   以前模型彻底失败时只有一行 console.error：用户端看到的静默和"她决定不接话"
  //   一模一样，面板上也查不到任何记录。这里决定"要不要说、说给谁"。
  //   两类失败刻意分开：瞬时故障（超时/断网/限流/5xx）说一句人话圆过去；
  //   运营故障（欠费/密钥/参数）只给主人发技术诊断，绝不进群。
  errorReply: {
    enabled: true,
    // 同一会话的提示冷却。一个坏端点会在几秒内失败很多轮，
    // 没有冷却就是"卡了一下"刷屏 —— 那比沉默更像机器人。
    cooldownMs: 600000,        // 10 分钟
    // 群里被点名时要不要说人话。关掉 = 只在私聊里提示。
    inGroup: true,
    // 运营类失败（欠费/密钥）要不要给主人发诊断。只在私聊里发，且只发给 masterQQ。
    operatorNotice: true,
    // 覆盖某几类用户端文案（键 = error-reply.js 的 kind）。
    // 值留空数组 = 该类不说话（例如不想让她说"网抽风了"）。
    lines: {}
  },
  // 记忆自动整理：条数超阈值且距上次超过冷却时间时，在运行结束后后台合并/去重/删过时
  memory: {
    consolidateEnabled: true,
    consolidateMinIntervalMs: 21600000  // 默认 6 小时
  },
  // 长期事实记忆（memory-facts.js，学自《记忆模块参考包》的三层记忆）
  //   只记"一年后仍有用"的信息（称呼/生日/城市/职业/约定/偏好/雷点/重大事件），
  //   按 QQ 存 → 私聊和各个群共享，换个群也认识他。
  memoryFacts: {
    enabled: true,
    injectLimit: 8,               // 每轮最多注入几条
    minIntervalMs: 1800000,       // 同一会话两次提取的最小间隔（30 分钟）
    minNewMessages: 16,           // 攒够多少条新消息才提取
    // 遗忘衰减（2026-10-26 接线）：decayFacts/forgetWeakFacts 早就写好了，
    // 但从来没人调用 —— 一条三年前的旧事和昨天的事等权。
    // 0.02/天 ≈ 50 天掉 1.0；低于 0.3 的事实会被淡出（rule/negative 永久豁免）。
    decayEnabled: true,
    decayRatePerDay: 0.02,
    decayMinWeight: 0.3,
    decayIntervalMs: 72000000,     // 20 小时跑一次（挂半小时轮询上，等于每天一次）

    // ── 概率式召回 + 联想链（2026-10-27，学自 dsh-rofm 的召回那一半）──────
    // 原来的检索是**确定性** top-N：同一个说话者、同一批事实，每轮注入逐字相同。
    // 这跟表情包那次是同一个坑（按次数做全序 → 头几张自锁成招牌图）：高分项每轮出现 →
    // 更容易被再次提及从而 +0.3 → 下一轮分更高，低分项永远排不上。
    // 打开后会改成「必入的仍然必入（雷点/规矩）+ 其余按 α×score 加权无放回抽样 + 顺着
    // 共享关键词再想起一两条」。detail 见 src/fact-recall.js 文件头。
    recallSampling: true,
    recallTemperature: 1,          // >1 更随机（压平权重差异）/ <1 更偏向高分
    recallAssocMax: 1,             // 联想最多**额外**带几条（有独立额度，不挤占正常召回）
    recallMaxGeneration: 4,        // 最多联想几跳；p(5)≈0.55、p(8)≈0.18，再往后基本听不见
    recallMinShared: 1,            // 至少共享几个"有区分力的关键词"才算联想候选
    recallMaxDocRatio: 0.8,        // 出现在 80% 以上事实里的关键词判为无区分力
                                   // （事实一律以昵称开头，昵称的二元组必须在这里被筛掉，
                                   //   否则同一个人的事实两两相连，联想退化成完全图。
                                   //   ⚠️ 别调低：设过 0.5，结果把真正的联想之桥一起砍掉了）
    recallTopShare: 0.5            // 直接名额里"必须想起"的比例（一半确定性检索 + 一半随机）
  },
  // 群级记忆（group-facts.js，2026-10-26）：按会话存"这个群是什么地方 / 有什么规矩 / 他们的梗"。
  // 与 facts 的区别：facts 的主语是**某个人**（按 QQ 存、跨群可见），这里是**群本身**（按会话存）。
  // 关掉只是不再注入/不再新增，磁盘上已有内容不删。
  groupFacts: {
    enabled: true,
    injectLimit: 6,           // 每轮最多注入几条（再多就变成背群规）
    decayRatePerDay: 0.02,
    decayMinWeight: 0.3,
    // 与 memoryFacts 同一套概率召回（一个群开久了也有十几条印象，同样会自锁）
    recallSampling: true,
    recallAssocMax: 1,
    recallMaxGeneration: 4
  },
  // 黑话参考（jargon.js，2026-11-04）：这批消息里出现的已知词，机械匹配出来连释义一起贴上。
  // 为什么要它：群梗库/梗百科全靠模型**主动调** search_meme 才看得到，而它不认识那个词的
  // 时候根本想不到去查 —— 于是把"典"读成"典型"、把"急了"当陈述，一本正经接一句错的。
  // 只给参考，不给台词（段头写明"不一定对得上这个群的用法、别念释义"）。
  // 2026-11-07 接梗版：词条多了「可回」示例（从用法里抠一句示范回法），
  // 段头也从"看懂就行"改成"接住话"，并支持别名（"暴漫"→"暴走漫画"）。
  jargon: {
    enabled: true,
    limit: 4,            // 最多几条（再多就变成词典，模型会去复述它）
    perItemChars: 60,    // 单条释义截断
    perReplyChars: 24,   // 「可回」示例截断（示范一句就够，不是台词本）
    maxScan: 40,         // 最多回头扫多少条消息
    group: true,         // 群梗库（data/memes.json，只读正式库，候选池永不参与）
    wiki: true           // 梗百科（data/memewiki/wiki.json，6792 条；关掉省一次索引加载）
  },
  // 贴吧语料库（tieba-corpus.js，2026-11-08）：从贴吧楼层量出来的"人怎么说话"。
  // 为什么要它：humanVoice 那套规则能防"播音腔"，防不了"AI 味"——句子太完整、
  // 处处解释和总结、每句都像在写说明文。贴吧语感正好相反：短句、一句一停、
  // 反问多于陈述、句尾挂着"吧/呗/啊/咯"、而且不解释自己的话。这些靠人写规则写不出来。
  // 只给画像和例句（"只学语气，别抄内容"），不给台词；关掉整段消失，提示词逐字回到从前。
  // 数据在 src/data/tieba-corpus/corpus.json（随程序发布，不在用户 data/ 里）。
  tiebaCorpus: {
    enabled: true,
    mode: 'both',        // hint（只给画像）| sample（只给例句）| both
    strength: 'medium',  // light | medium | strong —— 只改措辞强度，不改内容
    maxSamples: 4,       // 例句最多几条（再多就变成台词本，模型会逐条复述）
    chars: 420           // 整段上限（context-budget 那边还有一层配额）
  },
  // 反思层（reflection.js，2026-10-26）：不看"有没有人叫我"，定期把没处理过的消息
  // 按人分组各喂一次，提取长期事实。它补的是"只有被 @ 的人才会被记住"这个洞。
  // ⚠️ 这是唯一一个会「按人数 × 会话数」放大模型调用的模块，预算三闸都在这里。
  reflection: {
    enabled: true,
    minPending: 20,           // 攒够多少条未处理就立刻反思
    minLinesPerPerson: 3,     // 一个人至少说几句才值得单独喂一次
    maxPerRun: 60,            // 单次最多取多少条消息（从最旧的开始，防止饿死旧消息）
    // 冷启动优先（2026-10-26）：还没关系记忆的人排前面。原来固定取"发言最多的 4 人"，
    // 结果熟人反复被提取、新面孔永远轮不到 —— 真机 90 轮里关系段一次都没注入过。
    maxPeople: 6,             // 单次最多给几个人各调一次模型（成本闸）
    refreshPeoplePerRun: 2,   // 都覆盖过之后每轮只刷新几个熟人（关系是覆盖式，刷多了纯浪费）
    idleMs: 600000,           // 消息不多时，安静 10 分钟也反思一次
    // 每日额度（2026-10-26 改）：原来是死数 3。真机发现下午 19:51 就烧完了，
    // 之后一小时群里 20+ 条消息一条都没学到 —— 固定次数对"热闹的群"和"冷清的群"一视同仁。
    // 现在按当天实际消化的消息量给额度：
    //   allowed = clamp(1 + ⌊processed / runsPerMessages⌋, minRunsPerDay, maxRunsPerDay)
    maxRunsPerDay: 8,         // 硬上限（成本闸）
    minRunsPerDay: 3,         // 保底（等于旧的固定 3，冷清会话不多花钱）
    runsPerMessages: 40,      // 每消化 40 条消息 +1 次额度
    backlogSkip: 600,         // 积压超过这个数只处理最近一段（否则永远在补历史）
    maxChatsPerTick: 2,       // 每 5 分钟这一轮最多处理几个会话（成本闸）
    intervalMs: 300000,       // 反思轮询间隔
    // 群级提取（2026-10-26）：每轮反思**额外**调一次模型，只问"这个群有什么稳定特征"。
    // 它是成本闸里最贵的一项（每人一次 + 群一次），所以只在批次够大时才跑：
    // 3 条消息的批次去总结群画像，只会总结出噪声。
    groupPass: true,
    groupPassMinLines: 20,
    relationPass: true        // 按人提取时顺带更新"我和他之间"的关系（覆盖式，一次一条）
  },
  mood: {
    enabled: true
  },  // 人设回路（vibe.js）：此刻心情 / 关系账本 / 沉默档，只写进提示词，不参与任何闸门判定。
  // 和 mood 是两个时间尺度：mood.score 是底色（慢，拍一拍预算读它），这里是此刻情绪（快，指数半衰期）。
  // 设为 enabled:false 就整段不注入，退回原来的单行情绪提示。
  vibe: {
    enabled: true,
    halfLifeMin: 40,
    // 精力 / 社交意愿（第三维，2026-11-03，**默认关**）。
    // 情绪之外还有两个没名字的底色："这会儿有点乏"、"这会儿不想接话" ——
    // 它们不属于那 14 种情绪，却直接决定句子长短和要不要起话头。
    // 关着的理由：和 mood.score / vibe.blend 三者叠加时容易写出自相矛盾的提示词，
    // 先按需打开；打开后才会有【这会儿不太想接话】【有点乏】这类段。
    sociability: false,
    sociabilityHalfLifeMin: 90,   // 乏劲儿的半衰期比情绪长（情绪 40 分钟）
    sociabilityThreshold: 0.15    // 偏离中间值多少才值得说一句
  },
  // 群友人格画像（member-profile.js）：MaiBot"心理学人格模型"的本地降维版。
  // 四个粗粒度维度（亲和/情绪/说话/群里），纯本地统计 + 按 QQ 加权平均持久化，零模型调用。
  // 只在"当前说话者"有足够样本（≥ minSamples）时注入提示词；样本不足整段不出现。
  // 和 style-profile（怎么说话）、facts（他是谁）、relation（我们什么关系）三者分工，不重复。
  memberProfile: {
    enabled: true,
    minSamples: 12,          // 样本不足就不给画像（宁可不说，也别带偏）
    limit: 80                // 每次观察只看最近多少条消息
  },
  // 好感度（affinity.js）：这个人和它现在多近，一个数，按 QQ 跨群，会淡。
  //
  // 和 relation（记忆里那段自然语言）分工不同：relation 记的是"我知道他什么事"，
  // 这里记的是"我更想搭理谁"。前者进提示词当事实，后者**只做行为调制**
  // （气泡预算/回得快不快/敢不敢损），提示词里只出现一句定性说法，永远不出现数字。
  //
  // 两条腿：日常信号（local，±0.02/次，封顶 0.35，7 天半衰）撑不起"自己人"；
  // 真要走到极端，只能靠模型显式记的那笔（explicit，±0.15/次，一天最多 6 笔，30 天半衰）。
  // 这个上限是刻意的 —— 纯工具驱动的数字必然会被按到全群顶格，MumuBot 就因为
  // 这件事把整个好感度功能删了（见 CHANGELOG）。给它一个攒不到头的天花板。
  affinity: {
    enabled: true,
    halfLifeDays: 30,        // 真发生过的事记得久
    localHalfLifeDays: 7,    // 日常感觉不联系就淡
    maxStep: 0.15,           // 单次显式调整硬上限
    dailyCap: 6,             // 一天最多记几笔（防模型把它当按钮按）
    localCap: 0.35,          // 日常那条腿的封顶
    localStep: 0.02,         // 日常单次步长
    minShow: 0.25            // 低于这个不注入提示词（不占预算）
  },
  // 顶用教训（promotion.js，批次 D1）：从真实反馈里攒出来、已经批过的行为级教训。
  //
  // 这条路的三段都有自己的闸门：先攒证据（promote-lessons.mjs 扫会话），
  // 再人工晋升（--promote），最后才在这里注入。**注入只认 promoted**，
  // 而且只在它被攒出来的那个会话说 —— 跨群的证据本来就不合并，注入时也不破例。
  // 没有教训时整段不出现（空串不占预算）。
  lessons: {
    enabled: true,
    limit: 3,               // 最多注入几条（多了就变训话）
    maxChars: 400,          // 整段硬上限
    checkPersonaVersion: false // 开了就要求教训的人设指纹与当前一致
  },
  // 本地日记（学自实施包 08）：每天给每个聊得来的会话写一篇她自己的日记。
  //   只写"已经过完的那一天"（默认早上 6 点后补昨天），一天一篇、不覆盖。
  diary: {
    enabled: true,
    hour: 6,                // 过了这个点才写"昨天"（避免半夜写半截的一天）
    minMessages: 12,        // 昨天至少这么多条消息才写（太冷清的日子不硬编）
    maxMessages: 200,       // 最多喂给模型多少条消息
    maxChars: 8000,         // 喂给模型的总字数上限
    maxPerDay: 3,           // 一次检查最多补几篇（防开机补太多）
    injectEntries: 2,       // 提示词里带最近几天的日记
    injectChars: 220        // 每条在提示词里的截断字数
  },
  // QQ 空间说说（NapCat 扩展接口 /send_qzone_msg）：把日记发到她自己的空间。
  // ⚠️ 日记里装的是群友说过的话。默认 ugcRight=64（仅自己可见），改成 1（所有人可见）
  //    之前先想清楚：那等于把群里的对话片段公开出去。
  qzone: {
    enabled: true,             // 总开关：关掉 = 不发，日记也不再生成脱敏版
    autoPublishDiary: true,    // 日记写好后自动发一条
    ugcRight: 64,              // 1 所有人可见 / 4 好友可见 / 64 仅自己可见
    maxPerDay: 1,              // 每天最多自动发几条（0 = 不限）
    maxChars: 900,             // 说说正文上限（QQ 空间本身的上限约 1000 字）
    includeTitle: true,        // 正文前带【标题】
    publicSafe: true           // 用生成时产出的脱敏简版（关掉 = 发全文，只靠正则兜底）
  },
  // 桌面端/控制台
  server: {
    port: 3210,
    // 监听地址：127.0.0.1 = 只有本机能开（默认，最安全）
    //           0.0.0.0   = 同一局域网的手机/平板能开（手机轻量版必需）
    // 非回环监听时 token 必填，否则启动会强制退回 127.0.0.1（见 app.js auditBindHost）
    bindHost: '127.0.0.1',
    token: '',                // 控制台访问令牌；留空 = 不校验（仅 bindHost 为回环时允许）
    autoStart: false,         // 开机自启（仅 Electron 桌面端生效）
    closeToTray: true         // 点关闭 = 最小化到托盘
  },
  // 预算保险丝：今日估算成本达到上限（元）自动暂停；0 = 不限制
  //
  // dailyTokens / trimAt 是 2026-10-31 P1-1 加的**中间档**，与 dailyCostYuan 分工：
  //   · dailyCostYuan 到顶 = 暂停（`pauseReason='budget'`，行为一个字没变）；
  //   · dailyTokens 到顶 = 降档（degrade）：停主动发言，被 @ / 私聊照常回；
  //   · 用到 trimAt（默认 85%）= 轻省（trim）：这一轮只砍可重算的段
  //     （往事摘要/日记/表情库/参与度参考，见 usage-gate.js 的 SAVING_DROP）。
  //
  // ⚠️ 两个新键的默认值必须"等于没配"：dailyTokens=0 表示没有这条上限，
  //    于是 usageGate() 恒返回 ok —— 没调过配置的人，行为与改造前逐字相同。
  //    这条等价性是 `test/test-usage-gate.mjs` 的第一条断言，改动默认值会当场报红。
  budget: {
    dailyCostYuan: 0,
    dailyTokens: 0,           // 今日 token 上限；0 = 不限制（默认与旧行为等价）
    trimAt: 0.85              // 用到上限的这个比例开始砍可重算段；只接受 (0,1]
  }
};

function deepMerge(base, override) {
  if (override === null || override === undefined) return structuredClone(base);
  if (typeof base !== 'object' || base === null || Array.isArray(base)) return structuredClone(override);
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value && typeof value === 'object' && !Array.isArray(value) && base[key] && typeof base[key] === 'object' && !Array.isArray(base[key])) {
      out[key] = deepMerge(base[key], value);
    } else if (value !== undefined) {
      out[key] = structuredClone(value);
    }
  }
  return out;
}

/** 掩码形态：正常掩码（••/****），或被 ASCII 编码器"吃掉"后的残骸（连续问号）。 */
function looksMasked(value) {
  const text = String(value ?? '');
  if (!text) return false;
  if (text.includes('••') || text.includes('****')) return true;
  return /\?{4,}/.test(text);
}

/**
 * 掩码不该出现在配置里：它只是给界面看的占位符，一旦落盘就会被当成真密钥发出去。
 * 更隐蔽的是 `sk-••••••••107d` 这种掩码经过一次 ASCII 编码会变成 `sk-????????107d`，
 * 连 stripMaskedSecrets 都认不出来，于是模型请求拿一串问号当 key，
 * 表现就是「聊着聊着机器人突然不回话，而界面显示密钥已配置」。
 * 这里按 providers 目录把真密钥找回来；找不到就清空——宁可显示「未配置」。
 */
function healMaskedSecrets(cfg) {
  if (!cfg || typeof cfg !== 'object') return cfg;
  const providers = Array.isArray(cfg.providers) ? cfg.providers : [];
  const norm = (value) => String(value ?? '').trim().replace(/\/+$/, '');
  const real = (...candidates) => {
    for (const candidate of candidates) {
      if (candidate && !looksMasked(candidate)) return String(candidate);
    }
    return '';
  };
  const keyByBaseUrl = (url) => {
    const target = norm(url);
    if (!target) return '';
    const hit = providers.find((p) => p && norm(p.baseURL) === target);
    return hit ? real(hit.apiKey) : '';
  };

  if (cfg.api && looksMasked(cfg.api.apiKey)) {
    const byId = providers.find((p) => p && p.id === cfg.api.provider);
    cfg.api.apiKey = real(byId?.apiKey, keyByBaseUrl(cfg.api.baseUrl));
  }
  if (cfg.vision?.qwen && looksMasked(cfg.vision.qwen.apiKey)) {
    cfg.vision.qwen.apiKey = real(keyByBaseUrl(cfg.vision.qwen.baseUrl), cfg.audio?.apiKey);
  }
  if (cfg.audio && looksMasked(cfg.audio.apiKey)) {
    cfg.audio.apiKey = real(cfg.vision?.qwen?.apiKey, keyByBaseUrl(cfg.audio.baseUrl));
  }
  // 协议端令牌没人能还原，坏的直接清掉，让用户重登一次
  for (const field of ['accessToken', 'httpAccessToken']) {
    if (cfg.snowluma && looksMasked(cfg.snowluma[field])) cfg.snowluma[field] = '';
  }
  if (Array.isArray(cfg.webSearch?.anysearchKeys)) {
    cfg.webSearch.anysearchKeys = cfg.webSearch.anysearchKeys.filter(
      (key) => key && !looksMasked(key)
    );
  }
  return cfg;
}

/**
 * 配置完整性 + 身份闸（2026-10-25）
 *
 * 起因：config.json 是全项目**唯一**承载"她是谁"的文件（人设 + 密钥 + 白名单），
 * 但它偏偏是唯一不走 `json-store` 的 JSON —— 旧写法是
 * `catch { return structuredClone(DEFAULT_CONFIG) }`：不告警、不隔离原文件，
 * 进程照常起来变成出厂的小鲸鱼，而那个坏文件**原地不动**，等下一次
 * `updateConfig()` 用默认值把它覆盖掉 = 永久丢失、不可恢复。
 * 实测过：坏配置 → 出厂人设 + providers 为空 + 白名单为空 + **零日志**。
 * 表现是"服务正常、她不对劲"，和"服务挂了"一样难查（10-25 白名单事故同一家族）。
 *
 * 按 `json-store.js:14-24` 我们自己定的原则「**隔离后继续**」补齐：
 *   坏文件 → 改名 `.corrupt-<时间戳>` 留档（手工能捞）→ console.error 一条 → 才回默认。
 *
 * 再加一道身份闸（对应认知连续性样例的"反例 2：规则丢了不许强行唤醒"）：
 * 规则层为空时也要喊出来。空规则不是"失忆"，是"变成了别的东西"。
 * 这里只告警不停摆 —— 我们是常驻后台，拒绝启动 = 用户只看到"机器人不说话了"。
 */
let configIntegrity = { status: 'ok', quarantined: '', error: '', identityProblems: [], checkedAt: 0 };

/**
 * 人设正文的最短长度。短于它就是被清空/截断了，不是"写得简短"。
 * identity.js 的快照校验也用同一个值 —— 两处必须一致，否则"导出说合格、
 * 运行时说不合格"。
 */
export const MIN_ROLE_TEXT = 40;

/** 身份闸：纯函数，返回问题清单（不打印，便于测试直接断言）。 */
export function identityProblems(cfg) {
  const out = [];
  const p = cfg?.persona || {};
  if (!String(p.botName || '').trim()) out.push('persona.botName 为空');
  const role = String(p.roleText || '').trim();
  if (!role) out.push('persona.roleText 为空 —— 她会变成没有人格的通用助手');
  else if (role.length < MIN_ROLE_TEXT) out.push(`persona.roleText 只有 ${role.length} 字，疑似被清空或截断`);
  if (!String(p.masterQQ || '').trim()) out.push('persona.masterQQ 为空 —— 主人识别会失效');
  return out;
}

// ── 配置备份池（P2-8，2026-11-02，学 Estrella configBackupPath）──────────
//
// 轮转备份：每次成功落盘后把好配置同步进备份池（config-backup-0.json 最新，
// 最多 CONFIG_BACKUP_KEEP 份）。损坏时按新→旧找第一份能解析的恢复。
// 纪律：
//   · 备份失败绝不影响主写盘（备份是保命垫，不能变成新的故障点）。
//   · 恢复出的配置过 healMaskedSecrets + applySchema —— 和主路径同一条流水线，
//     不能"备份读出来就直接用"：备份里的掩码同样会污染请求。
//   · 恢复动作写进 configIntegrity.recoveredFrom，/api/status 能看见"现在是备份在跑"。

export const CONFIG_BACKUP_KEEP = 5;

/** 备份池文件名：config-backup-<n>.json，n=0 最新。 */
export function configBackupPath(n) {
  return path.join(DATA_DIR, `config-backup-${Number(n) || 0}.json`);
}

/** 读备份池里最新的一份可用配置（新→旧）。返回 null = 池子空/全坏。 */
function readLatestBackup() {
  for (let n = 0; n < CONFIG_BACKUP_KEEP; n += 1) {
    const p = configBackupPath(n);
    try {
      const text = fs.readFileSync(p, 'utf8');
      const data = JSON.parse(text);
      if (data && typeof data === 'object' && !Array.isArray(data)) return { n, data, path: p };
    } catch { /* 这份坏了，试下一份 */ }
  }
  return null;
}

/**
 * 把刚成功落盘的配置轮转进备份池（读旧→写新→删最老）。
 * 备份与主文件分开写：主文件原子写成功 ≠ 备份成功，反过来也一样 ——
 * 一份坏了另一份还在，这正是备份存在的意义。
 */
function rotateConfigBackup(cfg) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    // 读旧：把现有备份 0..K-2 上移成 1..K-1（同目录 rename，和隔离档同一纪律）
    for (let n = CONFIG_BACKUP_KEEP - 2; n >= 0; n -= 1) {
      const from = configBackupPath(n);
      const to = configBackupPath(n + 1);
      if (fs.existsSync(from)) fs.renameSync(from, to);
    }
    // 写新：备份 0 = 刚落盘的好配置。走唯一原子写实现（C2 契约）——
    // 备份文件写一半 = 备份池里躺了一份假好配置。
    writeJsonAtomic(configBackupPath(0), cfg);
  } catch (error) {
    console.warn('[config] 备份轮转失败（不影响本次保存）:', error?.message ?? error);
  }
}

/** 供 /api/status 暴露，让控制台能显示"你现在跑在出厂配置上"。 */
export function getConfigIntegrity() {
  return { ...configIntegrity };
}

/**
 * schema 迁移。目前只有 0→1（= 打上版本标记），但**骨架必须先立起来**：
 * 等真的要改字段名时再补，就得面对"现场有多少份没有版本的旧文件"这个未知数。
 * 纯函数：不读盘、不写盘，便于测试。
 */
export function applySchema(cfg, raw) {
  const from = Number.isFinite(Number(raw?.schema)) ? Number(raw.schema) : 0;
  if (from > CONFIG_SCHEMA) {
    // 程序比配置旧：新字段会被老程序悄悄丢掉，必须喊
    console.warn(
      `[config] ⚠️ 配置文件 schema=${from} 高于本程序支持的 ${CONFIG_SCHEMA}，` +
      `多出来的字段会被忽略（甚至被下一次保存覆盖）。请升级程序。`
    );
    configIntegrity = { ...configIntegrity, schemaFrom: from, schemaTo: CONFIG_SCHEMA, schemaTooNew: true };
    return cfg;
  }
  let out = cfg;
  if (from < 1) {
    // 0→1：没有需要搬运的字段，只是把版本标记打上。
    // 将来真的改字段，就在这里写一节：读旧键 → 写新键 → 删旧键。
    out = { ...out, schema: 1 };
  }
  configIntegrity = { ...configIntegrity, schemaFrom: from, schemaTo: CONFIG_SCHEMA, schemaTooNew: false };
  return out;
}

export function loadConfig() {
  const { data, status, quarantined, error } = readJsonDetailed(CONFIG_FILE, null, { tag: 'config' });
  configIntegrity = {
    status,
    quarantined: String(quarantined || ''),
    error: String(error || ''),
    identityProblems: [],
    checkedAt: Date.now()
  };

  const usable = data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  let cfg;
  if (status === 'ok' && usable) {
    cfg = healMaskedSecrets(deepMerge(DEFAULT_CONFIG, usable));
    cfg = applySchema(cfg, usable);
  } else {
    cfg = structuredClone(DEFAULT_CONFIG);
    // 'missing' 是首次启动，正常，不喊。只有真损坏/读不出来才喊。
    if (status === 'corrupt' || status === 'unreadable') {
      // 这一行最重要：把坏文件留下来。它可能只是结尾少个括号，手工就能救回来；
      // 一旦被默认值覆盖就永远没了。
      console.error(
        `[config] ⚠️ 配置文件${status === 'corrupt' ? '损坏' : '读不出来'}（原文件已留档：${quarantined || CONFIG_FILE}）`
      );
      // ── P2-8（2026-11-02）：先试备份池，出厂默认只是最后防线 ──
      // 隔离留档保住了坏文件的证据，但没保住能跑的配置 —— API Key/人设/白名单
      // 是长期积累的东西，断电写坏一次就清零，比"数据丢了"更糟的是
      // "机器人换了个人格继续说话"。备份池来自每次成功落盘后的轮转（rotateConfigBackup）。
      const backup = readLatestBackup();
      if (backup) {
        try {
          cfg = healMaskedSecrets(deepMerge(DEFAULT_CONFIG, backup.data));
          cfg = applySchema(cfg, backup.data);
          configIntegrity = { ...configIntegrity, status: 'recovered', recoveredFrom: backup.path };
          console.error(`[config] ↩️ 已从最近的好备份恢复（${path.basename(backup.path)}，是备份时刻的配置）。请尽快在面板里检查一遍。`);
        } catch (recoverError) {
          cfg = structuredClone(DEFAULT_CONFIG);
          console.error('[config] ⚠️ 备份也读不出来（', recoverError?.message ?? recoverError, '）—— 按出厂设置启动，人设/密钥/白名单全部为空。');
        }
      } else {
        console.error('[config] ⚠️ 没有可用备份，按出厂设置启动 —— 人设/密钥/白名单全部为空。');
      }
    }
  }

  const problems = identityProblems(cfg);
  configIntegrity.identityProblems = problems;
  for (const p of problems) console.warn(`[config] 身份闸：${p}`);
  return cfg;
}

let currentConfig = null;
let saveTimers = new Map();

/** 取当前生效配置（未初始化时从磁盘读）。 */
export function getConfig() {
  if (!currentConfig) currentConfig = loadConfig();
  return currentConfig;
}

/** 更新并持久化配置（浅合并到当前值；patch 里传对象字段则整体替换该字段）。 */
/** 白名单类配置的快照（只取会用到的字段，顺序稳定，便于比对）。 */
function snapshotAllow(cfg) {
  const list = (v) => (Array.isArray(v) ? v.map(String) : []);
  return {
    groups: list(cfg?.allow?.groups),
    private: list(cfg?.allow?.private),
    denyGroups: list(cfg?.deny?.groups),
    denyPrivate: list(cfg?.deny?.private),
    allowAllWhenEmpty: cfg?.allowAllWhenEmpty === true
  };
}

/**
 * 白名单变更审计：每次改动追加一行到 `data/config-changes.jsonl`。
 *
 * 为什么需要（2026-10-25 实机教训）：白名单是**静默生效**的硬边界 ——
 * 少一个群，那个群里她就完全不响应、连聊天记录都不留，看起来和"服务挂了"一模一样。
 * 而 config.json 没有历史，事后只能靠翻备份猜（这次备份还停留在 10-19，根本查不到）。
 * 所以改成"改一次记一笔"：谁改的查不到，但**改前改后和 diff 一定查得到**。
 */
function auditAllowChange(before, after) {
  if (JSON.stringify(before) === JSON.stringify(after)) return;
  const added = after.groups.filter((id) => !before.groups.includes(id));
  const removed = before.groups.filter((id) => !after.groups.includes(id));
  const line = JSON.stringify({ at: new Date().toISOString(), added, removed, before, after });
  try {
    fs.appendFileSync(path.join(DATA_DIR, 'config-changes.jsonl'), line + '\n', 'utf8');
  } catch (error) {
    console.error('[config] 白名单审计写入失败:', error?.message ?? error);
  }
  // 移除最危险：它会让机器人"在一个群里彻底消失"，必须出现在运行日志里，
  // 而不是只躺在审计文件中等人去翻。
  if (removed.length) console.warn(`[config] 白名单移除了 ${removed.length} 个群：${removed.join(', ')}`);
  if (added.length) console.log(`[config] 白名单新增 ${added.length} 个群：${added.join(', ')}`);
}

export function updateConfig(patch) {
  const before = snapshotAllow(getConfig());
  // 任何路径写进来的掩码都在落盘前还原成真密钥（见 healMaskedSecrets）
  currentConfig = healMaskedSecrets(deepMerge(getConfig(), patch));
  // 2026-10-26：身份闸以前只在 loadConfig 时算一次。改了人设之后
  // /api/status 显示的还是启动时的旧值 —— 面板会继续"一切正常"，
  // 而那正是这道闸存在的意义（让人看见"她现在跑在空人设上"）。
  configIntegrity = { ...configIntegrity, identityProblems: identityProblems(currentConfig), checkedAt: Date.now() };
  auditAllowChange(before, snapshotAllow(currentConfig));
  // P0-3 修的并发 bug：这里原来是**固定名** `${CONFIG_FILE}.tmp`。
  // config.json 里存着 apiKey 明文，而它有两个写入方（面板 /api/config、
  // 控制台 /api/mobile/config）和两个进程形态（Electron 桌面、`npm run server`）。
  // 固定 tmp 名让"同时保存"变成"互相覆盖 tmp，然后各自把对方的内容 rename 成自己的结果"。
  // 另外这里以前连 catch 都没有：写盘失败会把异常抛进 HTTP 处理链。
  writeJsonAtomic(CONFIG_FILE, currentConfig);
  // P2-8：落盘成功才轮转备份 —— 备份池里永远只有"验证写进去了"的好配置。
  rotateConfigBackup(currentConfig);
  return currentConfig;
}

/** 内存态改动（不落盘）——用于运行期覆盖（如自测注入 mock）。 */
export function setRuntimeConfig(cfg) {
  currentConfig = cfg;
}

/** 防抖保存：高频小改动合并写盘。 */
export function scheduleConfigSave() {
  clearTimeout(saveTimers.get('cfg'));
  saveTimers.set('cfg', setTimeout(() => {
    try {
      // P0-3：同 updateConfig —— 固定 tmp 名换成带 pid/序号的唯一名。
      writeJsonAtomic(CONFIG_FILE, getConfig());
      // P2-8：防抖保存成功也进备份池（面板高频改动的最后状态也是好配置）。
      rotateConfigBackup(getConfig());
    } catch (error) {
      console.error('[config] 保存失败:', error);
    }
  }, 400));
}

// ── 多身份（身份模式 Identity Mode）──────────────────────────────────────
// 设计要点：
//   物理会话键 baseChatKey（如 private:123456789）= 消息"从哪来"；
//   有效会话键 = baseChatKey + ':' + mode（如 private:123456789:tutor）；
//   不同身份的历史/记忆/进度天然隔离（store/memory 都按 chatKey 分文件）。

export const DEFAULT_MODE = 'assistant';

/** 拆解 chatKey：kind / id / mode / base。 */
export function parseChatKey(chatKey) {
  const parts = String(chatKey || '').split(':');
  const kind = parts[0] || '';
  const id = parts[1] || '';
  const mode = parts[2] || '';
  return { kind, id, mode, base: `${kind}:${id}` };
}

/** 取某物理会话当前激活的身份模式（未配置或已删除的模式回退默认）。 */
export function getIdentityMode(baseChatKey) {
  const cfg = getConfig();
  const rec = cfg.personaModes?.[baseChatKey];
  const mode = rec?.mode || DEFAULT_MODE;
  if (mode !== DEFAULT_MODE && !cfg.identityModes?.[mode]) return DEFAULT_MODE;
  return mode;
}

/** 设置某物理会话的身份模式并持久化。
 *  注意：deepMerge 对同名字段做"深层合并"，删除 key 会失效，因此显式重建整个对象后整体覆盖。 */
export function setIdentityMode(baseChatKey, mode) {
  const cfg = getConfig();
  const m = String(mode || DEFAULT_MODE);
  const next = { ...(cfg.personaModes || {}) };
  if (m === DEFAULT_MODE) delete next[baseChatKey];
  else next[baseChatKey] = { mode: m, switchedAt: Date.now() };
  // 先清空再写入，绕开 deepMerge 的"保留旧键"行为
  getConfig().personaModes = {};
  updateConfig({ personaModes: next });
  return m;
}

/**
 * 旁路整理模型：摘要/事实抽取/记忆整理/反思用它。
 * 留空 → 回落主模型（行为与从前完全一致，零风险）。
 * 对齐 Letta 的 sleep-time agent：整理不在等回复的链路上，可以换更便宜或更强的模型。
 */
export function utilityModelOf(cfg = getConfig()) {
  const api = cfg?.api || {};
  const own = String(api.utilityModel || '').trim();
  return own || String(api.model || '').trim();
}

/** 模型窗口大小：手配优先，其次 /models 探测值（由调用方缓存后在轮内传入）。 */
export function contextWindowOf(cfg = getConfig(), discovered = 0) {
  const want = Number(cfg?.api?.contextWindow);
  if (Number.isFinite(want) && want > 0) return Math.floor(want);
  const got = Number(discovered);
  return Number.isFinite(got) && got > 0 ? Math.floor(got) : 0;
}

/** 物理会话键 → 有效会话键（按当前身份模式追加后缀）。 */
export function resolveChatKey(baseChatKey) {
  const { mode } = parseChatKey(baseChatKey);
  if (mode) return String(baseChatKey);
  const m = getIdentityMode(baseChatKey);
  return m === DEFAULT_MODE ? String(baseChatKey) : `${baseChatKey}:${m}`;
}

/** personaRef → 完整 persona 对象。支持 builtin:<id> / custom:<名或custom_N>。 */
export function resolvePersonaRef(ref) {
  if (!ref) return null;
  const cfg = getConfig();
  const s = String(ref).trim();
  if (s.startsWith('builtin:')) {
    const p = PERSONAS[s.slice(8)];
    if (!p) return null;
    return { botName: p.name, selfNickname: '', roleText: p.text, participation: 'medium', customRules: '' };
  }
  const key = s.startsWith('custom:') ? s.slice(7) : (s.startsWith('persona:') ? s.slice(8) : s);
  const list = cfg.customPersonas || [];
  let found = list.find((p) => p && p.name === key);
  // 用稳定 id 绑定（custom_<hash>）也要认 —— 只认 name 的话，改了名字的绑定会静默失效
  if (!found) found = list.find((p) => p && String(p.id || '') === key);
  // 老的下标写法（custom_0）继续兼容
  if (!found && /^custom_\d+$/.test(key)) found = list[Number(key.slice(7))];
  if (!found) return null;
  return {
    botName: found.botName || found.name || cfg.persona.botName,
    selfNickname: found.selfNickname ?? '',
    roleText: found.text || '',
    participation: found.participation || cfg.persona.participation,
    customRules: found.customRules || ''
  };
}

/**
 * 解析某会话键应使用的人设与模式信息。
 * 优先级：personaBindings[有效键] > personaBindings[物理键] > 模式映射表 > 模式人设 > 全局默认。
 */
export function resolvePersona(chatKey) {
  const cfg = getConfig();
  const { base, mode } = parseChatKey(chatKey);
  const activeMode = mode || getIdentityMode(base);
  const modeDef = activeMode === DEFAULT_MODE ? null : (cfg.identityModes?.[activeMode] || null);

  const bindings = cfg.personaBindings || {};
  const ref = bindings[String(chatKey)] || bindings[base] || modeDef?.personaRef || '';
  const fromRef = resolvePersonaRef(ref);

  const persona = fromRef || {
    botName: cfg.persona.botName,
    selfNickname: cfg.persona.selfNickname,
    roleText: cfg.persona.roleText,
    participation: cfg.persona.participation,
    customRules: cfg.persona.customRules
  };
  return { persona, mode: activeMode, modeDef, baseChatKey: base };
}
