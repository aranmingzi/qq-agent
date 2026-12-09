import { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  AudioLines,
  AudioWaveform,
  ExternalLink,
  Loader2,
  Mic,
  Music2,
  Play,
  RefreshCw,
  RotateCcw,
  Save,
  Sliders,
  Sparkles,
  Square,
  Undo2,
  Users,
  Wand2,
} from 'lucide-react';
import type { AudioConfig, GsvTrainingStatus, RvcStatus, SongEngineStatus, SongJob } from '@/types';
import { api } from '@/lib/api';
import { cn } from '@/lib/utils';

/**
 * 「唱歌音色」没配过时的站位值。
 * 必须和 config.js 的 DEFAULT_CONFIG.audio.svc.voiceModel 一致 ——
 * 不一致的话，下拉显示的是 A、保存下去的是 B，用户会看到"我选的没生效"。
 */
const DEFAULT_SING_VOICE = 'hutao';
import { useSettingsConfig } from '@/hooks/use-settings-config';
import { useRealtimeEvent } from '@/providers/realtime-provider';
import { useToast } from '@/providers/toast-provider';
import { FloatingSaveBar } from '@/components/floating-save-bar';
import { PageHeader } from '@/components/page-header';
import { SectionCard } from '@/components/section-card';
import { EmptyState } from '@/components/empty-state';
import { SaveStatus } from '@/components/save-status';
import { NumberField, SelectField, TextField, ToggleRow } from '@/components/settings-field';
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';

const ttsModels = [
  'qwen-audio-3.0-tts-plus',
  'qwen-audio-3.0-tts-flash',
  'cosyvoice-v3-flash',
];

const methods = [
  { value: 'rmvpe', label: 'rmvpe（质量最好，推荐）' },
  { value: 'harvest', label: 'harvest（稳）' },
  { value: 'pm', label: 'pm（最快）' },
  { value: 'crepe', label: 'crepe（最慢）' },
];

// 必须与后端 route_a.py --separator 的 choices 一一对应（src/svc-voice.js::SEPARATOR_MODELS）。
// 前端多写一个值，后端 argparse 直接退出码 2，整单翻唱失败。
const separatorModels = [
  { value: 'htdemucs', label: 'Demucs v4（默认，速度正常）' },
  { value: 'htdemucs_ft', label: 'Demucs 微调版（人声更干净，慢约 4 倍）' },
  { value: 'mdx_kim', label: 'UVR MDX Kim Vocal 2（密集编曲泄漏少）' },
  { value: 'mdx_vocft', label: 'UVR MDX-NET Voc_FT（同系，风格略不同）' },
];

type GsvVoice = {
  key: string;
  name: string;
  version: string;
  emotions: string[];
  /** 情绪标签 → 整合包作者的原始叫法（「难过」→「一点悲伤」）。非整合包音色为 {} 或缺省。 */
  packLabels?: Record<string, string>;
  speed: number;
  available: boolean;
  missing: string[];
  loaded: boolean;
};

/**
 * 队列里的 stage 值（src/song-jobs.js 的 ctl.progress 写入）→ 中文。
 * 服务端会同时记一句 msg，有 msg 就用 msg；这张表是老作业（msg 还是 null）的兜底。
 */
const SONG_STAGE_LABELS: Record<string, string> = {
  separate: '分离人声与伴奏',
  convert: '换音色',
  mix: '混音母带',
  melody: '扒旋律',
  render: '按谱演唱',
  deliver: '发送中',
};

/** 试听可选的 16 种情绪（与 src/voice-delivery.js 的 TONE_TABLE 对应）。 */
const TONE_EMOTIONS = [
  '开心', '兴奋', '得意', '好奇', '害羞', '别扭', '委屈', '失落',
  '没劲', '嫌弃', '假生气', '心疼', '累', '平静', '吃惊', '恐惧',
];

type GsvToneCoverage = {
  voice: string;
  refEmotions: string[];
  paramOnly: string[];
  tags: string[];
};

type GsvVoicesResponse = {
  ok: boolean;
  service: { ok: boolean; reason?: string };
  current: string;
  allowModelPick: boolean;
  autoStart: boolean;
  preferOverGsv: boolean;
  toneAuto?: boolean;
  toneStrength?: number;
  toneParams?: boolean;
  voices: GsvVoice[];
  coverage?: GsvToneCoverage[];
};

/** 演示模式下的音色清单（与本地 GSV_VOICES 对应，仅供预览界面）。 */
const demoGsvVoices: GsvVoice[] = [
  { key: 'hutao', name: '胡桃', version: 'v4', emotions: ['中立', '开心', '生气', '难过', '吃惊', '恐惧'], speed: 1, available: true, missing: [], loaded: false },
  { key: 'nahida', name: '纳西妲', version: 'v4', emotions: ['中立', '开心', '生气', '难过', '吃惊', '恐惧'], speed: 1, available: true, missing: [], loaded: false },
  { key: 'liuying', name: '流萤', version: 'v2ProPlus', emotions: ['中立', '开心', '生气', '难过', '吃惊', '恐惧'], speed: 1, available: true, missing: [], loaded: false },
  { key: 'furina', name: '芙宁娜', version: 'v4', emotions: ['中立', '开心', '生气', '难过', '吃惊', '恐惧'], speed: 1, available: true, missing: [], loaded: false },
  { key: 'ayaka', name: '神里绫华', version: 'v4', emotions: ['中立', '开心', '生气', '难过', '吃惊', '恐惧'], speed: 1.15, available: true, missing: [], loaded: false },
  { key: 'sparkle', name: '花火', version: 'v2ProPlus', emotions: ['中立', '开心', '生气', '难过', '吃惊', '恐惧'], speed: 1, available: true, missing: [], loaded: false },
];

const previewEmotionOptions = [
  { value: 'auto', label: '自动（按当前心情）' },
  ...TONE_EMOTIONS.map((name) => ({ value: name, label: name })),
];

/**
 * 音色 key → 中文名兜底表。
 *
 * 后端 `src/voice-names.js` 是唯一真相源，这里只用来兜「后端没给 label / 给了脏值」
 * 的情况（演示模式、老版本后端、接口失败）。加新角色时两边都要加。
 */
const RVC_CN: Record<string, string> = {
  hutao: '胡桃', firefly: '流萤', liuying: '流萤', nahida: '纳西妲', robin: '知更鸟',
  sparkle: '花火', huahuo: '花火', march7: '三月七', xiadie: '遐蝶', ayaka: '神里绫华', furina: '芙宁娜',
  cartethyia: '卡提希娅', jinxi: '今汐', yunli: '云璃',
};

/**
 * 「角色本音」下拉里那个名字。
 *
 * ★ 2026-11-16：后端扫盘时把参考音频的父目录名当成了角色名 —— 参考音频躺在
 *   `reference_audios/中文/emotions/*.wav`，父目录就是 `emotions`，于是下拉整列
 *   显示「emotions（v4）」。后端已改成以 voice-names.js 为准，这里再兜一层：
 *   后端给的名字是脏值（语种/情绪目录名、英文 key）时一律换成中文名或 key。
 */
const DIRTY_VOICE_NAME = /^(emotions?|references?|reference_audios?|wavs?|audios?|中文|日语|英文|zh|ja|en|pack|refs?)$/i;

function gsvVoiceName(voice: { key: string; name?: string } | null | undefined, fallback = ''): string {
  if (!voice) return fallback;
  const raw = String(voice.name || '').trim();
  if (raw && !DIRTY_VOICE_NAME.test(raw) && !/^[a-z0-9_-]+$/.test(raw)) return raw;
  return RVC_CN[voice.key] || raw || voice.key || fallback;
}

/**
 * 分组标题。
 *
 * 这一页有 10 张卡片，全堆在一条滚动里时，用户看不出「说话」和「唱歌」是两套音色
 * ——最常见的误会就是把「RVC 音色转换」里的音色当成唱歌音色改了，翻唱出来没变。
 * 三段标题把这件事直接写在界面上：说话 / 唱歌 / 进阶。
 */
function GroupHeading({ title, hint }: { title: string; hint: string }) {
  return (
    <div className="flex items-center gap-3 pt-1">
      <span className="text-[12px] font-semibold leading-5 tracking-[-0.01em] text-foreground">
        {title}
      </span>
      <span className="h-px flex-1 bg-border" />
      <span className="text-[11px] leading-4 text-muted">{hint}</span>
    </div>
  );
}

function statusText(status: RvcStatus | null) {
  if (!status) return '状态不可用';
  if (!status.enabled) return '已禁用（配置中未启用 RVC）';
  if (!status.running) return '未运行';
  if (status.health?.loaded) {
    return `已加载 ${status.health.model || ''} · ${status.health.device || ''}${
      status.health.gpu ? ` · ${status.health.gpu}` : ''
    }`;
  }
  return '运行中，模型尚未加载完成';
}

