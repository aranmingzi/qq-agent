// GPT-SoVITS 语音合成客户端（角色本音，替代千问 TTS）
//
// 服务：gpt-sovits-app/GPT-SoVITS-v2pro-20250604/api_v2.py（127.0.0.1:9880）
// 模型：原神/星铁官方角色微调模型 + 带情绪标注的参考音频
//   胡桃    v4          GPT_weights_v4 + SoVITS_weights_v4
//   纳西妲   v4         GPT_weights_v4 + SoVITS_weights_v4
//   芙宁娜   v4         GPT_weights_v4 + SoVITS_weights_v4
//   神里绫华 v4         GPT_weights_v4 + SoVITS_weights_v4
//   花火    v2ProPlus   GPT_weights_v2ProPlus + SoVITS_weights_v2ProPlus
//   流萤    v2ProPlus   GPT_weights_v2ProPlus + SoVITS_weights_v2ProPlus
//
// 注意：API 是「全局单模型」，切换角色要重载权重。实测在 RTX3050 4GB 上
//   v4←→v4 切换 3.5~5.3s、v2ProPlus 1.2s，都能切成功 —— 前提是 G2PW 那个
//   onnx 多音字模型别抢显存（见 GPT_SoVITS/text/g2pw/onnx_api.py 的 CPU 兜底）。
//   显存被 G2PW 吃掉时的症状是 set_sovits_weights 报
//   `CUDA out of memory`，且一挂就是全部音色都挂。
// 这里做当前角色缓存，只有角色变化时才切换。

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DATA_DIR, getConfig, ENGINE_ROOT } from './config.js';
import { loadChatPool, pickChatRef } from './chat-refs.js';
import { resolveSpeed, describeSpeed } from './prosody.js';
import { applyPostChain, postChainEnabled, DEFAULT_POST_CHAIN, readWavInfo, peakOfPcm16 } from './voice-postchain.js';
import { writeSnapshot } from './gsv-state.js';
import { runProc } from './media-tools.js';
import { writeJsonAtomic, writeTextAtomic } from './atomic-write.js';
import { voiceLabel } from './voice-names.js';

const APP_DIR = path.join(ENGINE_ROOT, 'gpt-sovits-app', 'GPT-SoVITS-v2pro-20250604');
const DEFAULT_API = 'http://127.0.0.1:9880';
// API 地址可配（audio.gsvUrl）：默认 9880；测试或换端口时可以指到别处。
// 用函数而不是常量 —— config 支持热更新，读常量会拿到启动时的旧值。
function gsvApi() {
  try {
    const u = String(getConfig()?.audio?.gsvUrl || '').trim();
    if (u) return u.replace(/\/+$/, '');
  } catch { /* 配置读不出就用默认 */ }
  return DEFAULT_API;
}
const PY = path.join(APP_DIR, 'runtime', 'python.exe');
const ENTRY = path.join(APP_DIR, 'api_v2.py');
const INFER_YAML = 'GPT_SoVITS/configs/tts_infer.yaml';
const LOG_FILE = path.join(ENGINE_ROOT, 'gpt-sovits-api.log');

// 角色配置
export const GSV_VOICES = {
  // ★ 2026-11-08：8 个官方语音包重新落盘（gpt-sovits-models/<key>/），本表直接从磁盘
  //   实际文件生成，不做任何手写猜测 —— 权重/参考音频改了以后重跑 _genreg2.mjs 即可。
  //   路径一律相对 ENGINE_ROOT（= <安装根>/engines 或本仓库根），中文路径是允许的：
  //   api_v2 的 set_gpt_weights / set_sovits_weights 都能吃中文绝对路径（会 encodeURIComponent）；
  //   只有「控制台输出」需要 PYTHONIOENCODING=utf-8，见 tools/start-gsv.ps1。
  //   版本差异：v4 走 vocoder 分支（sample_steps 有效），v2ProPlus 不吃 sample_steps。
  //   v4 三只官方包只带 1 条【默认】参考音频 → 没有分情绪切换，靠 prosody/ver 参数调语气。
  hutao: {
    name: '胡桃',
    // v4 官方权重；官方包只带 1 条【默认】参考音频，其余情绪参考由本机真人语料补齐（见下方 emotions）
    gpt: 'gpt-sovits-models/hutao/v4/胡桃_ZH/胡桃_ZH-e10.ckpt',
    sovits: 'gpt-sovits-models/hutao/v4/胡桃_ZH/胡桃_ZH_e10_s860_l32.pth',
    ref: 'gpt-sovits-models/hutao/official-refs/hutao_01.wav',
    prompt: '没什么啦，是老孟之前拜托我的事，小菜一碟，很快就能解决。',
    // ★ 2026-11-09 根治：默认 + emotions 全部换成官方语音参考（AnimeWwise 抽取 + 说话人
    //   嵌入筛选，独立 GT 簇验证 old→new +0.018）。旧参考仍在 reference_audios/ 下。
    emotions: {
    '中立': { ref: 'gpt-sovits-models/hutao/official-refs/hutao_02.wav', prompt: '我可不希望普通人都变得疑神疑鬼。不该知道的事，不知道更好。' },
    '开心': { ref: 'gpt-sovits-models/hutao/official-refs/hutao_03.wav', prompt: '是吗？只要能达成目标，做什么和怎么做都是细节问题吧。' },
    '难过': { ref: 'gpt-sovits-models/hutao/official-refs/hutao_04.wav', prompt: '唔？没想到你们还认识钟离呀，那我解释起来也省事多了。' },
    '生气': { ref: 'gpt-sovits-models/hutao/official-refs/hutao_05.wav', prompt: '好啦，老孟，你就继续往木牌上写广告吧！这可直接关系到我们之后的生意。' },
    '吃惊': { ref: 'gpt-sovits-models/hutao/official-refs/hutao_06.wav', prompt: '唔，总之先回往生堂再说吧。狼哥的事，和老孟有很深的关系。' },
    },
  },
  nahida: {
    name: '纳西妲',
    // v4 官方权重；官方包只带 1 条【默认】参考，情绪参考由本机真人语料补齐（见下方 emotions）
    gpt: 'gpt-sovits-models/nahida/v4/纳西妲_ZH/纳西妲_ZH-e10.ckpt',
    sovits: 'gpt-sovits-models/nahida/v4/纳西妲_ZH/纳西妲_ZH_e10_s1400_l32.pth',
    ref: 'gpt-sovits-models/nahida/official-refs/nahida_01.wav',
    prompt: '为此，有许多人哪怕承受痛苦，也要开拓全新道路。',
    // ★ 2026-11-09 根治：官方语音参考（独立 GT 簇验证 old→new +0.055）。
    emotions: {
    '中立': { ref: 'gpt-sovits-models/nahida/official-refs/nahida_02.wav', prompt: '我心中也留有了很多疑惑，需要时间来整理。' },
    '开心': { ref: 'gpt-sovits-models/nahida/official-refs/nahida_03.wav', prompt: '毕竟，那位巨硕的草之龙，也应该是你们的「家人」。' },
    '难过': { ref: 'gpt-sovits-models/nahida/official-refs/nahida_04.wav', prompt: '这个梦拥有创造虚幻之人的能力，才会如此令人流连忘返。' },
    '吃惊': { ref: 'gpt-sovits-models/nahida/official-refs/nahida_05.wav', prompt: '抱歉，我突然说了难懂的话，但我觉得很有可能。' },
    },
  },
  ayaka: {
    name: '神里绫华',
    // v4 官方；官方参考偏端庄慢速（3.5 字/秒），1.15 提到约 4.0 且不影响咬字；情绪参考见下方 emotions
    gpt: 'gpt-sovits-models/ayaka/v4/神里绫华_ZH/神里绫华_ZH-e10.ckpt',
    sovits: 'gpt-sovits-models/ayaka/v4/神里绫华_ZH/神里绫华_ZH_e10_s670_l32.pth',
    ref: 'gpt-sovits-models/ayaka/official-refs/ayaka_01.wav',
    prompt: '因此…我对这位陌生人十分好奇，很想见见对方。',
    speed: 1.15,
    // ★ 2026-11-09 根治：官方语音参考（独立 GT 簇验证 old→new +0.026）。
    emotions: {
    '中立': { ref: 'gpt-sovits-models/ayaka/official-refs/ayaka_02.wav', prompt: '您好，我这边有份服装设计图纸，想劳烦您看一看。' },
    '开心': { ref: 'gpt-sovits-models/ayaka/official-refs/ayaka_03.wav', prompt: '真想走遍七国，看看别人过着怎样的生活。' },
    '难过': { ref: 'gpt-sovits-models/ayaka/official-refs/ayaka_04.wav', prompt: '也只能相信八重宫司了。她与将军关系密切，或许会有办法…' },
    '吃惊': { ref: 'gpt-sovits-models/ayaka/official-refs/ayaka_05.wav', prompt: '说起来，我和旅行者有点像呢，我有兄长，你也有妹妹。' },
    },
  },
  sparkle: {
    name: '花火',
    // ★ 2026-11-10 1.3.0 自训权重（e30e15 = SoVITS e30_s630 + GPT e15，见下方选型说明）。
    // 旧权重 gpt-sovits-models/sparkle/v2ProPlus/花火/ 保留原处，回滚只需改回这两行。
    //
    // 选型数据（chain 口径，18 样本/组）：
    //   old 0.769 / e20e10 0.778 / e30e15 0.782，7 组合全表 e30e10 0.804 最高但
    //   e30e15 在 chat 参考上抗污染更强（旧 0.610 → 新 0.674），故取 e30e15。
    //   raw 口径新旧打平（0.841 vs 0.839，差值 < 单条噪声 sd 0.015），
    //   即新权重的收益全在「被 chat 参考带偏时少偏一点」，不在绝对音色。
    gpt: 'gpt-sovits-models/sparkle/trained-1.3.0/sparkle-e15.ckpt',
    sovits: 'gpt-sovits-models/sparkle/trained-1.3.0/sparkle_e30_s630.pth',
    ref: 'gpt-sovits-models/sparkle/official-refs/sparkle_01.wav',
    prompt: '何止！有一次我戴着哀嚎面具，混进了他们的剧团。',
    // ★ 2026-11-09 根治：官方语音参考（独立 GT 簇验证 old→new +0.089）。
    emotions: {
    '开心': { ref: 'gpt-sovits-models/sparkle/official-refs/sparkle_02.wav', prompt: '那好办，我在面具上写个「勿扰」，避免和人交流就可以了，对吧？' },
    '难过': { ref: 'gpt-sovits-models/sparkle/official-refs/sparkle_03.wav', prompt: '乐子人调查乐子事件，我敢打包票，绝对不会出现事故的！' },
    '吃惊': { ref: 'gpt-sovits-models/sparkle/official-refs/sparkle_04.wav', prompt: '秘密~还好我跑得快，要是再晚一点，你就看不到我准备的烟花了。' },
    '恐惧': { ref: 'gpt-sovits-models/sparkle/official-refs/sparkle_05.wav', prompt: '…好吧，看你这个表情是不会相信我的…没事，我可以明天再来问你一遍！' },
    },
  },
  liuying: {
    name: '流萤',
    // ★ 2026-11-10 v4 LoRA 换装（E:\声音\GPT-SOVITS-V4(流萤整合包)，圈圈AI吧 250424 整合版）。
    //   权重：GPT firefly-e50.ckpt + SoVITS firefly_e10_s4420_l32.pth（pth 头 = "04" → v4 LoRA，
    //   process_ckpt.head2version 判为 ['v2','v4',True]，voiceVersion() 自动走 v4 分支）。
    //   旧 v2ProPlus 权重 gpt-sovits-models/liuying/v2ProPlus/firefly/ 原处保留，回滚只改这三行。
    gpt: 'gpt-sovits-models/liuying/v4/firefly/firefly-e50.ckpt',
    sovits: 'gpt-sovits-models/liuying/v4/firefly/firefly_e10_s4420_l32.pth',
    // ★ 2026-11-12 整合包全量嵌入：15 条参考音频 + 作者 4 组参数预设。
    //   原始素材在 E:\声音\...\firefly\，48k/32k、f32/s16、单/双声道混杂，
    //   已统一归一化为 32k / pcm_s16le / 单声道落在 pack/refs/ 下，文本在 pack/refs.json。
    //   为什么必须归一化：GPT-SoVITS 内部一律按 32k 单声道处理，采样率不统一就会在
    //   服务端各走一遍不同的重采样路径，同一权重下音色对着实机产物漂移。
    pack: {
      dir: 'gpt-sovits-models/liuying/v4/firefly/pack/refs',
      manifest: 'gpt-sovits-models/liuying/v4/firefly/pack/refs.json',
    },
    // 默认参考：包内【默认】条（接下来，我们走这边吧）。实机 n=2 句 margin +0.0436，
    // 在 15 条包内参考里排第 4，是三条【默认】里唯一稳的
    // （「你问过这个问题的…」−0.0186、「重要的不是…」+0.0118）。
    // 官方 12 条 refs 仍更稳（01/+0.053、03/+0.072、07/+0.053），未删除、可随时切回。
    ref: 'gpt-sovits-models/liuying/v4/firefly/pack/refs/default_zou.wav',
    prompt: '接下来，我们走这边吧。',
    // ── 六档情绪（= GSV_TAGS 全集）：4 档来自整合包 + 2 档本机语料自建 ──
    //   包内 margin（ERes2NetV2，n=2 句均值，口径 = 本角色均值 − 其它 7 角色最高）：
    //     开心 kaixin_ai2   +0.0877 ★包内第一（kaixin_ai222 +0.0684 / kaixin_line +0.0529）
    //     中立 zhongli_line +0.0397（zhongli_ai1 +0.0381 / zhongli_ai111 +0.0063）
    //     难过 beishang_line −0.0229（ai444 −0.0251 / ai4 −0.0256，三条全负）
    //     恐惧 jinshen_line −0.0294（ai3 −0.0133 / ai333 −0.0152，三条全负）
    //   负的两档仍留在表里：toneRefMode='all' 或手动指情绪时能用。
    //   params 直接抄包内空目录名（作者 A/B 出来的值）：
    //     开心 top-k91/停顿0.23/采样16、中立 top-k95/0.29/16、
    //     中立谨慎 top-k92/0.23/32、一点悲伤 top-k100/0.25/32/语速0.95。
    //   映射：中立谨慎 → 恐惧档、一点悲伤 → 难过档（语义最接近的一档）。
    //   注：params 里的 topK 能过 PARAM_BOUNDS（上界已放宽到 100），
    //       若仍是旧的 20，这四组预设会被静默夹成 20 —— 一条都落不了地。
    //
    // ★ 2026-11-20 补【生气】【吃惊】：整合包只带「中立 / 开心 / 中立谨慎 / 一点悲伤」
    //   四组素材，GSV_TAGS 的另外两档作者没做，E:\声音 全盘也没有现成 wav；旧的
    //   v2ProPlus 6 条 reference_audios 已随 11-20 清理删除。改从 1150 条动画台词语料
    //   （voice-sets/liuying/raw，配同名 .lab 逐字文本）里挑 3 条/档自建，用
    //   ffmpeg -ac 1 -ar 32000 -c:a pcm_s16le 归一化后落 pack/refs/，与包内 15 条同规格；
    //   时长 3.24–5.47 s，落在 TTS.py 要求的 3~10 s 内（整句不切不改，避免掐头去尾）。
    //   作者没给这两档参数，借最接近的组：生气借【开心】组（短停顿 0.23 + 高力度），
    //   吃惊借【中立】组（停顿 0.29、不赶）。
    //   EMOTION_REF_ALLOWLIST.liuying 同步从 ['开心'] 放开到六档全开。
    emotions: {
    '中立': {
      ref: 'gpt-sovits-models/liuying/v4/firefly/pack/refs/zhongli_line.wav',
      prompt: '不过，不能自由行动还是挺不方便的，银狼，能帮帮我吗。',
      params: { topK: 95, fragmentInterval: 0.29 },
      sampleSteps: 16,
      packLabel: '中立',
    },
    '开心': {
      ref: 'gpt-sovits-models/liuying/v4/firefly/pack/refs/kaixin_ai2.wav',
      prompt: '我还知道你们经常在银河各地到处旅行。',
      params: { topK: 91, fragmentInterval: 0.23 },
      sampleSteps: 16,
      packLabel: '开心',
    },
    '难过': {
      ref: 'gpt-sovits-models/liuying/v4/firefly/pack/refs/beishang_line.wav',
      prompt: '抱歉，我不能说。艾利欧告诉我。',
      params: { topK: 100, fragmentInterval: 0.25 },
      sampleSteps: 32,
      speed: 0.95,
      packLabel: '一点悲伤',
    },
    '恐惧': {
      ref: 'gpt-sovits-models/liuying/v4/firefly/pack/refs/jinshen_line.wav',
      prompt: '流梦礁的时间尺度与现实不同，千万不能放松警惕。',
      params: { topK: 92, fragmentInterval: 0.23 },
      sampleSteps: 32,
      packLabel: '中立谨慎',
    },
    // 以下两档 = 2026-11-20 本机语料自建（整合包无此两组素材），参数借最接近的作者组；
    // 2026-12-08 审计：shengqi_line 有 10 处削波且为战斗喊叫，换为无削波且更贴日常语气的 shengqi_alt1；
    // chijing_line 静音比达 54%，换为更饱满无削波的 chijing_alt1（sil 38%, actRMS -16.0dB）。
    '生气': {
      ref: 'gpt-sovits-models/liuying/v4/firefly/pack/refs/shengqi_alt1.wav',
      prompt: '…我哪里不够直率、纯真、有童心了…！',
      params: { topK: 91, fragmentInterval: 0.23 },
      sampleSteps: 16,
      packLabel: '生气（语料自建）',
    },
    '吃惊': {
      ref: 'gpt-sovits-models/liuying/v4/firefly/pack/refs/chijing_alt1.wav',
      prompt: '…怎么回事？！灯怎么全都亮起来了，好吓人……',
      params: { topK: 95, fragmentInterval: 0.29 },
      sampleSteps: 16,
      packLabel: '吃惊（语料自建）',
    },
    },
  },
  robin: {
    name: '知更鸟',
    // v2ProPlus 官方（6 条情绪齐）
    gpt: 'gpt-sovits-models/robin/v2ProPlus/知更鸟/知更鸟-e10.ckpt',
    sovits: 'gpt-sovits-models/robin/v2ProPlus/知更鸟/知更鸟_e10_s210.pth',
    ref: 'gpt-sovits-models/robin/official-refs/robin_01.wav',
    prompt: '能听到如此动人的乐曲，感受其中蕴含的情感和故事，我很满足。',
    // ★ 2026-11-09 根治：官方语音参考（独立 GT 簇验证 old→new −0.012，持平；旧参考本就是官方台词）。
    emotions: {
    '中立': { ref: 'gpt-sovits-models/robin/official-refs/robin_02.wav', prompt: '优秀的音乐作品就像一面镜子，对比映照，才能及时发现不足。' },
    '开心': { ref: 'gpt-sovits-models/robin/official-refs/robin_03.wav', prompt: '自从踏上舞台后，我就格外珍惜这样能短暂停下来的时光。' },
    '难过': { ref: 'gpt-sovits-models/robin/official-refs/robin_04.wav', prompt: '可即便如此，还是有很多人宁愿永远在梦中沉沦下去。' },
    '生气': { ref: 'gpt-sovits-models/robin/official-refs/robin_05.wav', prompt: '这样啊…我这就托管家帮忙，买一些最新最智能的清洁用具和厨具。' },
    '吃惊': { ref: 'gpt-sovits-models/robin/official-refs/robin_06.wav', prompt: '请别这么说…能够引起人的共鸣和遐想，这才是音乐的魅力所在。' },
    '恐惧': { ref: 'gpt-sovits-models/robin/official-refs/robin_07.wav', prompt: '原本想在下次逛街的时候用。但款式和颜色太多，我实在有些纠结。' },
    },
  },
  march7: {
    name: '三月七',
    // v2ProPlus 官方（7 条情绪，多一档【厌恶】）
    gpt: 'gpt-sovits-models/march7/v2ProPlus/三月七/三月七-e10.ckpt',
    sovits: 'gpt-sovits-models/march7/v2ProPlus/三月七/三月七_e10_s1460.pth',
    ref: 'gpt-sovits-models/march7/official-refs/march7_01.wav',
    prompt: '呃，不是咱想玩捉迷藏啊，你听我解释……',
    // ★ 2026-11-09 根治：官方语音参考（独立 GT 簇验证 old→new +0.100）。
    emotions: {
    '中立': { ref: 'gpt-sovits-models/march7/official-refs/march7_02.wav', prompt: '对哦，这还是你第一次的旅行，那…应该是双倍的兴奋？' },
    '开心': { ref: 'gpt-sovits-models/march7/official-refs/march7_03.wav', prompt: '哎，那边怎么闹哄哄的，好像有好多人在吵架……' },
    '难过': { ref: 'gpt-sovits-models/march7/official-refs/march7_04.wav', prompt: '嘿嘿，似乎本姑娘教了他很多东西，我还挺厉害的嘛。' },
    '生气': { ref: 'gpt-sovits-models/march7/official-refs/march7_05.wav', prompt: '啊，那边就是杰帕德说的，被裂界污染的巷子吧？' },
    '吃惊': { ref: 'gpt-sovits-models/march7/official-refs/march7_06.wav', prompt: '就是这儿了。人好多啊，都是来参加考试的吗？' },
    '恐惧': { ref: 'gpt-sovits-models/march7/official-refs/march7_07.wav', prompt: '彦卿师父，和你交手…我真的能打赢吗？' },
    '厌恶': { ref: 'gpt-sovits-models/march7/official-refs/march7_08.wav', prompt: '这问题我可有发言权啦，因为我一醒来，就在车上啦。' },
    },
  },
};
// ── 外部语音注册表（voice-state/gsv-registry.json）────────────────────────────
// 上面这张 GSV_VOICES 是 2026-11-08 手写的，参考音频指向 <key>/official-refs/，而那批
// 目录在 2026-11-15 的重装里被删了；新落盘的 今汐/卡提希娅/云璃 也不在表里。
// 结论：**磁盘才是真相**。tools/gen-voice-registry.mjs 扫
//   gpt-sovits-models/<key>/<版本>/<中文名>/{*.ckpt,*.pth,reference_audios/**/*.wav}
// 生成注册表，这里逐 key 覆盖「模型/参考音频/版本」，手写表里的语气、语速、白名单等调参
// 用展开运算符保留 —— 换权重不用改代码，重跑一次生成器即可。
// 注册表可能落在三处：引擎根（tools/gen-voice-registry.mjs 的产物）、程序目录、
// 数据目录。安装实例上 engines\\voice-state 常常还不存在（第一次启动才创建），
// 只认第一处就会「注册表看着有、程序读不到」。
const VOICE_REGISTRY_CANDIDATES = [
  path.join(ENGINE_ROOT, 'voice-state', 'gsv-registry.json'),
  path.join(ENGINE_ROOT, '..', 'voice-state', 'gsv-registry.json'),
  path.join(DATA_DIR, 'voice-state', 'gsv-registry.json'),
];
const VOICE_REGISTRY_FILE = VOICE_REGISTRY_CANDIDATES.find((f) => fs.existsSync(f)) || VOICE_REGISTRY_CANDIDATES[0];

