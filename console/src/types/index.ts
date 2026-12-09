export type SessionStatus = 'running' | 'done' | 'noreply' | 'error' | 'aborted';

export type SessionFilter = 'all' | SessionStatus;

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  calls: number;
  cachedTokens?: number;
}

/** 缓存命中率（P1-2）：/api/usage/cache-stats 的一行 */
export interface CacheStatDay {
  dayKey: string;
  promptTokens: number;
  cachedTokens: number;
  hitRate: number;
}

export interface CacheStats {
  rows: CacheStatDay[];
  overall: CacheStatDay;
}

export interface Mood {
  score: number;
  label: string;
  lastInteractionAt: number;
  lastUpdatedAt: number;
  decayStage: number;
}

export interface SessionSummary {
  id: string;
  chatKey: string;
  chatName: string;
  startedAt: number;
  endedAt?: number | null;
  status: SessionStatus;
  trigger: string;
  triggerSummary: string;
  model: string;
  rounds: number;
  usage: TokenUsage;
  mood?: Mood | null;
}

export interface ToolCallRecord {
  name: string;
  args: Record<string, unknown> | string;
  result: string;
  isError?: boolean;
}

export type SessionMessage =
  | {
      kind: 'assistant';
      role: 'assistant';
      content: string;
      toolCalls?: unknown[];
    }
  | {
      kind: 'tool';
      toolCall: ToolCallRecord;
    }
  | {
      kind: 'tool-images';
      tool: string;
      count: number;
    };

export interface SentMessage {
  type?: string;
  text: string;
  at?: string;
}

export interface SessionDetail extends SessionSummary {
  triggerText?: string;
  systemPrompt?: string;
  userPrompt?: string;
  promptChars?: number;

  // P2-2（2026-10-31）：预算结算快照（orchestrator #runAgent 组装提示词时写入、
  // sessions #persist 整对象落盘）。渲染在会话详情"查看完整输入"旁 —— 
  // 丢段/截断从此看得见，不再只活在服务端日志里。
  promptBudget?: {
    system?: { chars?: number; dropped?: { name: string; chars: number; reason: string }[]; clipped?: { name: string; clipped: number; kept: number }[]; over?: boolean };
    user?: { chars?: number; dropped?: { name: string; chars: number; reason: string }[]; clipped?: { name: string; clipped: number; kept: number }[]; over?: boolean };
    past?: { count?: number; protectKept?: number; folded?: number; dropped?: number };
  };
  messages: SessionMessage[];
  sent: SentMessage[];
  error?: string | null;
  finishReason?: string | null;
  feedbacks?: unknown[];
  modelChain?: string[];
}

export interface ChatSummary {
  key: string;
  chatKey: string;
  total: number;
  unread: number;
  lastTs: number;
  lastText: string;
  mood?: Mood | null;
}

export interface ChatMessage {
  id: number | string;
  mid: number | string;
  ts: number;
  senderId: string;
  senderName: string;
  text: string;
  self: boolean;
  read: boolean;
  reply: string | null;
}

export interface Account {
  nickname: string;
  userId: string;
}

export interface AppStatus {
  onebot: {
    connected: boolean;
    healthy: boolean;
    self: Account | null;
    account: { online: boolean | null };
  };
  snowluma: {
    running: boolean;
    dir: string;
    webuiUrl?: string;
    /** 协议端在另一台机器上：本机不注入 QQ、不启动 NapCat */
    remote?: boolean;
    /** 实际探测的 WebSocket 地址（远程时是那台机器的地址） */
    endpoint?: string;
  };
  orchestrator: {
    model: string;
    complexModel?: string;
    paused: boolean;
    running?: string[];
  };
  usage: {
    runs: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    cachedTokens?: number;
    dayKey?: string;
    cost?: number;
  };
  paused: boolean;
  pauseReason?: string | null;
}

export interface Provider {
  id: string;
  displayName: string;
  baseURL: string;
  models: string[];
  modelNames?: Record<string, string>;
  apiKey?: string;
  apiKeyFrom?: string;
  hasKey?: boolean;
  needsBaseUrl?: boolean;
}

