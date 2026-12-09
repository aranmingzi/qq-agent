import { Suspense, lazy, useMemo, useState } from 'react';
import {
  Check,
  Database,
  ExternalLink,
  MessageSquare,
  Monitor,
  Plug,
  ShieldCheck,
  Wifi,
  Wrench,
} from 'lucide-react';
import type { AppStatus } from '@/types';
import { PageFallback } from '@/components/page-fallback';
import { RouteErrorBoundary } from '@/components/route-error-boundary';
import { SectionCard } from '@/components/section-card';
import { Button } from '@/components/ui/button';
import { isIntegratedConsole, openLegacyConsole } from '@/lib/integration';
import { settingsTabs } from '@/lib/navigation';
import { cn } from '@/lib/utils';
import { useConsoleMode } from '@/providers/console-mode-provider';
import { useNavigationGuard } from '@/providers/navigation-guard-provider';

const SnowLumaPage = lazy(() =>
  import('@/features/snowluma/snowluma-page').then((m) => ({ default: m.SnowLumaPage })),
);
const AllowlistPage = lazy(() =>
  import('@/features/settings/allowlist/allowlist-page').then((m) => ({
    default: m.AllowlistPage,
  })),
);
const ChatSettingsPage = lazy(() =>
  import('@/features/settings/chat/chat-settings-page').then((m) => ({
    default: m.ChatSettingsPage,
  })),
);
const ModelApiPage = lazy(() =>
  import('@/features/settings/model-api/model-api-page').then((m) => ({ default: m.ModelApiPage })),
);
const HealthPage = lazy(() =>
  import('@/features/health/health-page').then((m) => ({ default: m.HealthPage })),
);
const CapabilitiesPage = lazy(() =>
  import('@/features/settings/capabilities/capabilities-page').then((m) => ({
    default: m.CapabilitiesPage,
  })),
);
const DesktopSettingsPage = lazy(() =>
  import('@/features/settings/desktop/desktop-settings-page').then((m) => ({
    default: m.DesktopSettingsPage,
  })),
);
const OneBotSettingsPage = lazy(() =>
  import('@/features/settings/onebot/onebot-settings-page').then((m) => ({
    default: m.OneBotSettingsPage,
  })),
);

interface SettingsHubPageProps {
  path: string;
  status: AppStatus | null;
  onRefreshStatus: () => void;
}

function ChatRangeAndBehaviorView() {
  const [sub, setSub] = useState<'allowlist' | 'behavior'>('allowlist');
  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 items-center gap-1.5 border-b border-border/70 px-4 py-2 lg:px-6">
        <button
          type="button"
          onClick={() => setSub('allowlist')}
          className={cn(
            'focus-ring inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12.5px] transition-colors',
            sub === 'allowlist'
              ? 'bg-surface font-medium text-foreground shadow-card ring-1 ring-border'
              : 'text-muted hover:bg-surface-muted hover:text-foreground',
          )}
        >
          <ShieldCheck className="h-3.5 w-3.5" />
          允许聊天的群和好友
        </button>
        <button
          type="button"
          onClick={() => setSub('behavior')}
          className={cn(
            'focus-ring inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12.5px] transition-colors',
            sub === 'behavior'
              ? 'bg-surface font-medium text-foreground shadow-card ring-1 ring-border'
              : 'text-muted hover:bg-surface-muted hover:text-foreground',
          )}
        >
          <MessageSquare className="h-3.5 w-3.5" />
          聊天习惯与几率
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-hidden">
        {sub === 'allowlist' ? <AllowlistPage /> : <ChatSettingsPage />}
      </div>
    </div>
  );
}