/**
 * 扫盘时给音色定中文名。
 *
 * ★ 2026-11-16 事故：以前取 `path.basename(path.dirname(ref))` —— 参考音频在
 *   `<key>/<版本>/<包名>/reference_audios/中文/emotions/*.wav`，父目录是 **emotions**，
 *   于是 12 个音色的 name 全变成 "emotions"，设置页下拉整列显示「emotions（v4）」。
 *   安装实例没有 voice-state/gsv-registry.json，走的正是这条扫盘路，所以必现。
 *
 * 取值顺序：voice-names.js 的权威中文名 → 包目录名（去掉 _ZH / 型号后缀）→ key。
 * 绝不回退到参考音频的父目录名 —— 那是语种/情绪目录，不是角色名。
 */
function packNameOf(key, keyDir, ref) {
  const cn = voiceLabel(key);
  if (cn) return cn;
  // 第二个候选：<key>/<版本>/<包名>/... 里的包名
  try {
    const rel = path.relative(keyDir, ref).split(path.sep).filter(Boolean);
    // rel[0]=版本 rel[1]=包名（老布局可能是 rel[0]=包名）
    const guess = rel.length >= 3 ? rel[1] : rel[0];
    const cleaned = String(guess || '').replace(/_ZH$/i, '').replace(/-.*$/, '').trim();
    if (cleaned && !/^(reference_audios|emotions|中文|wav|audio)/i.test(cleaned)) return cleaned;
  } catch { /* 用 key 兜底 */ }
  return key;
}

/**
 * 注册表缺失时按磁盘兜底：gpt-sovits-models/<key>/<版本>/<包名>/{*.ckpt,*.pth,reference_audios}。
 * ★ 为什么必须有：2026-11-15 在安装实例上实测，engines\\voice-state 是空目录 →
 *   gsv-registry.json 不存在 → 手写表里只有 8 个老角色 → 今汐/卡提希娅/云璃/芙宁娜
 *   直接「未知角色」，Seed-VC 拿不到参考音频 → 翻唱退回不存在的 RVC。
 *   扫盘生成的口径与 tools/gen-voice-registry.mjs 一致，只是不落盘。
 */
function scanVoiceRegistryFromDisk() {
  const base = path.join(ENGINE_ROOT, 'gpt-sovits-models');
  let keys = [];
  try {
    keys = fs.readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch { return []; }
  const out = [];
  for (const key of keys) {
    // ★ 2026-11-20：手写表里声明了 pack.manifest 的音色 = 手工嵌入、带作者参数与回滚说明的
    //   权威配置（目前只有流萤：v4 LoRA + 15 条整合包参考 + 四组 top-k/停顿/采样预设）。
    //   扫盘只能看见「哪个文件更新」，看不见作者 A/B 出来的参数，覆盖它就是把参数抹平。
    if (GSV_VOICES[key]?.pack?.manifest) continue;
    const dir = path.join(base, key);
    const gpt = scanDir(dir, /\.ckpt$/i).sort((a, b) => weightRank(b) - weightRank(a))[0] || '';
    const sovits = scanDir(dir, /\.pth$/i).sort((a, b) => weightRank(b) - weightRank(a))[0] || '';
    const wavs = scanDir(dir, /\.(wav|flac|mp3)$/i);
    // 【默认】优先，其次情绪条 —— 与 resolveVoiceFiles 的取舍保持一致
    const ref = wavs.find((w) => /【默认】/.test(path.basename(w))) || wavs[0] || '';
    if (!gpt || !sovits || !ref) continue;
    const prompt = path.basename(ref).replace(/^【[^】]+】/, '').replace(/\.(wav|flac|mp3)$/i, '');
    out.push({
      key,
      version: (path.relative(dir, gpt).split(path.sep)[0] || '').trim(),
      name: packNameOf(key, dir, ref),
      gpt: path.relative(ENGINE_ROOT, gpt).split(path.sep).join('/'),
      sovits: path.relative(ENGINE_ROOT, sovits).split(path.sep).join('/'),
      ref: path.relative(ENGINE_ROOT, ref).split(path.sep).join('/'),
      prompt,
      refCount: wavs.length,
      scanned: true,
    });
  }
  return out;
}

/**
 * 注册表里的 name 能不能拿去显示。只挡两类脏值：
 *   ① 路径/语种/情绪目录名跑进 name 的（emotions、reference_audios、中文、wav…）
 *   ② 带 _ZH / -e10 这类打包后缀的（干净剪掉再用）
 * 认不出就返回空串，让调用方退回 key，而不是把脏值摆到下拉框里。
 */
function usableName(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^(emotions?|references?|reference_audios?|wavs?|audios?|中文|日语|英文|zh|ja|en|pack|refs?)$/i.test(s)) return '';
  const cleaned = s.replace(/_ZH$/i, '').replace(/-(e|s)\d+.*$/i, '').trim();
  return cleaned && !/^[a-z0-9_-]+$/i.test(cleaned) ? cleaned : '';
}