/**
 * 控制台只保留「是否已配置」和掩码提示，绝不把后端明文密钥放进组件树。
 * 后端 /api/config 目前会回传明文，适配层会立即丢弃，仅生成 maskedHint。
 */
export interface ApiConfig {
  provider: string;
  baseUrl: string;
  model: string;
  apiKeyConfigured: boolean;
  apiKeyHint: string;
  temperature: number;
  maxRounds: number;
  maxOutputTokens: number;
  complexMaxOutputTokens: number;
  complexModel: string;
  thinkingMode: 'off' | 'auto';
  vision: boolean;
  routing: {
    enabled: boolean;
    auto: boolean;
    allowModelEscalation: boolean;
  };
  preset: string | null;
}

export interface VisionConfig {
  mode: 'native' | 'qwen';
  qwen: {
    baseUrl: string;
    model: string;
    apiKeyConfigured: boolean;
    apiKeyHint: string;
  };
}

export interface WebSearchConfig {
  enabled: boolean;
  provider: 'auto' | 'bing' | 'anysearch';
  searchUrl: string;
  anysearchKeyConfigured: boolean;
  anysearchKeyCount: number;
}

export interface ModelConfigBundle {
  api: ApiConfig;
  providers: Provider[];
  vision: VisionConfig;
  webSearch: WebSearchConfig;
}

export type PresetId = 'fast' | 'balanced' | 'complex' | 'tutor';

export interface BrainPreset {
  id: PresetId;
  name: string;
  description: string;
  temperature: number;
  maxOutputTokens: number;
  complexMaxOutputTokens: number;
  thinkingMode: 'off' | 'auto';
  maxRounds: number;
}

export interface ToolParam {
  name: string;
  type?: string;
  required?: boolean;
  description?: string;
  options?: (string | number | boolean)[];
}

/**
 * 动作策略（后端 src/tool-policy.js）。
 * 取不到策略时后端给 null —— 插件工具就是这一类，别假装它是 read。
 */
export interface ToolPolicy {
  scope: 'read' | 'write' | 'control' | 'master';
  risk: 'low' | 'medium' | 'high';
  where: 'any' | 'group' | 'private';
  why: string;
}

export interface ToolCapability {
  name: string;
  group: string;
  description: string;
  masterOnly: boolean;
  params: ToolParam[];
  policy?: ToolPolicy | null;
}

export interface Capabilities {
  total: number;
  tools: ToolCapability[];
  features: {
    identityModes: string[];
    kb: 'ready' | 'missing' | string;
    search: {
      enabled: boolean;
      provider: string;
      anysearchAvailable: boolean;
      effective: string;
    };
    scheduled: {
      count: number;
      items: unknown[];
    };
  };
}

export interface SnowLumaLogLine {
  id: string;
  at: number;
  level: 'info' | 'warn' | 'error' | 'debug';
  text: string;
}

export type DataMode = 'demo' | 'live';

export interface PersonaConfig {
  botName: string;
  selfNickname: string;
  participation: 'low' | 'medium' | 'high';
  roleText: string;
  customRules: string;
  /**
   * 主人的 QQ 号。
   * 以前只在 config.json 里手改，控制台没有入口——装好之后"谁是主人"这件事
   * 在界面上根本没法回答，只能去翻文档改 JSON。空串 = 主人识别失效，
   * 后端 /api/status 的 identityProblems 会当场报出来。
   */
  masterQQ: string;
}

export interface PersonaTemplate {
  id: string;
  name: string;
  text: string;
  customRules?: string;
  builtin: boolean;
}

export interface AllowConfig {
  groups: string[];
  private: string[];
}

export interface SendConfig {
  minGapMs: number;
  maxGapMs: number;
  maxPerMinute: number;
}

export interface ProactiveConfig {
  enabled: boolean;
  checkIntervalMinMs: number;
  checkIntervalMaxMs: number;
  probability: number;
}

