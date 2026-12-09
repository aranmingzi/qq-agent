// 原曲翻唱（路线 A）：原曲 → Demucs 分离 → 原唱 F0 → RVC 音色迁移 → 混音母带 → 质检
//
// 相比 sing_engine.py（歌词→算法生成旋律），这是「按原曲真唱」：
// 分离原曲伴奏 + 用原唱的真实 F0 + RVC 换成胡桃音色 + 专业母带链，
// 输出 44.1kHz 真立体声成品。
//
// 关键：RVC 走 CLI 子进程（route_a.py 内建），与常驻 RVC 服务（说话用）抢 4GB 显存。
// 所以翻唱前要停常驻服务、翻唱后重启，避免 OOM。
//
// 依赖：diffsinger-hutao/route_a.py 及同目录的 separate/pitch_track/mix_master/metrics/qc/rvc_inference
//       diffsinger-env 的 python（跑 route_a）+ rvc/py310 的 python（跑 demucs 和 RVC）

import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { ROOT, ENGINE_ROOT } from './config.js';
import { wavDurationSec } from './util.js';
import { stopRvcService, ensureRvcService, rvcStatus, rvcModelForVoice } from './rvc-voice.js';
import { isKgmFile, decryptKgmToAudio } from './kgm.js';
import { resolveLinkAudio } from './link-audio.js';
import { ddspConfig, ensureDdspService, stopDdspService } from './ddsp-voice.js';
import { svcConfig, normalizeSeparator, isMdxSeparator, isRoformerSeparator } from './svc-voice.js';
import { gsvVoiceRef, gsvHealth, stopGsvService, ensureGsvService } from './gpt-sovits.js';
import { ensureSeedVcService } from './seed-vc.js';
import { SHORT_SEC } from './cover-scope.js';

const DS_DIR = path.join(ENGINE_ROOT, 'diffsinger-hutao');
const DS_PY = path.join(ENGINE_ROOT, 'diffsinger-env', 'Scripts', 'python.exe');
const ROUTE_A = path.join(DS_DIR, 'route_a.py');

/** 原曲翻唱引擎是否就绪。 */
export function coverReady() {
  try {
    return fs.existsSync(DS_PY) && fs.existsSync(ROUTE_A);
  } catch {
    return false;
  }
}

/**
 * 后处理旋钮 → route_a 参数（按引擎分档）。
 *
 * 为什么分档（2026-11-16「胡桃唱得难听」实测，`cache/route_a/稻香 - 周杰伦-1794764669/`，
 * 同一份 seedvc.wav 拿来做 A/B）：
 *   · de_electro 0.68 —— 它的 docstring 写明是治 **RVC vocoder** 的金属音；
 *     套在 Seed-VC 输出上 rms 0.1703 → 0.0698（**-7.7dB，人声没劲的直接原因**），
 *     而亮薄一点没修好（质心 4170 → 4916Hz）。
 *   · hf_splice +3.0 —— 把 8–16k 能量从 13.99% 拉到 33.72%（**刺、齿音重**），
 *     且和 air_db 几乎无关（gain 常年被夹在 ±12dB 顶格）。
 *   · 换成「8kHz 以上 -10dB」（de_bright）→ 质心 1046Hz（原唱干声 1047Hz）、
 *     8k+ 1.25%（原唱 1.30%），LTAS 偏差 5.32 → 3.06dB。
 *   · 再加「1.5k -8dB + 2.5k -4dB」（de_scoop）：Seed-VC 换声后 1–2k 能量占比 0.354
 *     （干声 0.131、原曲混音 0.067），混音段的 presence/air 只动 2–6k 压不到这里；
 *     这一刀把 band_1_4k 从 2.45x 降到 1.14x，真唱段质检 12 项全过。
 *
 * 顺序约束：[3d] 中频回调必须排在 [3c] 音色校正**之后** —— tone_correct 拿原唱
 * LTAS 当目标、只动 ≤5 段 1/6oct，先削它会把这一刀当「目标差异」再补回来
 * （实测先削后校 1.52x、先校后削 1.14x）。
 *
 * ★ 2026-11-18：RVC 档的 de_electro / hf_splice 默认值改成**关**。
 *   上面那套 0.68 / +3.0 是配着旧 hutao.pth（32k 权重套 48k 外壳、只训 8 epoch、
 *   4k 以上全塌）调的。换成重训的 hutao_rvc2（30 epoch、32k、高频到位）之后，
 *   同一段红昭愿 30s 消融实测（`_probe\p1-e2e\`，判据见 tools\rvc-ab-check.py）：
 *     裸输出                  3-6k 相对源 1.65×、对 refs 1.46×  → 8/9 通过
 *     ＋音色校正 8.0dB        3-6k 相对源 1.71×、对 refs 1.51×  → 8/9 通过
 *     ＋音色校正＋de_electro  3-6k 相对源 2.77×、对 refs 2.45×  → 7/9（刺）
 *     只开 de_electro 0.68    3-6k 相对源 3.67×、对 refs 3.25×  → 7/9
 *   de_electro 是逐帧谱减（削谐波之间的能量），旧模型靠它盖掉 vocoder 噪声；
 *   新模型本来就没有那层噪声，这一刀只剩下「把 3-6k 的相对占比顶上去」的副作用。
 *   hf_splice 同理：新模型 9kHz 以上已经有能量（rolloff20 10777Hz，旧模型 8796Hz），
 *   再借原唱 11-16.5k 会把质心从 1435Hz 推到 5064Hz —— 就是「齿音刺、发尖」。
 *
 * @param {object} svc     svcConfig() 的返回体（五个键为 null = 没表态，走引擎默认）
 * @param {boolean} isSeed 是否 Seed-VC 路线
 * @returns {string[]} 直接拼进 route_a 命令行
 */