function mergeVoiceRegistry() {
  let list = [];
  let source = VOICE_REGISTRY_FILE;
  try {
    list = JSON.parse(fs.readFileSync(VOICE_REGISTRY_FILE, 'utf8'));
  } catch {
    list = scanVoiceRegistryFromDisk();
    source = list.length ? '(scanned gpt-sovits-models)' : VOICE_REGISTRY_FILE;
    if (!list.length) return { file: VOICE_REGISTRY_FILE, merged: 0, error: 'missing' };
  }
  if (!Array.isArray(list)) return { file: VOICE_REGISTRY_FILE, merged: 0, error: 'bad-format' };
  let merged = 0;
  const skipped = [];
  for (const e of list) {
    if (!e || !e.key || !e.gpt || !e.sovits) continue;
    // ★ 2026-11-20：带 pack.manifest 的音色以手写表为准。
    //   2026-11-15 那次重装后 gsv-registry.json 里 liuying 被扫成 v2ProPlus + 6 档情绪，
    //   于是手写表的 v4 权重、15 条整合包参考、四组作者预设（topK/fragmentInterval/
    //   sampleSteps/packLabel）全部被这一条整体覆盖 —— 文件在磁盘上，代码却用不到。
    //   参数只存在于手写表，扫盘看不见，所以这里必须让手写表赢。
    if (GSV_VOICES[e.key]?.pack?.manifest) { skipped.push(e.key); continue; }
    GSV_VOICES[e.key] = {
      ...(GSV_VOICES[e.key] || {}),
      // ★ 2026-11-16：中文名以 voice-names.js 为准，注册表里那个 name 只在认不出 key
      //   时才用得上（新加角色还没来得及写进 VOICE_CN）。以前直接采信注册表，
      //   扫盘路径会把 name 取成参考音频的父目录名 "emotions"，整列下拉就废了。
      name: voiceLabel(e.key) || usableName(e.name) || e.key,
      // version 由 scanDir 按目录名给出（v4 / v2ProPlus），voiceVersion() 优先读它 ——
      // 以前靠 sovits 路径里有没有 'v2ProPlus' 字符串猜，换个目录名就猜错。
      version: e.version,
      gpt: e.gpt,
      sovits: e.sovits,
      ref: e.ref,
      prompt: e.prompt,
      emotions: e.emotions && Object.keys(e.emotions).length ? e.emotions : undefined,
      registry: true,
      refCount: e.refCount,
    };
    merged += 1;
  }
  return { file: source, merged, ...(skipped.length ? { skipped } : {}) };
}

export const VOICE_REGISTRY = mergeVoiceRegistry();

/** 注册表路径 → 绝对路径（相对路径按 ENGINE_ROOT 解，老式用法再退 APP_DIR）。 */
function resolveVoicePath(p) {
  if (!p) return '';
  if (path.isAbsolute(p)) return p;
  const a = path.join(ENGINE_ROOT, p);
  if (fs.existsSync(a)) return a;
  const b = path.join(APP_DIR, p);
  return fs.existsSync(b) ? b : a;
}

/**
 * 某音色的主参考音频绝对路径 —— Seed-VC 换音色（翻唱）就靠它。
 * 找不到返回空串，调用方据此降级，别硬传一个不存在的路径给引擎。
 */
export function gsvVoiceRef(key) {
  const k = String(key || '').toLowerCase();
  const v = GSV_VOICES[k];
  if (v) {
    const cands = [v.ref, ...Object.values(v.emotions || {}).map((e) => e && e.ref)];
    for (const c of cands) {
      const p = resolveVoicePath(c);
      if (p && fs.existsSync(p)) return p;
    }
  }
  // ★ 磁盘兜底（2026-11-15 真机事故）：安装实例的 engines\voice-state 是个空目录，
  //   gsv-registry.json 不存在 → 手写表里的 official-refs 路径也早已被删 →
  //   gsvVoiceRef 返回空 → cover-song 判定 useSeedvc=false → **静默退回 RVC**，
  //   而 rvc/models 里没有 .pth，route_a 只在报告里留一行「rvc_inference 失败」，
  //   群里听到的是「原曲人声 + 母带」，看起来像换声失败却查不出原因。
  //   resolveVoiceFiles 本来就会扫 gpt-sovits-models/<key>/** 找 ckpt/pth/参考音频，
  //   这里复用它兜底：注册表丢了也还能靠磁盘恢复。
  try {
    const files = resolveVoiceFiles(k);
    if (files && files.refPath && fs.existsSync(files.refPath)) return files.refPath;
  } catch { /* 兜底失败就当没有 */ }
  return '';
}

/** 磁盘上真能用的音色 key（有参考音频），给设置页/工具 enum 用。 */
export function gsvVoiceKeys() {
  return Object.keys(GSV_VOICES).filter((k) => !!gsvVoiceRef(k));
}

/**
 * 情绪参考音频白名单：**只保留实测比【默认】参考更像本音的那几条**。
 *
 * ★ 为什么需要这张表（2026-11-08 实机测量，不是拍脑袋）
 *   GPT-SoVITS 的参考音频同时决定音色和韵律。项目里 8 个角色共 45 条情绪参考，
 *   逐条各合成同一句，再用 ERes2NetV2 说话人嵌入算「跟本角色全部参考的平均余弦 −
 *   跟其他角色最高余弦」= margin（>0 才被认成本人）。判据是同一条音色下
 *   「用这条情绪参考」的 margin 是否高于「用【默认】参考」的 margin：
 *
 *     角色      默认 margin   情绪条里赢过默认的
 *     胡桃      +0.065       难过 +0.088、吃惊 +0.091
 *     纳西妲    +0.074       吃惊 +0.079
 *     神里绫华  +0.049       中立 +0.079、难过 +0.082、吃惊 +0.070
 *     花火      −0.047       4 条全部赢（它的默认参考本身就是 8 个里最差的）
 *     流萤      +0.077       开心 +0.093、生气 +0.077（并列）
 *     知更鸟    +0.041       恐惧 +0.057
 *     三月七    −0.019       中立/开心/吃惊/厌恶（整体仍为负，见下）
 *     遐蝶      +0.028       中立 +0.037、难过 +0.038、吃惊 +0.075
 *
 *   45 条里 23 条其实**不如默认那条**。以前每句话按情绪换参考，等于三分之一以上的
 *   句子把音色模板换成了一个更不像本音的版本 —— 这就是「除了胡桃都不像本音」的主因。
 *   （胡桃之所以听着最正，恰恰因为它的【默认】条 margin +0.065 是全表最高。）
 *
 * ★ 三月七 / 花火即使留在表里也仍然整体为负（默认条自己就不像），
 *   属于「参考音频本身不对」，只能换语料重训 —— 白名单只是止血。
 *
 * ★ 未列入表里的音色（新加的角色）：按老行为放行，不擅自替它做决定。
 */
export const EMOTION_REF_ALLOWLIST = {
  // ★ 2026-11-20：hutao / nahida / ayaka 三行原来是 ['中立','难过','吃惊'] / ['开心'] /
  //   ['开心','难过','吃惊']，那套判定来自 11 月上旬的 official-refs 布局
  //   （gpt-sovits-models/<key>/official-refs/<key>_01..0N.wav，【中立】【难过】【吃惊】分档）。
  //   2026-11-15 重装后那批 wav 全没了，磁盘上只剩 reference_audios 里的**一条【默认】**：
  //     gsv-registry.json: hutao/nahida/ayaka 均 refs=1、emotions=['默认']
  //   白名单指着一批不存在的情绪 = 死配置（换参考的那条路根本走不到），
  //   留着只会让人以为「这三家有情绪参考」。改成 []：走默认条，与磁盘现状一致。
  //   要恢复情绪能力，得先把 official-refs 或整合包对应角色的参考音频补回磁盘，
  //   再按 _scratch/v4emo3/ 的口径重测 margin —— 不是改这一行能解决的。
  hutao: [],
  nahida: [],
  ayaka: [],
  sparkle: [],
  // ★ 流萤 2026-11-10 换 v4 LoRA（firefly-e50 + firefly_e10_s4420_l32）后重测；
  //   2026-11-12 整合包 15 条参考全部归一化入库后再测一遍，口径不变
  //   （ERes2NetV2，margin = 本角色参考均值 − 其他 7 角色最高），n=2 句 × 15 条实机：
  //     开心 kaixin_ai2   +0.0877 / 最低 +0.0792  ← 全表第一，且方差最小
  //     开心 kaixin_ai222 +0.0684 / +0.0592
  //     开心 kaixin_line  +0.0529 / +0.0420
  //     默认 default_zou   +0.0436 / +0.0197      （当前 v.ref）
  //     中立 zhongli_line  +0.0397 / +0.0152
  //     中立 zhongli_ai1   +0.0381 / +0.0249
  //     难过 beishang_line −0.0229 / −0.0459      ← 三条全负
  //     恐惧 jinshen_line  −0.0294 / −0.0323      ← 三条全负
  //   ★ 2026-12-08 纠偏：难过（-0.0229）与恐惧（-0.0294）实测 margin 均为负，
  //     保留情绪参数预设（含难过 speed=0.95），仅撤回这两档的换参考避免音色漂移。
  //     若需全局回默认条但保留参数，配置应为 data/config.json audio.toneRefMode='off'
  //     （注：toneParams=false 是停发参数，旧注释写反了）。
  liuying: ['中立', '开心', '生气', '吃惊'],
  robin: ['中立', '开心', '难过', '吃惊', '恐惧'],
  march7: [],
  // xiadie（遐蝶）2026-11-20 整条删除：权重/参考/声库从来没落过盘，只剩缓存产物。
  // ★ 2026-11-20：2026-11-15 那次重装后扫盘新增的四个音色，之前根本不在表里。
  //   不在表里时 emotionRefAllowed 走 `!Array.isArray(allow) → true` 的兜底 = **全放行**，
  //   也就是每句话都按情绪换参考。而 11-12 那轮实测的结论是 45 条里 23 条不如默认条，
  //   「换参考」本身就是「除了胡桃都不像本音」的主因 —— 没测过的音色默认全开是反的。
  //   这四个都还没有 margin 实测数据，所以显式写空白名单（走默认参考、不换模板）：
  //     cartethyia / furina / jinxi：注册表 refs=1、情绪表只有【默认】，本来也没第二档可换，
  //       写 [] 与旧行为等价，只是把「碰巧没事」变成「写明没事」；
  //     yunli：refs=7（中立/其他/厌恶/吃惊/开心/生气/难过），是真能换的 —— 先按保守关，
  //       要开就先跑一遍 margin（口径见 _scratch/emo-retest-eval.txt 与 _scratch/v4emo3/）。
  cartethyia: [],
  furina: [],
  jinxi: [],
  yunli: [],
};

/**
 * 哪些音色不吃聊天参考（实测换真人聊天腔后离本音更远的那几个）。
 *
 * ★ 2026-11-10 八角色统一重测后的名单（原 ['nahida','ayaka','xiadie']）。
 *
 *   判据不是"余弦掉了多少"，而是**掉多少 σ + 掉得看不看得出来**：
 *   `g = 官方参考余弦 − chat 参考余弦`，`σ = 该角色 GT 簇 leave-one-out 余弦 sd`。
 *   逐句随机换参考时，音色是"整段跳过去再跳回来"，跳幅就是 g（不是 p·g），
 *   所以只要 g 超过 1.5σ 就是能听出来的换人。八角色**实机**实测（各有 n=8 配对）：
 *     hutao  0.026 = 0.3σ  ← 唯一留得住
 *     liuying 0.079 = 1.6σ   robin 0.125 = 2.1σ
 *     xiadie 0.273 = 3.5σ   sparkle 0.210 = 3.8σ   march7 0.188 = 4.0σ
 *     nahida 0.270 = 5.6σ   ayaka 0.268 = 6.8σ
 *   配对 t 值：hutao 2.1、liuying 6.5、robin 17.2 —— 后两个是稳的真差，不是噪声。
 *
 *   ★ 为什么名单比最初的离线版更狠：离线口径用 chatref8 的 **8 条全池平均**，
 *     但线上 `pickChatRef()` 无情绪时走 DEFAULT_CATS=['filler','chat']，**优先 filler**，
 *     样本构成压根不同。按线上真实会用到的条目重算，g 系统性抬高 0.01~0.05，
 *     liuying/robin 就从"0.3σ 白拿"变成 1.6σ/2.1σ。离线那版（留 hutao/liuying/robin）
 *     **已作废**，别再照它改。
 *
 *   注：p（chatRefProbability）只能降低换参考的**频率**，不能降低**跳幅**，
 *   所以名单按跳幅一刀切，p 交给配置调。名单收窄到只剩 hutao 后 p 可以开大：
 *   p=.85 时全表音色 0.812 / 韵律 +0.032 / 最大单角损失 0.022（0.3σ）。
 *   数据链见 docs/语音-chat参考决策-8角色-2026-11-10.md。
 */
export const CHAT_REF_VOICE_OFF = ['nahida', 'ayaka', 'sparkle', 'liuying', 'robin', 'march7'];

/** audio.toneRefMode 归一化：只认 measured / all / off 三个值，脏值当 measured。 */
export function toneRefMode(audioCfg = null) {
  const raw = String(audioCfg?.toneRefMode || 'measured').trim().toLowerCase();
  return raw === 'all' || raw === 'off' ? raw : 'measured';
}

/**
 * 这个角色的这条情绪参考该不该用？
 * @returns {boolean} true = 换到该情绪参考音频；false = 留在【默认】参考
 */
export function emotionRefAllowed(voiceKey, emotion, audioCfg = null) {
  if (!emotion) return false;
  const mode = toneRefMode(audioCfg);
  if (mode === 'off') return false;
  if (mode === 'all') return true;
  const allow = EMOTION_REF_ALLOWLIST[voiceKey];
  if (!Array.isArray(allow)) return true;
  return allow.includes(emotion);
}

/** 这个音色能不能用聊天参考（audio.chatRefVoiceOff 里的关掉）。 */
export function chatRefAllowed(voiceKey, audioCfg = null) {
  const off = audioCfg?.chatRefVoiceOff;
  const list = Array.isArray(off) ? off.map((x) => String(x).trim().toLowerCase()) : CHAT_REF_VOICE_OFF;
  return !list.includes(String(voiceKey || '').trim().toLowerCase());
}