/** QQ 通话（真 QQ 客户端里的通话，不是控制台内的语音通话）。见 src/config.js call 段。 */
export interface CallConfig {
  enabled: boolean;
  autoAnswer: boolean;
  scanIntervalMs: number;
  answerCooldownMs: number;
  windowPattern: string;
  answerPattern: string;
  rejectPattern: string;
  preferVideo: boolean;
  loopbackEnabled: boolean;
  vadSilenceMs: number;
  vadPreRollMs: number;
  vadKeepTailMs: number;
  bargeInRatio: number;
  outputDeviceId: string;
  outputHint: string;
  outputLabel: string;
}

export interface AudioConfig {
  enabled: boolean;
  model: string;
  voice: string;
  instruction: string;
  maxChars: number;
  /** 角色本音：实际发声音色的唯一真相源（hutao/nahida/sparkle/liuying/furina/ayaka/robin） */
  gsvVoice: string;
  /** 是否允许模型在单次回复里用 args.voice 临时换音色（默认 false） */
  gsvAllowModelPick: boolean;
  /** 角色本音服务没在跑时，发语音前自动拉起 */
  gsvAutoStart: boolean;
  /** 随语气自动调速（按标点/语气词给语速乘 0.88~1.26 的倍率） */
  prosodyAuto?: boolean;
  /** 按语境换语气：把此刻情绪翻译成参考音频 + 语速 + 韵律参数（默认 true） */
  toneAuto?: boolean;
  /** 情绪强度 0~1.5；0 = 完全按老样子 */
  toneStrength?: number;
  /** 是否下发 temperature/top_k/top_p/fragment_interval/repetition_penalty */
  toneParams?: boolean;
  /** CFM 扩散步数（默认 32）。只对 v4 音色生效，越低越快、音质越差 */
  gsvSampleSteps?: number;
  /** 随机种子。-1 = 每次随机；固定值 = 同句同结果（A/B 用） */
  gsvSeed?: number;
  rvc: {
    enabled: boolean;
    model: string;
    device: string;
    f0upKey: number;
    method: string;
    protect: number;
    indexRate: number;
    enhance: number;
    fallbackToRaw: boolean;
    /** true = 胡桃也走「TTS→RVC」快路径，不用本音模型 */
    preferOverGsv: boolean;
  };
  svc: {
    enabled: boolean;
    mixInstrumental: boolean;
    singDry: boolean;
    coverDry: boolean;
    /** 原曲翻唱的人声分离后端：htdemucs | htdemucs_ft | mdx_kim | mdx_vocft */
    separator: string;
    allowImprovise: boolean;
    /**
     * 唱歌音色（RVC 模型名，如 hutao / robin）。**翻唱用谁的声音**由它决定，
     * 和 rvc.model（说话音色）是两套配置。留空 = 回落到 hutao。
     */
    voiceModel?: string;
    /**
     * 翻唱换音色引擎：
     * - seedvc = Seed-VC 零样本（本机主力：拿角色语音包里的参考干声当音色，不用训练）
     * - rvc    = RVC CLI（需要 rvc/models/*.pth，本机 2026-11-15 重装后为空）
     * - ddsp   = DDSP-SVC（需要 ddsp-svc/models，本机未装）
     */
    coverEngine?: 'seedvc' | 'rvc' | 'ddsp' | string;
    /** 「唱：歌词」走 DiffSinger 后的换音色引擎，取值同 coverEngine。 */
    vcEngine?: 'seedvc' | 'rvc' | 'ddsp' | string;
  };
}

/**
 * 唱歌三引擎状态（GET /api/sing）。
 * DiffSinger = 按谱现唱；Seed-VC = 零样本换声（只用于唱歌）；RVC/DDSP = 旧引擎。
 */