function DeveloperOptionsCard() {
  const { mode, changing, changeMode } = useConsoleMode();
  return (
    <div className="scrollbar-thin h-full overflow-y-auto px-4 py-6 lg:px-8">
      <div className="mx-auto max-w-3xl space-y-5">
        <SectionCard
          title="数据源切换（演示 / 本地服务）"
          description="普通日常使用保持「本地服务」即可；仅在离线预览界面或做测试时切换演示数据。"
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <button
              type="button"
              disabled={changing}
              onClick={() => void changeMode('live')}
              className={cn(
                'focus-ring flex items-start gap-3 rounded-xl border p-3.5 text-left transition-colors',
                mode === 'live'
                  ? 'border-accent/40 bg-accent-soft/50'
                  : 'border-border bg-surface hover:bg-surface-muted',
              )}
            >
              <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-success-soft text-success">
                <Wifi className="h-4 w-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5 text-[13px] font-medium text-foreground">
                  连接本地服务
                  {mode === 'live' ? <Check className="h-3.5 w-3.5 text-accent" /> : null}
                </span>
                <span className="mt-0.5 block text-[11.5px] text-muted">
                  连接 127.0.0.1:3210，读写你的真实机器人配置与状态。
                </span>
              </span>
            </button>

            <button
              type="button"
              disabled={changing}
              onClick={() => void changeMode('demo')}
              className={cn(
                'focus-ring flex items-start gap-3 rounded-xl border p-3.5 text-left transition-colors',
                mode === 'demo'
                  ? 'border-accent/40 bg-accent-soft/50'
                  : 'border-border bg-surface hover:bg-surface-muted',
              )}
            >
              <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-warning-soft text-warning">
                <Database className="h-4 w-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5 text-[13px] font-medium text-foreground">
                  本地演示快照
                  {mode === 'demo' ? <Check className="h-3.5 w-3.5 text-accent" /> : null}
                </span>
                <span className="mt-0.5 block text-[11.5px] text-muted">
                  使用内置演示数据，操作不会修改真实配置或发送消息。
                </span>
              </span>
            </button>
          </div>
        </SectionCard>

        {isIntegratedConsole() ? (
          <SectionCard
            title="旧版兼容控制台"
            description="保留原版界面作为应急回退入口，日常无需使用。"
          >
            <Button variant="outline" size="sm" onClick={openLegacyConsole} className="gap-2">
              <ExternalLink className="h-3.5 w-3.5" />
              打开旧版控制台（/legacy/）
            </Button>
          </SectionCard>
        ) : null}
      </div>
    </div>
  );
}

function AdvancedHubView({ initialSub }: { initialSub: 'desktop' | 'onebot' | 'dev' }) {
  const [sub, setSub] = useState<'desktop' | 'onebot' | 'dev'>(initialSub);
  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 items-center gap-1.5 border-b border-border/70 px-4 py-2 lg:px-6">
        <button
          type="button"
          onClick={() => setSub('desktop')}
          className={cn(
            'focus-ring inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12.5px] transition-colors',
            sub === 'desktop'
              ? 'bg-surface font-medium text-foreground shadow-card ring-1 ring-border'
              : 'text-muted hover:bg-surface-muted hover:text-foreground',
          )}
        >
          <Monitor className="h-3.5 w-3.5" />
          桌面端与托盘
        </button>
        <button
          type="button"
          onClick={() => setSub('onebot')}
          className={cn(
            'focus-ring inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12.5px] transition-colors',
            sub === 'onebot'
              ? 'bg-surface font-medium text-foreground shadow-card ring-1 ring-border'
              : 'text-muted hover:bg-surface-muted hover:text-foreground',
          )}
        >
          <Plug className="h-3.5 w-3.5" />
          消息通道（OneBot）
        </button>
        <button
          type="button"
          onClick={() => setSub('dev')}
          className={cn(
            'focus-ring inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12.5px] transition-colors',
            sub === 'dev'
              ? 'bg-surface font-medium text-foreground shadow-card ring-1 ring-border'
              : 'text-muted hover:bg-surface-muted hover:text-foreground',
          )}
        >
          <Wrench className="h-3.5 w-3.5" />
          开发者选项
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-hidden">
        {sub === 'desktop' ? (
          <DesktopSettingsPage />
        ) : sub === 'onebot' ? (
          <OneBotSettingsPage />
        ) : (
          <DeveloperOptionsCard />
        )}
      </div>
    </div>
  );
}

