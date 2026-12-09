import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  AudioLines,
  CheckCircle2,
  Heart,
  MessagesSquare,
  Mic,
  Music2,
  PhoneIncoming,
  Sparkles,
} from 'lucide-react';
import type { AppStatus, HomeSummary } from '@/types';
import { MoodBadge } from '@/components/mood-badge';
import { SensitiveAvatar, SensitiveText } from '@/components/sensitive-text';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { OnboardingWizard } from '@/features/home/onboarding-wizard';
import { api } from '@/lib/api';
import { formatNumber, formatTokens, relativeTime } from '@/lib/format';
import { cn } from '@/lib/utils';
import { useConsoleMode } from '@/providers/console-mode-provider';
import { useNavigationGuard } from '@/providers/navigation-guard-provider';
import { useRealtimeEvent } from '@/providers/realtime-provider';

interface HomePageProps {
  status: AppStatus | null;
  onRefreshStatus: () => void;
}

function demoHomeSummary(status: AppStatus | null): HomeSummary {
  return {
    botName: status?.onebot.self?.nickname || '小桃',
    roleSummary: '说话自然接地气、带点俏皮与吐槽感，会记住群里大家的梗，偶尔也会主动发语音和唱歌。',
    qq: {
      connected: true,
      online: true,
      userId: status?.onebot.self?.userId || '1008611',
      nickname: status?.onebot.self?.nickname || '小桃',
      avatarUrl: '',
    },
    onboarding: {
      qqLoggedIn: true,
      modelConfigured: true,
      allowlistConfigured: true,
      personaConfigured: true,
      ready: true,
    },
    moods: [
      { chatKey: 'group:1001', chatName: '周末摸鱼小队', label: '开心', score: 0.72, lastInteractionAt: Date.now() - 180_000, unread: 2 },
      { chatKey: 'private:2002', chatName: '阿哲', label: '放松', score: 0.45, lastInteractionAt: Date.now() - 1_200_000, unread: 0 },
    ],
    activeJobs: [],
    recentJobs: [],
    counts: {
      pendingMemes: 3,
      pendingSends: 0,
      riskHigh: 0,
      riskMedium: 0,
      allowedGroups: 2,
      allowedFriends: 5,
      allowAllGroups: false,
      allowAllFriends: true,
    },
    voice: {
      ttsEnabled: true,
      singEnabled: true,
      gsvVoice: '默认角色音色',
    },
  };
}