export interface SongEngineStatus {
  ok: boolean;
  diffSinger: {
    ready: boolean;
    dir: string;
    banks: Array<{
      id: string;
      name: string;
      /** 对应的 TTS 音色 key（hutao/liuying/…），空串表示没有同名音色 */
      voice: string;
      /** onnx = DiffSinger 推理声库；utau = 老 UTAU 风格 */
      kind: string;
      /** 声库带了哪些语种的词典（zh/en/ja/ko） */
      languages: string[];
    }>;
  };
  seedVc: {
    ready: boolean;
    weights: string[];
    dir: string;
    url: string;
    target: string;
    service: {
      ok: boolean;
      reason?: string;
      device?: string;
      busy?: boolean;
      converts?: number;
      ttsUp?: boolean;
      loadMs?: number | null;
    };
  };
  rvc: { ready: boolean; models: string[]; note: string };
  engines: {
    vc: string;
    cover: string;
    /** reason：不可用的具体原因（前端把它写进下拉文案）。 */
    options: Array<{ value: string; label: string; available: boolean; reason?: string }>;
    /** 引擎目录体检：安装包只带代码，引擎靠 tools/ai-engines.mjs 落地。 */
    layout?: {
      root: string;
      present: string[];
      absent: string[];
      seedvcScript: boolean;
    };
    /** 当前实际生效的换声引擎 + 为什么（避免"配置写 rvc、实际跑 seedvc"的困惑）。 */
    effective?: { cover: 'seedvc' | 'rvc' | 'none' | string; note: string };
  };
  svc: { enabled: boolean; model: string; mixInstrumental: boolean };
  /**
   * 训练集（voice-sets）：用户给的 .7z 是「一堆音频 + 同名 .lab 标注」，不是成品权重。
   * RVC / DDSP / GPT-SoVITS 微调这些要自己训的引擎吃它；Seed-VC 不吃。
   */
  datasets?: {
    root: string;
    count: number;
    totalMinutes: number;
    sets: Array<{
      key: string;
      name: string;
      clips: number;
      minutes: number;
      refs: number;
      training: { rvc: { ok: boolean; minMinutes: number }; gptSovits: { ok: boolean } };
    }>;
  };
}

/**
 * GPT-SoVITS 训练入口状态（webui.py :9874）。
 * 和 SongEngineStatus 里的「角色本音」不是一个东西：那个是推理服务(:9880)，
 * 这个是给人手动微调音色的 Gradio 训练面板。两者独立启停。
 */
export interface GsvTrainingStatus {
  ok: boolean;
  appDir: string;
  port: number;
  /** 面板地址，前端「打开训练页」直接 window.open 这个 */
  url: string;
  running: boolean;
  listening: boolean;
  pid: number | null;
  pidAlive: boolean;
  /** 底模体检：v2Pro / v2ProPlus 的 s2G+s2D 四件套 + BERT/HuBERT */
  pretrained: {
    root: string;
    ok: boolean;
    missing: string[];
    items: Array<{ file: string; for: string; exists: boolean; actualSize: number; truncated: boolean; size: number }>;
  };
  /** 训练流水线四阶段脚本是否齐 */
  stages: Array<{ id: string; file: string; name: string; note: string; present: boolean }>;
  notes: string[];
  logs: { out: string; err: string };
}

/**
 * 一条点歌作业（GET /api/jobs）。`status` 是队列真实状态：
 * queued（排队中）/ running（跑着）/ succeeded / failed / canceled。
 *
 * `kind` 由提交方写进 meta：cover = 按原曲翻唱，sing = 按歌词唱。
 * 老作业没有这个字段（服务端给 null），所以判断「是不是翻唱」时只认 === 'cover'。
 */
export interface SongJob {
  id: string;
  group: string;
  kind: 'cover' | 'sing' | null;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled';
  stage: string | null;
  /** 服务端记下的最近一句进度文案（「分离人声与伴奏」「换音色」），没有就是 null */
  msg: string | null;
  progress: number;
  etaMs: number;
  attempts: number;
  position: number;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  /** 人类可读标签（《歌名》/歌词开头），没有就是 null */
  label: string | null;
  error: { code: string; message: string } | null;
}

export interface SnowlumaConfig {
  dir: string;
  /** QQ.exe 路径；留空 = 自动探测。填了就是"另一份 QQ 安装"，用于和电脑版 QQ 共存 */
  qqPath: string;
  autoLaunch: boolean;
  wsUrl: string;
  httpUrl: string;
  accessToken: string;
  httpAccessToken: string;
}