export function postProcessArgs(svc, isSeed) {
  const out = [];
  const pick = (v, seedDflt, rvcDflt) => (v !== null && v !== undefined ? v : (isSeed ? seedDflt : rvcDflt));

  // RVC 档默认关：见上面 2026-11-18 的消融表。旧默认 0.68 是给旧模型的。
  const deElectro = pick(svc?.deElectro, 0, 0);
  if (deElectro > 0) out.push('--de-electro', String(deElectro));
  else out.push('--no-de-electro');

  // 两个档都不做高频嫁接：Seed-VC 是 8k 以上过量，新 RVC 是高频已经到位。
  // 2026-11-18 起 route_a 自己带 `air_restore_stage`（只碰 8k 以上、按原唱
  // 高频/中频比定目标、逐帧封顶、只在有声帧生效），比 hf_splice 的
  // 「11-16.5k 硬借 + air_db 抬升」温和得多 —— 实测 9-12k 补到源 95%、
  // 3-6k 不再上冲。所以这里继续关老的那层，别让两套叠加。
  const hfAir = pick(svc?.hfAir, null, null);
  if (hfAir === null) out.push('--no-hf');
  else out.push('--hf-air', String(hfAir));

  // 音色校正（1/6oct LTAS 往原唱拉）默认关：
  //   · 它拿「原唱」的包络当目标，等于把刚换成胡桃的音色再拉回原唱 ——
  //     实测同一个 60s 段，1-3k 对 refs：裸 1.10× / 开了 tone 0.58×，
  //     换声被削掉近一半（五路对比 B 组 5/9，C 组裸的 7/9）。
  //   · 亮度现在由 air_restore 负责，不需要 tone 再补一遍。
  // 想回旧行为：传 {toneMaxDb: 8}。
  const toneMaxDb = pick(svc?.toneMaxDb, 8.0, 0);
  if (toneMaxDb > 0) out.push('--tone-max-db', String(toneMaxDb));
  else out.push('--no-tone');

  // 10dB 是实测甜点：45s 真唱样本质心 1046Hz（原唱干声 1047Hz）、8k+ 1.25%（原唱 1.30%）；
  // 16dB 会压到 946Hz / 0.50%，发闷。
  const deBright = pick(svc?.deBright, 10, 0);
  if (deBright > 0) out.push('--de-bright', String(deBright));

  const deScoop = pick(svc?.deScoop, 8, 0);
  if (deScoop > 0) out.push('--de-scoop', String(deScoop));

  // 字头柔化（route_a --attack-soft 0..1）：B站成品人声的字头硬度实测
  // 5.9dB/10ms，我们 RVC 干声就 8.9、补完空气感 10.0 —— 听感是"一个字一个字拼"。
  // 0.6 实测把攻击度削到 6.8 而持续段不动，母带 loudnorm 会把掉的 1.4dB 补回来。
  const attackSoft = Number.isFinite(Number(svc?.attackSoft)) ? Number(svc.attackSoft) : 0;
  if (attackSoft > 0) out.push('--attack-soft', String(Math.max(0, Math.min(1, attackSoft))));

  // 人声空间（route_a --vox-space 0..1）：B站成品分离人声 相关0.86/宽度0.27，
  // 我们干声贴脸 0.91/0.22 —— 短反射 + 轻微立体声展开是"字不一个个跳"的另一半。
  // 实测把字头硬度 8.1→7.6、质心翻面 6.6→5.7 次/秒（B站 4.9/4.0）。
  const voxSpace = Number.isFinite(Number(svc?.voxSpace)) ? Number(svc.voxSpace) : 0;
  if (voxSpace > 0) out.push('--vox-space', String(Math.max(0, Math.min(1, voxSpace))));

  // 人声/伴奏配平（route_a --vocal-lead）：人声被伴奏埋掉 9dB 是「不清亮+沙哑」的直接来源，
  // 现在默认把混音里人声放到「伴奏 +1dB」，数值由 mix_master 用实测电平算。
  const vocalLead = Number.isFinite(Number(svc?.vocalLead)) ? Number(svc.vocalLead) : 1;
  out.push('--vocal-lead', String(Math.max(-6, Math.min(9, vocalLead))));

  // 母带中频前倾（route_a --tilt-db）：学 B站两首成品的谱型，补 300–800 / 1–4k 的薄。
  const tiltDb = Number.isFinite(Number(svc?.tiltDb)) ? Number(svc.tiltDb) : 2.5;
  // 5.5k 窄带清亮度（route_a --clarity）：presence(4.2k) 与 de_scoop(1.5k/2.5k) 是一根跷跷板，
// 抬 presence 会被 autotune 用 de_scoop 抵回来（实测 3→6 只换 0.6dB），5.5k 不在 band_1_4k 里，
// 能绕过这个天花板；代价是 sib 跟着上去，配 --deess 一起用。
  const clarity = Number.isFinite(Number(svc?.clarity)) ? Number(svc.clarity) : 0;
  if (clarity > 0) out.push('--clarity', String(Math.max(0, Math.min(6, clarity))));

  if (tiltDb > 0) out.push('--tilt-db', String(Math.max(0, Math.min(6, tiltDb))));

  // 谐波谷降噪（route_a --valley-denoise）：只在 RVC 档有意义 —— 32k 声码器把
  // 谐波之间的缝填了宽带噪声（源干声平坦度 0.041 → RVC 0.084），那是「沙哑/电音」。
  const valleyDenoise = Number.isFinite(Number(svc?.valleyDenoise)) ? Number(svc.valleyDenoise) : 1;
  if (valleyDenoise > 0) {
    out.push('--valley-denoise', String(Math.max(0, Math.min(1.5, valleyDenoise))));
    // 噪声底倍数（route_a --valley-floor，默认 0.35）：调小 = 允许多降，降太狠会把气声
    // 一起当成噪声抹掉（听感发干）。48k 模型自身的底噪比 32k 干净，实测 0.3 够用。
    const vf = Number.isFinite(Number(svc?.valleyFloor)) ? Number(svc.valleyFloor) : 0.35;
    out.push('--valley-floor', String(Math.max(0.1, Math.min(1, vf))));
  }

  // 逐谐波幅度时间低通：换 f0 对「帧间音色翻面」无效（实测 pyin 8.54 / rmvpe 8.81），
  // 真正的旋钮是这个 —— 干声 6.30→5.14（40ms）/4.94（60ms），字头 8.9→6.5。
  const harmSmooth = Number.isFinite(Number(svc?.harmSmooth)) ? Number(svc.harmSmooth) : 60;
  if (harmSmooth > 0) {
    out.push('--harm-smooth', String(Math.max(0, Math.min(120, harmSmooth))));
    const hsDb = Number.isFinite(Number(svc?.harmSmoothDb)) ? Number(svc.harmSmoothDb) : 9;
    out.push('--harm-smooth-db', String(Math.max(0, Math.min(12, hsDb))));
  }

  return out;
}

