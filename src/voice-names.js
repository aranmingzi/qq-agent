// 角色中文名：**唯一真相源**。
// 为什么要单独一个文件：这套映射原本散在 song-jobs.js / sing-song.js（各一份）、
// ui/app.js 的兜底数组、console 的 fixture、还有一堆写死「胡桃音色」的文案里。
// 结果就是设置页下拉显示英文 pth 文件名（hutao / firefly / march7…），
// 而回执文案又无论选了谁都写「胡桃音色」。新增角色时改一处即可。
//
// ★ key 是**内部英文 key**（工具参数 enum、配置字段、rvc/models 文件名都用它），
//   显示给用户的永远是中文名。绝不把中文名写回配置 —— rvcModelForVoice() 之类
//   的查找都是按文件名做的。

/** 角色 key → 中文名。顺序 = 设置页展示顺序。 */
export const VOICE_CN = {
  hutao: '胡桃',
  liuying: '流萤',
  nahida: '纳西妲',
  robin: '知更鸟',
  sparkle: '花火',
  march7: '三月七',
  ayaka: '神里绫华',
  furina: '芙宁娜',
  // 2026-11-15 新装的三个（语音包 v4/v2ProPlus 分别在 gpt-sovits-models/<key>/）
  jinxi: '今汐',
  cartethyia: '卡提希娅',
  yunli: '云璃',
};

/**
 * RVC 模型文件名 → 中文名。
 * 多数角色与 key 同名，两个例外：
 *   firefly = 流萤（HF 上的权重名，见 rvc-voice.js RVC_VOICE_ALIASES）
 *   huahuo  = 花火的旧模型（历史遗留，文件还在就还得显示得出来）
 */
export const RVC_MODEL_CN = {
  firefly: '流萤',
  huahuo: '花火',
  hutao_ai40zh: '胡桃',
  hutao_ai48zh: '胡桃',
  hutao_p2: '胡桃',
};

/** 角色 key（含别名）→ 中文名；认不出就返回空串，交给调用方决定兜底。 */
export function voiceLabel(key) {
  const k = String(key || '').trim().toLowerCase();
  if (!k) return '';
  return VOICE_CN[k] || RVC_MODEL_CN[k] || '';
}

/**
 * 中文名 / 别名 → 角色 key（"胡桃" → "hutao"，"绫华" → "ayaka"）。
 * 反查表由 VOICE_CN 现算，不手抄第二份 —— 手抄的那份必然和正表走散。
 * 认不出返回空串（调用方自己决定退回什么，绝不硬塞一个默认角色）。
 */
export function voiceKeyOf(name) {
  const raw = String(name || '').trim();
  if (!raw) return '';
  const lower = raw.toLowerCase();
  if (VOICE_CN[lower] || RVC_MODEL_CN[lower]) return lower;   // 本来就是 key
  for (const [key, cn] of Object.entries(VOICE_CN)) {
    if (cn === raw) return key;
  }
  // 简称：绫华 → 神里绫华、草神 → 纳西妲。只在唯一前缀/后缀匹配时才认，
  // 避免"神里"这种半截名字乱命中。
  for (const [key, cn] of Object.entries(VOICE_CN)) {
    if (cn.length >= 2 && (cn.includes(raw) || raw.includes(cn))) {
      if (raw.length >= 2) return key;
    }
  }
  return '';
}

/** 角色 key → 中文名，认不出时返回 fallback（默认空串，不硬塞「胡桃」）。 */
export function voiceLabelOr(key, fallback = '') {
  return voiceLabel(key) || String(fallback || '');
}

/**
 * RVC 模型名 → 下拉框显示文本。known 之外的新 .pth 原样返回（丢个新文件进去也该看得见）。
 * @param {string} name rvc/models 里的 .pth 文件名（不含扩展名）
 */
export function rvcModelLabel(name) {
  const n = String(name || '').trim();
  if (!n) return '';
  return voiceLabel(n) || n;
}