/**
 * 决定这一句用哪条参考音频（纯函数，`test/test-tone-refs.mjs` 直接断言）。
 *
 * ★ 这里把「换不换参考」和「要不要用聊天腔」拆成两条独立判断，而不是像以前那样
 *   串成 `if (!refPath) 才用聊天参考`。原因：一旦情绪参考被白名单挡掉，refPath 就是空的，
 *   老写法会让聊天参考顶上来（85% 概率），等于把"换参考"换成了另一种更不像本音的参考
 *   （实测纳西妲/绫华/遐蝶的合成距离 1.90→4.62、2.46→7.82、2.37→3.96 全部劣化）。
 *   正确语义是：**要演情绪就只演情绪（参考可以是默认条），不演情绪才谈聊天腔。**
 *
 * @returns {{emo:string, useEmoRef:boolean, chatAllowed:boolean, mode:'measured'|'all'|'off'}}
 */
export function pickRefPlan(input = null) {
  // 默认参数只对 undefined 生效，`pickRefPlan(null)` 会直接在这里炸 —— 调用方
  // （含 /api/gsv/preview 的调试路径）传 null 是很正常的，所以先归一化。
  const { voice = '', emo = '', emotions = null, audio = null } = input && typeof input === 'object' ? input : {};
  const mode = toneRefMode(audio);
  const emos = emotions && typeof emotions === 'object' ? emotions : null;
  const has = !!(emo && emos && emos[emo]);
  const useEmoRef = has && emotionRefAllowed(voice, emo, audio);
  // 要演情绪（哪怕最后用的是默认参考）就不用聊天腔：聊天腔的韵律是"随口聊天"，
  // 跟"她在生气/在难过"是打架的。
  const chatAllowed = !emo && chatRefAllowed(voice, audio);
  return { emo: emo || '', useEmoRef, chatAllowed, mode };
}

/** 把自由文本的语气词映射到音色自带的情绪参考音频（只对配了 emotions 的音色有效）。 */
export function pickEmotion(voiceKey, style) {
  const v = GSV_VOICES[voiceKey];
  if (!v?.emotions || !style) return null;
  const s = String(style);
  // 顺序要紧：先说「不生气」再匹配「生气」会误判，所以先判否定词
  const table = [
    ['难过', /难过|伤心|委屈|遗憾|低落|沮丧|悲伤/],
    ['生气', /生气|愤怒|恼火|火大|凶|警告/],
    ['吃惊', /吃惊|惊讶|震惊|意外|吓一跳/],
    ['恐惧', /恐惧|害怕|怕|紧张|不安/],
    ['开心', /开心|高兴|愉快|轻快|俏皮|欢快|笑/],
    ['中立', /平静|中立|普通|平淡|认真|严肃/],
  ];
  for (const [tag, re] of table) {
    if (re.test(s) && v.emotions[tag]) return tag;
  }
  return null;
}

// ★ 不能默认成某个角色：API 的默认权重在 GPT_SoVITS/configs/tts_infer.yaml 里（当前是花火），
//   这里若硬写 'hutao'，第一次请求胡桃会被缓存判成"已加载"而跳过切换，
//   结果是拿花火的权重配胡桃的参考音频 —— 音色全错，还查不出来。
//   置空后首次请求一定会真正切一次（实测 1~5 秒）。
let loadedVoice = null;

/** 当前（最近一次成功切换）已加载的角色 key；null = 未知/未加载。 */
export function loadedVoiceKey() {
  return loadedVoice;
}

/**
 * 音色用的模型版本。决定哪些合成参数真的有效：
 *   - v4 / v3 走 vocoder 分支（TTS.py 的 use_vocoder=True），sample_steps 才有意义，
 *     且 aux_ref_audio_paths / streaming_mode 在它们身上是**无效或直接报错**的。
 *   - v2ProPlus 走另一条解码路径，能吃多参考音频融合，但 sample_steps 对它没作用。
 */
export function voiceVersion(v) {
  // 注册表直接给了版本（tools/gen-voice-registry.mjs 按 <key>/<版本>/ 目录名得出），最可信。
  if (v?.version) return String(v.version);
  if (v?.sovits?.includes('v2ProPlus')) return 'v2ProPlus';
  // v2 自训权重（小鱼）：v4 专属的 sample_steps 对它无效，别按 v4 下发。
  if (v?.sovits?.includes('weights_v2/')) return 'v2';
  return 'v4';
}

/**
 * 读一个"可选的数字配置"。没配就返回 undefined。
 *
 * ★ 不能用裸 Number()：`Number(null) === 0`、`Number('') === 0`、`Number([]) === 0`。
 *   直接转会把"没配"读成"配了 0"，然后 0 被夹成下限 —— 用户什么都没改，
 *   参数却悄悄变成了 8 步，音质莫名变差还查不出原因。这里只认数字和非空数字字符串。
 */
function readNum(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/**
 * 拼 `/tts?` 的 query。
 *
 * ★ 为什么单独抽成纯函数：这是"参数到底发了什么"的唯一真相源。
 *   以前它和网络请求、文件系统检查、降级链全糊在 gsvSpeak 里，
 *   结果就是改一个参数没法单独测，只能真起一个 GSV 服务听一遍 —— 慢且不可回归。
 *   现在不读盘、不发请求、不写日志，`test/test-gsv-query.mjs` 能直接断言。
 *
 * @param {object} o
 * @param {string} o.text          要合成的文本
 * @param {string} o.refPath       参考音频绝对路径
 * @param {string} o.promptText    参考音频对应的文本
 * @param {number} o.speedFactor   最终语速倍数（调用方已算好基准×情绪×标点）
 * @param {object} [o.plan]        voice-delivery.resolveTone() 的产物
 * @param {string} [o.version]     音色版本（voiceVersion 的结果）
 * @param {object} [o.audio]       config.audio（不给就当作"全默认"）
 * @param {object} [o.voiceTone]   音色自带参数（v.toneParams），优先于 plan.params
 * @param {object} [o.emotionTone] 情绪自带参数（v.emotions[emo].params，来自第三方整合包），
 *   最后一层覆盖 plan/voiceTone。整合包的 top-k 预设（91~100）只能靠它落地。
 * @param {number} [o.emotionSteps] 情绪自带扩散步数（v.emotions[emo].sampleSteps）。
 *   audio.gsvSampleSteps 没显式配（或=32 默认）时才用它，否则用户的配置优先。
 * @returns {{query: URLSearchParams, params: object, sampleSteps?: number, seed?: number}}
 */
export function buildTtsQuery({ text, refPath, promptText, speedFactor, plan = null, version = 'v4', audio = null, voiceTone = null, emotionTone = null, emotionSteps = null } = {}) {
  const q = new URLSearchParams();
  const a = audio && typeof audio === 'object' ? audio : {};

  const textClean = String(text || '').trim();
  q.set('text', textClean);
  q.set('text_lang', 'zh');
  q.set('ref_audio_path', String(refPath || ''));
  q.set('prompt_lang', 'zh');
  q.set('prompt_text', String(promptText || ''));
  // 断句策略：默认未配保持 'cut5'（守基线契约）；配 'auto' 时短句(<=45字)整句不切('cut0')、
  // 长句按句末标点切('cut3')，避免 cut5 逢逗号硬塞 0.23-0.40s 纯零静音造成语调碎裂。
  const splitPref = String(a.gsvSplitMethod || '').trim().toLowerCase();
  let splitMethod = 'cut5';
  if (splitPref === 'auto') {
    splitMethod = textClean.length <= 45 ? 'cut0' : 'cut3';
  } else if (/^cut[0-5]$/.test(splitPref)) {
    splitMethod = splitPref;
  }
  q.set('text_split_method', splitMethod);
  q.set('media_type', 'wav');
  const sp = Number(speedFactor);
  q.set('speed_factor', String(Number.isFinite(sp) && sp > 0 ? sp : 1.0));

  // ── 韵律参数（api_v2 的 TTS_Request 全都支持，此前一个都没用）──────────────
  // 只下发"和默认值不同"的项：默认值由服务端自己带，多发等于多一层维护面。
  // 关掉：audio.toneParams = false（回到只用 speed_factor 的老样子）。
  const paramsOut = {};
  // ★ 音色自带参数（xiaoyu.toneParams）：这套权重自己实测出的最优组合，优先于情绪表。
  //   理由：最优参数跟着训练数据走 —— 通用表（NEUTRAL_PARAMS 基准）对自训 v2 权重不成立
  //   （temperature 0.85 下限对它是错的，它实测 0.6 最稳）。关掉：audio.toneParams = false。
  let tone = plan?.params || null;
  if (voiceTone && a.toneParams !== false) {
    tone = { ...(tone || {}), ...voiceTone };
  }
  // ★ 2026-11-12 整合包预设（emotionTone）：包内每个情绪目录名就是作者 A/B 出来的参数，
  //   top-k91/92/95/100、停顿 0.23/0.25/0.29 —— 比通用情绪表更贴近这套权重，
  //   所以放在**最后一层**覆盖（同名键以它为准，未提到的键仍由 plan/voiceTone 提供）。
  if (emotionTone && a.toneParams !== false) {
    tone = { ...(tone || {}), ...emotionTone };
  }
  if (tone && a.toneParams !== false && (plan?.enabled || voiceTone || emotionTone)) {
    const p = tone;
    const put = (key, val, dflt) => {
      const n = Number(val);
      if (!Number.isFinite(n) || n === dflt) return;
      q.set(key, String(n));
      paramsOut[key] = n;
    };
    put('temperature', p.temperature, 1);
    put('top_k', p.topK, 15);
    put('top_p', p.topP, 1);
    put('fragment_interval', p.fragmentInterval, 0.3);
    put('repetition_penalty', p.repetitionPenalty, 1.35);
  }

  // ── 扩散步数（只对 v4/v3 生效）───────────────────────────────────────────
  // 32 是服务端默认值，等于默认值时不下发。越界夹到 [8, 64]：
  // 低于 8 音质塌得厉害，高于 64 只是白等 —— 都不值得让它"成功但难听"。
  // ★ 2026-11-12：多一条来源 emotionSteps（整合包按情绪给的步数，
  //   开心/中立 16、中立谨慎/一点悲伤 32）。**情绪预设优先于全局 gsvSampleSteps** ——
  //   否则全局默认 10 会把作者 A/B 出来的 16 全部压掉，"适配"就成了空话。
  //   但 4GB 显存上 32 步会 OOM 打崩引擎（见 config.js gsvSampleSteps 注释），
  //   所以再过一道 audio.gsvStepsCap（默认 16）做安全上限。
  //   想恢复"全局说了算"：把 gsvStepsCap 设成和 gsvSampleSteps 一样即可。
  let sampleSteps;
  if (version === 'v4') {
    const cfgSteps = readNum(a.gsvSampleSteps);
    const emoSteps = readNum(emotionSteps);
    const cap = readNum(a.gsvStepsCap);
    let raw = cfgSteps;
    if (emoSteps !== undefined) {
      raw = cap !== undefined ? Math.min(emoSteps, cap) : emoSteps;
    }
    if (raw !== undefined && raw !== 32) {
      const clamped = Math.min(64, Math.max(8, Math.round(raw)));
      if (clamped !== 32) {
        q.set('sample_steps', String(clamped));
        sampleSteps = clamped;
      }
    }
  }

  // ── 随机种子 ────────────────────────────────────────────────────────────
  // -1（或没配）= 不下发 = 保持服务端每次随机（今天的行为）。
  // 固定值 = 同句同参数出同一条音频，用来 A/B 和复现"这句怎么念成这样"。
  let seed;
  const rawSeed = readNum(a.gsvSeed);
  if (rawSeed !== undefined && rawSeed !== -1) {
    const s = Math.trunc(rawSeed);
    q.set('seed', String(s));
    seed = s;
  }

  // ★ 明确不下发的四个，附理由，免得下一轮又有人"顺手加上"：
  //   aux_ref_audio_paths —— v4 走 vocoder 分支，只用 refer_spec[0] 单条参考
  //     （TTS.py 的 using_vocoder_synthesis / ..._batched_infer 都取 [0]），
  //     融合逻辑在 module/models.py 的 decode() 里，那条路 v4 根本不走。传了是白传。
  //   streaming_mode —— v4 传 2/3 会在 TTS.py 里 raise RuntimeError("SoVits V3/4 不支持流式")；
  //     传 1 等于"整段合成完再分块返回"，而我们要拿完整 buffer 交给 ffmpeg 转 16k 语音条，
  //     首字延迟对语音条没有意义。
  //   parallel_infer / batch_size —— 服务端默认值已是最优，且与上面的分支互相牵制。

  return { query: q, params: paramsOut, sampleSteps, seed };
}

/**
 * 列出全部角色本音 + 本机是否真的能用。
 * 设置页的下拉就靠这个：权重或参考音频缺任何一个都标成不可用，
 * 免得选了之后每句话都静默降级成千问 TTS（听感完全是另一个人）。
 */
export function listGsvVoices() {
  return Object.entries(GSV_VOICES).map(([key, v]) => {
    const missing = [];
    // ★ 注册表里的路径是相对 ENGINE_ROOT 的（gpt-sovits-models/<key>/...），不是相对
    //   APP_DIR。2026-11-08 之前这里错拼成 path.join(APP_DIR, v.gpt)，于是所有音色
    //   在设置页永远显示「不可用」，可实际能合成 —— 用户根本没法选。
    //   兼容两种写法：绝对路径直接判；相对路径先按 ENGINE_ROOT 拼（找不到再试 APP_DIR，
    //   给「权重直接丢进 GPT_weights_v4/ 的老式用法」留条活路）。
    const pickPath = (p) => {
      if (!p) return '';
      if (path.isAbsolute(p)) return p;
      const a = path.join(ENGINE_ROOT, p);
      if (fs.existsSync(a)) return a;
      const b = path.join(APP_DIR, p);
      return fs.existsSync(b) ? b : a;
    };
    if (!fs.existsSync(pickPath(v.gpt))) missing.push('GPT 权重');
    if (!fs.existsSync(pickPath(v.sovits))) missing.push('SoVITS 权重');
    if (!fs.existsSync(pickPath(v.ref))) missing.push('参考音频');
    return {
      key,
      // ★ 出口再兜一次：name 可能来自手写表/旧注册表/扫盘，脏值一律换成中文名或 key。
      //   设置页拿到的就是这里 —— 它是「显示成 emotions」唯一可能漏网的地方。
      name: voiceLabel(key) || usableName(v.name) || key,
      version: voiceVersion(v),
      emotions: v.emotions ? Object.keys(v.emotions) : [],
      // ★ 2026-11-12：整合包给每个情绪标的**作者原词**（「一点悲伤」「中立谨慎」），
      //   和我们内部的四档标签（难过/恐惧）不是一一对应。设置页想显示作者原词就得拿到它。
      //   只有从第三方整合包导入的音色才有这个字段，其余音色返回 {}。
      packLabels: v.emotions
        ? Object.fromEntries(
          Object.entries(v.emotions)
            .filter(([, e]) => e && e.packLabel)
            .map(([emo, e]) => [emo, String(e.packLabel)]),
        )
        : {},
      speed: v.speed || 1.0,
      available: missing.length === 0,
      missing,
      loaded: loadedVoice === key,
    };
  });
}

/** 检查 API 是否在线 */
export async function gsvHealth(timeoutMs = 3000) {
  try {
    const res = await fetch(`${gsvApi()}/docs`, { signal: AbortSignal.timeout(timeoutMs) });
    return { ok: res.ok, status: res.status };
  } catch (e) {
    return { ok: false, reason: String(e?.message ?? e).slice(0, 120) };
  }
}

let gsvChild = null;
let gsvStarting = null;
/** 子进程最后几 KB 输出：进程秒退时靠它说清原因（OOM / 端口占用 / 权重损坏）。 */
let gsvTail = '';
const GSV_TAIL_MAX = 12000;
/** 自己拉起的那个 python 的身份证（DATA_DIR 下，跨重启可读 / 可清理）。 */
const GSV_PID_FILE = path.join(DATA_DIR, 'voice', 'gsv-api.pid');
/**
 * 冷启动窗口。
 *
 * ★ 2026-11-12 实测（RTX3050 4GB / 16GB 内存）：spawn 到 /docs 200 是 36~60 秒
 *   （torch+cu118 初始化 → BERT → CNHuBERT → T2S 权重 → VITS/LoRA 权重）。
 *   给 4 倍余量：机械盘、杀软全盘扫描、内存吃紧时会拖到 150s 以上。
 *   旧值 180s 本身够用，真正的问题是**超时清掉单飞锁、而那个 python 还在加载**，
 *   下一次调用又 spawn 一个 —— 两个冷启动抢 2~3GB，一个 OOM、一个 10048。
 */
const GSV_START_DEADLINE_MS = 240000;

function appendLog(text) {
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, '[' + new Date().toLocaleTimeString('zh-CN', { hour12: false }) + '] ' + text);
  } catch {
    /* 日志写不进去不影响主流程 */
  }
}