export function SettingsHubPage({ path, status, onRefreshStatus }: SettingsHubPageProps) {
  const { requestNavigation } = useNavigationGuard();

  const grouped = useMemo(() => {
    const map = new Map<string, typeof settingsTabs>();
    for (const item of settingsTabs) {
      const g = item.group ?? '常规';
      const list = map.get(g) ?? [];
      list.push(item);
      map.set(g, list);
    }
    return Array.from(map.entries());
  }, []);

  const advancedInitialSub: 'desktop' | 'onebot' | 'dev' = path.includes('tab=onebot')
    ? 'onebot'
    : path.includes('tab=dev')
      ? 'dev'
      : 'desktop';

  let content = <SnowLumaPage status={status} onRefreshStatus={onRefreshStatus} />;
  let label = 'QQ 账号与连接';
  if (path.startsWith('/settings/chat-behavior')) {
    content = <ChatSettingsPage />;
    label = '聊天习惯与几率';
  } else if (path.startsWith('/settings/chat')) {
    content = <ChatRangeAndBehaviorView />;
    label = '聊天范围与习惯';
  } else if (path.startsWith('/settings/model')) {
    content = <ModelApiPage />;
    label = '模型与大脑';
  } else if (path.startsWith('/settings/health')) {
    content = <HealthPage />;
    label = '运行体检';
  } else if (path.startsWith('/settings/capabilities')) {
    content = <CapabilitiesPage />;
    label = '能力与工具清单';
  } else if (path.startsWith('/settings/advanced')) {
    content = <AdvancedHubView key={advancedInitialSub} initialSub={advancedInitialSub} />;
    label = '桌面端与高级';
  }

  return (
    <div className="flex h-full min-h-0 flex-col lg:flex-row">
      {/* 窄屏顶部横向导航 */}
      <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border/80 bg-background px-4 py-2 no-scrollbar lg:hidden">
        {settingsTabs.map((item) => {
          const Icon = item.icon;
          const active = item.match(path);
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => requestNavigation(item.href)}
              className={cn(
                'focus-ring inline-flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12.5px] transition-colors',
                active
                  ? 'bg-surface font-medium text-foreground shadow-card ring-1 ring-border'
                  : 'text-muted hover:bg-surface-muted hover:text-foreground',
              )}
            >
              <Icon className={cn('h-3.5 w-3.5', active ? 'text-accent' : 'text-muted')} />
              {item.label}
            </button>
          );
        })}
      </div>

      {/* 桌面端二级分组栏 */}
      <aside className="scrollbar-thin hidden w-[212px] shrink-0 overflow-y-auto border-r border-border/80 bg-background/60 px-3 py-4 lg:block">
        <div className="space-y-5">
          {grouped.map(([groupName, items]) => (
            <div key={groupName}>
              <p className="mb-1.5 px-2.5 text-[11px] font-medium text-muted/85">{groupName}</p>
              <nav className="space-y-0.5" aria-label={groupName}>
                {items.map((item) => {
                  const Icon = item.icon;
                  const active = item.match(path);
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => requestNavigation(item.href)}
                      title={item.description}
                      className={cn(
                        'focus-ring flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] transition-colors',
                        active
                          ? 'bg-surface font-medium text-foreground shadow-card ring-1 ring-border/90'
                          : 'text-muted hover:bg-surface-muted hover:text-foreground',
                      )}
                    >
                      <Icon
                        className={cn('h-4 w-4 shrink-0', active ? 'text-accent' : 'text-muted')}
                        strokeWidth={active ? 2 : 1.75}
                      />
                      <span className="truncate">{item.label}</span>
                    </button>
                  );
                })}
              </nav>
            </div>
          ))}
        </div>
      </aside>

      <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
        <RouteErrorBoundary label={label}>
          <Suspense fallback={<PageFallback label={label} />}>{content}</Suspense>
        </RouteErrorBoundary>
      </div>
    </div>
  );
}
