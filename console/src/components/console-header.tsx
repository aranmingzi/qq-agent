import { memo, useEffect, useState } from 'react';
import {
  ChevronDown,
  Cpu,
  Eye,
  EyeOff,
  Menu,
  Pause,
  Play,
  Power,
  RefreshCw,
  Search,
  ShieldAlert,
  Wifi,
  WifiOff,
} from 'lucide-react';
import type { AppStatus, CacheStats } from '@/types';
import { api } from '@/lib/api';
import { hasWinTitleBarOverlay } from '@/lib/desktop';
import { formatNumber, formatPercent, formatTokens } from '@/lib/format';
import { titleForPath } from '@/lib/navigation';
import { cn } from '@/lib/utils';
import { useConsoleMode } from '@/providers/console-mode-provider';
import { useNavigationGuard } from '@/providers/navigation-guard-provider';
import { useGlobalPrivacy } from '@/providers/privacy-provider';
import { useRealtime } from '@/providers/realtime-provider';
import { useToast } from '@/providers/toast-provider';
import { Button } from '@/components/ui/button';
import { Tooltip } from '@/components/ui/tooltip';
import { ConfirmDialog } from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

interface ConsoleHeaderProps {
  path: string;
  status: AppStatus | null;
  statusLoading: boolean;
  statusError: string | null;
  onOpenSidebar: () => void;
  onOpenCommandPalette: () => void;
  onRefreshStatus: () => void;
  restartOpen: boolean;
  onRestartOpenChange: (open: boolean) => void;
  pauseOpen: boolean;
  onPauseOpenChange: (open: boolean) => void;
}