export function HomePage({ status, onRefreshStatus }: HomePageProps) {
  const { mode } = useConsoleMode();
  const { requestNavigation } = useNavigationGuard();

  const [summary, setSummary] = useState<HomeSummary | null>(
    mode === 'demo' ? demoHomeSummary(status) : null,
  );
  const [loading, setLoading] = useState(mode === 'live');
  const [wizardDismissed, setWizardDismissed] = useState(false);

  const loadSummary = useCallback(
    async (quiet = false) => {
      if (mode === 'demo') {
        setSummary(demoHomeSummary(status));
        setLoading(false);
        return;
      }
      if (!quiet) setLoading(true);
      try {
        const next = await api.homeSummary();
        setSummary(next);
      } catch {
        // 回落到基础 status，不阻断首页渲染
      } finally {
        setLoading(false);
      }
    },
    [mode, status],
  );

  useEffect(() => {
    void loadSummary();
  }, [mode]); // eslint-disable-line react-hooks/exhaustive-deps

  // 实时事件驱动：连接变化、新聊天、点歌进度变动时无感刷新首页
  useRealtimeEvent(
    [
      'status',
      'onebot-status',
      'onebot-health',
      'session-end',
      'chat-update',
      'job.queued',
      'job.started',
      'job.stage',
      'job.progress',
      'job.done',
      'job.failed',
      'job.canceled',
    ],
    () => {
      if (mode !== 'live') return;
      void loadSummary(true);
    },
  );

  const paused = status?.paused ?? false;
  const connected = summary?.qq.online ?? (status?.onebot.connected && status.onebot.account.online !== false);
  const runningCount = status?.orchestrator.running?.length ?? 0;
  const botName = summary?.botName || status?.onebot.self?.nickname || 'QQ Agent';
  const latestMood = summary?.moods?.[0] ?? null;

  const readyCount = summary
    ? [
        summary.onboarding.qqLoggedIn,
        summary.onboarding.modelConfigured,
        summary.onboarding.allowlistConfigured,
      ].filter(Boolean).length
    : 0;

  const needsSetup = Boolean(summary && !summary.onboarding.ready);

  const statusSentence = paused
    ? '现在正在休息，不会自动回复群消息，但你随时可以跟 TA 语音聊天。'
    : runningCount > 0
      ? '正在思考并回复一条新消息…'
      : connected
        ? `已连上 QQ 并随时待命 · 今日已陪伴回复 ${formatNumber(status?.usage.runs ?? 0)} 次`
        : '还没连上 QQ，按下方引导扫个码，几分钟就能开始陪你聊天。';

  const attentionCount =
    (summary?.counts.pendingMemes ?? 0) +
    (summary?.counts.pendingSends ?? 0) +
    (summary?.counts.riskHigh ?? 0);

  return (
    <div className="scrollbar-thin h-full overflow-y-auto px-4 py-5 lg:px-8 lg:py-7">
      <div className="mx-auto max-w-5xl space-y-5 animate-slide-up">
        {/* 1. 伴侣主角卡（清爽暖纸 + 柔暖角色微光） */}
        <section className="companion-aura relative overflow-hidden rounded-2xl border border-border bg-surface p-5 shadow-card sm:p-6">
          <div className="flex flex-col gap-5 md:flex-row md:items-center md:justify-between">
            <div className="flex items-start gap-4">
              <div className="relative shrink-0">
                <SensitiveAvatar
                  src={summary?.qq.avatarUrl || undefined}
                  name={botName}
                  stableKey={summary?.qq.userId || botName}
                  kind="account"
                  size="lg"
                  className="h-14 w-14 text-[18px] ring-2 ring-accent/20"
                />
                <span
                  className={cn(
                    'absolute -bottom-0.5 -right-0.5 h-3.5 w-3.5 rounded-full border-2 border-surface',
                    paused
                      ? 'bg-warning'
                      : runningCount > 0
                        ? 'bg-accent animate-pulse'
                        : connected
                          ? 'bg-success'
                          : 'bg-muted/50',
                  )}
                  aria-hidden="true"
                />
              </div>

              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="truncate text-[21px] font-semibold tracking-[-0.02em] text-foreground">
                    <SensitiveText value={botName} stableKey={summary?.qq.userId} kind="account" />
                  </h2>
                  {latestMood ? (
                    <MoodBadge
                      mood={{
                        label: latestMood.label,
                        score: latestMood.score,
                        lastInteractionAt: latestMood.lastInteractionAt,
                        lastUpdatedAt: latestMood.lastInteractionAt,
                        decayStage: 0,
                      }}
                    />
                  ) : null}
                </div>
                <p className="mt-1 text-[13px] text-foreground/85">{statusSentence}</p>
                {summary?.roleSummary ? (
                  <p className="mt-1.5 line-clamp-1 max-w-2xl text-[12px] text-muted">
                    {summary.roleSummary}
                  </p>
                ) : null}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2.5 md:shrink-0">
              <Button
                variant="primary"
                onClick={() => requestNavigation('/voice')}
                className="gap-2 bg-accent text-accent-foreground shadow-card hover:bg-accent-strong"
              >
                <AudioLines className="h-4 w-4" />
                语音通话
              </Button>
              <Button variant="outline" onClick={() => requestNavigation('/voice/qq-call')} className="gap-1.5">
                <PhoneIncoming className="h-3.5 w-3.5 text-muted" />
                QQ 接电话
              </Button>
              <Button variant="ghost" onClick={() => requestNavigation('/persona')} className="gap-1.5">
                <Sparkles className="h-3.5 w-3.5 text-accent" />
                换人设
              </Button>
            </div>
          </div>
        </section>

        {/* 2. 新手 3 步开机引导（全部就绪后自动隐藏，不打扰日常陪伴） */}
        {needsSetup && summary ? (
          wizardDismissed ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-accent/25 bg-accent-soft/45 px-4 py-3">
              <div className="flex items-center gap-2.5 text-[13px]">
                <Sparkles className="h-4 w-4 text-accent" />
                <span className="font-medium text-foreground">
                  开机准备已完成 {readyCount}/3 步
                </span>
                <span className="hidden text-muted sm:inline">
                  — 补完剩余步骤即可开始在 QQ 里自动陪伴
                </span>
              </div>
              <Button size="sm" variant="outline" onClick={() => setWizardDismissed(false)}>
                继续引导
              </Button>
            </div>
          ) : (
            <OnboardingWizard
              summary={summary}
              onRefresh={() => {
                onRefreshStatus();
                void loadSummary(true);
              }}
              onDismiss={() => setWizardDismissed(true)}
            />
          )
        ) : null}

        {/* 3. 实时点歌 / 翻唱进度条（仅在有任务排队或合成时出现） */}
        {summary && summary.activeJobs.length > 0 ? (
          <section className="rounded-2xl border border-accent/25 bg-surface p-4 shadow-card">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-accent-soft text-accent">
                  <Music2 className="h-4.5 w-4.5 animate-breathe" />
                </span>
                <div>
                  <p className="text-[13.5px] font-semibold text-foreground">
                    正在准备翻唱：{summary.activeJobs[0].title || summary.activeJobs[0].song || '点歌任务'}
                  </p>
                  <p className="text-[12px] text-muted">
                    {summary.activeJobs[0].stage || '合成处理中'}
                    {summary.activeJobs.length > 1 ? ` · 后面还有 ${summary.activeJobs.length - 1} 首排队` : ''}
                  </p>
                </div>
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={() => requestNavigation('/voice/studio')}
                className="gap-1"
              >
                查看队列
                <ArrowRight className="h-3.5 w-3.5" />
              </Button>
            </div>
            {typeof summary.activeJobs[0].progress === 'number' ? (
              <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-surface-muted">
                <div
                  className="h-full rounded-full bg-accent transition-all duration-300"
                  style={{ width: `${Math.max(4, Math.min(100, Math.round(summary.activeJobs[0].progress * 100)))}%` }}
                />
              </div>
            ) : null}
          </section>
        ) : null}

        {/* 4. 三联伴侣动态卡片 */}
        {loading && !summary ? (
          <div className="grid gap-4 lg:grid-cols-3">
            <Skeleton className="h-48 rounded-2xl" />
            <Skeleton className="h-48 rounded-2xl" />
            <Skeleton className="h-48 rounded-2xl" />
          </div>
        ) : (
          <div className="grid gap-4 lg:grid-cols-3">
            {/* 卡 A：最近互动与情绪 */}
            <section className="flex flex-col rounded-2xl border border-border bg-surface p-5 shadow-card">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Heart className="h-4 w-4 text-accent" />
                  <h3 className="text-[14px] font-semibold text-foreground">最近互动</h3>
                </div>
                <button
                  type="button"
                  onClick={() => requestNavigation('/chats')}
                  className="text-[12px] text-muted transition-colors hover:text-foreground"
                >
                  全部动态 →
                </button>
              </div>

              <div className="mt-3.5 flex-1 space-y-2">
                {summary && summary.moods.length > 0 ? (
                  summary.moods.map((m) => (
                    <button
                      key={m.chatKey}
                      type="button"
                      onClick={() => requestNavigation('/chats')}
                      className="focus-ring flex w-full items-center justify-between gap-2.5 rounded-xl bg-surface-muted/55 px-3 py-2 text-left transition-colors hover:bg-surface-muted"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-[13px] font-medium text-foreground">
                          <SensitiveText
                            value={m.chatName}
                            stableKey={m.chatKey}
                            kind={m.chatKey.startsWith('group:') ? 'group' : 'friend'}
                          />
                        </p>
                        <p className="text-[11px] text-muted">
                          {m.lastInteractionAt ? relativeTime(m.lastInteractionAt) : '近期互动'}
                        </p>
                      </div>
                      <span className="shrink-0 rounded-full bg-surface px-2 py-0.5 text-[11px] font-medium text-foreground ring-1 ring-border">
                        {m.label}
                      </span>
                    </button>
                  ))
                ) : (
                  <div className="flex h-full min-h-[120px] flex-col items-center justify-center rounded-xl border border-dashed border-border/80 px-4 py-5 text-center">
                    <MessagesSquare className="h-5 w-5 text-muted/60" />
                    <p className="mt-2 text-[12.5px] text-muted">聊上几句后，这里会记录 TA 在各群的心情</p>
                  </div>
                )}
              </div>
            </section>

            {/* 卡 B：待你留意的小事 */}
            <section className="flex flex-col rounded-2xl border border-border bg-surface p-5 shadow-card">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Sparkles className="h-4 w-4 text-accent" />
                  <h3 className="text-[14px] font-semibold text-foreground">待处理小事</h3>
                </div>
                {attentionCount > 0 ? (
                  <span className="rounded-full bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent">
                    {attentionCount} 项
                  </span>
                ) : null}
              </div>

              <div className="mt-3.5 flex-1 space-y-2">
                {(summary?.counts.pendingMemes ?? 0) > 0 ? (
                  <button
                    type="button"
                    onClick={() => requestNavigation('/persona/memes')}
                    className="focus-ring flex w-full items-center justify-between gap-2 rounded-xl bg-accent-soft/50 px-3 py-2.5 text-left transition-colors hover:bg-accent-soft"
                  >
                    <div>
                      <p className="text-[13px] font-medium text-foreground">
                        {summary?.counts.pendingMemes} 个新群梗等你确认
                      </p>
                      <p className="text-[11px] text-muted">确认后 TA 才会记住并在聊天里用</p>
                    </div>
                    <ArrowRight className="h-4 w-4 shrink-0 text-accent" />
                  </button>
                ) : null}

                {(summary?.counts.pendingSends ?? 0) > 0 ? (
                  <button
                    type="button"
                    onClick={() => requestNavigation('/settings/health')}
                    className="focus-ring flex w-full items-center justify-between gap-2 rounded-xl bg-warning-soft px-3 py-2.5 text-left transition-colors hover:opacity-90"
                  >
                    <div className="flex items-center gap-2">
                      <AlertTriangle className="h-4 w-4 shrink-0 text-warning" />
                      <div>
                        <p className="text-[13px] font-medium text-foreground">
                          {summary?.counts.pendingSends} 条消息发送状态待确认
                        </p>
                        <p className="text-[11px] text-muted">前往运行体检查看</p>
                      </div>
                    </div>
                    <ArrowRight className="h-4 w-4 shrink-0 text-warning" />
                  </button>
                ) : null}

                {(summary?.counts.riskHigh ?? 0) > 0 ? (
                  <button
                    type="button"
                    onClick={() => requestNavigation('/settings/health')}
                    className="focus-ring flex w-full items-center justify-between gap-2 rounded-xl bg-danger-soft px-3 py-2.5 text-left transition-colors hover:opacity-90"
                  >
                    <div className="flex items-center gap-2">
                      <AlertTriangle className="h-4 w-4 shrink-0 text-danger" />
                      <div>
                        <p className="text-[13px] font-medium text-foreground">
                          发现 {summary?.counts.riskHigh} 项风控建议
                        </p>
                        <p className="text-[11px] text-muted">建议检查频率与防刷屏设置</p>
                      </div>
                    </div>
                    <ArrowRight className="h-4 w-4 shrink-0 text-danger" />
                  </button>
                ) : null}

                {attentionCount === 0 ? (
                  <div className="flex h-full min-h-[120px] flex-col items-center justify-center rounded-xl bg-success-soft/45 px-4 py-5 text-center">
                    <CheckCircle2 className="h-6 w-6 text-success" />
                    <p className="mt-2 text-[13px] font-medium text-foreground">一切顺畅安心</p>
                    <p className="mt-0.5 text-[11.5px] text-muted">没有卡住的发送、风控告警或待审群梗</p>
                  </div>
                ) : null}
              </div>
            </section>

            {/* 卡 C：声音与今日活跃 */}
            <section className="flex flex-col rounded-2xl border border-border bg-surface p-5 shadow-card">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Mic className="h-4 w-4 text-accent" />
                  <h3 className="text-[14px] font-semibold text-foreground">声音与活跃</h3>
                </div>
                <button
                  type="button"
                  onClick={() => requestNavigation('/voice/studio')}
                  className="text-[12px] text-muted transition-colors hover:text-foreground"
                >
                  声音设置 →
                </button>
              </div>

              <div className="mt-3.5 space-y-2.5 text-[12.5px]">
                <div className="flex items-center justify-between rounded-xl bg-surface-muted/55 px-3 py-2">
                  <span className="text-muted">今日回复 / 消耗</span>
                  <span className="font-medium tabular-nums text-foreground">
                    {formatNumber(status?.usage.runs ?? 0)} 次 · {formatTokens(status?.usage.totalTokens ?? 0)}
                  </span>
                </div>
                <div className="flex items-center justify-between rounded-xl bg-surface-muted/55 px-3 py-2">
                  <span className="text-muted">允许聊天的范围</span>
                  <button
                    type="button"
                    onClick={() => requestNavigation('/settings/chat')}
                    className="font-medium text-foreground hover:text-accent"
                  >
                    {summary?.counts.allowAllGroups
                      ? '所有群'
                      : `${summary?.counts.allowedGroups ?? 0} 个群`}
                    {' · '}
                    {summary?.counts.allowAllFriends
                      ? '所有好友'
                      : `${summary?.counts.allowedFriends ?? 0} 位好友`}
                  </button>
                </div>
                <div className="flex items-center justify-between rounded-xl bg-surface-muted/55 px-3 py-2">
                  <span className="text-muted">发语音 / 翻唱</span>
                  <span className="font-medium text-foreground">
                    {summary?.voice.ttsEnabled ? '发语音已开' : '仅文字'} ·{' '}
                    {summary?.voice.singEnabled ? '翻唱已开' : '翻唱关闭'}
                  </span>
                </div>
              </div>
            </section>
          </div>
        )}
      </div>
    </div>
  );
}