/**
 * 翻唱一首原曲（路线 A 一键流程）。
 * @param {object} opts
 * @param {string} opts.src   原曲音频路径（wav/flac/mp3/m4a）
 * @param {string} opts.name  歌名（输出命名）
 * @param {number} opts.dur   时长秒（默认 60）
 * @param {number} opts.start 起始秒（默认 0，主歌常不在开头）
 * @param {string} opts.model 唱歌音色（RVC 模型名）。留空 = 读配置 audio.svc.voiceModel，
 *                 再没有就 hutao。显式传 'hutao' 就是胡桃，不会被配置覆盖。
 * @param {number} opts.indexRate / protect / enhance / f0up   RVC 参数
 * @param {string} opts.demucsDevice 分离设备：auto（默认，显存够就 GPU）/ cuda / cpu
 * @param {string} opts.separator 人声分离后端：htdemucs（默认）/ htdemucs_ft / mdx_kim / mdx_vocft。
 *                 留空 = 读配置 audio.svc.separator（控制台 设置→语音→唱歌转换 里的下拉）。
 * @param {boolean} opts.dry    true=只出干声（清唱人声），不混原曲伴奏、不做母带
 * @param {function} opts.log  日志回调
 * @param {object} opts.signal 取消信号（AbortController.signal）
 * @returns {Promise<{buffer, ext, seconds, report, out, costMs, dry}>} 或抛错
 */