function ConsoleHeaderInner({
  path,
  status,
  statusLoading,
  statusError,
  onOpenSidebar,
  onOpenCommandPalette,
  onRefreshStatus,
  restartOpen,
  onRestartOpenChange,
  pauseOpen,
  onPauseOpenChange,
}: ConsoleHeaderProps) {
  const { mode, changeMode } = useConsoleMode();
  const { enabled: privacyEnabled, toggle: togglePrivacy, maskName, maskId } = useGlobalPrivacy();
  const { connectionState } = useRealtime();
  const { requestNavigation } = useNavigationGuard();
  const toast = useToast();

  const [paused, setPaused] = useState(status?.paused ?? false);
  const [pending, setPending] = useState(false);
  const { title, section } = titleForPath(path);
  const TitleTag = path === '/' || path.startsWith('/chats') ? 'h1' : 'p';
  const winOverlay = hasWinTitleBarOverlay();

  useEffect(() => {
    setPaused(status?.paused ?? false);
  }, [status?.paused]);

  const connected = status?.onebot.connected ?? false;
  const accountOnline = status?.onebot.account.online;
  const account = status?.onebot.self;
  const usage = status?.usage;
  const model = status?.orchestrator.model || '未配置模型';

  // 7 天缓存命中率仅在空闲后轻量加载，收进状态胶囊弹层中查看
  const [cache, setCache] = useState<CacheStats | null>(null);
  useEffect(() => {
    if (mode !== 'live') return;
    let alive = true;
    const run = () => {
      api
        .cacheStats(7)
        .then((stats) => {
          if (alive) setCache(stats);
        })
        .catch(() => {});
    };
    const idle = window.requestIdleCallback?.(run, { timeout: 4000 });
    const timer = idle === undefined ? window.setTimeout(run, 1500) : null;
    return () => {
      alive = false;
      if (idle !== undefined) window.cancelIdleCallback?.(idle);
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [mode]);

  const togglePause = async () => {
    if (mode === 'demo') {
      setPaused((value) => !value);
      onPauseOpenChange(false);
      toast({
        title: paused ? '演示模式：已恢复' : '演示模式：已暂停',
        description: '仅切换本地演示状态，未调用真实后端。',
        variant: 'info',
      });
      return;
    }

    setPending(true);
    try {
      await api.pause(!paused);
      setPaused((value) => !value);
      onPauseOpenChange(false);
      toast({
        title: paused ? '已恢复自动回复' : '已让 TA 暂停休息',
        description: paused ? '新消息将恢复正常处理。' : '正在运行的任务不受影响，可随时一键恢复。',
        variant: 'success',
      });
      onRefreshStatus();
    } catch (error) {
      toast({
        title: '操作失败',
        description: error instanceof Error ? error.message : '请稍后重试',
        variant: 'error',
      });
    } finally {
      setPending(false);
    }
  };

  const restart = async () => {
    onRestartOpenChange(false);
    if (mode === 'demo') {
      toast({
        title: '演示模式不执行重启',
        description: '切回本地服务后即可执行重启。',
        variant: 'info',
      });
      return;
    }
    setPending(true);
    try {
      await api.restart();
      toast({
        title: '正在重启 QQ Agent',
        description: '连接会短暂断开几秒，随后自动恢复。',
        variant: 'success',
      });
    } catch (error) {
      toast({
        title: '重启失败',
        description: error instanceof Error ? error.message : '请稍后重试',
        variant: 'error',
      });
    } finally {
      setPending(false);
    }
  };

  const statusTone = statusError
    ? 'danger'
    : paused
      ? 'warning'
      : connected && accountOnline !== false
        ? 'success'
        : 'warning';

  const statusLabel = statusError
    ? '服务异常'
    : paused
      ? '已暂停'
      : connected && accountOnline !== false
        ? '运行正常'
        : connected
          ? 'QQ 离线'
          : '未连 QQ';

  return (
    <>
      <header
        className={cn(
          'app-drag-region z-30 flex h-[52px] shrink-0 items-center gap-2.5 border-b border-border/80 bg-background px-4 lg:px-5',
          winOverlay && 'pr-[148px]',
        )}
      >
        <Button
          variant="ghost"
          size="icon"
          className="app-no-drag md:hidden"
          onClick={onOpenSidebar}
          aria-label="打开导航"
        >
          <Menu />
        </Button>

        <div className="flex min-w-0 items-baseline gap-2">
          <TitleTag className="truncate text-[14.5px] font-semibold tracking-[-0.01em] text-foreground">
            {title}
          </TitleTag>
          <span className="hidden truncate text-[11.5px] text-muted/85 sm:inline">{section}</span>
        </div>

        <div className="app-no-drag ml-auto flex min-w-0 items-center gap-1.5 sm:gap-2">
          {/* Ctrl+K 快捷命令入口 */}
          <button
            type="button"
            onClick={onOpenCommandPalette}
            className="focus-ring hidden h-8 items-center gap-2 rounded-lg border border-border/80 bg-surface/80 px-2.5 text-[12px] text-muted transition-colors hover:border-border-strong hover:bg-surface hover:text-foreground lg:flex"
            aria-label="打开快捷跳转面板"
          >
            <Search className="h-3.5 w-3.5" />
            <span>快速跳转…</span>
            <kbd className="rounded border border-border bg-surface-muted px-1 py-0.5 font-mono text-[10px] leading-none text-muted">
              Ctrl K
            </kbd>
          </button>

          {/* 精简运行状态胶囊（点击展开完整详情与维护操作） */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="focus-ring flex h-8 items-center gap-1.5 rounded-lg border border-border/80 bg-surface px-2.5 text-[12px] font-medium text-foreground shadow-card transition-colors hover:border-border-strong hover:bg-surface-muted/70"
                aria-label="查看运行状态与快捷控制"
              >
                {statusLoading ? (
                  <RefreshCw className="h-3.5 w-3.5 animate-spin text-muted" />
                ) : (
                  <span
                    className={cn(
                      'h-2 w-2 rounded-full',
                      statusTone === 'success'
                        ? 'bg-success'
                        : statusTone === 'danger'
                          ? 'bg-danger'
                          : 'bg-warning',
                    )}
                    aria-hidden="true"
                  />
                )}
                <span className="hidden sm:inline">{statusLabel}</span>
                <ChevronDown className="h-3 w-3 text-muted" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-72 p-2">
              <div className="rounded-lg bg-surface-muted/70 p-2.5 text-[12px]">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-foreground">
                    {account ? maskName(account.nickname, 'account') : '尚未登录 QQ'}
                  </span>
                  <span
                    className={cn(
                      'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium',
                      connected && accountOnline !== false
                        ? 'bg-success-soft text-success'
                        : 'bg-warning-soft text-warning',
                    )}
                  >
                    {connected && accountOnline !== false ? (
                      <Wifi className="h-3 w-3" />
                    ) : (
                      <WifiOff className="h-3 w-3" />
                    )}
                    {connected && accountOnline !== false ? '已在线' : '未连接'}
                  </span>
                </div>
                {account ? (
                  <p className="mt-0.5 font-mono text-[11px] text-muted">
                    QQ {maskId(account.userId)}
                  </p>
                ) : null}

                <div className="mt-2.5 space-y-1.5 border-t border-border/70 pt-2 text-[11.5px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 text-muted">
                      <Cpu className="h-3 w-3" />
                      当前模型
                    </span>
                    <span className="max-w-[150px] truncate font-mono text-foreground">{model}</span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted">今日回复</span>
                    <span className="tabular-nums text-foreground">
                      {usage ? `${formatNumber(usage.runs)} 次 · ${formatTokens(usage.totalTokens)}` : '—'}
                    </span>
                  </div>
                  {cache ? (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-muted">近 7 天缓存命中</span>
                      <span className="tabular-nums text-success">
                        {formatPercent(cache.overall.hitRate)}
                      </span>
                    </div>
                  ) : null}
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted">实时通道</span>
                    <span className="text-foreground">
                      {connectionState === 'connected'
                        ? '实时事件已连接'
                        : connectionState === 'demo'
                          ? '本地演示快照'
                          : '轮询兜底中'}
                    </span>
                  </div>
                </div>
              </div>

              <DropdownMenuSeparator className="my-1.5" />

              <DropdownMenuItem onSelect={onRefreshStatus}>
                <RefreshCw className="h-3.5 w-3.5 text-muted" />
                立即刷新状态
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => requestNavigation('/settings/health')}>
                <ShieldAlert className="h-3.5 w-3.5 text-muted" />
                运行体检与诊断
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => onRestartOpenChange(true)}>
                <Power className="h-3.5 w-3.5 text-muted" />
                重启 QQ Agent
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          {/* 全局一键隐私 / 录屏模式 */}
          <Tooltip
            content={
              privacyEnabled
                ? '隐私 / 录屏模式已开启（Ctrl+Shift+P 点击关闭）'
                : '开启隐私 / 录屏模式：一键脱敏群名、QQ 号与聊天内容（Ctrl+Shift+P）'
            }
          >
            <Button
              variant={privacyEnabled ? 'subtle' : 'ghost'}
              size="sm"
              onClick={togglePrivacy}
              aria-pressed={privacyEnabled}
              aria-label={privacyEnabled ? '关闭隐私模式' : '开启隐私模式'}
              className={cn(
                'h-8 gap-1.5 px-2.5',
                privacyEnabled &&
                  'border border-accent/30 bg-accent-soft text-accent hover:bg-accent-soft/80',
              )}
            >
              {privacyEnabled ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              <span className="hidden xl:inline">{privacyEnabled ? '隐私中' : '隐私'}</span>
            </Button>
          </Tooltip>

          {/* 暂停 / 恢复 主控按钮 */}
          <Button
            variant={paused ? 'primary' : 'outline'}
            size="sm"
            onClick={() => (paused ? void togglePause() : onPauseOpenChange(true))}
            disabled={pending}
            aria-label={paused ? '恢复机器人' : '暂停机器人'}
            className="h-8 gap-1.5 px-2.5"
          >
            {pending ? (
              <RefreshCw className="h-3.5 w-3.5 animate-spin" />
            ) : paused ? (
              <Play className="h-3.5 w-3.5" />
            ) : (
              <Pause className="h-3.5 w-3.5" />
            )}
            <span className="hidden sm:inline">{paused ? '恢复' : '暂停'}</span>
          </Button>
        </div>
      </header>

      {/* 隐私模式或演示模式激活时的极细柔和横条，确保状态一目了然且不抢主内容 */}
      {privacyEnabled || mode === 'demo' ? (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-accent-soft/75 px-4 py-1.5 text-[11.5px] text-foreground lg:px-5">
          <div className="flex items-center gap-2">
            {privacyEnabled ? (
              <span className="inline-flex items-center gap-1.5 font-medium text-accent">
                <EyeOff className="h-3.5 w-3.5" />
                隐私 / 录屏模式已开启：群名、昵称、QQ 号与聊天内容已自动脱敏
              </span>
            ) : null}
            {privacyEnabled && mode === 'demo' ? <span className="text-muted">·</span> : null}
            {mode === 'demo' ? (
              <span className="text-muted">当前为演示数据模式（不会改动真实配置）</span>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            {mode === 'demo' ? (
              <button
                type="button"
                onClick={() => void changeMode('live')}
                className="font-medium text-foreground underline underline-offset-2 hover:text-accent"
              >
                切回本地服务
              </button>
            ) : null}
            {privacyEnabled ? (
              <button
                type="button"
                onClick={togglePrivacy}
                className="font-medium text-accent underline underline-offset-2 hover:text-accent-strong"
              >
                退出隐私模式
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      <ConfirmDialog
        open={pauseOpen}
        onOpenChange={onPauseOpenChange}
        title="让 TA 暂时休息？"
        description={
          <>
            暂停后不会再处理新的 QQ 消息，正在进行中的回复和点歌任务不受影响，随时可以一键恢复。
            {mode === 'demo' ? '（当前为演示模式，仅切换本地状态）' : ''}
          </>
        }
        confirmLabel="暂停回复"
        tone="danger"
        loading={pending}
        onConfirm={togglePause}
      />

      <ConfirmDialog
        open={restartOpen}
        onOpenChange={onRestartOpenChange}
        title="重启 QQ Agent？"
        description="会重新拉起本地服务与 QQ 连接，正在处理的消息可能中断，控制台会在几秒后自动恢复连接。"
        confirmLabel="立即重启"
        tone="danger"
        loading={pending}
        onConfirm={restart}
      />
    </>
  );
}

export const ConsoleHeader = memo(ConsoleHeaderInner);
