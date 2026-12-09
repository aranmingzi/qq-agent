import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ExternalLink,
  FolderOpen,
  Loader2,
  LogIn,
  Power,
  RefreshCw,
  Terminal,
  Waypoints,
} from 'lucide-react';
import type { AppStatus, SnowLumaLogLine } from '@/types';
import { api } from '@/lib/api';
import { demoLogs } from '@/lib/demo-data';
import { cn, sleep } from '@/lib/utils';
import { useConsoleMode } from '@/providers/console-mode-provider';
import { useGlobalPrivacy } from '@/providers/privacy-provider';
import { useRealtimeEvent } from '@/providers/realtime-provider';
import { useToast } from '@/providers/toast-provider';
import { PageHeader } from '@/components/page-header';
import { SectionCard } from '@/components/section-card';
import { LogViewer } from '@/features/snowluma/log-viewer';
import { SnowLumaLoginPanel } from '@/features/snowluma/login-panel';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';

interface SnowLumaPageProps {
  status: AppStatus | null;
  onRefreshStatus: () => void;
}

function StatusRow({
  label,
  value,
  detail,
  tone,
  dot = true,
}: {
  label: string;
  value: string;
  detail?: string;
  tone: 'success' | 'warning' | 'neutral';
  /**
   * 这一行右边是"状态"还是"标签"。
   * 状态（运行中/已连接）用小圆点，颜色本身有意义；
   * 标签（本机/另一台机器这类位置属性）不能用圆点——灰点会被读成"未连接/未知"，
   * 明明一切正常，看着像出了故障。
   */
  dot?: boolean;
}) {
  return (
    <div className="flex items-start justify-between gap-4 border-b border-border/70 py-2.5 last:border-b-0">
      <div className="min-w-0">
        <p className="text-[12px] font-medium text-foreground">{label}</p>
        {detail ? <p className="mt-0.5 break-all text-[10.5px] leading-4 text-muted">{detail}</p> : null}
      </div>
      <span className="flex shrink-0 items-center gap-1.5 text-[11.5px]">
        {dot ? (
          <span
            className={cn(
              'h-1.5 w-1.5 rounded-full',
              tone === 'success' ? 'bg-success' : tone === 'warning' ? 'bg-warning' : 'bg-muted/60',
            )}
            aria-hidden="true"
          />
        ) : null}
        <span
          className={cn(
            dot
              ? tone === 'success'
                ? 'text-success'
                : tone === 'warning'
                  ? 'text-warning'
                  : 'text-muted'
              : 'rounded-full border border-border bg-surface-muted/60 px-2 py-0.5 text-[10.5px] text-muted',
          )}
        >
          {value}
        </span>
      </span>
    </div>
  );
}