export async function coverSong({
  src, name, dur = SHORT_SEC, start = 0,
  // ★ model 的默认值必须是空串，不能是 'hutao'：
  //   'hutao' 是个合法音色名，和「调用方没点名」撞在一起，就成了「选胡桃被无视」。
  model = '', indexRate = undefined, protect = undefined, enhance = undefined, f0up = 0,
  method = 'rmvpe', demucsDevice = 'auto', separator = '', noCache = false, dry = false,
  log = null, signal = null,
} = {}) {
  if (!coverReady()) {
    throw new Error('原曲翻唱引擎未就绪（缺 python 或 route_a.py）');
  }
  // 分离后端：显式传参优先，否则读配置（热生效，改完下拉不用重启）。
  // 走 normalizeSeparator 而不是直接透传：route_a 的 argparse 只认四个值，
  // 传错就是退出码 2，而报错只有 python 的 usage 提示，群里看起来像「引擎挂了」。
  const sepModel = normalizeSeparator(separator || svcConfig().separator);
  // ★ 必须先转绝对路径：route_a.py 以 diffsinger-hutao 为 cwd 启动，
  //   相对路径（如 songs/raw/xxx.wav）会被解析到 diffsinger-hutao/songs/raw/…
  //   结果是 Node 侧 existsSync 通过、Python 侧 FileNotFoundError。
  //
  // 另外 src 允许直接是链接（B站视频 / 网易云歌曲页 / 音频直链）——
  // 群友甩一条链接过来就想听翻唱，不该逼他先下成文件。下载失败时把真实原因带出去。
  let srcAbs = String(src || '').trim()
    ? path.resolve(ROOT, String(src).replace(/^file:\/\//, ''))
    : '';
  if (/^https?:\/\//i.test(String(src || '').trim())) {
    if (log) log('[翻唱] 原曲是链接，先取音频…');
    const got = await resolveLinkAudio(String(src).trim(), {
      dir: path.join(ROOT, 'cache', 'incoming'),
      stem: `cover-${Date.now()}`,
      log,
      // QQ 小程序卡片的中转链里只有封面图，得靠标题（歌名/视频标题）去 B站还原原曲
      title: String(name || '').trim(),
    });
    srcAbs = got.file;
    if (!name && got.title) name = got.title;
  }
  if (!srcAbs || !fs.existsSync(srcAbs)) {
    throw new Error('找不到原曲：' + (src || '(未指定)'));
  }
  // 曲库里可能躺着酷狗加密文件（群友发过 .kgm.flac，扩展名是 flac、内容是密文）——
  // 不解密的话 route_a.py 会在解码那一步抛「Output file #0 does not contain any stream」。
  // 这里就地解一次，后面全用解密后的 wav。
  const useSrc = isKgmFile(srcAbs)
    ? (await decryptKgmToAudio(fs.readFileSync(srcAbs), {
      stem: path.basename(srcAbs, path.extname(srcAbs)),
      dir: path.join(ROOT, 'cache', 'incoming'),
      log,
    })).file
    : srcAbs;

  const safeName = String(name || 'cover').replace(/[\\/:*?"<>|]/g, '_');
  // 干声和混音是两种成品：文件名必须分开，否则后跑的会把先跑的覆盖掉
  // （缓存键虽然区分了，但 out/ 是给用户直接听的，同名会让人拿到错的那个）。
  const out = path.join(ROOT, 'out', `${safeName}_路线A_${Math.round(dur)}s${dry ? '_干声' : ''}.wav`);
  const report = path.join(ROOT, 'out', `${safeName}_路线A${dry ? '_干声' : ''}_report.json`);
  fs.mkdirSync(path.dirname(out), { recursive: true });

  // 显存协调：RTX 3050 4GB 显存严禁多 CUDA 进程并发（同卡抢卡会触发 c10.dll 0xc0000005）。
  // 翻唱前暂停常驻 RVC 服务，并在 CLI CUDA 模式下暂停 GPT-SoVITS（9880），结束后恢复。
  let stoppedRvc = false;
  let stoppedGsv = false;
  let preRvcDevice = '';
  const pre = await rvcStatus().catch(() => null);
  if (pre && pre.health?.loaded) {
    preRvcDevice = String(pre.health?.device || '');
    if (log) log('[翻唱] 暂停常驻 RVC 服务，释放显存给翻唱子进程…');
    await stopRvcService({ force: true });
    stoppedRvc = true;
    await new Promise((r) => setTimeout(r, 1500)); // 等显存释放
  }

  let rvcMode = 'cli';
  try {

  // 换音色引擎：ddsp=知更鸟 DDSP-SVC（歌声更贴原唱）；起不来就退回 RVC CLI。
  // 引擎选择现在读 audio.svc.coverEngine（rvc/ddsp），不再被 ddsp.enabled 隐式绑死：
  // 以前改设置里的 coverEngine 完全没效果，这里才是唯一决策点。
  const svc = svcConfig();
  // RVC 检索强度 / 保护度：调用方没点名就读配置（coverIndexRate / coverProtect）。
  // 为什么不再写死 0.65/0.33：那是 p2（32k）时代的默认值，48k 模型实测 index-rate 0.70
  // 更好（音高跳 1.93→1.80 次/s、段中位 168→186ms），而这两个值以前只能从代码改。
  if (indexRate === undefined || indexRate === null) {
    indexRate = Number.isFinite(Number(svc.coverIndexRate)) ? Number(svc.coverIndexRate) : 0.65;
  }
  if (protect === undefined || protect === null) {
    protect = Number.isFinite(Number(svc.coverProtect)) ? Number(svc.coverProtect) : 0.33;
  }
  if (enhance === undefined || enhance === null) {
    enhance = Number.isFinite(Number(svc.coverRmsMix)) ? Number(svc.coverRmsMix) : 0.45;
  }
  // ★ 2026-11-15：这里以前把 'seedvc' 也压成 'rvc'，于是 useSeedvc 只剩
  //   「rvc 模型文件不存在」这一条路能命中 —— 用户在设置里选 Seed-VC 等于没选，
  //   等哪天 rvc/models 里又放回一个 .pth，翻唱会静默跑回 RVC。
  const engineRaw = String(svc.coverEngine || '').toLowerCase();
  const coverEngine = engineRaw === 'ddsp' ? 'ddsp' : (engineRaw === 'seedvc' ? 'seedvc' : 'rvc');
  const ddspCfg = ddspConfig();
  // ── 到底让谁唱（2026-11-14 修）──────────────────────────────────────────
  // ★ 老逻辑的坑：model 的默认值是 'hutao'，而解析时把 'hutao' 当成「调用方没点名」，
  //   于是显式传 hutao 的请求会被 audio.svc.voiceModel 覆盖 —— 界面/参数里选了胡桃，
  //   出来还是配置里的 robin（群里现象：「选的是胡桃，结果唱歌的是知更鸟」）。
  //   现在：传了就是传了，只有 undefined/null/空串才算没传。
  // ★ voiceModel 只对 RVC 有效：ddsp 模式下换声模型由 audio.ddsp.model 决定。
  //   把 voiceModel 写成 'robin' 并不等于「会走知更鸟」，它只是 RVC 的 .pth 文件名。
  // ★ 角色 key 要映射成真实文件名：liuying 的权重是 firefly.pth，
  //   直接把 'liuying' 丢给 rvc_inference 会「找不到模型 → 人声直通」，
  //   而群里只看到「翻唱好了」，其实没换声。
  const wantedRaw = String(model ?? '').trim();
  const cfgRaw = String(svc.voiceModel || '').trim();
  const resolvedModel = rvcModelForVoice(wantedRaw || cfgRaw) || (wantedRaw || cfgRaw || 'hutao');
  rvcMode = 'cli';
  let rvcModel = resolvedModel;
  // ── 零样本 Seed-VC（2026-11-15 新增，现在是主力路线）────────────────────
  // rvc/models 与 ddsp-svc/models 在重装里被清空了：没有一个人的训练模型。
  // 但 GPT-SoVITS 语音包自带每个角色的 reference_audios —— Seed-VC 拿它当音色提示
  // 就能换声，不需要训练（这正是"语音转换只用于唱歌"的落地方式）。
  // 判定：配置显式选 seedvc，或 RVC 模型文件根本不存在（现状）且有参考音频。
  const voiceKey = String(wantedRaw || cfgRaw || 'hutao').trim().toLowerCase();
  const seedRef = gsvVoiceRef(voiceKey);
  const rvcModelFile = path.join(ENGINE_ROOT, 'rvc', 'models', `${resolvedModel}.pth`);
  const rvcMissing = !fs.existsSync(rvcModelFile);
  const useSeedvc = !!seedRef && (coverEngine === 'seedvc' || rvcMissing);
  if (useSeedvc) {
    rvcMode = 'seedvc';
    rvcModel = voiceKey;              // 只用于回执/报告里显示"谁唱的"，不是文件名
    if (log) log(`[翻唱] 零样本 Seed-VC 换音色：${voiceKey}（参考 ${path.basename(seedRef)}）`);
    // ★ 必须先把 3213 那个服务叫起来再交给 route_a。
    //   以前这里只写 rvcMode='seedvc' 就开跑，而 route_a 的 _convert_seedvc 只是 POST
    //   到 3213 —— 服务没起就返回 None，然后**继续往下走 RVC**，最后报告里是
    //   `engine=skipped, reason="rvc_inference 失败", err="[rvc] 模型不存在 robin.pth"`，
    //   真实原因（Seed-VC 根本没在跑）被这行错误的 RVC 报错盖掉了。2026-11-16 实测踩到。
    const seedSvc = await ensureSeedVcService({ log });
    if (!seedSvc.ok) {
      throw new Error(
        '翻唱要用 Seed-VC 换音色，但 3213 的服务起不来：' + (seedSvc.reason || '未知原因')
        + '。装一份 seed-vc-app 的权重，或先手动跑 node -e "import(\'./src/seed-vc.js\').then(m=>m.ensureSeedVcService({log:console.log}))" 看看缺什么。'
      );
    }
    if (seedSvc.already !== true && log) log('[翻唱] Seed-VC 服务已拉起（3213）');
  }
  // 配置写 ddsp、实际退回 RVC 时要单独记：否则回执会拿 ddsp 的模型名去解释 RVC 的结果。
  let engineFallback = '';
  if (!useSeedvc && coverEngine === 'ddsp') {
    const ready = await ensureDdspService({ log });
    if (ready.ok) {
      rvcMode = 'ddsp';
      rvcModel = ddspCfg.model;
    } else {
      engineFallback = ready.reason || 'DDSP 不可用';
      if (log) log('[翻唱] DDSP 不可用，改用 RVC：' + engineFallback);
    }
  }

  // ── 换声引擎终检（2026-11-15 用户口令轮补）─────────────────────────────
  // 以前这里不检查：rvc 模型缺失 + 角色没有参考音频时，route_a 会"人声直通"，
  // 群里只看到「翻唱好了」，其实一个音色都没换 —— 最难查的那种"成功"。
  // 现在两个引擎都不可用就直接失败，并写清两条路各自缺什么。
  if (rvcMode === 'cli' && !fs.existsSync(rvcModelFile)) {
    throw new Error(
      '翻唱没有可用的换声引擎：RVC 模型缺失（' + rvcModelFile + '），' +
      '角色 ' + voiceKey + ' 也没有可用的参考音频（Seed-VC 需要 ' +
      'gpt-sovits-models/<角色>/<版本>/<包名>/reference_audios/中文/emotions/*.wav）。' +
      '装一个语音包、或跑 node tools/gen-voice-registry.mjs 之后再试。'
    );
  }
  if (rvcMode === 'seedvc' && !seedRef) {
    throw new Error('Seed-VC 换声需要目标音色的参考音频，但没解析到：' + voiceKey + '（先确认 gpt-sovits-models 下有这个角色的包）');
  }

  // CLI RVC 或 RoFormer 均优先走 rvc/py310 CUDA（RTX 3050 4GB）：若 GPT-SoVITS（9880）占着 ~3.3GB 显存，
  // 必须先让位，翻唱完再在后台把 9880 拉回来，避免阻塞成品回传。
  if (rvcMode === 'cli' || isRoformerSeparator(sepModel)) {
    const gsvUp = await gsvHealth(1500).catch(() => null);
    if (gsvUp?.ok) {
      if (log) log('[翻唱] 暂停常驻 GPT-SoVITS（9880），释放 4GB 显存给 CUDA 翻唱子进程…');
      await stopGsvService({ force: true });
      stoppedGsv = true;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  const t0 = Date.now();
  const mdx = isMdxSeparator(sepModel);
  const args = [
    ROUTE_A, '--src', useSrc, '--name', safeName, '--dur', String(dur),
    '--start', String(start), '--rvc-mode', rvcMode, '--rvc-model', rvcModel,
    // Seed-VC 模式要目标音色的参考音频；route_a 会把它发给 3213 的 seedvc_service
    ...(rvcMode === 'seedvc' ? ['--seedvc-ref', seedRef] : []),
    '--index-rate', String(indexRate), '--protect', String(protect),
    '--enhance', String(enhance), '--f0up', String(f0up), '--method', method,
    // 分离后端必须显式传：route_a 的默认是 htdemucs，不写就永远吃不到配置里的选择
    '--auto-key', svc.autoKey ? '1' : '0',
    '--auto-transpose', svc.autoTranspose !== false ? '1' : '0',
    '--top-hz', String(svc.topHz || 0),
    '--max-down', String(svc.maxDown ?? 4),
    '--median-filter', String(svc.medianFilter || 5),
    '--deess', String(svc.deess ?? 0.35),
    '--separator', sepModel,
    '--out', out, '--report', report,
  ];
  // MDX 走 audio-separator（ONNX，不认 --demucs-device），传了反而误导排查日志
  if (!mdx) args.push('--demucs-device', demucsDevice);
  if (!mdx) {
    const sh = Math.max(1, Math.min(4, Number(svcConfig().sepShifts) || 1));
    if (sh > 1) args.push('--sep-shifts', String(sh));
  }
  // 清亮度三旋钮：配置里可调（设置 → 语音 → 唱歌转换），夹取在 svc-voice.js 的 svcConfig 里做。
  // 不显式传的话 route_a 会用自己那份默认值，两边默认值一旦漂移，用户改配置就"没反应"。
  {
    const tri = [
      // 2026-11-19：hutao_p2 的 400–800Hz 比 rvc2 重 1 倍（aug 变调把低中频结构带歪了），
    // 红昭愿段实测 mud -3 时 mud_400_800=1.449 过不了质检，-11 才降到 1.108。
    // clamp 下限从 -6 放宽到 -12，全局默认取 -8（-11 是针对单段调的，全局用会更薄）。
    ['--mud', svc.vocalMud, -12, 0],
      ['--presence', svc.vocalPresence, 0, 6],
      ['--air', svc.vocalAir, -2, 5],
    ];
    for (const [flag, val, lo, hi] of tri) {
      const n = Number(val);
      if (Number.isFinite(n)) args.push(flag, String(Math.max(lo, Math.min(hi, n))));
    }
  }
  // 8–16.5k 空气补充的封顶值必须显式传：route_a 的 argparse 默认 air-max-db=18，
  // 而 air_restore_stage 自己的甜点是 max 4 / scale 0.55。
  // 2026-11-19《青花瓷》P2 实测（`_cmp_qhc/`）：不传 → 8–12k 中位增益 +8.24dB（封顶 18），
  // 成品"假亮、齿音重"，而 B站同类成品在 16k 以上根本没有能量（−67.6dB）；
  // 说明这段高频不是录音带的，是算法造出来的，越补越假。
  {
    const airCaps = [
      ['--air-max-db', svc.airMaxDb ?? 4, 0, 18],
      ['--air-scale', svc.airScale ?? 0.55, 0, 2],
    ];
    for (const [flag, val, lo, hi] of airCaps) {
      const n = Number(val);
      if (Number.isFinite(n)) args.push(flag, String(Math.max(lo, Math.min(hi, n))));
    }
  }
  // 母带响度：留档档（−14 LUFS / −1.5dBTP）和平台档（−10.5 / −0.3）都从配置读。
  // 依据：B站同类成品 30s 实测 RMS −10.5dBFS、crest 2.7、peak −0.11；我们是 −15.3 / 5.2 / −2.2。
  // 响度差 5dB 不是音质，是母带目标；QC 的 loudness 门限 −24~−8 两档都过。
  {
    const lc = [
      ['--loudness-i', svc.loudnessI ?? -14, -24, -8],
      ['--loudness-tp', svc.loudnessTp ?? -1.5, -6, -0.1],
      // 伴奏 65Hz 补量：平台档母带把低频占比顶到 1.8× 门限时才需要往下压。
      ['--inst-low', svc.instLow ?? 8, 0, 12],
    ];
    for (const [flag, val, lo, hi] of lc) {
      const n = Number(val);
      if (Number.isFinite(n)) args.push(flag, String(Math.max(lo, Math.min(hi, n))));
    }
  }
  // ── 后处理四件套：按引擎分档（2026-11-16「胡桃唱得难听」）────────────────
  // route_a 的默认 0.68 / 3.0 / 8.0 是给 **RVC vocoder** 调的（`de_electro_stage`
  // 的 docstring 写着：RVC 输出 250Hz 少 7.2dB、2.5k 多 5.6dB 的谐波鼓包）。
  // 但配置里 coverEngine 是 seedvc 之后，零样本换声的产物也照旧吃这副药，
  // 实测（cache/route_a/稻香 - 周杰伦-1794764669/，同一份 seedvc.wav）：
  //   · de_electro 0.68 → rms 0.1703 掉到 0.0698（**-7.7dB，人声没劲的直接原因**）
  //   · hf_splice +3.0 → 8–16k 能量从 13.99% 拉到 33.72%（**刺、齿音重**）
  //   · 换成「8kHz 以上 -16dB + 只做 tone_correct」→ 质心 6963→2750、
  //     8k+ 33.72%→8.67%、LTAS 相对原唱偏差 5.79→3.52dB，rms 只掉到 0.1332
  //     （原唱干声是 0.1341，基本持平）。
  // 所以：seedvc 关掉 de-electro 与高频嫁接、改用 de-bright；RVC 路线一切照旧。
  // 配置里写了 audio.svc.deElectro / hfAir / toneMaxDb / deBright / deScoop 就以配置为准。
  const isSeed = rvcMode === 'seedvc';
  for (const a of postProcessArgs(svc, isSeed)) args.push(a);
  if (log && isSeed) {
    log('[翻唱] Seed-VC 后处理：去亮薄 + 中频回调 + 音色校正，跳过 RVC 专用的去电音/高频嫁接');
  }
  if (log) {
    const sepDesc = mdx
      ? '（UVR MDX-Net，CPU 跑）'
      : isRoformerSeparator(sepModel)
        ? `（Kim Mel-Band RoFormer${sepModel === 'roformer_deverb' ? ' + BS-RoFormer 去混响' : ''}，设备 ${demucsDevice}）`
        : `（Demucs，设备 ${demucsDevice}）`;
    log(`[翻唱] 分离后端：${sepModel}${sepDesc}`);
  }
  if (rvcMode === 'ddsp') args.push('--ddsp-url', ddspCfg.url);
  if (dry) args.push('--dry');
  // 自动配平（2026-11-19「所有歌尽量好」）：质检不过门限时，route_a 自己按实测值改旋钮、
  // 只重跑后处理（分离/RVC 走缓存，一轮约 20~25s），最多 --autotune 轮。
  // 为什么不能靠一套手调常量：给《青花瓷》调的 deScoop 6 拿到《红昭愿》就是 10/12；
  // 母带响度一改，1–4k/40–80 这些「相对原唱的能量比」全都跟着漂。
  // 日志里能直接看到 `[autotune] mud -8→-6` 这样的迭代记录。
  {
    const n = Number(svc.autotune ?? 2);
    if (Number.isFinite(n) && n > 0) args.push('--autotune', String(Math.max(1, Math.min(5, Math.round(n)))));
  }
  // 默认开阶段缓存（stems / f0 / rvc / final 四级），命中即跳过对应耗时；
  // noCache 只在怀疑缓存脏了、排查音质时用。
  if (noCache) args.push('--no-cache');

  {
    // tail 提到外层：失败时要把最后的真实报错带出去。
    // 以前只抛「退出码 1」，群里只能看到一句无信息量的失败提示，排查全靠猜。
    let tail = '';
    const code = await new Promise((resolve, reject) => {
      if (log) log(dry
        ? `[翻唱] 启动路线 A（分离→F0→RVC，只出干声），${dur <= 60 ? '约 2~4 分钟' : `约 ${Math.round((110 + dur * 2.2) / 60)} 分钟`}…`
        : `[翻唱] 启动路线 A（分离→F0→RVC→母带→质检），${dur <= 60 ? '约 4~5 分钟' : `约 ${Math.round((110 + dur * 2.2) / 60)} 分钟（整首会比短版久很多）`}…`);
      const child = spawn(DS_PY, args, {
        cwd: DS_DIR,
        env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }
      });
      const onData = (chunk) => {
        const s = String(chunk);
        tail = (tail + s).slice(-4000);
        // 把关键进度透传出去
        const m = s.match(/\[\d+\/\d+\].*|\[rvc\].*|\[母带\].*|\[门禁\].*|\[cache\].*|=== 完成 ===/g);
        if (m && log) for (const line of m) log('[翻唱] ' + line.trim());
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      // 监听先注册：signal 在 spawn 瞬间就 aborted 时，abort() 之后仍要靠 close 收敛
      // Promise，否则这个 Promise 会永远 pending（原实现把 close 监听放在 return 之后）。
      child.on('error', (e) => reject(e));
      child.on('close', (c) => resolve(c));
      // Windows 上 child.kill() 只收 python.exe；RVC 的 rvc_inference.py 是孙进程，
      // 会成孤儿继续烧 GPU（2026-11-14 实测：21:45 队列判死、孤儿 RVC 21:54 才落盘 rvc.wav）。
      // 取消/判死时用 taskkill /T 连整棵进程树一起收干净。
      const abort = () => {
        if (child.pid && process.platform === 'win32') {
          try {
            const tk = path.join(process.env.SystemRoot || 'C:\\Windows',
              'System32', 'taskkill.exe');
            const killer = spawn(tk, ['/PID', String(child.pid), '/T', '/F'],
              { windowsHide: true, stdio: 'ignore' });
            killer.on('error', () => { try { child.kill(); } catch {} });
            return;
          } catch { /* 落到下面的兜底 */ }
        }
        try { child.kill(); } catch { /* ignore */ }
      };
      if (signal) {
        if (signal.aborted) { abort(); return; }
        signal.addEventListener('abort', abort, { once: true });
      }
    });

    if (code !== 0) {
      // 退出码非 0 基本是输入/引擎问题（缺模型、音频坏了），重试只会再浪费一遍 GPU。
      // code === null = 被 signal 杀掉（队列判死/用户取消），不是 Python 自己报错：
      // 2026-11-14 整首翻车时群里看到的就是「退出码 null」+ 一串进度行，毫无信息量。
      const killed = code === null || code === undefined;
      const why = killed
        ? (signal?.aborted ? '任务被取消或心跳超时，子进程已终止' : '子进程被外部终止')
        : `退出码 ${code}`;
      const lines = tail.split('\n')
        .filter((l) => l.trim() && !/\[rvc\] 运行中/.test(l)); // 心跳行不带诊断信息
      const brief = lines.filter((l) => /Error|error|Traceback|失败|错误|No such|not found/i.test(l)).slice(-3).join(' / ')
        || lines.slice(-3).join(' / ')
        || tail.slice(-300);
      const e = new Error('路线 A 失败（' + why + '）：' + brief.replace(/\s+/g, ' ').trim().slice(0, 400));
      e.code = killed && signal?.aborted ? 'CANCELED' : 'ROUTE_A_FAILED';
      e.retryable = false;
      throw e;
    }
    if (!fs.existsSync(out)) {
      throw new Error('翻唱完成但没产出文件：' + out);
    }

    const buffer = fs.readFileSync(out);
    let rep = null;
    try { rep = JSON.parse(fs.readFileSync(report, 'utf8')); } catch { /* 忽略 */ }

    // 换音色被跳过的兜底显式化：以前 route_a 找不到/跑不动 RVC 时会「人声直通」，
    // 群里收到的其实还是原唱，听感就是「翻唱没换音色/高音还是原来那样」。
    // 这种事不能只留在日志里 —— 让上层能看到 voiceSwapped=false 再决定怎么措辞。
    const voiceEngine = String(rep?.rvc?.engine || '');
    const voiceSwapped = voiceEngine && voiceEngine !== 'skipped';

    if (log) {
      // 把「分离耗时 + 后端」写进完成日志：换成 htdemucs_ft / MDX 之后觉得变慢时，
      // 这一行就是唯一能直接对比的证据（总耗时还掺了 RVC 和母带，看不出来）。
      const sepSec = Number(rep?.separate_sec);
      const sepText = rep?.cache === 'stems-hit' ? '复用缓存'
        : (Number.isFinite(sepSec) ? `${sepSec}s` : '?');
      log('[翻唱] 完成 ' + ((Date.now() - t0) / 1000).toFixed(1) + 's → ' + out
        + `（分离 ${sepText} / ${sepModel}）`);
    }
    return {
      buffer, ext: 'wav',
      seconds: Math.round(wavDurationSec(buffer) * 10) / 10, // 按 RIFF 头算（mix_master 输出 24bit）
      report: rep, out, costMs: Date.now() - t0,
      dry: !!dry,
      cacheHit: rep?.cache && String(rep.cache).includes('hit') ? rep.cache : null,
      resampleCount: rep?.resample?.count ?? null,
      voiceSwapped,
      voiceEngine: voiceEngine || null,
      // 这次到底是谁在唱：上层要按它写回执，不能拿配置里的音色名硬套
      // （配置写 robin、实际退回 RVC 用 hutao 时，回执不能还说知更鸟）。
      // ddsp 模式下 rvcModel 已经是 audio.ddsp.model，两种模式语义一致。
      voiceModel: rvcModel,
      voiceMode: rvcMode,
      voiceFallback: engineFallback || null,
      // 音域适配的结果（降了几个半音、折了几段八度）：排查「怎么听着降调了」时一眼能看到
      pitchFit: rep?.f0?.pitch_fit || null,
    };
  }
  } finally {
    // 翻唱后恢复常驻服务：4GB 卡严禁同时拉起两个 CUDA 服务（GSV 9880 优先，后台异步恢复不阻塞回传）
    if (stoppedGsv) {
      ensureGsvService({ log: null }).catch((e) => {
        if (log) log('[翻唱] GPT-SoVITS 后台恢复失败：' + (e?.message || e));
      });
    }
    if (stoppedRvc && (!stoppedGsv || preRvcDevice === 'cpu')) {
      try { await ensureRvcService({ log: null, force: true }); }
      catch (e) { if (log) log('[翻唱] 常驻 RVC 服务重启失败：' + (e?.message || e)); }
    }
    if (rvcMode === 'ddsp') { try { await stopDdspService(); } catch { /* 退出时不必纠结 */ } }
  }
}