export interface AppConfig {
  api: {
    baseUrl: string;
    apiKey: string;
    model: string;
    provider: string;
    temperature: number;
    maxRounds: number;
    maxOutputTokens: number;
    complexMaxOutputTokens: number;
    complexModel: string;
    thinkingMode: 'off' | 'auto';
    vision: boolean;
    preset: string;
    routing?: {
      enabled: boolean;
      auto: boolean;
      allowModelEscalation: boolean;
    };
  };
  providers: Provider[];
  vision: VisionConfig & {
    qwen: VisionConfig['qwen'] & { apiKey: string };
  };
  webSearch: WebSearchConfig & { anysearchKeys?: string[] };
  persona: PersonaConfig;
  allow: AllowConfig;
  deny?: AllowConfig;
  allowAllWhenEmpty?: boolean;
  wakeDelayMs: number;
  directWakeDelayMs: number;
  drainDelayMs: number;
  maxConcurrentRuns: number;
  send: SendConfig;
  proactive: ProactiveConfig;
  sticker: { enabled: boolean };
  store: {
    pastStateLimit: number;
    pastStateMaxChars: number;
    maxMessagesPerChat?: number;
  };
  server: {
    port: number;
    autoStart: boolean;
    closeToTray: boolean;
  };
  snowluma: SnowlumaConfig;
  audio: AudioConfig;
  call?: CallConfig;
  customPersonas?: Array<{ name: string; text: string; customRules?: string }>;
  [key: string]: unknown;
}

export interface OneBotAccountItem {
  id: string;
  name: string;
}

export interface SnowLumaQrInfo {
  exists: boolean;
  qrAt: string;
  ageMs: number;
  loggedIn: boolean;
  self?: { userId: string; nickname: string } | null;
}

export interface SnowLumaLoginInfo {
  available: boolean;
  running: boolean;
  port?: number;
}

export interface SnowLumaLoginStatus {
  quickList: string[];
  status?: Record<string, unknown>;
}

export interface RvcStatus {
  ok: boolean;
  enabled: boolean;
  running: boolean;
  health?: {
    ok?: boolean;
    loaded?: boolean;
    model?: string;
    device?: string;
    gpu?: string;
    lastError?: string;
    uptimeSec?: number;
  } | null;
  models?: Array<{ name: string; label?: string; file?: string; sizeMB?: number }>;
}

export interface OnboardingChecks {
  qqLoggedIn: boolean;
  modelConfigured: boolean;
  allowlistConfigured: boolean;
  personaConfigured: boolean;
  ready: boolean;
}

export interface HomeMoodItem {
  chatKey: string;
  chatName: string;
  label: string;
  score: number;
  lastInteractionAt: number;
  unread: number;
}

export interface HomeJobItem {
  id: string;
  kind?: string;
  title?: string;
  song?: string;
  status: string;
  stage?: string;
  progress?: number;
  etaMs?: number;
  createdAt?: number;
}

export interface HomeSummary {
  botName: string;
  roleSummary: string;
  qq: {
    connected: boolean;
    online: boolean;
    userId: string;
    nickname: string;
    avatarUrl: string;
    remote?: boolean;
  };
  onboarding: OnboardingChecks;
  moods: HomeMoodItem[];
  activeJobs: HomeJobItem[];
  recentJobs: HomeJobItem[];
  counts: {
    pendingMemes: number;
    pendingSends: number;
    riskHigh: number;
    riskMedium: number;
    allowedGroups: number;
    allowedFriends: number;
    allowAllGroups: boolean;
    allowAllFriends: boolean;
  };
  voice: {
    ttsEnabled: boolean;
    singEnabled: boolean;
    gsvVoice: string;
  };
}

export interface EnsureQrResult {
  ok: boolean;
  started?: boolean;
  alreadyLoggedIn?: boolean;
  self?: { userId: string; nickname: string } | null;
  qr?: { exists: boolean; qrAt: string; ageMs: number };
  error?: string;
}