export function SnowLumaPage({ status, onRefreshStatus }: SnowLumaPageProps) {
  const { mode } = useConsoleMode();
  const { maskName, maskId } = useGlobalPrivacy();
  const toast = useToast();
  const [logs, setLogs] = useState<SnowLumaLogLine[]>([]);
  const [logPhase, setLogPhase] = useState<'loading' | 'ready' | 'error'>('loading');
  const [logError, setLogError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [actionPending, setActionPending] = useState(false);
  const [stopOpen, setStopOpen] = useState(false);

  const loadLogs = async (quiet = false) => {
    if (!quiet) setLogPhase('loading');
    else setRefreshing(true);
    try {
      let next: SnowLumaLogLine[];
      if (mode === 'demo') {
        await sleep(150);
        next = demoLogs;
      } else {
        next = await api.snowlumaLogs();
      }
      setLogs(next);
      setLogPhase('ready');
      setLogError(null);
    } catch (error) {
      setLogPhase('error');
      setLogError(error instanceof Error ? error.message : '日志读取失败');
    } finally {
      setRefreshing(false);
    }
  };

  useEffect(() => {
    void loadLogs();
  }, [mode]); // eslint-disable-line react-hooks/exhaustive-deps

  // 接入实时 SSE 日志与状态推送，兜底轮询放宽到 20 秒
  useRealtimeEvent('snowluma-log', (payload) => {
    if (mode !== 'live') return;
    const text = typeof payload.text === 'string' ? payload.text : '';
    if (!text) return;
    const at = typeof payload.at === 'number' ? payload.at : Date.now();
    const rawStream = String(payload.stream ?? '');
    const level: SnowLumaLogLine['level'] = /error|fatal|exception|失败|报错/i.test(text)
      ? 'error'
      : /warn|警告/i.test(text)
        ? 'warn'
        : rawStream === 'stderr' && !/info|ok|ready|启动/i.test(text)
          ? 'warn'
          : 'info';
    setLogs((prev) => [
      ...prev.slice(-399),
      { id: `sse-${at}-${prev.length}`, at, level, text },
    ]);
    setLogPhase('ready');
  });

  useRealtimeEvent(['snowluma-status', 'onebot-status', 'onebot-health'], () => {
    if (mode !== 'live') return;
    onRefreshStatus();
  });

  useEffect(() => {
    if (mode !== 'live') return;
    const timer = window.setInterval(() => void loadLogs(true), 20_000);
    return () => window.clearInterval(timer);
  }, [mode]);

  const runAction = async (action: 'start' | 'stop' | 'folder') => {
    if (mode === 'demo') {
      setStopOpen(false);
      toast({
        title: '演示模式不执行网关操作',
        description: '启动、关闭与打开文件夹会调用本地 Electron/Node 服务，演示模式不会触发。',
        variant: 'info',
      });
      return;
    }
    setActionPending(true);
    try {
      if (action === 'start') await api.launchSnowluma();
      if (action === 'stop') await api.stopSnowluma();
      if (action === 'folder') await api.openSnowlumaFolder();
      setStopOpen(false);
      toast({
        title:
          action === 'start' ? '已请求启动 SnowLuma' : action === 'stop' ? '已请求关闭 SnowLuma' : '已打开程序目录',
        description: '状态会在几秒内更新，日志会自动刷新。',
        variant: 'success',
      });
      onRefreshStatus();
      window.setTimeout(() => void loadLogs(true), 800);
    } catch (error) {
      toast({
        title: '操作失败',
        description: error instanceof Error ? error.message : '请稍后重试',
        variant: 'error',
      });
    } finally {
      setActionPending(false);
    }
  };

  const connected = status?.onebot.connected ?? false;
  const online = status?.onebot.account.online;
  const running = status?.snowluma.running ?? false;
  const remote = status?.snowluma.remote ?? false;
  const account = status?.onebot.self;

  return (
    <div className="scrollbar-thin h-full overflow-y-auto">
      <div className="mx-auto max-w-[1180px] px-4 py-5 sm:px-6 lg:px-8 lg:py-7">
        <PageHeader
          eyebrow="偏好与连接"
          title="QQ 账号与连接"
          description="扫码、快速登录或账号密码登录 QQ；下方可查看本地连接服务（SnowLuma）状态与排障日志。"
          actions={
            <div className="flex items-center gap-2">
              <Badge variant={mode === 'demo' ? 'warning' : connected && online !== false ? 'success' : running ? 'warning' : 'neutral'}>
                {mode === 'demo'
                  ? '演示数据'
                  : connected && online !== false
                    ? 'QQ 已在线'
                    : running
                      ? '服务已启动 · 待登录'
                      : '连接服务未运行'}
              </Badge>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  onRefreshStatus();
                  void loadLogs();
                }}
                disabled={refreshing}
              >
                <RefreshCw className={refreshing ? 'animate-spin' : ''} />
                刷新状态
              </Button>
            </div>
          }
        />

        <div className="mt-5 grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_380px]">
          <div className="min-w-0 space-y-4">
          <SectionCard
            icon={Waypoints}
            title="QQ 连接服务"
            description="负责把机器人连接到你的 QQ 账号（底层引擎：SnowLuma / OneBot）。"
            actions={
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => void runAction('start')}
                  disabled={running || actionPending || remote}
                  title={remote ? '协议端在另一台机器上，本机不启动 NapCat' : undefined}
                >
                  {actionPending ? <Loader2 className="animate-spin" /> : <Power />}
                  启动
                </Button>
                <Button
                  variant="danger-ghost"
                  size="sm"
                  onClick={() => setStopOpen(true)}
                  disabled={!running || actionPending || remote}
                  title={remote ? '远程协议端请到那台机器上关闭' : undefined}
                >
                  关闭
                </Button>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => void runAction('folder')}
                  aria-label="打开 SnowLuma 文件夹"
                  disabled={actionPending}
                >
                  <FolderOpen />
                </Button>
              </div>
            }
          >
            {!status ? (
              <div className="space-y-3">
                <Skeleton className="h-8 w-full" />
                <Skeleton className="h-8 w-full" />
              </div>
            ) : (
              <div>
                <StatusRow
                  label="SnowLuma 进程"
                  value={running ? '运行中' : '未运行'}
                  detail={status.snowluma.dir || '未配置程序目录'}
                  tone={running ? 'success' : 'neutral'}
                />
                <StatusRow
                  label="协议端位置"
                  value={status.snowluma.remote ? '另一台机器' : '本机'}
                  detail={
                    status.snowluma.endpoint
                      ? `${status.snowluma.endpoint}${status.snowluma.remote ? ' · 本机不注入 QQ、不启动 NapCat' : ''}`
                      : '由设置 → OneBot 里的 WebSocket 地址决定'
                  }
                  tone="neutral"
                  dot={false}
                />
                <StatusRow
                  label="消息通道（OneBot）"
                  value={connected ? '已连接' : '未连接'}
                  detail={
                    account
                      ? `账号 ${maskName(account.nickname, 'account')} · ${maskId(account.userId)}`
                      : '尚未读取到机器人账号'
                  }
                  tone={connected ? 'success' : 'warning'}
                />
                <StatusRow
                  label="QQ 账号在线"
                  value={online === true ? '在线' : online === false ? '离线' : '未探测'}
                  detail={online === false ? '账号掉线时机器人收不到消息，请重新登录。' : '由 SnowLuma 心跳上报'}
                  tone={online === true ? 'success' : online === false ? 'warning' : 'neutral'}
                />
                <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-border bg-surface-muted/40 px-3 py-2">
                  <span className="text-[10.5px] text-muted">WebUI</span>
                  {status.snowluma.webuiUrl ? (
                    <a
                      href={status.snowluma.webuiUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="focus-ring inline-flex items-center gap-1 rounded text-[11px] text-primary hover:underline"
                    >
                      {status.snowluma.webuiUrl}
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  ) : (
                    <span className="text-[11px] text-muted">等待 SnowLuma 启动后自动识别</span>
                  )}
                  <Badge variant="outline" className="ml-auto">
                    只读状态
                  </Badge>
                </div>
              </div>
            )}
          </SectionCard>

          {/* 正常在线时将黑框终端日志柔和收起，掉线或未连接时自动展开方便排查 */}
          <details
            open={!connected || online === false || logPhase === 'error'}
            className="group overflow-hidden rounded-2xl border border-border bg-surface shadow-card"
          >
            <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-5 py-3.5 text-[13px] font-medium text-foreground">
              <span className="flex items-center gap-2">
                <Terminal className="h-4 w-4 text-muted" />
                <span>网关运行日志（高级排障）</span>
                <span className="text-[11.5px] font-normal text-muted">· 共 {logs.length} 行</span>
              </span>
              <ChevronDown className="h-4 w-4 text-muted transition-transform group-open:rotate-180" />
            </summary>
            <div className="border-t border-border p-3">
              {logPhase === 'error' ? (
                <div className="rounded-xl border border-danger/25 bg-danger-soft px-4 py-3">
                  <div className="flex items-start gap-2 text-[12px] text-danger">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                    <div>
                      <p className="font-medium">日志读取失败</p>
                      <p className="mt-0.5 text-danger/85">{logError}</p>
                    </div>
                  </div>
                  <Button
                    variant="secondary"
                    size="sm"
                    className="mt-3"
                    onClick={() => void loadLogs()}
                  >
                    重试
                  </Button>
                </div>
              ) : (
                <LogViewer
                  logs={logs}
                  loading={refreshing || logPhase === 'loading'}
                  onRefresh={() => void loadLogs()}
                />
              )}
            </div>
          </details>
          </div>

          <SectionCard
            icon={LogIn}
            title="账号登录"
            description="扫码、账号密码或快速登录。密码只在本机计算 MD5，不上传明文。"
            className="self-start xl:sticky xl:top-5"
          >
            <SnowLumaLoginPanel
              status={status}
              onRefreshStatus={onRefreshStatus}
              onLoginComplete={() => void loadLogs(true)}
            />
          </SectionCard>
        </div>
      </div>

      <ConfirmDialog
        open={stopOpen}
        onOpenChange={setStopOpen}
        title="关闭 SnowLuma？"
        description="关闭后 OneBot 会断开，机器人将收不到 QQ 消息。正在处理的任务可能中断。"
        confirmLabel="关闭网关"
        tone="danger"
        loading={actionPending}
        onConfirm={() => void runAction('stop')}
      />
    </div>
  );
}