export function VoiceSettingsPage() {
  const settings = useSettingsConfig();
  const toast = useToast();
  const [draft, setDraft] = useState<AudioConfig | null>(null);
  const [baseline, setBaseline] = useState('');
  const [rvc, setRvc] = useState<RvcStatus | null>(null);
  const [rvcLoading, setRvcLoading] = useState(false);
  const [servicePending, setServicePending] = useState('');
  const [gsv, setGsv] = useState<GsvVoicesResponse | null>(null);
  const [gsvLoading, setGsvLoading] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [gsvStarting, setGsvStarting] = useState(false);
  /** 唱歌三引擎：DiffSinger 声库 / Seed-VC(3213) / 换声引擎选择。 */
  const [sing, setSing] = useState<SongEngineStatus | null>(null);
  const [singLoading, setSingLoading] = useState(false);
  const [seedPending, setSeedPending] = useState('');
  /** 试听用的情绪（跟真正发语音时一样，走 resolveTone 那条路） */
  const [previewEmotion, setPreviewEmotion] = useState('auto');
  /** GPT-SoVITS 训练面板（webui.py :9874）状态 —— 和「角色本音」推理服务是两个东西 */
  const [training, setTraining] = useState<GsvTrainingStatus | null>(null);
  const [trainingLoading, setTrainingLoading] = useState(false);
  const [trainingPending, setTrainingPending] = useState('');
  /**
   * 点歌队列（/api/jobs）：只用来算「翻唱中 / 空闲」这一个徽章。
   * null = 还没取到（页面刚开 / 服务没起来），此时不显示任何状态，
   * 不能编一个「空闲」出来 —— 那会让人以为队列真的是空的。
   */
  const [songJobs, setSongJobs] = useState<SongJob[] | null>(null);
  const [sectionTab, setSectionTab] = useState<'speak' | 'sing' | 'advanced'>('speak');

  useEffect(() => {
    if (!settings.config) return;
    const next = structuredClone(settings.config.audio);
    setDraft(next);
    setBaseline(JSON.stringify(next));
  }, [settings.config]);

  const loadRvc = async () => {
    setRvcLoading(true);
    try {
      if (settings.mode === 'demo') {
        setRvc({
          ok: true,
          enabled: true,
          running: true,
          health: {
            ok: true,
            loaded: true,
            model: 'hutao',
            device: 'cuda:0',
            gpu: '演示 GPU',
            uptimeSec: 120,
          },
          models: [{ name: 'hutao' }, { name: 'nahida' }, { name: 'huahuo' }],
        });
      } else {
        setRvc(await api.rvcStatus());
      }
    } catch {
      setRvc(null);
    } finally {
      setRvcLoading(false);
    }
  };

  useEffect(() => {
    void loadRvc();
  }, [settings.mode]); // eslint-disable-line react-hooks/exhaustive-deps

  const loadGsv = async () => {
    setGsvLoading(true);
    try {
      if (settings.mode === 'demo') {
        setGsv({
          ok: true,
          service: { ok: true },
          current: 'hutao',
          allowModelPick: false,
          autoStart: true,
          preferOverGsv: false,
          toneAuto: true,
          toneStrength: 1,
          toneParams: true,
          voices: demoGsvVoices,
          coverage: demoGsvVoices.map((voice) => ({
            voice: voice.key,
            refEmotions: voice.emotions,
            paramOnly: voice.emotions.length > 0 ? [] : ['开心', '生气', '难过', '吃惊', '恐惧', '中立'],
            tags: voice.emotions,
          })),
        });
      } else {
        setGsv(await api.gsvVoices());
      }
    } catch {
      setGsv(null);
    } finally {
      setGsvLoading(false);
    }
  };

  useEffect(() => {
    void loadGsv();
  }, [settings.mode]); // eslint-disable-line react-hooks/exhaustive-deps

  /**
   * 唱歌三引擎状态：DiffSinger 声库清单 + Seed-VC(3213) 活体状态 + 当前换声引擎。
   * ★ 和上面的 /api/rvc 是两套东西：RVC 权重已被清空（说话改回角色本音），
   *   唱歌换声现在全靠 Seed-VC —— 它不训练、拿语音包里的参考干声当音色。
   */
  const loadSing = async () => {
    setSingLoading(true);
    try {
      if (settings.mode === 'demo') {
        setSing({
          ok: true,
          diffSinger: {
            ready: true,
            dir: 'diffsinger-hutao',
            banks: [
              { id: 'hu2_tao2', name: '胡桃', voice: 'hutao', kind: 'onnx', languages: ['zh', 'en', 'ja'] },
              { id: 'liu2_ying2', name: '流萤', voice: 'liuying', kind: 'onnx', languages: ['zh', 'en', 'ja'] },
            ],
          },
          seedVc: {
            ready: true,
            weights: ['DiT_seed_v2_uvit_whisper_base_f0_44k_bigvgan_pruned_ft_ema_v2.pth'],
            dir: 'seed-vc/checkpoints',
            url: 'http://127.0.0.1:3213',
            target: '…【默认】…wav',
            service: { ok: true, device: 'cuda-subprocess', busy: false, converts: 3, ttsUp: true },
          },
          rvc: { ready: false, models: [], note: '演示模式' },
          engines: {
            vc: 'seedvc',
            cover: 'seedvc',
            options: [
              { value: 'seedvc', label: 'Seed-VC 零样本（推荐，无需训练）', available: true },
              { value: 'rvc', label: 'RVC（需要 rvc/models/*.pth）', available: false },
              { value: 'ddsp', label: 'DDSP-SVC（需要 ddsp-svc/models）', available: false },
            ],
          },
          svc: { enabled: true, model: 'hutao', mixInstrumental: false },
        });
      } else {
        setSing(await api.singStatus());
      }
    } catch {
      setSing(null);
    } finally {
      setSingLoading(false);
    }
  };

  useEffect(() => {
    void loadSing();
  }, [settings.mode]); // eslint-disable-line react-hooks/exhaustive-deps

  /**
   * 「现在有没有在唱」—— 每 4 秒问一次点歌队列。
   *
   * 为什么不复用上面几个接口：/api/sing 说的是「引擎装没装」（声库、Seed-VC 活体），
   * 和「此刻正在翻唱」是两回事；翻唱跑起来时引擎状态一点都没变，所以那页以前
   * 在翻唱中也只能显示「Seed-VC 在线」，用户看不出她正忙着。
   *
   * 不用 SSE（/api/events）：那是给日志面板的长连接，为一行状态多占一条不值当。
   * 4 秒一轮也不会妨碍：「空闲」是常驻状态，晚 4 秒看到「翻唱中」没有代价。
   */
  // 订阅 SSE 点歌作业事件，翻唱进度实时刷新；后台保留 15 秒安全兜底轮询。
  const refreshSongJobs = useMemo(
    () => async () => {
      if (settings.mode === 'demo') {
        setSongJobs([]);
        return;
      }
      try {
        const rows = await api.jobs(20);
        setSongJobs(rows);
      } catch {
        setSongJobs(null);
      }
    },
    [settings.mode],
  );

  useRealtimeEvent(
    ['job.queued', 'job.started', 'job.stage', 'job.progress', 'job.done', 'job.failed', 'job.canceled'],
    () => {
      if (settings.mode === 'live') void refreshSongJobs();
    },
  );

  useEffect(() => {
    void refreshSongJobs();
    if (settings.mode !== 'live') return;
    const timer = window.setInterval(() => void refreshSongJobs(), 15_000);
    return () => window.clearInterval(timer);
  }, [settings.mode, refreshSongJobs]);

  /**
   * GPT-SoVITS 训练面板（webui.py :9874）的状态。
   * 单独拉一次，不塞进 loadSing：trainingStatus 要 stat 八个底模文件 + 探端口，
   * 比 /api/sing 重；唱歌页面每次刷新都带着它会把设置页拖慢。
   */
  const loadTraining = async () => {
    setTrainingLoading(true);
    try {
      if (settings.mode === 'demo') {
        setTraining(null);
      } else {
        setTraining(await api.gsvTraining());
      }
    } catch {
      setTraining(null);
    } finally {
      setTrainingLoading(false);
    }
  };

  useEffect(() => {
    void loadTraining();
  }, [settings.mode]); // eslint-disable-line react-hooks/exhaustive-deps

  /** 起/停训练面板。冷启动要加载 BERT + hubert + 底模，30~90 秒，所以给 150 秒窗口。 */
  const runTraining = async (action: 'start' | 'stop') => {
    if (settings.mode === 'demo') {
      toast({
        title: '演示模式不起训练面板',
        description: '连接本地服务后会真的拉起 webui.py(:9874)。',
        variant: 'info',
      });
      return;
    }
    setTrainingPending(action);
    try {
      const result =
        action === 'start' ? await api.gsvTrainingStart(150000) : await api.gsvTrainingStop();
      if (result.ok) {
        toast({
          title: action === 'start' ? '训练面板已就绪' : '训练面板已停止',
          description:
            action === 'start' && 'url' in result && result.url
              ? `打开 ${result.url} 就能训：① 切音频 ② 打标 ③ 训练 ④ 推理。`
              : undefined,
          variant: 'success',
        });
      } else {
        // 失败原因常常是「底模没下全」这种能自己修的，原样透出去比噎住有用
        toast({
          title: action === 'start' ? '训练面板没起来' : '停止没成功',
          description: ('reason' in result && result.reason) || '看 cache/gsv-webui-err.log',
          variant: 'error',
        });
      }
    } catch (error) {
      toast({
        title: action === 'start' ? '训练面板没起来' : '停止没成功',
        description: error instanceof Error ? error.message : String(error),
        variant: 'error',
      });
    } finally {
      setTrainingPending('');
      window.setTimeout(() => void loadTraining(), 800);
    }
  };

  const openTrainingPage = () => {
    const url = training?.url || 'http://127.0.0.1:9874';
    window.open(url, '_blank', 'noopener,noreferrer');
  };

  /** 起/停 Seed-VC 常驻服务（3213）。服务本身不加载模型，转换时才起子进程。 */
  const runSeedvc = async (action: 'start' | 'stop') => {
    if (settings.mode === 'demo') {
      toast({
        title: '演示模式不执行服务操作',
        description: '连接本地服务后会真实启动或停止 Seed-VC(3213)。',
        variant: 'info',
      });
      return;
    }
    setSeedPending(action);
    try {
      if (action === 'start') await api.seedVcStart();
      else await api.seedVcStop();
      toast({
        title: action === 'start' ? '已请求启动 Seed-VC 服务' : '已请求停止 Seed-VC 服务',
        description:
          action === 'start'
            ? '服务只是协调器，不占显存；真正转换时会先让 GPT-SoVITS 让位（4GB 卡铁律）。'
            : '停掉后翻唱/换声会失败；说话用的角色本音不受影响。',
        variant: 'success',
      });
      // 服务冷启动要 8~12 秒、退出也要 2~3 秒，单次 1.5s 后重拉会拿到旧状态
      // （点了「启动」却仍显示未运行）。分三次轮询，直到状态对得上。
      for (const delay of [1500, 3000, 5000]) {
        window.setTimeout(() => void loadSing(), delay);
      }
    } catch (error) {
      toast({
        title: '操作失败',
        description: error instanceof Error ? error.message : '请稍后重试',
        variant: 'error',
      });
    } finally {
      setSeedPending('');
    }
  };

  /** 手动拉起角色本音服务（冷启动 30–90 秒）。 */
  const startGsv = async () => {
    setGsvStarting(true);
    toast({ title: '正在启动角色本音服务', description: '首次加载模型约 30–90 秒，期间不要重复点击。', variant: 'info' });
    try {
      const result = await api.gsvStart();
      if (result.ok) {
        toast({ title: '服务已就绪', description: '现在可以试听或直接发语音了。', variant: 'success' });
      } else {
        toast({ title: '启动失败', description: result.reason || '请查看 gpt-sovits-api.log', variant: 'error' });
      }
      await loadGsv();
    } catch (error) {
      toast({
        title: '启动失败',
        description: error instanceof Error ? error.message : '请稍后重试',
        variant: 'error',
      });
    } finally {
      setGsvStarting(false);
    }
  };

  /** 试听：让后端用选中的音色念一句，浏览器直接播。 */
  const previewVoice = async () => {
    if (!draft) return;
    setPreviewing(true);
    try {
      const emotion = previewEmotion === 'auto' ? undefined : previewEmotion;
      const blob = await api.gsvPreview(draft.gsvVoice, undefined, { emotion });
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      audio.onended = () => URL.revokeObjectURL(url);
      audio.onerror = () => URL.revokeObjectURL(url);
      await audio.play();
      toast({
        title: '正在试听',
        description: emotion
          ? `情绪：${emotion}。第一次选某个音色要加载权重；服务没启动时冷启动要 30–90 秒。`
          : '按当前心情自动挑语气。第一次选某个音色要加载权重；服务没启动时冷启动要 30–90 秒。',
        variant: 'success',
      });
    } catch (error) {
      toast({
        title: '试听失败',
        description: error instanceof Error ? error.message : '请稍后重试',
        variant: 'error',
      });
    } finally {
      setPreviewing(false);
    }
  };

  const dirty = Boolean(draft && JSON.stringify(draft) !== baseline);
  const errors = useMemo(() => {
    const result: Record<string, string> = {};
    if (!draft) return result;
    if (draft.maxChars < 10 || draft.maxChars > 600) result.maxChars = '范围 10–600';
    if (draft.rvc.f0upKey < -24 || draft.rvc.f0upKey > 24) result.f0up = '范围 -24–24';
    if (draft.rvc.protect < 0 || draft.rvc.protect > 0.5) result.protect = '范围 0–0.5';
    if (draft.rvc.indexRate < 0 || draft.rvc.indexRate > 1) result.indexRate = '范围 0–1';
    if (draft.rvc.enhance < 0 || draft.rvc.enhance > 1) result.enhance = '范围 0–1';
    if (draft.toneStrength !== undefined && (draft.toneStrength < 0 || draft.toneStrength > 1.5)) {
      result.toneStrength = '范围 0–1.5';
    }
    if (draft.gsvSampleSteps !== undefined && (draft.gsvSampleSteps < 8 || draft.gsvSampleSteps > 64)) {
      result.gsvSampleSteps = '范围 8–64';
    }
    if (draft.gsvSeed !== undefined && draft.gsvSeed < -1) {
      result.gsvSeed = '最小 -1';
    }
    return result;
  }, [draft]);
  const invalid = Object.keys(errors).length > 0;

  const update = (patch: Partial<AudioConfig>) =>
    setDraft((current) => (current ? { ...current, ...patch } : current));
  const updateRvc = (patch: Partial<AudioConfig['rvc']>) =>
    setDraft((current) =>
      current ? { ...current, rvc: { ...current.rvc, ...patch } } : current,
    );
  const updateSvc = (patch: Partial<AudioConfig['svc']>) =>
    setDraft((current) =>
      current ? { ...current, svc: { ...current.svc, ...patch } } : current,
    );

  const save = async () => {
    if (!draft || invalid) return;
    const next = await settings.save({ audio: draft });
    if (next) setBaseline(JSON.stringify(next.audio));
  };

  const runService = async (action: 'restart' | 'stop') => {
    if (settings.mode === 'demo') {
      toast({
        title: '演示模式不执行服务操作',
        description: '连接本地服务后会真实重启或停止 RVC 音色服务。',
        variant: 'info',
      });
      return;
    }
    setServicePending(action);
    try {
      if (action === 'restart') await api.rvcRestart();
      else await api.rvcStop();
      toast({
        title: action === 'restart' ? '已请求重启音色服务' : '已请求停止音色服务',
        description: action === 'restart' ? '首次加载模型约需 10–30 秒。' : '停止后语音将不再做音色转换。',
        variant: 'success',
      });
      window.setTimeout(() => void loadRvc(), 1000);
    } catch (error) {
      toast({
        title: '服务操作失败',
        description: error instanceof Error ? error.message : '请稍后重试',
        variant: 'error',
      });
    } finally {
      setServicePending('');
    }
  };

  if (settings.phase === 'loading' || !draft) {
    return (
      <div className="mx-auto max-w-[1000px] px-4 py-6 sm:px-6 lg:px-8">
        <Skeleton className="h-7 w-28" />
        <Skeleton className="mt-2 h-4 w-96" />
        <Skeleton className="mt-6 h-[620px] rounded-xl" />
      </div>
    );
  }

  if (settings.phase === 'error') {
    return (
      <div className="mx-auto max-w-[1000px] px-4 py-6 sm:px-6 lg:px-8">
        <PageHeader title="语音音色" />
        <div className="mt-6 rounded-xl border border-border bg-surface shadow-card">
          <EmptyState
            icon={AlertCircle}
            title="语音配置加载失败"
            description={settings.error || '请稍后重试。'}
            action={
              <Button variant="secondary" size="sm" onClick={() => void settings.load()}>
                重新加载
              </Button>
            }
          />
        </div>
      </div>
    );
  }

  // 下拉显示中文名，value 保持英文文件名（后端要拿它拼 rvc/models/<name>.pth）。
  // label 由后端 /api/rvc 的 models[].label 给；后端没给就查本地兜底表（模块级 RVC_CN）。
  const modelOptions: Array<{ value: string; label: string }> = (
    rvc?.models?.length
      ? rvc.models.map((item) => ({ value: item.name, label: item.label || RVC_CN[item.name] || item.name }))
      : [
          { value: 'hutao', label: RVC_CN.hutao },
          { value: 'nahida', label: RVC_CN.nahida },
        ]
  ).filter((item) => item.value);
  if (draft.rvc.model && !modelOptions.some((item) => item.value === draft.rvc.model)) {
    modelOptions.unshift({ value: draft.rvc.model, label: RVC_CN[draft.rvc.model] || draft.rvc.model });
  }
  // 唱歌音色（svc.voiceModel）不是 RVC 模型 —— 它走的是「真唱声库，没有就替补声库唱完再换音色」，
  // 所以选项要以已装语音包（gsv.voices）为准。本机 rvc/models 是空的，只列 RVC 会只剩胡桃/纳西妲两项。
  const singVoiceOptions: Array<{ value: string; label: string }> = (() => {
    const list: Array<{ value: string; label: string }> = [];
    const seen = new Set<string>();
    const push = (value: string, label: string) => {
      if (!value || seen.has(value)) return;
      seen.add(value);
      list.push({ value, label: label || RVC_CN[value] || value });
    };
    for (const voice of gsv?.voices ?? []) {
      // available=false 的（比如遐蝶缺参考音频）也列出来，但标注一下，别让人选了才发现唱不了。
      push(voice.key, voice.available === false ? `${gsvVoiceName(voice)}（缺参考音频）` : gsvVoiceName(voice));
    }
    // 语音包服务没起来时至少还能选到真唱声库那几个，不至于空着。
    for (const item of modelOptions) push(item.value, item.label);
    return list;
  })();
  const curSingVoice = draft.svc.voiceModel || '';
  if (curSingVoice && !singVoiceOptions.some((item) => item.value === curSingVoice)) {
    singVoiceOptions.unshift({ value: curSingVoice, label: RVC_CN[curSingVoice] || curSingVoice });
  }
  // 换声引擎下拉：可用性直接来自后端（seedvc 看权重文件、rvc 看 rvc/models、
  // ddsp 看 ddsp-svc/models —— 后两者本机都是空的，标「未安装」而不是藏起来，
  // 否则用户改完配置只会得到一句「翻唱失败」）。
  const engineOptions: Array<{ value: string; label: string }> = sing?.engines?.options?.length
    ? sing.engines.options.map((item) => ({
        value: item.value,
        // 不可用时把原因一起写进选项文案：只写「未安装」用户还得自己去猜缺什么。
        label: item.available ? item.label : `${item.label}（未安装：${item.reason || '原因未知'}）`,
      }))
    : [
        { value: 'seedvc', label: 'Seed-VC 零样本（推荐，无需训练）' },
        { value: 'rvc', label: 'RVC（需要 rvc/models/*.pth）' },
        { value: 'ddsp', label: 'DDSP-SVC（需要 ddsp-svc/models）' },
      ];
  const coverEngineValue = String(draft.svc.coverEngine || sing?.engines?.cover || 'seedvc');
  const vcEngineValue = String(draft.svc.vcEngine || sing?.engines?.vc || 'seedvc');
  const seedSvc = sing?.seedVc?.service ?? { ok: false, reason: '未探测' };

  /**
   * 唱歌模块的实时状态，四档：
   *   翻唱中   running 且 kind === 'cover'
   *   唱歌中   running 的其余情况（kind === 'sing'，或老作业没有 kind）
   *   排队 N   没在跑，但队列里有排队的（点歌台连点两首就会这样）
   *   空闲     什么都没跑，队列也空
   * 队列没取到（null）时给「状态未知」—— 不编一个「空闲」冒充。
   */
  const allJobs = songJobs ?? [];
  const runningJob = allJobs.find((job) => job.status === 'running') ?? null;
  const queuedSongs = allJobs.filter((job) => job.status === 'queued').length;
  const singingActivity = (() => {
    if (songJobs === null) {
      return {
        label: '状态未知',
        variant: 'neutral' as const,
        busy: false,
        detail: '取不到点歌队列（服务没起来，或这个版本还没有 /api/jobs）',
        progress: 0,
        queued: 0,
      };
    }
    if (runningJob) {
      const step = runningJob.msg || SONG_STAGE_LABELS[runningJob.stage ?? ''] || '';
      return {
        label: runningJob.kind === 'cover' ? '翻唱中' : '唱歌中',
        variant: 'primary' as const,
        busy: true,
        detail: [runningJob.label, step, `${runningJob.progress}%`].filter(Boolean).join(' · '),
        progress: runningJob.progress,
        queued: queuedSongs,
      };
    }
    if (queuedSongs > 0) {
      return {
        label: `排队 ${queuedSongs} 首`,
        variant: 'neutral' as const,
        busy: false,
        detail: '还没开唱，轮到时上面这个音色才会用上',
        progress: 0,
        queued: queuedSongs,
      };
    }
    return {
      label: '空闲',
      variant: 'neutral' as const,
      busy: false,
      detail: '现在没在唱，队列也是空的 —— 改完保存，下一次翻唱就用新音色',
      progress: 0,
      queued: 0,
    };
  })();

  const selectedGsv = gsv?.voices.find((voice) => voice.key === draft.gsvVoice) ?? null;
  const coverageOfSelected =
    gsv?.coverage?.find((item) => item.voice === draft.gsvVoice) ?? null;

  return (
    <div className="scrollbar-thin h-full overflow-y-auto">
      <div className="mx-auto max-w-[1000px] px-4 py-5 sm:px-6 lg:px-8 lg:py-7">
        <PageHeader
          eyebrow="通话与声音"
          title="声音与唱歌"
          description="说话和唱歌分成两套音色，互不干扰。挑完本音就能立刻试听，保存后下一句话或下一次翻唱直接生效。"
          actions={
            <div className="flex flex-wrap items-center gap-2">
              <SaveStatus dirty={dirty} state={settings.saveState} />
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setDraft(JSON.parse(baseline) as AudioConfig)}
                disabled={!dirty || settings.saveState === 'saving'}
              >
                <Undo2 />
                放弃
              </Button>
              <Button
                variant="primary"
                size="sm"
                onClick={() => void save()}
                disabled={!dirty || invalid || settings.saveState === 'saving'}
                className="bg-accent text-accent-foreground hover:bg-accent-strong"
              >
                <Save />
                保存
              </Button>
            </div>
          }
        />

        {/* 三分区清晰切换：彻底拆解 1800 行长页，新手默认只看「说话声音」 */}
        <div className="mt-5 flex flex-wrap items-center gap-2 rounded-2xl border border-border bg-surface-muted/55 p-1.5">
          {[
            { id: 'speak' as const, label: '说话声音', desc: '本音与语气试听', icon: Mic },
            {
              id: 'sing' as const,
              label: singingActivity.busy ? '唱歌与队列（进行中）' : '唱歌与队列',
              desc: '翻唱偏好与实时任务',
              icon: Music2,
            },
            { id: 'advanced' as const, label: '进阶引擎与训练', desc: '声库 / RVC / 训练', icon: Sliders },
          ].map((tab) => {
            const Icon = tab.icon;
            const active = sectionTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setSectionTab(tab.id)}
                className={cn(
                  'focus-ring flex flex-1 min-w-[140px] items-center justify-center gap-2 rounded-xl px-3.5 py-2 text-[13px] transition-all',
                  active
                    ? 'bg-surface font-medium text-foreground shadow-card ring-1 ring-border'
                    : 'text-muted hover:text-foreground',
                )}
              >
                <Icon className={cn('h-4 w-4 shrink-0', active ? 'text-accent' : 'text-muted')} />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        {settings.saveError || invalid ? (
          <div className="mt-4 rounded-xl border border-danger/25 bg-danger-soft px-3.5 py-2.5 text-[12px] text-danger" role="alert">
            {settings.saveError || `有 ${Object.keys(errors).length} 项参数需要修正。`}
          </div>
        ) : null}

        <div className="mt-5 space-y-5">
          <div className={sectionTab === 'speak' ? 'space-y-5 animate-fade-in' : 'hidden'}>
          <GroupHeading title="说话声音" hint="TA 发语音和通话时用谁的声音" />
          <SectionCard
            icon={Mic}
            title="语音合成"
            description="开关在这里。她真正发出去的声音由下面「角色本音」决定，这里只是底层兜底。"
          >
            <ToggleRow
              id="voice-enabled"
              title="启用语音"
              description="关闭后不会合成或发送语音消息。"
              checked={draft.enabled}
              onCheckedChange={(checked) => update({ enabled: checked })}
            />
            {/* 底层参数收起来：这里的「音色」只在角色本音不可用时才轮得到，
                常被当成"她说话的声音"改错。默认展开的应该是「角色本音」。 */}
            <div className="mt-4">
              <Accordion type="single" collapsible>
                <AccordionItem value="tts" className="border-b-0">
                  <AccordionTrigger>
                    <span className="flex flex-col gap-0.5">
                      <span className="text-[12px] font-medium text-foreground">
                        底层兜底：模型、音色、语气、字数
                      </span>
                      <span className="text-[11px] leading-4 text-muted">
                        角色本音能出声时，这几项都不生效。
                      </span>
                    </span>
                  </AccordionTrigger>
                  <AccordionContent>
                    <div className="grid gap-4 sm:grid-cols-2">
                      <SelectField
                        id="voice-model"
                        label="语音合成模型"
                        value={draft.model}
                        onChange={(value) => update({ model: value })}
                        options={Array.from(new Set([...ttsModels, draft.model])).map((value) => ({
                          value,
                          label: value,
                        }))}
                        disabled={!draft.enabled}
                        description="plus / flash 为 qwen-audio-3.0 系列；cosyvoice-v3-flash 音色库更长。"
                      />
                      <TextField
                        id="voice-name"
                        label="音色（留空 = 模型默认）"
                        value={draft.voice}
                        onChange={(value) => update({ voice: value })}
                        placeholder="longanlingxin / longanhuan_v3.6 / Cherry"
                        disabled={!draft.enabled}
                        mono
                      />
                      <TextField
                        id="voice-instruction"
                        label="默认语气 / 情绪指令"
                        value={draft.instruction}
                        onChange={(value) => update({ instruction: value })}
                        placeholder="例如：语气自然，带一点傲娇俏皮"
                        disabled={!draft.enabled}
                        className="sm:col-span-2"
                      />
                      <NumberField
                        id="voice-maxchars"
                        label="单条语音最多合成字数"
                        value={draft.maxChars}
                        onChange={(value) => update({ maxChars: value })}
                        min={10}
                        max={600}
                        unit="字"
                        error={errors.maxChars}
                        disabled={!draft.enabled}
                        description="做过音色转换时耗时基本随字数增加。"
                      />
                    </div>
                  </AccordionContent>
                </AccordionItem>
              </Accordion>
            </div>
          </SectionCard>

          <SectionCard
            icon={Users}
            title="角色本音"
            description="用本地微调的 GPT-SoVITS 模型说话，比通用 TTS 更像本人。这里选的就是实际发出去的音色。"
            actions={
              <Badge variant={gsv?.service?.ok ? 'success' : 'neutral'}>
                {gsvLoading ? '检查中' : gsv?.service?.ok ? '服务在线' : '服务离线'}
              </Badge>
            }
          >
            <div className="grid gap-4 sm:grid-cols-2">
              <SelectField
                id="voice-gsv"
                label="用谁的声音"
                value={draft.gsvVoice}
                onChange={(value) => update({ gsvVoice: value })}
                options={(gsv?.voices ?? []).map((voice) => ({
                  value: voice.key,
                  label: `${gsvVoiceName(voice)}（${voice.version}）${voice.available ? '' : ' · 不可用'}`,
                }))}
                disabled={!draft.enabled}
                description="保存后下一句生效。第一次换成某个音色要加载权重，约 1–5 秒。"
              />
              <div className="flex items-end gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void previewVoice()}
                  disabled={previewing || !draft.enabled}
                >
                  {previewing ? <Loader2 className="animate-spin" /> : <Play />}
                  试听
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => void loadGsv()}
                  disabled={gsvLoading}
                >
                  <RefreshCw />
                  刷新
                </Button>
              </div>
            </div>

            {selectedGsv ? (
              <div className="mt-3 flex flex-wrap items-center gap-2 text-[12px] text-muted">
                <Badge variant="neutral">采样 {selectedGsv.version === 'v4' ? '48kHz' : selectedGsv.version === 'RVC' ? 'RVC' : '32kHz'}</Badge>
                {selectedGsv.emotions.length > 0 ? (
                  <span>
                    可切情绪：
                    {selectedGsv.emotions
                      .map((e) => selectedGsv.packLabels?.[e] || e)
                      .join(' / ')}
                  </span>
                ) : (
                  <span>只有 1 条参考音频，情绪靠语气指令带</span>
                )}
                {selectedGsv.speed !== 1 ? <span>· 默认语速 {selectedGsv.speed}×</span> : null}
              </div>
            ) : null}

            {selectedGsv && !selectedGsv.available ? (
              <div className="mt-3 rounded-lg border border-danger/25 bg-danger-soft px-3 py-2 text-[12px] text-danger">
                这个音色缺文件：{selectedGsv.missing.join('、')}。选了也会静默降级成千问 TTS。
              </div>
            ) : null}

            {gsv?.preferOverGsv && draft.gsvVoice === 'hutao' ? (
              <div className="mt-3 rounded-lg border border-warning/20 bg-warning-soft px-3 py-2 text-[12px] text-warning">
                胡桃现在走「千问 TTS → RVC」快路径（audio.rvc.preferOverGsv = true），不走本音模型。
                想让胡桃也用本音（更像但更慢），把 RVC 区块里的这个开关关掉。
              </div>
            ) : null}

            {gsv && !gsv.service.ok ? (
              <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-border bg-surface-muted px-3 py-2 text-[12px] text-muted">
                <span>角色本音服务没在跑（127.0.0.1:9880）。它在后台时不会自己启动，语音会降级成千问 TTS —— 换了音色也听不出区别。</span>
                <Button variant="secondary" size="sm" onClick={() => void startGsv()} disabled={gsvStarting}>
                  {gsvStarting ? <Loader2 className="animate-spin" /> : <RefreshCw />}
                  {gsvStarting ? '启动中…' : '现在启动'}
                </Button>
              </div>
            ) : null}

            <div className="mt-4 space-y-1">
              <ToggleRow
                id="voice-gsv-autostart"
                title="服务没跑时自动启动"
                description="发语音前自动拉起推理服务。关掉后必须手动点「现在启动」，否则一律降级千问 TTS。"
                checked={draft.gsvAutoStart !== false}
                onCheckedChange={(checked) => update({ gsvAutoStart: checked })}
                disabled={!draft.enabled}
              />
              <ToggleRow
                id="voice-gsv-allow-pick"
                title="允许模型临时换音色"
                description="关闭时上面选的音色说了算；打开后模型可以按语境自己挑人（例如“模仿胡桃说话”），但音色容易乱跳。"
                checked={draft.gsvAllowModelPick}
                onCheckedChange={(checked) => update({ gsvAllowModelPick: checked })}
                disabled={!draft.enabled}
              />
            </div>
          </SectionCard>

          <SectionCard
            icon={Wand2}
            title="语气与情绪"
            description="让同一个人在不同语境里换语气：开心时轻快、安慰人时放软、累了就慢下来。关掉后回到「模型自己写一句语气」的老样子。"
            actions={
              <Badge variant={draft.toneAuto !== false ? 'success' : 'neutral'}>
                {draft.toneAuto !== false ? '已启用' : '已关闭'}
              </Badge>
            }
          >
            <ToggleRow
              id="voice-tone-auto"
              title="按语境自动换语气"
              description="把此刻的心情翻译成参考音频 + 语速 + 韵律参数，提示词里会多一行【此刻的语气】。关掉后语音只有一个调。"
              checked={draft.toneAuto !== false}
              onCheckedChange={(checked) => update({ toneAuto: checked })}
              disabled={!draft.enabled}
            />
            <ToggleRow
              id="voice-tone-params"
              title="下发韵律参数（音色微调）"
              description="把 temperature / top_k / top_p / 句间停顿 / 重复惩罚一起发给本音服务。出爆音或咬字发飘时关掉这一项，就只剩语速调节。"
              checked={draft.toneParams !== false}
              onCheckedChange={(checked) => update({ toneParams: checked })}
              disabled={!draft.enabled || draft.toneAuto === false}
            />

            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <NumberField
                id="voice-tone-strength"
                label="情绪强度"
                value={Number.isFinite(Number(draft.toneStrength)) ? Number(draft.toneStrength) : 1}
                onChange={(value) => update({ toneStrength: value })}
                min={0}
                max={1.5}
                step={0.1}
                unit="×"
                error={errors.toneStrength}
                description="0 = 完全按老样子，1 = 正常，1.5 = 演得夸张些。心情底色低时会自动收敛 20%。"
                disabled={!draft.enabled || draft.toneAuto === false}
              />
              <div className="space-y-1.5">
                <SelectField
                  id="voice-tone-preview-emotion"
                  label="试听用的情绪"
                  value={previewEmotion}
                  onChange={(value) => setPreviewEmotion(value)}
                  options={previewEmotionOptions}
                  description={
                    coverageOfSelected && coverageOfSelected.refEmotions.includes(previewEmotion)
                      ? '这个音色有对应的情绪参考音频，听感差别最明显。'
                      : '这个音色没有该情绪的参考音频，只靠韵律参数微调，差别较小。'
                  }
                  disabled={!draft.enabled || draft.toneAuto === false}
                />
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void previewVoice()}
                  disabled={previewing || !draft.enabled}
                >
                  {previewing ? <Loader2 className="animate-spin" /> : <Play />}
                  按这个情绪试听
                </Button>
              </div>
            </div>

            <div className="mt-4 rounded-lg border border-border bg-surface-muted px-3 py-2 text-[12px] text-muted">
              <Accordion type="single" collapsible>
                <AccordionItem value="coverage" className="border-b-0">
                  <AccordionTrigger>
                    <span className="flex flex-col gap-0.5">
                      <span className="text-[12px] font-medium text-text">
                        这个音色能真的换几种语气
                      </span>
                      <span className="text-[11px] leading-4 text-muted">
                        {selectedGsv
                          ? coverageOfSelected && coverageOfSelected.refEmotions.length > 0
                            ? `换参考音频 ${coverageOfSelected.refEmotions.length} 种，其余只能调参数`
                            : '只有 1 条参考音频，情绪只能靠韵律参数微调'
                          : '选一个音色后显示。'}
                      </span>
                    </span>
                  </AccordionTrigger>
                  <AccordionContent>
                    {selectedGsv ? (
                      <div className="space-y-1">
                        <div>
                          <span className="text-text">换参考音频（听感差别最明显）：</span>
                          {coverageOfSelected && coverageOfSelected.refEmotions.length > 0
                            ? coverageOfSelected.refEmotions.join(' / ')
                            : '没有 —— 这个音色只有 1 条参考音频，情绪只能靠韵律参数微调'}
                        </div>
                        <div>
                          <span className="text-text">只调参数：</span>
                          {coverageOfSelected ? coverageOfSelected.paramOnly.join(' / ') : '—'}
                        </div>
                        <div className="text-[11px]">
                          想让某个音色也支持情绪切换，得给它补对应的情绪参考音频（见
                          gpt-sovits-models/&lt;音色&gt;/…/emotions/）。
                        </div>
                      </div>
                    ) : (
                      <div>选一个音色后显示。</div>
                    )}
                  </AccordionContent>
                </AccordionItem>
              </Accordion>
            </div>

            <div className="mt-3 rounded-lg border border-border bg-surface-muted px-3 py-2 text-[12px] text-muted">
              <div className="font-medium text-text">随语气自动调速</div>
              <div className="mt-1">
                <ToggleRow
                  id="voice-prosody-auto"
                  title="按标点和语气词微调语速"
                  description="连感叹/催促快一点，撒娇/犹豫/省略号慢一点，长句略快。零模型调用、零延迟。关掉后每个音色只有一个固定语速。"
                  checked={draft.prosodyAuto !== false}
                  onCheckedChange={(checked) => update({ prosodyAuto: checked })}
                  disabled={!draft.enabled}
                />
              </div>
            </div>

            {/* ── 合成参数（阶段 0）─────────────────────────────────────────
                这两个是 api_v2 早就支持、但客户端一直没发过的参数。默认值原样保留
                （32 步 / -1 随机），所以不碰它们就等于改造前的行为。
                默认收起：调错了要重录，而绝大多数人一辈子不会动。 */}
            <div className="mt-3 rounded-lg border border-border bg-surface-muted px-3 py-2 text-[12px] text-muted">
              <Accordion type="single" collapsible>
                <AccordionItem value="synth" className="border-b-0">
                  <AccordionTrigger>
                    <span className="flex flex-col gap-0.5">
                      <span className="text-[12px] font-medium text-text">合成质量与速度</span>
                      <span className="text-[11px] leading-4 text-muted">
                        默认 32 步 / 每次随机。音质不满意时再来调。
                      </span>
                    </span>
                  </AccordionTrigger>
                  <AccordionContent>
                    <div className="grid gap-4 sm:grid-cols-2">
                      <NumberField
                        id="voice-gsv-sample-steps"
                        label="合成步数"
                        value={
                          Number.isFinite(Number(draft.gsvSampleSteps))
                            ? Number(draft.gsvSampleSteps)
                            : 32
                        }
                        onChange={(value) => update({ gsvSampleSteps: value })}
                        min={8}
                        max={64}
                        step={1}
                        error={errors.gsvSampleSteps}
                        description="32 = 默认。调低合成更快但音质下降，调高更慢更稳。只对 v4 音色（胡桃/纳西妲/芙宁娜/神里绫华）生效 —— 流萤和花火是 v2ProPlus，这个值对它们不起作用。"
                        disabled={!draft.enabled}
                      />
                      <NumberField
                        id="voice-gsv-seed"
                        label="随机种子"
                        value={Number.isFinite(Number(draft.gsvSeed)) ? Number(draft.gsvSeed) : -1}
                        onChange={(value) => update({ gsvSeed: value })}
                        min={-1}
                        step={1}
                        error={errors.gsvSeed}
                        description="-1 = 每次随机（默认）。填一个固定整数，同一句话每次念出来都一样，方便对比不同步数的音质，或复现「这句怎么念成这样」。"
                        disabled={!draft.enabled}
                      />
                    </div>
                    <div className="mt-2 text-[11px]">
                      改之前可以先量一下：
                      <code className="ml-1 rounded bg-surface px-1 py-0.5">
                        node rvc/train/bench_gsv.mjs --voice=hutao --steps=16,24,32
                      </code>
                    </div>
                  </AccordionContent>
                </AccordionItem>
              </Accordion>
            </div>
          </SectionCard>
          </div>

          <div className={sectionTab === 'sing' ? 'space-y-5 animate-fade-in' : 'hidden'}>
          <GroupHeading title="唱歌与翻唱" hint="翻唱、发歌时的声音与实时点歌队列" />
          {songJobs && songJobs.length > 0 ? (
            <SectionCard
              icon={Music2}
              title="点歌与翻唱队列"
              description="实时同步当前正在合成和排队的翻唱任务"
              actions={
                <Button variant="ghost" size="sm" onClick={() => void refreshSongJobs()}>
                  <RefreshCw className="h-3.5 w-3.5" />
                  刷新
                </Button>
              }
            >
              <div className="space-y-2">
                {songJobs.slice(0, 6).map((job) => {
                  const active = job.status === 'running' || job.status === 'queued';
                  const pct =
                    typeof job.progress === 'number'
                      ? Math.max(0, Math.min(100, Math.round(job.progress * 100)))
                      : null;
                  return (
                    <div
                      key={job.id}
                      className={cn(
                        'rounded-xl border px-3.5 py-2.5 text-[12.5px]',
                        active
                          ? 'border-accent/30 bg-accent-soft/45'
                          : 'border-border bg-surface-muted/40',
                      )}
                    >
                      <div className="flex items-center justify-between gap-3">
                        <span className="truncate font-medium text-foreground">
                          {job.msg ||
                            (job.kind === 'cover'
                              ? '原曲翻唱任务'
                              : job.kind === 'sing'
                                ? '歌词演唱任务'
                                : `点歌任务 ${job.id.slice(0, 8)}`)}
                        </span>
                        <Badge
                          variant={
                            job.status === 'running'
                              ? 'warning'
                              : job.status === 'succeeded'
                                ? 'success'
                                : job.status === 'failed'
                                  ? 'danger'
                                  : 'neutral'
                          }
                        >
                          {job.status === 'running'
                            ? job.stage || '合成中'
                            : job.status === 'queued'
                              ? '排队中'
                              : job.status === 'succeeded'
                                ? '已完成'
                                : job.status === 'failed'
                                  ? '失败'
                                  : '已取消'}
                        </Badge>
                      </div>
                      {active && pct !== null ? (
                        <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-surface">
                          <div
                            className="h-full rounded-full bg-accent transition-all duration-300"
                            style={{ width: `${Math.max(4, pct)}%` }}
                          />
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </SectionCard>
          ) : null}
          <SectionCard
            icon={Mic}
            title="唱歌转换"
            description="翻唱、发歌、按歌词唱时的换声行为。"
            actions={
              // 这一格以前只有「Seed-VC 在线/未运行」那种引擎体检，翻唱跑起来时页面上
              // 一点变化都没有 —— 看着像是没人在唱。徽章直接读点歌队列的实时状态。
              <Badge variant={singingActivity.variant} title={singingActivity.detail || undefined}>
                {singingActivity.busy ? (
                  <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                ) : (
                  <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden="true" />
                )}
                {singingActivity.label}
              </Badge>
            }
          >
            <div className="space-y-3">
              {/* 现在在唱什么：徽章只说「翻唱中/空闲」，这一条说清是哪首、到哪一步、后面还有几首。 */}
              <div className="rounded-lg border border-border bg-surface-muted/50 px-3 py-2">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="text-[12px] font-medium text-foreground">
                    {singingActivity.label}
                  </span>
                  <span className="text-[11px] leading-5 text-muted">{singingActivity.detail}</span>
                  {runningJob && queuedSongs > 0 ? (
                    <span className="text-[11px] leading-5 text-muted">· 后面还排着 {queuedSongs} 首</span>
                  ) : null}
                </div>
                {runningJob && singingActivity.progress > 0 ? (
                  <div
                    className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-border"
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={singingActivity.progress}
                    aria-label="本次演唱进度"
                  >
                    <div
                      className="h-full rounded-full bg-primary transition-[width] duration-500"
                      style={{ width: `${Math.max(2, Math.min(100, singingActivity.progress))}%` }}
                    />
                  </div>
                ) : null}
              </div>
              {/* ── 唱歌音色（audio.svc.voiceModel）─────────────────────────
                  这一项以前在界面上根本不存在：真正决定「翻唱用谁的声音」的是
                  svc.voiceModel，而页面上只有一个 rvc.model —— 那个只管**说话**。
                  结果是用户在「RVC 音色转换」里把音色改成胡桃，翻唱出来还是
                  配置里那个（知更鸟），名副其实的"选谁都一样"。 */}
              <SelectField
                id="svc-voice-model"
                label="唱歌音色（翻唱用谁的声音）"
                value={draft.svc.voiceModel || DEFAULT_SING_VOICE}
                onChange={(value) => updateSvc({ voiceModel: value })}
                options={singVoiceOptions}
                disabled={!draft.svc.enabled}
                description="管唱歌，不管说话。想和说话同一个声音，就选成上面「角色本音」里那个。"
              />
              <p className="-mt-1 text-[11px] leading-4 text-muted">
                选项来自已装的语音包。有专属声库的角色直接按谱唱；没有的先用替补声库唱出旋律，再换成这个音色——会多花约 1 分钟。
              </p>
              <ToggleRow
                id="svc-enabled"
                title="启用歌声转换"
                description="发歌或发音频翻唱时，把人声换成上面选的音色。"
                checked={draft.svc.enabled}
                onCheckedChange={(checked) => updateSvc({ enabled: checked })}
              />
              <ToggleRow
                id="svc-mix"
                title="翻唱时保留原曲伴奏"
                description="关闭 = 清唱，只保留人声。"
                checked={draft.svc.mixInstrumental}
                onCheckedChange={(checked) => updateSvc({ mixInstrumental: checked })}
                disabled={!draft.svc.enabled}
              />
              <Accordion type="single" collapsible>
                <AccordionItem value="more" className="border-b-0">
                  <AccordionTrigger>
                    <span className="flex flex-col gap-0.5">
                      <span className="text-[12px] font-medium text-foreground">
                        更多：干声、分离后端、现编调
                      </span>
                      <span className="text-[11px] leading-4 text-muted">
                        不改也能用，默认值就是推荐值。
                      </span>
                    </span>
                  </AccordionTrigger>
                  <AccordionContent>
                    <div className="space-y-3">
                      <ToggleRow
                        id="svc-singdry"
                        title="「唱：歌词」默认干声"
                        description="关闭 = 自动加伴奏。"
                        checked={draft.svc.singDry}
                        onCheckedChange={(checked) => updateSvc({ singDry: checked })}
                        disabled={!draft.svc.enabled}
                      />
                      <ToggleRow
                        id="svc-coverdry"
                        title="按原曲翻唱默认干声"
                        description="关闭 = 混音成品。"
                        checked={draft.svc.coverDry}
                        onCheckedChange={(checked) => updateSvc({ coverDry: checked })}
                        disabled={!draft.svc.enabled}
                      />
                      <SelectField
                        id="svc-separator"
                        label="翻唱人声分离后端"
                        value={draft.svc.separator || 'htdemucs'}
                        onChange={(value) => updateSvc({ separator: value })}
                        options={separatorModels}
                        description="翻唱会先把人声从原曲里剥出来再换声。MDX 系不吃显存（走 CPU），在本机实测 60 秒素材约 47 秒，比 Demucs 还快一截；编曲密集的歌人声泄漏也更少。"
                        disabled={!draft.svc.enabled}
                      />
                      <ToggleRow
                        id="svc-improvise"
                        title="没有原曲时允许现编一段调"
                        description="不建议开启：现编的调容易跑调。"
                        checked={draft.svc.allowImprovise}
                        onCheckedChange={(checked) => updateSvc({ allowImprovise: checked })}
                        disabled={!draft.svc.enabled}
                      />
                    </div>
                  </AccordionContent>
                </AccordionItem>
              </Accordion>
            </div>
          </SectionCard>

          <SectionCard
            icon={Sparkles}
            title="换声引擎（只用于唱歌）"
            description="翻唱 / 按谱唱之后把声音换成谁。Seed-VC 是零样本：拿角色语音包里的参考干声当音色，装一个新角色 = 解压一个包，不用给每个人训模型。"
            actions={
              <Badge variant={seedSvc.ok ? 'success' : 'neutral'}>
                Seed-VC {seedSvc.ok ? '在线' : '未运行'}
              </Badge>
            }
          >
            <div className="grid gap-4 sm:grid-cols-2">
              <SelectField
                id="svc-cover-engine"
                label="翻唱换声引擎"
                value={coverEngineValue}
                onChange={(value) => updateSvc({ coverEngine: value })}
                options={engineOptions}
                disabled={!draft.svc.enabled}
                description="翻唱原曲时用哪个引擎换音色。选 RVC/DDSP 但模型不在时自动退回 Seed-VC（回执写清楚用了谁）；两个都不可用时直接报错，不会再产出「没换声」的成品。"
              />
              <SelectField
                id="svc-vc-engine"
                label="「唱：歌词」换音色引擎"
                value={vcEngineValue}
                onChange={(value) => updateSvc({ vcEngine: value })}
                options={engineOptions}
                disabled={!draft.svc.enabled}
                description="DiffSinger 唱完之后的二次换声。不动就保持 Seed-VC —— 它是本机唯一装得上的引擎。"
              />
            </div>

            <div
              className={cn(
                'mt-4 space-y-1.5 rounded-lg border px-3.5 py-3 text-[12px]',
                seedSvc.ok
                  ? 'border-success/20 bg-success-soft/60 text-success'
                  : 'border-border bg-surface-muted/40 text-muted',
              )}
            >
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className={cn(
                    'h-1.5 w-1.5 rounded-full',
                    seedSvc.ok ? 'bg-success' : 'bg-muted',
                  )}
                />
                <span className="font-medium">
                  {seedSvc.ok ? `Seed-VC 在线（${seedSvc.device || 'cuda'}）` : 'Seed-VC 未运行'}
                </span>
                {seedSvc.ok ? (
                  <span className="opacity-80">
                    {seedSvc.busy ? '正在转换' : '空闲'} · 已转换 {seedSvc.converts ?? 0} 次 · TTS{' '}
                    {/* ttsUp=false 有两种情况：转换中让位（正常）、或者根本没起（下次发语音会自动拉起）。
                        写成「已让位」会让人以为转换正在进行，所以按 busy 区分。 */}
                    {seedSvc.ttsUp === false ? (seedSvc.busy ? '已让位' : '未运行（发语音时自动拉起）') : '在线'}
                  </span>
                ) : (
                  <span className="opacity-80">{seedSvc.reason || '3213 端口没有响应'}</span>
                )}
              </div>
              <p className="text-[11px] opacity-80">
                权重 {sing?.seedVc?.weights?.length ?? 0} 个
                {sing?.seedVc?.weights?.length
                  ? `（${sing.seedVc.weights[0]}${sing.seedVc.weights.length > 1 ? ' 等' : ''}）`
                  : ''}
                · 目标音色：{sing?.seedVc?.target ? sing.seedVc.target : '跟随配置里的说话音色'}
              </p>
              <p className="text-[11px] opacity-70">
                4GB 显存铁律：Seed-VC 转换时会先把 GPT-SoVITS 停掉、转完再拉回来（约 30 秒）。
                所以「刚翻唱完马上发语音」会失败一次，等回执里的 TTS 恢复即可。
              </p>
            </div>

            <div className="mt-3 flex flex-wrap gap-2">
              <Button variant="ghost" size="sm" onClick={() => void loadSing()} disabled={singLoading}>
                <RefreshCw className={singLoading ? 'animate-spin' : ''} />
                刷新状态
              </Button>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void runSeedvc('start')}
                disabled={Boolean(seedPending)}
              >
                {seedPending === 'start' ? <Loader2 className="animate-spin" /> : <Play />}
                启动 Seed-VC
              </Button>
              <Button
                variant="danger-ghost"
                size="sm"
                onClick={() => void runSeedvc('stop')}
                disabled={Boolean(seedPending)}
              >
                {seedPending === 'stop' ? <Loader2 className="animate-spin" /> : <Square />}
                停止 Seed-VC
              </Button>
            </div>
          </SectionCard>
          </div>

          <div className={sectionTab === 'advanced' ? 'space-y-5 animate-fade-in' : 'hidden'}>
          <GroupHeading title="进阶引擎与训练" hint="DiffSinger 声库、RVC 与模型训练，普通玩家无需改动" />
          <SectionCard
            icon={AudioWaveform}
            title="歌声合成（DiffSinger 声库）"
            description="按歌词现唱：先出音高和时长，再合成波形。声库是 ONNX 推理包，解压即用、不用训练。"
            actions={
              <Badge variant={sing?.diffSinger?.ready ? 'success' : 'neutral'}>
                {sing?.diffSinger?.ready ? `${sing.diffSinger.banks.length} 个声库` : '未检测到'}
              </Badge>
            }
          >
            {sing?.diffSinger?.banks?.length ? (
              <>
                <div className="flex flex-wrap gap-2">
                  {sing.diffSinger.banks.map((bank) => (
                    <span
                      key={bank.id}
                      className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface-muted/40 px-2.5 py-1 text-[11.5px]"
                    >
                      <span className="font-medium">{bank.name}</span>
                      <span className="text-muted">{bank.languages.join('/') || bank.kind}</span>
                    </span>
                  ))}
                </div>
                <p className="mt-3 text-[11px] leading-4 text-muted">
                  有专属声库、直接原声按谱唱：{sing.diffSinger.banks.map((bank) => bank.name).join('、')}。
                </p>
                <p className="mt-1.5 text-[11px] leading-4 text-muted">
                  其余音色没有自己的声库，走「先用胡桃的声库把旋律唱出来，再用 Seed-VC 换成目标音色」——
                  照样能按谱唱，只是每条多花约 1 分钟，而且换声要占一次显卡（Seed-VC 服务是单任务的，同时点歌会排队）。
                  要让某个角色也拥有原声真唱，就解压一份同格式声库进
                  <code className="mx-1 rounded bg-surface px-1 py-0.5">diffsinger-hutao/</code>
                  （目录里要有 dsconfig.yaml）。
                </p>
              </>
            ) : (
              <div className="rounded-lg border border-warning/25 bg-warning-soft/40 px-3.5 py-3 text-[12px] text-warning">
                {singLoading
                  ? '正在检测声库…'
                  : '没检测到 DiffSinger 声库：diffsinger-hutao/ 下需要有 dsconfig.yaml 的目录（dspitch/dsdur/dsvariance/dsvocoder 四件套）。'}
              </div>
            )}
          </SectionCard>

          <SectionCard
            icon={AudioLines}
            title="RVC 音色转换"
            description="老式换音色，要有 .pth 模型才能用。现在说话走「角色本音」、唱歌走 Seed-VC，这块基本不用动。"
            actions={
              <Badge variant={draft.rvc.enabled ? 'success' : 'neutral'}>
                {draft.rvc.enabled ? '已启用' : '已关闭'}
              </Badge>
            }
          >
            {sing && !sing.rvc.ready ? (
              <div className="mb-4 rounded-lg border border-warning/25 bg-warning-soft/40 px-3.5 py-3 text-[12px] text-warning">
                <p className="font-medium">RVC 未安装：rvc/models 下没有任何 .pth</p>
                <p className="mt-0.5 text-[11px] opacity-90">
                  2026-11-15 重装语音引擎时这里被清空了。所以现在说话走「角色本音」（GPT-SoVITS），
                  唱歌换声走「Seed-VC」—— 这一整块保留下来只是为了让老配置能读、能关，
                  开着也没有模型可用。想恢复 RVC：把 .pth 放回 rvc/models/，再把上面两个引擎切回 RVC。
                </p>
              </div>
            ) : null}
            <ToggleRow
              id="rvc-enabled"
              title="启用音色转换"
              checked={draft.rvc.enabled}
              onCheckedChange={(checked) => updateRvc({ enabled: checked })}
            />
            <div className="mt-4">
              <Accordion type="single" collapsible>
                <AccordionItem value="rvc-more" className="border-b-0">
                  <AccordionTrigger>
                    <span className="flex flex-col gap-0.5">
                      <span className="text-[12px] font-medium text-foreground">
                        更多：模型、设备、升降调、音高提取
                      </span>
                      <span className="text-[11px] leading-4 text-muted">
                        换模型或设备要重启服务。默认值能用就别动。
                      </span>
                    </span>
                  </AccordionTrigger>
                  <AccordionContent>
                    <div className="grid gap-4 sm:grid-cols-2">
                      <SelectField
                        id="rvc-model"
                        label="音色模型"
                        value={draft.rvc.model}
                        onChange={(value) => updateRvc({ model: value })}
                        options={modelOptions}
                        disabled={!draft.rvc.enabled}
                        description="模型文件放在 rvc/models/ 下（.pth）。"
                      />
                      <SelectField
                        id="rvc-device"
                        label="运行设备"
                        value={draft.rvc.device}
                        onChange={(value) => updateRvc({ device: value })}
                        options={[
                          { value: 'auto', label: '自动（有显卡用显卡）' },
                          { value: 'cuda:0', label: '显卡 cuda:0' },
                          { value: 'cpu:0', label: 'CPU' },
                        ]}
                        disabled={!draft.rvc.enabled}
                      />
                      <NumberField
                        id="rvc-f0up"
                        label="升降调（半音）"
                        value={draft.rvc.f0upKey}
                        onChange={(value) => updateRvc({ f0upKey: value })}
                        min={-24}
                        max={24}
                        error={errors.f0up}
                        disabled={!draft.rvc.enabled}
                        description="偏低 +12，偏高 -12；0 = 不改。"
                      />
                      <SelectField
                        id="rvc-method"
                        label="音高提取方法"
                        value={draft.rvc.method}
                        onChange={(value) => updateRvc({ method: value })}
                        options={methods}
                        disabled={!draft.rvc.enabled}
                      />
                      <NumberField
                        id="rvc-protect"
                        label="清辅音 / 呼吸保留"
                        value={draft.rvc.protect}
                        onChange={(value) => updateRvc({ protect: value })}
                        min={0}
                        max={0.5}
                        step={0.05}
                        error={errors.protect}
                        disabled={!draft.rvc.enabled}
                      />
                      <NumberField
                        id="rvc-indexrate"
                        label="索引率"
                        value={draft.rvc.indexRate}
                        onChange={(value) => updateRvc({ indexRate: value })}
                        min={0}
                        max={1}
                        step={0.05}
                        error={errors.indexRate}
                        disabled={!draft.rvc.enabled}
                      />
                      <NumberField
                        id="rvc-enhance"
                        label="后处理强度"
                        value={draft.rvc.enhance}
                        onChange={(value) => updateRvc({ enhance: value })}
                        min={0}
                        max={1}
                        step={0.1}
                        error={errors.enhance}
                        disabled={!draft.rvc.enabled}
                      />
                    </div>
                    <div className="mt-4 space-y-3">
                      <ToggleRow
                        id="rvc-prefer-over-gsv"
                        title="胡桃也走音色转换（不走本音模型）"
                        description="打开后胡桃用「千问 TTS → RVC」，快很多但像不像差一档；关掉后胡桃用本音模型，更像但每句要等几秒。"
                        checked={draft.rvc.preferOverGsv === true}
                        onCheckedChange={(checked) => updateRvc({ preferOverGsv: checked })}
                        disabled={!draft.rvc.enabled}
                      />
                      <ToggleRow
                        id="rvc-fallback"
                        title="转换失败时用原始 TTS 声音"
                        description="关闭后转换失败将直接报错、不发声。"
                        checked={draft.rvc.fallbackToRaw}
                        onCheckedChange={(checked) => updateRvc({ fallbackToRaw: checked })}
                        disabled={!draft.rvc.enabled}
                      />
                    </div>
                  </AccordionContent>
                </AccordionItem>
              </Accordion>
            </div>
          </SectionCard>

          <SectionCard
            icon={AudioWaveform}
            title="训练集（voice-sets）"
            description="给你自己的引擎训音色用：一堆音频 + 同名 .lab 标注。导入后这里的数字就是能训多久。"
            actions={
              <Badge variant={sing?.datasets?.count ? 'success' : 'neutral'}>
                {sing?.datasets?.count ? `${sing.datasets.count} 套` : '未装'}
              </Badge>
            }
          >
            {sing?.datasets?.sets?.length ? (
              <>
                <div className="flex flex-wrap gap-2">
                  {sing.datasets.sets.map((ds) => (
                    <span
                      key={ds.key}
                      className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface-muted/40 px-2.5 py-1 text-[11.5px]"
                    >
                      <span className="font-medium">{ds.name}</span>
                      <span className="text-muted">
                        {ds.clips} 条 · {ds.minutes} 分钟 · 参考 {ds.refs}
                      </span>
                    </span>
                  ))}
                </div>
                <p className="mt-3 text-[11px] leading-4 text-muted">
                  合计 {sing.datasets.totalMinutes} 分钟，
                  {sing.datasets.sets.some((ds) => ds.training.rvc.ok)
                    ? '够训 RVC（官方建议 ≥10 分钟）。'
                    : '还不够训 RVC（官方建议 ≥10 分钟）。'}
                  训练集只喂「要自己训」的引擎（RVC / DDSP / GPT-SoVITS 微调），
                  换声走 Seed-VC 时用不到它 —— 所以现在换声仍然是 Seed-VC。
                </p>
              </>
            ) : (
              <div className="rounded-lg border border-warning/25 bg-warning-soft/40 px-3.5 py-3 text-[12px] text-warning">
                {singLoading
                  ? '正在检测训练集…'
                  : '还没有训练集：.7z 语音包用 node tools/voice-set-import.mjs 导入到 engines/voice-sets/。'}
              </div>
            )}
          </SectionCard>

          <SectionCard
            icon={Wand2}
            title="GPT-SoVITS 训练入口"
            description="自己微调一个音色的完整流水线：切音频 → 打 ASR 标注 → 训练 SoVITS/GPT → 推理。打开的是引擎自带的 Gradio 面板（webui.py）。"
            actions={
              <div className="flex items-center gap-2">
                <Badge variant={training?.running ? 'success' : training?.pretrained?.ok ? 'neutral' : 'warning'}>
                  {trainingLoading && !training
                    ? '检测中'
                    : training?.running
                      ? `运行中 :${training.port}`
                      : training?.pretrained?.ok
                        ? '未启动'
                        : '底模不全'}
                </Badge>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => void loadTraining()}
                  disabled={trainingLoading}
                >
                  <RefreshCw className={cn('h-3.5 w-3.5', trainingLoading && 'animate-spin')} />
                </Button>
              </div>
            }
          >
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="primary"
                size="sm"
                onClick={() => void runTraining('start')}
                disabled={!!trainingPending || trainingLoading || training?.running}
              >
                {trainingPending === 'start' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Play className="h-3.5 w-3.5" />
                )}
                {trainingPending === 'start' ? '正在加载底模…' : '启动训练面板'}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => void runTraining('stop')}
                disabled={!!trainingPending || !training?.running}
              >
                {trainingPending === 'stop' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Square className="h-3.5 w-3.5" />
                )}
                停止
              </Button>
              <Button variant="outline" size="sm" onClick={openTrainingPage} disabled={!training?.running}>
                <ExternalLink className="h-3.5 w-3.5" />
                打开训练页
              </Button>
              <span className="text-[11px] text-muted">
                {training?.url || 'http://127.0.0.1:9874'}
              </span>
            </div>

            {/* 底模体检：缺哪个直接点名。训练页能打开但一训就炸，根因十有八九在这。 */}
            {training && !training.pretrained?.ok && (
              <div className="mt-3 rounded-lg border border-warning/25 bg-warning-soft/40 px-3.5 py-3 text-[12px] text-warning">
                <div className="font-medium">训练底模缺 {training.pretrained?.missing?.length || 0} 个文件</div>
                <ul className="mt-1.5 space-y-0.5 font-mono text-[11px]">
                  {(training.pretrained?.missing || []).map((f) => (
                    <li key={f}>· {f}</li>
                  ))}
                </ul>
                <p className="mt-1.5 text-[11px] leading-4">
                  补法：从 ModelScope 的 AI-ModelScope/GPT-SoVITS 仓库下 v2Pro/*.pth，
                  放到 GPT_SoVITS/pretrained_models/v2Pro/ 下。
                </p>
              </div>
            )}

            {/* 训练流水线四阶段：缺脚本的话面板点进去会少按钮 */}
            {training?.stages?.length ? (
              <div className="mt-3 flex flex-wrap gap-2">
                {training.stages.map((s) => (
                  <span
                    key={s.id}
                    className={cn(
                      'inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11.5px]',
                      s.present
                        ? 'border-border bg-surface-muted/40'
                        : 'border-warning/40 bg-warning-soft/30 text-warning',
                    )}
                    title={s.note}
                  >
                    <span className="font-medium">{s.name}</span>
                    <span className="text-muted">{s.present ? '就绪' : '缺脚本'}</span>
                  </span>
                ))}
              </div>
            ) : null}

            {/* 训练集够不够训 GPT-SoVITS：≥1 分钟 + 至少一条 .lab，判定在 voice-sets.js 里 */}
            {sing?.datasets?.sets?.length ? (
              <p className="mt-3 text-[11px] leading-4 text-muted">
                可直接拿去微调的训练集：
                {sing.datasets.sets.filter((ds) => ds.training.gptSovits.ok).length
                  ? sing.datasets.sets
                      .filter((ds) => ds.training.gptSovits.ok)
                      .map((ds) => `${ds.name}（${ds.minutes} 分钟）`)
                      .join('、')
                  : '暂无（要 ≥1 分钟音频 + 同名 .lab）'}
                。完整流程：面板 1A 切音频 → 1B 打 ASR 标注 → 1C 训练 → 1B 推理试听。
              </p>
            ) : null}

            {training?.notes?.length ? (
              <ul className="mt-2 space-y-0.5 text-[11px] leading-4 text-muted">
                {training.notes.map((n) => (
                  <li key={n}>· {n}</li>
                ))}
              </ul>
            ) : null}
          </SectionCard>

          <SectionCard
            icon={AudioLines}
            title="音色服务状态"
            description="RVC 服务运行状态、模型加载情况和操作。RVC 权重在 2026-11-15 重装时被清空，现在说话走角色本音、唱歌走 Seed-VC。"
            actions={
              <div className="flex flex-wrap gap-2">
                <Button variant="ghost" size="sm" onClick={() => void loadRvc()} disabled={rvcLoading}>
                  <RefreshCw className={rvcLoading ? 'animate-spin' : ''} />
                  刷新
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void runService('restart')}
                  disabled={Boolean(servicePending)}
                >
                  {servicePending === 'restart' ? <Loader2 className="animate-spin" /> : <RotateCcw />}
                  保存并重启
                </Button>
                <Button
                  variant="danger-ghost"
                  size="sm"
                  onClick={() => void runService('stop')}
                  disabled={Boolean(servicePending)}
                >
                  {servicePending === 'stop' ? <Loader2 className="animate-spin" /> : <Square />}
                  停止服务
                </Button>
              </div>
            }
          >
            <div
              className={cn(
                'mb-2 flex items-start gap-2.5 rounded-lg border px-3.5 py-3 text-[12px]',
                seedSvc.ok
                  ? 'border-success/20 bg-success-soft/60 text-success'
                  : 'border-border bg-surface-muted/40 text-muted',
              )}
            >
              <span
                className={cn(
                  'mt-1 h-1.5 w-1.5 rounded-full',
                  seedSvc.ok ? 'bg-success' : 'bg-muted',
                )}
              />
              <div>
                <p className="font-medium">Seed-VC 换声服务（3213）{seedSvc.ok ? '运行中' : '未运行'}</p>
                <p className="mt-0.5 text-[10.5px] opacity-80">
                  {seedSvc.ok
                    ? '唱歌换音色走它；转换时会临时把 GPT-SoVITS 让位，转完自动拉回。'
                    : '翻唱会失败；到上面「换声引擎」里启动它（服务本身不占显存）。'}
                </p>
              </div>
            </div>
            <div
              className={cn(
                'flex items-start gap-2.5 rounded-lg border px-3.5 py-3 text-[12px]',
                rvc?.running
                  ? 'border-success/20 bg-success-soft/60 text-success'
                  : 'border-border bg-surface-muted/40 text-muted',
              )}
            >
              <span
                className={cn(
                  'mt-1 h-1.5 w-1.5 rounded-full',
                  rvc?.running ? 'bg-success' : 'bg-muted',
                )}
              />
              <div>
                <p className="font-medium">{statusText(rvc)}</p>
                <p className="mt-0.5 text-[10.5px] opacity-80">
                  {rvc?.running
                    ? `已运行 ${rvc.health?.uptimeSec ?? 0}s · ${rvc.health?.lastError ? `上次错误：${rvc.health.lastError}` : '无错误'}`
                    : '服务未运行；语音会回退或失败。'}
                </p>
              </div>
            </div>
          </SectionCard>
          </div>

          <FloatingSaveBar
            dirty={dirty}
            saving={settings.saveState === 'saving'}
            disabled={invalid}
            errorText={invalid ? `有 ${Object.keys(errors).length} 项参数需要修正` : null}
            saveLabel="保存声音设置"
            onSave={() => void save()}
            onDiscard={() => setDraft(JSON.parse(baseline) as AudioConfig)}
          />
        </div>
      </div>
    </div>
  );
}