/** api 地址 → {host, port}。解析失败按默认 127.0.0.1:9880 —— 这是唯一被记住过的组合。 */
function parseApi(base) {
  try {
    const u = new URL(String(base || DEFAULT_API));
    const port = Number(u.port || 9880);
    return { host: u.hostname || '127.0.0.1', port: Number.isFinite(port) && port > 0 ? port : 9880 };
  } catch {
    return { host: '127.0.0.1', port: 9880 };
  }
}

/** pid 是否还活着（EPERM = 存在但没权限，也算活着）。 */
function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function writePidFile(info) {
  try {
    fs.mkdirSync(path.dirname(GSV_PID_FILE), { recursive: true });
    writeJsonAtomic(GSV_PID_FILE, { ...info, at: new Date().toISOString() });
  } catch {
    /* 记不下 pid 只是少了跨重启的保护，不影响本次启动 */
  }
}

function readPidFile() {
  try {
    const body = JSON.parse(fs.readFileSync(GSV_PID_FILE, 'utf8'));
    return body && typeof body === 'object' ? body : null;
  } catch {
    return null;
  }
}

/** 只删属于自己的那一条，别把后来者写的身份证删掉。 */
function clearPidFile(pid) {
  const cur = readPidFile();
  if (cur && Number(cur.pid) && Number(cur.pid) !== Number(pid)) return;
  try { fs.rmSync(GSV_PID_FILE, { force: true }); } catch { /* ignore */ }
}

/** TCP 握手判"端口有没有人听"。/docs 要等服务初始化完，这里要的是更早的信号。 */
function tcpProbe(host, port, timeoutMs = 600) {
  return new Promise((resolve) => {
    let done = false;
    let socket;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { socket?.removeAllListeners(); socket?.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    try {
      socket = net.connect({ host, port: Number(port) });
    } catch {
      resolve(false);
      return;
    }
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

/**
 * 端口上那个监听者是谁。
 *
 * ★ 为什么不用 Get-NetTCPConnection（2026-11-12 真机实测）：
 *     netstat -ano -p TCP          94ms
 *     tasklist /FI "PID eq N"     580ms
 *     wmic process where ...      734ms
 *     powershell "ok"            2193ms   ← 光是起个 powershell 就要 2.2 秒
 *     Get-NetTCPConnection ...   6691ms   ← 这个 cmdlet 还要加载 NetTCPIP 模块
 *   停服务/重启链路里原来每次要付 6.7 秒，stop() 直接顶穿 restart 的 8 秒预算
 *   （真机日志：`[重启] 停止服务失败（看守会兜底）： 停止服务超时`，python 没被杀掉）。
 *   换成 netstat 后同样的信息 94ms 拿到。
 */
async function pidOnPort(port) {
  const want = Number(port);
  if (!Number.isInteger(want) || want <= 0) return 0;
  try {
    const r = await runProc('netstat', ['-ano', '-p', 'TCP'], { timeoutMs: 10000 });
    const text = String(r?.stdout || '');
    // 形如：  TCP    127.0.0.1:9880         0.0.0.0:0              LISTENING       15244
    for (const line of text.split(/\r?\n/)) {
      if (!/LISTENING/i.test(line)) continue;
      const cols = line.trim().split(/\s+/);
      if (cols.length < 4) continue;
      const local = cols[1] || '';
      const idx = local.lastIndexOf(':');
      if (idx < 0) continue;
      if (Number(local.slice(idx + 1)) !== want) continue;
      const pid = parseInt(cols[cols.length - 1], 10);
      if (Number.isFinite(pid) && pid > 0) return pid;
    }
    return 0;
  } catch {
    return 0;
  }
}

/**
 * 这个 pid 是不是**我们那条**角色本音服务。
 *
 * ★ 为什么必须查命令行：RVC 默认端口 3211、控制台 3210，端口自适应撞车过一次
 *   （见 rvc-voice.js 的防自杀闸）。这里同理 —— 只凭"端口有人听"就 taskkill /T /F，
 *   可能把自己整棵进程树带走。判据只有一条：进程名 python.exe 且命令行含 api_v2.py。
 */
async function isGsvProcess(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  // 同上：wmic 734ms 拿到的信息，powershell 要 ~3 秒。
  // ★ wmic 在 Win11 24H2 起是"按需功能"，可能没装 —— 那才退回 powershell。
  try {
    const r = await runProc('wmic', [
      'process', 'where', 'ProcessId=' + n, 'get', 'Name,CommandLine', '/format:list'
    ], { timeoutMs: 10000 });
    const text = String(r?.stdout || '');
    const name = (text.match(/^Name=(.*)$/m) || [])[1] || '';
    const cmd = (text.match(/^CommandLine=(.*)$/m) || [])[1] || '';
    if (name || cmd) return /python/i.test(name.trim()) && /api_v2\.py/i.test(cmd);
  } catch { /* 没装 wmic：往下走 powershell */ }
  try {
    const { runPowerShell } = await import('./powershell.js');
    const r = await runPowerShell(
      '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;' +
      '$p=Get-CimInstance Win32_Process -Filter "ProcessId=' + n + '" -ErrorAction SilentlyContinue;' +
      ' if($p){ "$($p.Name)|$($p.CommandLine)" }',
      { timeout: 15000 }
    );
    const out = String(r?.stdout || '').trim();
    if (!out) return false;
    const sep = out.indexOf('|');
    const name = sep < 0 ? out : out.slice(0, sep);
    const cmd = sep < 0 ? '' : out.slice(sep + 1);
    return /python/i.test(name) && /api_v2\.py/i.test(cmd);
  } catch {
    return false;
  }
}

async function killTree(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0 || n === process.pid) return false;
  try {
    await runProc('taskkill', ['/PID', String(n), '/T', '/F'], { timeoutMs: 15000 });
    return true;
  } catch {
    return false;
  }
}

/** 等端口释放（taskkill 是异步收尸，端口不会立刻空出来）。 */
async function waitPortFree(host, port, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await tcpProbe(host, port, 400))) return true;
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

/** 从子进程尾巴里读出"为什么起不来"，给用户一句人话而不是 code=1。 */
export function gsvExitHint(tail = gsvTail) {
  const t = String(tail || '');
  if (/CUDA out of memory|CUDA OOM/i.test(t)) {
    return '显存不足：别的程序占着 GPU（关掉游戏/推理脚本后重试）';
  }
  if (/not enough memory|DefaultCPUAllocator|std::bad_alloc|out of memory/i.test(t)) {
    return '内存不足：多半是两个角色本音服务在同时冷启动（各要 2~3GB），先结束多余 python 进程再试';
  }
  if (/10048|address already in use|只允许使用一次/i.test(t)) {
    return '端口已被占用：上一次的进程没退干净';
  }
  if (/No such file|FileNotFoundError|Invalid model|cannot load|KeyError/i.test(t)) {
    return '权重/参考音频文件缺失或损坏：检查 gpt-sovits-models 下的文件是否还在';
  }
  if (/DLL load failed|WinError 126|ImportError/i.test(t)) {
    return 'Python 运行时不完整：runtime/python.exe 依赖的 DLL 缺失（重装引擎目录）';
  }
  return '';
}

/**
 * 等这个服务真的能用（/docs 200）。
 * @param {{child?: import('node:child_process').ChildProcess|null, deadlineMs?: number}} opts
 */
async function waitForHealthy({ child = null, deadlineMs = GSV_START_DEADLINE_MS } = {}) {
  const deadline = Date.now() + deadlineMs;
  const started = Date.now();
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    // 进程已经死了就别等满窗口：立刻把原因带回去
    if (child && child.exitCode !== null) {
      const hint = gsvExitHint();
      return {
        ok: false,
        reason: '角色本音服务启动即退出（code=' + child.exitCode + '，' +
          Math.round((Date.now() - started) / 1000) + 's）' + (hint ? '：' + hint : '，详见 ' + LOG_FILE)
      };
    }
    const h = await gsvHealth(2000);
    if (h.ok) return { ok: true };
  }
  const hint = gsvExitHint();
  return {
    ok: false,
    reason: '角色本音服务启动超时（' + Math.round(deadlineMs / 1000) + 's）' +
      (hint ? '：' + hint : '，详见 ' + LOG_FILE)
  };
}

/**
 * 把 tts_infer.yaml 的 custom 段对齐到"当前配置的音色"。
 *
 * ★ 为什么要在拉起前做（2026-11-12）：custom 段是**启动时加载的默认权重**。
 *   历史上这个段被不同脚本反复改写，出现过 `t2s=胡桃 / vits=流萤` 的混搭：
 *   冷启动要多加载一份别人的权重（慢、多吃 2GB），日志里还吐一大坨
 *   `_IncompatibleKeys(missing_keys=[...])`。对齐之后启动直接就是目标音色，
 *   第一次合成省掉 15~20 秒的 set_*_weights。
 *
 * 只动 custom: 段的三行（version / t2s_weights_path / vits_weights_path），
 * 其它段落原样保留；写不进去只记一行日志，绝不阻断启动。
 */
function syncInferYaml(voiceKey) {
  try {
    const v = GSV_VOICES[voiceKey];
    if (!v) return { changed: false, reason: '未知角色 ' + voiceKey };
    const files = resolveVoiceFiles(voiceKey);
    if (!files?.gpt || !files?.sovits) return { changed: false, reason: '权重不全' };

    const yamlFile = path.join(APP_DIR, INFER_YAML);
    const raw = fs.readFileSync(yamlFile, 'utf8');
    const start = raw.indexOf('custom:');
    if (start < 0) return { changed: false, reason: '没有 custom: 段' };
    const afterHead = start + 'custom:'.length;
    // 段尾 = 下一个顶层键（行首非空白 + 键 + 冒号）；找不到就是文件尾
    const rest = raw.slice(afterHead);
    const endRel = rest.search(/\r?\n(?=[A-Za-z0-9_]+:)/);
    const end = endRel < 0 ? raw.length : afterHead + endRel + 1;
    const head = raw.slice(0, afterHead);
    const body = raw.slice(afterHead, end);
    const tail = raw.slice(end);

    // YAML 双引号标量：反斜杠与引号要转义，中文原样（文件是 UTF-8）
    const q = (s) => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
    const version = voiceVersion(v);
    const want = [
      ['version', version],
      ['t2s_weights_path', q(files.gpt)],
      ['vits_weights_path', q(files.sovits)]
    ];

    const eol = /\r\n/.test(body) ? '\r\n' : '\n';
    let next = body.replace(/\s+$/, '');
    for (const [key, value] of want) {
      const re = new RegExp('^([ \\t]*)' + key + ':[ \\t]*.*$', 'm');
      if (re.test(next)) next = next.replace(re, (_line, indent) => indent + key + ': ' + value);
      else next += eol + '  ' + key + ': ' + value;
    }
    next += eol;

    if (head + next + tail === raw) return { changed: false, reason: '已对齐' };
    writeTextAtomic(yamlFile, head + next + tail, { mode: 0o644 });
    appendLog('tts_infer.yaml custom 段已对齐到 ' + voiceKey + '（' + version + '）' + eol);
    return { changed: true, version, gpt: files.gpt, sovits: files.sovits };
  } catch (error) {
    appendLog('tts_infer.yaml 对齐失败（不影响启动）：' + String(error?.message ?? error) + '\n');
    return { changed: false, reason: String(error?.message ?? error) };
  }
}

/** spawn 一个 api_v2 进程（launch 细节只写这一份）。 */
function spawnService(port) {
  gsvTail = '';
  const child = spawn(PY, [ENTRY, '-a', '127.0.0.1', '-p', String(port), '-c', INFER_YAML], {
    cwd: APP_DIR,
    windowsHide: true,
    // ★ PYTORCH_CUDA_ALLOC_CONF：4GB 3050 上 WDDM 换页会让 c10.dll 直接 0xC0000005 硬崩
    //   （没有 traceback）。限制 block 分裂 + 提高 GC 阈值能显著降低触发率 —— 与
    //   tools/start-gsv.ps1、seedvc 服务里的参数保持一致，别只在一处生效。
    env: {
      ...process.env,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
      PYTORCH_CUDA_ALLOC_CONF: 'max_split_size_mb:128,garbage_collection_threshold:0.8',
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const onData = (b) => {
    const s = String(b);
    gsvTail = (gsvTail + s).slice(-GSV_TAIL_MAX);
    appendLog(s);
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('error', (error) => {
    appendLog('角色本音服务 spawn 失败：' + String(error?.message ?? error) + '\n');
  });
  child.on('exit', (code) => {
    const hint = gsvExitHint();
    appendLog('角色本音服务退出 code=' + code + (hint ? '（' + hint + '）' : '') + '\n');
    if (gsvChild === child) gsvChild = null;
    // 服务一挂，进程内「已加载角色」缓存立刻作废 —— 不清掉的话服务重启后
    // 第一次合成会拿旧缓存跳过 set_*_weights，音色错位（active.json 模式要防的事故）。
    loadedVoice = null;
    clearPidFile(child.pid);
  });
  gsvChild = child;
  writePidFile({ pid: child.pid, port, entry: ENTRY });
  appendLog('启动角色本音服务 pid=' + child.pid + '（127.0.0.1:' + port + '）\n');
  return child;
}

/**
 * 确保角色本音推理服务在跑。
 * ★ 之前这个服务只能手动启：忘了启 → 每句话都静默降级成千问 TTS，
 *   用户看到的现象就是「换哪个音色都一样」。所以这里做成按需拉起。
 *   首次冷启动要加载 BERT/hubert/权重，约 36~90 秒，比 RVC 慢得多。
 *
 * ★ 2026-11-12 重写（真机事故：反复 OOM + `[Errno 10048]`）：
 *   旧实现三个洞凑在一起就是"服务器起不来"——
 *     ① 单飞锁 gsvStarting 在**超时后清空**，但那个 python 还在加载。下一次调用
 *        又 spawn 一个，两个 cold-start 抢内存 → 一个 OOM、一个 10048。
 *     ② 进程随 app 退出变孤儿（Windows 不连带杀子进程），占着 9880 却还没绑定
 *        （仍在加载），新实例 /docs 探测失败 → 又起一个。
 *     ③ 失败只留一行 code=1，OOM / 端口占用 / 权重损坏看起来一模一样。
 *   现在：活跃子进程判别 + pid 身份证 + 端口占用判定 + 秒退原因，四道都在 spawn 前判清。
 */
export async function ensureGsvService({ log = null, force = false } = {}) {
  const alive = await gsvHealth(1200);
  if (alive.ok) return { ok: true, started: false };
  const cfg = getConfig();
  const autoStart = cfg.audio?.gsvAutoStart !== false;
  if (!autoStart && !force) {
    return { ok: false, reason: '角色本音服务没在跑，且没开自动启动（audio.gsvAutoStart）' };
  }
  // 单飞：冷启动窗口内只允许一个 spawn，后来者共享同一次等待（而不是各起一个）。
  if (gsvStarting) return gsvStarting;
  if (!fs.existsSync(PY)) return { ok: false, reason: '找不到 runtime/python.exe：' + PY };
  if (!fs.existsSync(ENTRY)) return { ok: false, reason: '找不到 api_v2.py：' + ENTRY };

  gsvStarting = (async () => {
    try {
      const { host, port } = parseApi(gsvApi());
      const say = (m) => { if (log) log(m); };

      // ── ① 本进程拉起的子进程还活着（只是还没绑定端口）→ 等它，绝不再起一个 ──
      if (gsvChild && gsvChild.exitCode === null) {
        say('角色本音服务正在加载中，等它起来…');
        const w = await waitForHealthy({ child: gsvChild });
        if (w.ok) return { ok: true, started: false, reused: true };
        // 等不到（超时/半死）：此刻才允许清尸体重来一次
        if (gsvChild && gsvChild.exitCode === null) await killTree(gsvChild.pid);
        gsvChild = null;
        await waitPortFree(host, port, 8000);
      }

      // ── ② 上一次 app 留下的孤儿（跨重启）：只认 pid 文件里那条 api_v2 命令 ──
      const prev = readPidFile();
      if (prev?.pid && pidAlive(prev.pid) && (await isGsvProcess(prev.pid))) {
        if (!(await tcpProbe(host, port, 600))) {
          say('上一次的角色本音服务（pid=' + prev.pid + '）还在加载，等它起来…');
          const w = await waitForHealthy({ child: null, deadlineMs: 120000 });
          if (w.ok) return { ok: true, started: false, reused: true };
        }
        say('上一次的角色本音服务（pid=' + prev.pid + '）没退干净，先清掉');
        await killTree(prev.pid);
        await waitPortFree(host, port, 10000);
      } else if (prev?.pid) {
        clearPidFile(prev.pid);
      }

      // ── ③ 端口已经被听住了，但不是自己那条 → 别硬起，先说清是谁 ──
      if (await tcpProbe(host, port, 600)) {
        const owner = await pidOnPort(port);
        if (owner && owner === process.pid) {
          return {
            ok: false,
            reason: '端口 ' + port + ' 被本进程的控制台占着 —— 检查 audio.gsvUrl 是否和 server.port 撞车'
          };
        }
        if (owner && (await isGsvProcess(owner))) {
          say('端口 ' + port + ' 上已有一个角色本音服务（pid=' + owner + '），接管并等它');
          const w = await waitForHealthy({ child: null, deadlineMs: 120000 });
          if (w.ok) return { ok: true, started: false, reused: true };
          await killTree(owner);
          await waitPortFree(host, port, 10000);
        } else {
          return {
            ok: false,
            reason:
              '端口 ' + port + ' 已被占用' + (owner ? '（pid=' + owner + '）' : '') +
              '，不是角色本音服务；请关掉它，或改 audio.gsvUrl 换个端口'
          };
        }
      }

      // ── ④ 真拉起：先把 yaml 的默认权重对齐到当前音色（省一次 15~20s 的切换） ──
      const wantVoice = String(cfg.audio?.gsvVoice || 'hutao');
      const sync = syncInferYaml(wantVoice);
      if (sync.changed) say('角色本音默认权重已对齐到「' + (GSV_VOICES[wantVoice]?.name || wantVoice) + '」');

      spawnService(port);
      say('角色本音服务启动中…（首次加载模型约 36~90 秒）');
      let w = await waitForHealthy({ child: gsvChild });
      if (w.ok) {
        // 冷启动时 tts_infer.yaml 的 custom 段已对齐 wantVoice，服务启动即已加载该权重；
        // 直接记录 loadedVoice 避免首句 ensureVoice 重复跑 17~30s 的 set_*_weights。
        if (sync.changed || sync.reason === '已对齐') {
          loadedVoice = wantVoice;
          const vf = resolveVoiceFiles(wantVoice);
          if (vf?.gpt && vf?.sovits) writeSnapshot({ voice: wantVoice, s1: vf.gpt, s2: vf.sovits });
        }
        return { ok: true, started: true };
      }

      // ★ 启动期被抢端口（10048）：冷启动要 40~70 秒才 bind，这窗口里若别的进程
      //   （另一个会话的基准脚本、上一次没退干净的 python）抢先占了 9880，
      //   我们这条 python 会直接 [Errno 10048] 退出。旧行为是把 10048 当结论
      //   扔给用户，实际只要把抢位那条清掉再起一次就能自愈 —— 只重试一次，
      //   避免和外部脚本无限拔河。
      if (/端口/.test(String(w.reason || ''))) {
        say('启动期端口被抢了，清掉抢位者后重试一次…');
        if (gsvChild && gsvChild.exitCode === null) await killTree(gsvChild.pid);
        gsvChild = null;
        const owner2 = await pidOnPort(port);
        if (owner2 && owner2 !== process.pid && (await isGsvProcess(owner2))) {
          say('清掉抢位的角色本音服务（pid=' + owner2 + '）');
          await killTree(owner2);
        }
        await waitPortFree(host, port, 15000);
        spawnService(port);
        w = await waitForHealthy({ child: gsvChild });
        if (w.ok) {
          if (sync.changed || sync.reason === '已对齐') {
            loadedVoice = wantVoice;
            const vf = resolveVoiceFiles(wantVoice);
            if (vf?.gpt && vf?.sovits) writeSnapshot({ voice: wantVoice, s1: vf.gpt, s2: vf.sovits });
          }
          return { ok: true, started: true, retried: true };
        }
      }
      return { ok: false, reason: w.reason };
    } finally {
      gsvStarting = null;
    }
  })();
  return gsvStarting;
}

/**
 * 停掉角色本音服务。
 *
 * ★ 为什么必须有（2026-11-12 的根因之一）：Windows 上父进程退出**不会**带走子进程，
 *   `node src/server.js` 或 Electron 每次重启都会留一个 python 占着 9880。
 *   旧代码在 app.stop() 里只停 RVC，GSV 从来没被关过 —— 孤儿越积越多，
 *   最后出现「两个进程同时冷启动」的 OOM + 10048。
 *
 * @param {{force?: boolean}} [opts] force=true：不管谁拉起的，按 pid 文件/端口一起清
 */
export async function stopGsvService({ force = false } = {}) {
  const { port } = parseApi(gsvApi());
  let stopped = false;
  if (gsvChild) {
    const pid = gsvChild.pid;
    await killTree(pid);
    gsvChild = null;
    loadedVoice = null;
    stopped = true;
    clearPidFile(pid);
    if (!force) return true;
  }
  const cand = new Set();
  const prev = readPidFile();
  if (prev?.pid) cand.add(Number(prev.pid));
  // 端口探测要起一次 powershell（~1s），只在"有理由怀疑还有别人在"时才付这个代价
  if (force || !stopped) {
    const owner = await pidOnPort(port);
    if (owner) cand.add(owner);
  }
  for (const pid of cand) {
    if (!pid || pid === process.pid) continue;
    if (!pidAlive(pid)) continue;
    if (!(await isGsvProcess(pid))) continue;
    await killTree(pid);
    stopped = true;
  }
  gsvChild = null;
  loadedVoice = null;
  try { fs.rmSync(GSV_PID_FILE, { force: true }); } catch { /* ignore */ }
  if (stopped) appendLog('角色本音服务已停止\n');
  return stopped;
}

/** 服务状态快照（给状态接口/排查用，不触发任何动作）。 */
export async function gsvServiceStatus() {
  const { host, port } = parseApi(gsvApi());
  const health = await gsvHealth(1500);
  const prev = readPidFile();
  const listening = health.ok ? true : await tcpProbe(host, port, 600);
  const starting = !!gsvStarting;
  return {
    api: gsvApi(),
    health: !!health.ok,
    listening,
    child: gsvChild ? { pid: gsvChild.pid, alive: gsvChild.exitCode === null } : null,
    recorded: prev ? { pid: Number(prev.pid) || 0, alive: pidAlive(prev.pid) } : null,
    starting,
    // ★ 只有"确实没在跑"时才摊原因。服务活着的时候日志尾巴里往往还留着上一轮
    //   OOM / 10048 的旧报错，当成 hint 显示出来纯属吓人（真机踩过：干净停服后
    //   status.hint 还写着「内存不足…」）。
    hint: listening || starting ? '' : gsvExitHint(),
    log: LOG_FILE
  };
}

/**
 * 把音色配置里的「理想路径」落成「本机真实存在的文件」。
 *
 * 为什么需要这一层（2026-11-07 引擎目录被清空的事故）：
 *   GSV_VOICES 里的路径是按某一版音色包（流萤-e10.ckpt / 流萤_e10_s250.pth /
 *   6 条情绪参考 wav）写死的。引擎目录丢过一次之后，重新下载/拼装的音色包
 *   文件名往往对不上（比如 HF 上的 firefly-e10.ckpt + firefly_e8_s3680.pth），
 *   于是「服务起来了、权重也在，但报参考音频缺失」——群友听到的还是降级音色。
 *   这里按「精确路径 → 同名目录里最合适的文件」兜底扫描：
 *     · GPT 权重：ep10 优先 / epoch 最大的 .ckpt
 *     · SoVITS 权重：最高 epoch 的 .pth
 *     · 参考音频：emotions/ 下【开心】优先，没有就拿目录里第一条 wav，
 *       prompt 从同目录 refs.json / prompts.json / txt 里取，取不到就用文件名。
 * 找不到的文件原样返回（让下游报出真实缺失路径，而不是静默换音色）。
 */
function scanDir(dir, re, depth = 0, out = []) {
  // ★ 深度上限 4 → 6（2026-11-15 实测踩到）：语音包的参考音频在
  //   <key>/v4/<包名>/reference_audios/中文/emotions/*.wav，从 <key> 数下去是第 5 层，
  //   上限 4 会把它整个跳过 → resolveVoiceFiles().refPath 恒为空 → 没有参考音频 →
  //   cover-song 判定 useSeedvc=false → 翻唱静默退回不存在的 RVC。
  if (depth > 6) return out;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) scanDir(p, re, depth + 1, out);
    else if (re.test(e.name)) out.push(p);
  }
  return out;
}

/** 权重文件名里的 epoch/step 越大越优先（e10 > e8）。 */
function weightRank(file) {
  const m = /(?:e|s|epoch)[^0-9]*(\d+)/i.exec(path.basename(file));
  return m ? Number(m[1]) : 0;
}

const _voiceFileCache = new Map();

/**
 * 挑一条"真人聊天"参考音频。给不出一条时返回 null，调用方继续走台词参考。
 *
 * 三种情况都必须退得干净：
 *   ① 该音色没有 chat-refs/pool.json（老音色包、刚重装过）
 *   ② 配置里 audio.chatRefs === false（有人就是想听台词腔，或排查音色问题）
 *   ③ 池子里一条可用文件都没有（被清理脚本删了、盘符变了）
 * 任何一条都是 null，不是异常 —— 参考音频是效果问题，不是功能问题。
 */
/**
 * 用聊天参考时配套的韵律参数。
 *
 * 为什么单独拎出来：这是**跟聊天参考成对**的一组值，不是全局默认。
 * 换回台词参考时不能再套它（台词参考 + temp0.58 会把音域压到 2.2 的播报腔，
 * 实测 dist 0.313，比不调还差），所以判断条件必须挂在 chatRef 上。
 *
 * 数值来源：`_scratch/ab-combo.py` 与 `_scratch/ab-param.py` 的网格搜索，
 * 以"合成结果与真人口语分布的距离"为目标（见 tools/dev/rank-chat-refs.py 的 metrics）。
 * 关掉：audio.chatRefTune = false。
 */
export function chatRefTune(audioCfg = null) {
  let cfg = audioCfg;
  if (!cfg) {
    try { cfg = getConfig()?.audio || {}; } catch { cfg = {}; }
  }
  if (cfg.chatRefTune === false) return null;
  const t = Number(cfg.chatRefTemperature);
  const f = Number(cfg.chatRefFragmentInterval);
  return {
    temperature: Number.isFinite(t) ? Math.max(0.3, Math.min(1.2, t)) : 0.58,
    fragmentInterval: Number.isFinite(f) ? Math.max(0, Math.min(0.6, f)) : 0.1
  };
}

export function resolveChatRef(voice, emotion = '', { random = Math.random } = {}) {
  let cfg = {};
  try { cfg = getConfig()?.audio || {}; } catch { /* 配置读不出来就按默认开 */ }
  if (cfg.chatRefs === false) return null;
  // 概率：不是每句都换。同一句话两次发出来不一样本身也像人；
  // 但全换会让音色在"聊天腔"和"台词腔"之间跳，反而更假。默认 0.85。
  const p = Number(cfg.chatRefProbability);
  const prob = Number.isFinite(p) ? Math.max(0, Math.min(1, p)) : 0.85;
  let r = 0;
  try { r = Number(random()); } catch { r = 0; }
  if (!Number.isFinite(r) || r >= prob) return null;

  let pool = null;
  try {
    pool = loadChatPool(path.join(ENGINE_ROOT, 'gpt-sovits-models', voice));
  } catch { return null; }
  if (!pool?.enabled) return null;
  try {
    return pickChatRef(pool, { emotion, random });
  } catch { return null; }
}

export function resolveVoiceFiles(key) {
  const v = GSV_VOICES[key];
  if (!v) return null;
  if (_voiceFileCache.has(key)) {
    const hit = _voiceFileCache.get(key);
    // 文件被删了就不能再用缓存（否则一路报「参考音频缺失」却怎么都查不出原因）
    if (hit && fs.existsSync(hit.gpt) && fs.existsSync(hit.sovits) && fs.existsSync(hit.refPath)) return hit;
    _voiceFileCache.delete(key);
  }

  const abs = (rel) => path.join(ENGINE_ROOT, rel);
  const exists = (rel) => { try { return fs.existsSync(abs(rel)); } catch { return false; } };
  const voiceDir = path.join(ENGINE_ROOT, 'gpt-sovits-models', key);
  const appDir = APP_DIR;

  let gpt = exists(v.gpt) ? abs(v.gpt) : '';
  if (!gpt) {
    const cands = [
      ...scanDir(voiceDir, /\.ckpt$/i),
      ...scanDir(path.join(appDir, 'GPT_weights_v2ProPlus'), /\.ckpt$/i),
      ...scanDir(path.join(appDir, 'GPT_weights_v2'), /\.ckpt$/i),
    ].sort((a, b) => weightRank(b) - weightRank(a));
    gpt = cands[0] || '';
  }
  let sovits = exists(v.sovits) ? abs(v.sovits) : '';
  if (!sovits) {
    const cands = [
      ...scanDir(voiceDir, /\.pth$/i),
      ...scanDir(path.join(appDir, 'SoVITS_weights_v2ProPlus'), /\.pth$/i),
      ...scanDir(path.join(appDir, 'SoVITS_weights_v2'), /\.pth$/i),
    ].sort((a, b) => weightRank(b) - weightRank(a));
    sovits = cands[0] || '';
  }

  // 参考音频：先试【默认】那条，再逐条试情绪表，最后扫目录。
  // ★ 顺序为什么是默认优先（2026-11-08 修正）：以前是「情绪表在前、默认在最后」，
  //   于是 files.refPath 拿到的是第一条存在的情绪参考（胡桃就是【中立】那条，
  //   实测 margin −0.032，比默认的 +0.065 差得多）。这个 refPath 是
  //   「情绪参考被白名单挡掉」时唯一的兜底，必须真的是默认那条，否则白名单等于白写。
  let refPath = '';
  let prompt = v.prompt || '';
  const refCands = [
    { rel: v.ref, prompt: v.prompt },
    ...Object.values(v.emotions || {}).map((e) => ({ rel: e.ref, prompt: e.prompt })),
  ];
  for (const c of refCands) {
    if (c.rel && exists(c.rel)) { refPath = abs(c.rel); prompt = c.prompt || prompt; break; }
  }
  if (!refPath) {
    const wavs = scanDir(voiceDir, /\.(wav|flac|mp3)$/i)
      .sort((a, b) => (/开心/.test(b) ? 1 : 0) - (/开心/.test(a) ? 1 : 0));
    if (wavs.length) {
      refPath = wavs[0];
      // prompt 尽量从 refs.json（音频↔文本三元组）里配，没有就留空让引擎用它自己的识别
      try {
        const refs = JSON.parse(fs.readFileSync(path.join(path.dirname(path.dirname(refPath)), 'refs.json'), 'utf8'));
        const hit = (Array.isArray(refs) ? refs : []).find((r) => String(r.audio || r.file || '').includes(path.basename(refPath)));
        if (hit?.text) prompt = hit.text;
      } catch { /* 没有 refs.json 就算了 */ }
      if (!prompt) prompt = path.basename(refPath).replace(/^【[^】]+】/, '').replace(/\.(wav|flac|mp3)$/i, '');
    }
  }

  const out = { gpt, sovits, refPath, prompt, refRel: refPath ? path.relative(ENGINE_ROOT, refPath) : v.ref };
  _voiceFileCache.set(key, out);
  return out;
}

/** 切换角色权重（只在角色变化时执行） */
async function ensureVoice(key) {
  const v = GSV_VOICES[key];
  if (!v) throw new Error(`未知角色: ${key}`);
  if (loadedVoice === key) return v;

  const files = resolveVoiceFiles(key);
  const setW = async (endpoint, p) => {
    const u = `${gsvApi()}/${endpoint}?weights_path=${encodeURIComponent(p)}`;
    const res = await fetch(u, { signal: AbortSignal.timeout(180000) });
    const txt = await res.text();
    if (!res.ok || /failed/i.test(txt)) throw new Error(`${endpoint} 失败: ${txt.slice(0, 160)}`);
    return txt;
  };

  const gptPath = files?.gpt || v.gpt;
  const sovitsPath = files?.sovits || v.sovits;
  if (!fs.existsSync(gptPath) && !fs.existsSync(path.join(APP_DIR, gptPath))) {
    throw new Error('找不到 GPT 权重: ' + v.gpt);
  }
  if (!fs.existsSync(sovitsPath) && !fs.existsSync(path.join(APP_DIR, sovitsPath))) {
    throw new Error('找不到 SoVITS 权重: ' + v.sovits);
  }
  await setW('set_gpt_weights', gptPath);
  await setW('set_sovits_weights', sovitsPath);
  loadedVoice = key;
  // 落状态快照（学自小鱼语音包的 active.json）：排查「当前到底加载的谁」时
  // 有据可查，不必翻 api 日志。
  writeSnapshot({ voice: key, s1: gptPath, s2: sovitsPath });
  return v;
}

/** 用角色本音合成一句话。
 * @param {object} [opts]
 * @param {string} [opts.voice]    角色 key（GSV_VOICES 的键）
 * @param {string} [opts.style]    语气描述（自由文本）。配了 emotions 的音色会据此换参考音频
 * @param {number} [opts.speed]    显式语速（给了就完全不自动算）
 * @param {object} [opts.plan]     voice-delivery.resolveTone() 的产物：情绪标签 + 韵律参数。
 *   给了 plan 之后，参考音频按 plan.gsv 精确选（而不是正则猜 style），
 *   并把 temperature/top_k/top_p/fragment_interval/repetition_penalty 一起下发。
 * @param {number} [opts.sampleSteps] 临时覆盖 audio.gsvSampleSteps（基准脚本用；不写配置）。
 * @returns {{buffer, ext, seconds, costMs, voice, emotion, speed, mode, params, sampleSteps, seed}}
 */
export async function gsvSpeak(text, { voice = 'hutao', style = '', speed = null, plan = null, sampleSteps = null, timeoutMs = 180000 } = {}) {
  // 先确保推理服务在跑：没启就按需拉起（否则每句话都会静默降级成千问 TTS，
  // 表现就是"换了音色听感没变化"）。
  const up = await ensureGsvService();
  if (!up.ok) throw new Error(up.reason || '角色本音服务不可用');

  const v = await ensureVoice(voice);

  // 情绪来源优先级：
  //   ① plan.gsv —— 结构化标签，能精确命中就命中（"别扭"→生气那条参考音频）
  //   ② pickEmotion(style) —— 模型直接写了 style 的自由文本（老路径，保留）
  //   ③ 默认那条参考音频
  // ★ 为什么不能让正则当主路径：模型写"温柔安慰"这种词，正则只能命中有限的几个字，
  //   永远切不到流萤那 6 条参考音频 —— 等于白存。
  const planTag = plan?.enabled && plan?.gsv && v.emotions?.[plan.gsv] ? plan.gsv : '';
  const emo = planTag || pickEmotion(voice, style);
  const audioCfg = (() => {
    try { return getConfig()?.audio || {}; } catch { return {}; }
  })();
  // ★ 2026-11-08：情绪参考不再"命中就换"，先过白名单（见 EMOTION_REF_ALLOWLIST 的实测表）。
  //   45 条情绪参考里 23 条实测比【默认】那条更不像本音，以前每句按情绪换参考，
  //   等于三分之一以上的句子换成了更差的音色模板 —— 这是"除胡桃外都不像本音"的主因。
  const refPlan = pickRefPlan({ voice, emo, emotions: v.emotions, audio: audioCfg });
  const files = resolveVoiceFiles(voice);
  // 参考音频：情绪那条如果本机没有（音色包重装过、只带了一条参考），
  // 退回 resolveVoiceFiles 扫出来的那条，而不是直接丢掉整个音色。
  const emoRef = refPlan.useEmoRef && emo ? v.emotions[emo] : null;
  // ★ 2026-11-12：情绪包预设（params / sampleSteps / speed）与 emoRef **分开取**。
  //
  //   为什么不能绑在一起：白名单（EMOTION_REF_ALLOWLIST）卡的是「换不换参考音频」，
  //   判据是"这条参考合成出来还像不像本音"；而整合包里那四组 top-k / 停顿 / 步数 / 语速
  //   是作者针对**这套权重**A/B 出来的采样参数，跟用哪条参考没有因果关系。
  //   绑在一起的结果：难过 / 恐惧 / 中立三档被白名单挡掉参考 → 参数也一起丢掉 →
  //   15 条参考 + 4 组预设实际只有【开心】那一组生效，"全部嵌入"只落了两成。
  //   拆开之后：参考仍按实测白名单走（音色不跑偏），韵律按包内预设走（情绪演得出来）。
  const emoPack = emo ? v.emotions?.[emo] || null : null;
  let refPath = emoRef ? path.join(ENGINE_ROOT, emoRef.ref) : '';
  let promptText = emoRef ? emoRef.prompt : (v.prompt || '');
  // ★ 2026-11-08：没有情绪要演的时候，优先用**真人聊天**参考音频。
  //
  //   为什么不是"有就用、没有才用台词"：参考音频同时决定音色和韵律。台词参考是
  //   演员在演、句子完整、字正腔圆，模型把这份"念"的节奏一起学走 —— 这才是
  //   "AI 味"最大的来源，比参数和音质都更明显。聊天参考来自真人口语片段经 RVC
  //   换成角色音色，时长/停顿/语气起伏是原样保留的：节奏来自真人，音色来自角色。
  //
  //   优先级仍是「明确要演某个情绪 > 聊天腔 > 台词默认」：
  //   模型说"来一句生气的"时不换参考音频就是没执行指令，比不像人更严重。
  //   ★ 闸门写成 refPlan.chatAllowed（= 根本没有要演的情绪）而不是 `!refPath`：
  //     情绪参考被白名单挡掉时 refPath 是空的，老写法会让聊天参考顶上来，
  //     等于把"换参考"换成另一种更不像本音的参考（纳西妲/绫华/遐蝶实测全部劣化）。
  let chatRef = null;
  if (refPlan.chatAllowed) {
    chatRef = resolveChatRef(voice, emo);
    if (chatRef) {
      refPath = chatRef.path;
      promptText = chatRef.text;
    }
  }
  if (!refPath || !fs.existsSync(refPath)) {
    refPath = files?.refPath || path.join(ENGINE_ROOT, v.ref);
    promptText = files?.prompt || promptText;
  }
  if (!fs.existsSync(refPath)) throw new Error('参考音频缺失: ' + (files?.refRel || v.ref));

  // 语速：调用方显式给了就用它（工具里允许手动指定），否则 = 该音色的基准 × 语气倍数。
  //
  // ★ 2026-10-25 之前这里是 `speed ?? v.speed ?? 1.0`，也就是**每个音色一个固定速度**：
  //   同一句话"好呀～"和"快点！！"念出来节奏完全一样，听感像播报。
  //   现在用 prosody.js 按标点/语气词算一个 0.88~1.26 的乘数（零模型调用、零延迟），
  //   基准仍由音色决定，这里只做乘法。关掉：audio.prosodyAuto = false。
  // ★ 2026-11-12：第三层基准 —— 情绪自带的 speed（整合包【一点悲伤】=0.95）。
  //   优先级：显式 speed 参数 > 情绪自带 > 音色基准。情绪要演"悲伤"却按平时的 1.0 念，
  //   就是"语气词对了、语速还在赶场"，比不换参考更出戏。
  //   取自 emoPack 而不是 emoRef：语速跟"要演哪个情绪"绑定，
  //   跟"这条情绪参考有没有过白名单"无关（见上面 emoPack 那段注释）。
  const emoSpeed = Number(emoPack?.speed);
  const baseSpeed = Number(
    speed ?? (Number.isFinite(emoSpeed) && emoSpeed > 0 ? emoSpeed : null) ?? v.speed ?? 1.0
  );
  let speedFactor = baseSpeed;
  // audioCfg 已在选参考音频时读过一次（toneRefMode / chatRefVoiceOff 要用），这里直接复用。
  const prosodyOn = audioCfg.prosodyAuto !== false;
  // ★ 2026-10-29：再乘一层"情绪偏置"（plan.speedBias）。情绪说"累"就再慢一档，
  //   和文本标点算出来的语速叠在一起 —— 两条线互补，谁也不会覆盖谁。
  const emotionBias = Number(plan?.enabled ? plan.speedBias : 1) || 1;
  if (speed === null || speed === undefined) {
    if (prosodyOn) {
      const r = resolveSpeed(String(text || ''), baseSpeed, { emotionBias });
      speedFactor = r.speed;
      if (r.tags.length || r.bias !== 1) {
        console.log(`[voice] ${describeSpeed(String(text || ''), baseSpeed, { emotionBias })}`);
      }
    }
  }

  // 参数拼装全在 buildTtsQuery 里（纯函数，test/test-gsv-query.mjs 直接断言）。
  // sampleSteps 参数只给基准脚本临时覆盖用 —— 走的是同一条拼装路径，不是另开一条。
  const effectiveAudio =
    sampleSteps === null || sampleSteps === undefined
      ? audioCfg
      : { ...audioCfg, gsvSampleSteps: sampleSteps };
  const { query: q, params: paramsOut, sampleSteps: stepsOut, seed } = buildTtsQuery({
    text,
    refPath,
    promptText,
    speedFactor,
    plan,
    version: voiceVersion(v),
    audio: effectiveAudio,
    voiceTone: v.toneParams || null,
    // ★ 整合包全量适配的第二半：参考换了、参数也得跟着换。
    //   emotionTone 是包内该情绪目录名对应的作者预设（top-k / 停顿），
    //   emotionSteps 是那一档的扩散步数（开心/中立 16，中立谨慎/一点悲伤 32）。
    //   取 emoPack（= 想演哪个情绪就带哪组预设）而不是 emoRef（= 参考过没过白名单）：
    //   参考被挡时仍应用这组参数，否则"要演难过"只剩参数表里那点微调，听感没区别。
    emotionTone: emoPack?.params || null,
    emotionSteps: emoPack?.sampleSteps ?? null,
  });

  // 聊天参考配套的参数覆盖：**默认关闭**（audio.chatRefTune = false）。
  //
  //   ★ 这里记一段被实测推翻的假设，免得后来人重走一遍：
  //     **裸合成**（Python 直打 /tts，不过后处理链）上，压低温度确实显著有效：
  //       台词参考 + 默认参数           dist 0.371  f0_std 3.71  dyn 1.10  dens 0.106
  //       台词参考 + temp0.58/frag0.10  dist 0.313  f0_std 2.23  dyn 0.95  dens 0.145
  //       聊天参考 + 默认参数           dist 0.268  f0_std 3.56  dyn 1.01  dens 0.114
  //       聊天参考 + temp0.58/frag0.10  dist 0.157  f0_std 3.42  dyn 0.90  dens 0.146 ★
  //     但真实链路的出口还有 voice-postchain（降噪/去齿音/确定性峰值归一），
  //     它本身就在压动态范围 —— 两件事叠加就**压过头**：
  //       端到端 n=6：聊天+默认 0.240（dyn 0.90、dens 0.134）
  //                   聊天+temp0.58 0.343（dyn 0.75 ← 真人 0.93，明显发平）
  //     端到端网格 temp 0.74~1.00 × frag 0.10~0.30 **全部不如默认**：
  //       1.00/0.30 → 0.267 ★  0.82/0.20 → 0.288  0.90/0.20 → 0.293
  //       0.90/0.10 → 0.372     0.74/0.10 → 0.370
  //     所以聊天参考的收益（0.532→0.240）已经拿全了，参数再动只会把 dyn 压穿。
  //     要重新开这个开关，必须用**端到端**口径复测（_scratch/ab-node3.mjs +
  //     _scratch/measure-node3.py），拿裸合成的数字当依据会得出相反结论。
  if (chatRef) {
    const tune = chatRefTune(audioCfg);
    if (tune) {
      q.set('temperature', String(tune.temperature));
      q.set('fragment_interval', String(tune.fragmentInterval));
      paramsOut.temperature = tune.temperature;
      paramsOut.fragment_interval = tune.fragmentInterval;
    }
  }

  const t0 = Date.now();
  const fetchTts = async (params) => {
    const res = await fetch(`${gsvApi()}/tts?${params.toString()}`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      const msg = await res.text().catch(() => '');
      throw new Error(`GPT-SoVITS 合成失败 ${res.status}: ${String(msg).slice(0, 150)}`);
    }
    const ab = await res.arrayBuffer();
    const b = Buffer.from(ab);
    if (!b.length) throw new Error('合成返回空音频');
    return b;
  };

  let buffer = await fetchTts(q);
  // 轻质检 + 偶发吞字/复读/空音自动换 seed 重试 1 次（显式锁 seed 时不触发）
  const qc1 = checkSynthesizedAudio(buffer, text);
  if (!qc1.ok && seed === undefined) {
    try {
      const retrySeed = Math.floor(1000 + Math.random() * 899999);
      const qRetry = new URLSearchParams(q);
      qRetry.set('seed', String(retrySeed));
      console.warn(`[voice] 合成轻质检异常（${qc1.reason}），换 seed=${retrySeed} 自动重试一次`);
      const buf2 = await fetchTts(qRetry);
      const qc2 = checkSynthesizedAudio(buf2, text);
      if (qc2.ok || qc2.score > qc1.score) {
        buffer = buf2;
        console.log(`[voice] 重试结果采用（${qc2.ok ? '正常' : qc2.reason}，${qc2.seconds}s）`);
      }
    } catch (retryErr) {
      console.warn('[voice] 合成重试失败，保留首次音频:', String(retryErr?.message || retryErr).slice(0, 80));
    }
  }

  // 转 16kHz 单声道 + 人声后处理链（响度对齐/降噪/去齿音，学自小鱼训练工程）。
  // 后处理失败或 audio.postChain=false 时退回老的裸 16k 转换，行为与接入前一致。
  const postOn = postChainEnabled(audioCfg.postChain);
  let wav16 = null;
  if (postOn) {
    const post = await applyPostChain(buffer, { enabled: true, chain: DEFAULT_POST_CHAIN });
    if (post.processed) {
      wav16 = { buffer: post.buffer, seconds: post.seconds };
      if (post.gainDb) {
        console.log('[voice] 后处理响度归一：峰值 ' + (post.peakDb - post.gainDb) + 'dB → ' + post.peakDb + 'dB（' + (post.gainDb > 0 ? '+' : '') + post.gainDb + 'dB）');
      }
    } else {
      // 后处理失败/输出异常时绝不静默直发近静音的成品：至少换成裸转 16k（合成端原声），
      // 保证「听得到」优先于「音质好」。reason 里带具体原因，日志能直接定位。
      console.warn('[voice] 后处理链未生效（' + (post.reason || '') + '），退回裸转 16k');
    }
  }
  if (!wav16) wav16 = await toQqVoice(buffer);

  return {
    buffer: wav16.buffer,
    ext: 'wav',
    seconds: wav16.seconds,
    costMs: Date.now() - t0,
    voice: v.name,
    emotion: emo || '',
    // 实际用的语速倍数（便于排查"改了语气听感没变"：日志里能对上这一条）
    speed: Number(q.get('speed_factor')) || 1,
    // 这一句用的是不是真人聊天参考（'' = 走的台词参考）。
    // 排查"开了聊天腔听着没变"时先看这个：一直是空说明池子没读到/概率没配上。
    chat: chatRef ? chatRef.cat : '',
    // 'ref' = 真的换了情绪参考音频；'param' = 只靠参数微调（该音色没有这条情绪参考，
    //   或者这条情绪参考被 EMOTION_REF_ALLOWLIST 判为"不如默认条像本音"）。
    // 判据是 refPlan.useEmoRef 而不是 emo：情绪命中但参考被挡掉时，参考音频其实是
    // 默认那条，报成 'ref' 会让日志和 /api/gsv/preview 的 x-gsv-mode 一起撒谎。
    mode: refPlan.useEmoRef ? 'ref' : 'param',
    // 实际下发的韵律参数（空对象 = 没下发，等于老行为）
    params: paramsOut,
    // 实际下发的扩散步数 / 种子（undefined = 没下发）。排查"调了听不出区别"先看这两个：
    // 音色是 v2ProPlus 时 sampleSteps 一定是 undefined，那是设计如此，不是配置没生效。
    sampleSteps: stepsOut,
    seed,
  };
}

/** wav → 24kHz 单声道（匹配 NapCat ntsilk_s16le 原生编码率；失败则原样返回） */
async function toQqVoice(buffer) {
  const { resolveFfmpeg, runProc, runProcToFile } = await import('./media-tools.js');
  // 临时文件必须落在 DATA_DIR（= 用户数据目录），不能落在程序目录的 data/：
  // 版本化安装之后程序目录是 versions/<v>/app，那里是只读的、升级就会被替换，
  // 写在里面的文件会跟着版本一起消失。
  const tmpIn = path.join(DATA_DIR, 'voice', '_gsv_in_' + Date.now() + '.wav');
  const tmpOut = path.join(DATA_DIR, 'voice', '_gsv_out_' + Date.now() + '.wav');
  try {
    fs.mkdirSync(path.dirname(tmpIn), { recursive: true });
    fs.writeFileSync(tmpIn, buffer);
    // 不再写死某台机器上的第三方 ffmpeg 路径（换机必挂，而且挂了以后是静默降级 ——
    // 44.1kHz 立体声被当语音条发出去，QQ 端转码失败，表现就是"语音发不出去"）。
    const ff = resolveFfmpeg();
    // ★ 异步跑：spawnSync 在 Windows 上遇到句柄回收卡壳时会把整个主线程带走
    //   （2026-11-04 真机：成品 wav 已落地，进程却回不来，控制台从此不再响应）。
    // ★ 写盘走管道：引擎自带的 ffmpeg 4.2.1 在这台机器上写不进 data/voice
    //   （Permission denied），它吐 stdout、Node 落盘才通（2026-11-17 实测）。
    const r = await runProcToFile(ff, [
      '-y', '-i', tmpIn, '-ar', '24000', '-ac', '1', '-sample_fmt', 's16',
      '-f', 'wav', 'pipe:1',
    ], tmpOut, { timeoutMs: 30000 });
    if (r.code === 0 && fs.existsSync(tmpOut)) {
      const buf = fs.readFileSync(tmpOut);
      return { buffer: buf, seconds: Math.round((buf.length - 44) / 48000 * 10) / 10 };
    }
    console.warn('[voice] ffmpeg 转 24k 失败，原样发送:', String(r.stderr || '').slice(0, 200));
  } catch (error) {
    console.warn('[voice] ffmpeg 不可用，原样发送:', error?.message ?? error);
  } finally {
    try { fs.unlinkSync(tmpIn); } catch {}
    try { fs.unlinkSync(tmpOut); } catch {}
  }
  return { buffer, seconds: 0 };
}

/**
 * 合成后轻质检（纯函数，毫秒级）：检测 GPT-SoVITS 偶发的近空音、严重吞字、复读拖尾怪声。
 * @returns {{ok:boolean, reason:string, seconds:number, chars:number, score:number}}
 */
export function checkSynthesizedAudio(buf, text = '') {
  const info = readWavInfo(buf);
  const seconds = Number(info?.seconds || 0);
  const chars = (String(text || '').match(/[\u4e00-\u9fa5A-Za-z0-9]/g) || []).length;
  if (!info || seconds < 0.25) {
    return { ok: false, reason: `时长过短(${seconds}s)`, seconds, chars, score: 0 };
  }
  if (info.bits === 16) {
    const peak = peakOfPcm16(buf);
    if (peak < 0.005) {
      return { ok: false, reason: `输出近静音(peak=${peak.toFixed(4)})`, seconds, chars, score: 0 };
    }
  }
  if (chars > 0 && chars < 4 && seconds > Math.max(4.5, chars * 1.4 + 2.0)) {
    return { ok: false, reason: `短句疑似复读/拖尾(${chars}字/${seconds}s)`, seconds, chars, score: 0.5 };
  }
  if (chars >= 4) {
    const cps = chars / Math.max(seconds, 0.1);
    if (cps < 1.05 && seconds > chars * 0.95 + 1.2) {
      return { ok: false, reason: `疑似复读/拖尾(${chars}字/${seconds}s)`, seconds, chars, score: 1 / Math.abs(cps - 4) };
    }
    if (chars >= 6 && cps > 9.5) {
      return { ok: false, reason: `疑似严重吞字(${chars}字/${seconds}s)`, seconds, chars, score: 1 / Math.abs(cps - 4) };
    }
    return { ok: true, reason: 'ok', seconds, chars, score: 10 - Math.min(9, Math.abs(cps - 4.2)) };
  }
  return { ok: true, reason: 'ok', seconds, chars, score: 5 };
}
