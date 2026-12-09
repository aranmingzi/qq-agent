import { memo, useCallback } from 'react';
import { PanelLeftClose, PanelLeftOpen, type LucideIcon } from 'lucide-react';
import type { AppStatus } from '@/types';
import { BrandMark } from '@/components/brand-mark';
import { ThemeToggle } from '@/components/theme-toggle';
import { Tooltip } from '@/components/ui/tooltip';
import { primaryNav } from '@/lib/navigation';
import { cn } from '@/lib/utils';
import { useNavigationGuard } from '@/providers/navigation-guard-provider';
import { useGlobalPrivacy } from '@/providers/privacy-provider';
import { useRealtime } from '@/providers/realtime-provider';

interface AppSidebarProps {
  path: string;
  status: AppStatus | null;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  onNavigate?: () => void;
}

interface NavLinkProps {
  href: string;
  label: string;
  icon: LucideIcon;
  active: boolean;
  hint: string;
  collapsed?: boolean;
  onNavigate?: () => void;
}

const NavLink = memo(function NavLink({
  href,
  label,
  icon: Icon,
  active,
  hint,
  collapsed,
  onNavigate,
}: NavLinkProps) {
  const { requestNavigation } = useNavigationGuard();
  const handleClick = useCallback(
    (event: React.MouseEvent<HTMLAnchorElement>) => {
      event.preventDefault();
      requestNavigation(href);
      onNavigate?.();
    },
    [requestNavigation, href, onNavigate],
  );

  const link = (
    <a
      href={`#${href}`}
      onClick={handleClick}
      aria-current={active ? 'page' : undefined}
      aria-label={collapsed ? label : undefined}
      title={collapsed ? undefined : hint}
      className={cn(
        'focus-ring app-no-drag group relative flex items-center rounded-xl text-[13.5px] transition-all duration-150',
        collapsed ? 'mx-auto h-10 w-10 justify-center px-0' : 'h-10 gap-3 px-3',
        active
          ? 'bg-surface font-medium text-foreground shadow-card ring-1 ring-border/90'
          : 'text-muted hover:bg-surface/65 hover:text-foreground',
      )}
    >
      {active && !collapsed ? (
        <span
          className="absolute bottom-2.5 left-0 top-2.5 w-[3px] rounded-r-full bg-accent"
          aria-hidden="true"
        />
      ) : null}
      <Icon
        className={cn(
          'h-[18px] w-[18px] shrink-0 transition-colors',
          active ? 'text-accent' : 'text-muted group-hover:text-foreground',
        )}
        strokeWidth={active ? 2 : 1.75}
        aria-hidden="true"
      />
      {collapsed ? null : <span className="truncate">{label}</span>}
    </a>
  );

  if (collapsed) {
    return (
      <Tooltip content={`${label} · ${hint}`} side="right">
        {link}
      </Tooltip>
    );
  }
  return link;
});

function AppSidebarInner({
  path,
  status,
  collapsed = false,
  onToggleCollapse,
  onNavigate,
}: AppSidebarProps) {
  const { enabled: privacyEnabled, maskName } = useGlobalPrivacy();
  const { connectionState } = useRealtime();
  const { requestNavigation } = useNavigationGuard();

  const connected = status?.onebot.connected ?? false;
  const accountOnline = status?.onebot.account.online;
  const paused = status?.paused ?? false;
  const runningCount = status?.orchestrator.running?.length ?? 0;
  const rawNickname = status?.onebot.self?.nickname || 'QQ Agent';
  const displayName = privacyEnabled ? maskName(rawNickname, 'account') : rawNickname;

  const stateText = paused
    ? '暂停休息中'
    : runningCount > 0
      ? '正在回复消息…'
      : connected && accountOnline !== false
        ? '在线 · 随时待命'
        : connected
          ? 'QQ 账号离线'
          : '等待连接 QQ';

  const dotClass = paused
    ? 'bg-warning'
    : runningCount > 0
      ? 'bg-accent animate-pulse'
      : connected && accountOnline !== false
        ? 'bg-success'
        : 'bg-muted/50';

  const goHome = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      requestNavigation('/');
      onNavigate?.();
    },
    [requestNavigation, onNavigate],
  );

  return (
    <div className="flex h-full flex-col bg-sidebar select-none">
      {/* 顶部角色身份栏（桌面 Electron 支持拖拽窗口） */}
      <div
        className={cn(
          'app-drag-region flex h-[52px] shrink-0 items-center border-b border-border/80',
          collapsed ? 'justify-center px-2' : 'gap-2.5 px-3.5',
        )}
      >
        <button
          type="button"
          onClick={goHome}
          className={cn(
            'focus-ring app-no-drag flex min-w-0 items-center rounded-xl transition-opacity hover:opacity-90',
            collapsed ? 'justify-center p-1' : 'flex-1 gap-2.5 py-1 text-left',
          )}
          title={collapsed ? `${displayName} · ${stateText}` : '返回首页'}
        >
          <BrandMark size={30} online={connected && accountOnline !== false && !paused} />
          {collapsed ? null : (
            <div className="min-w-0 flex-1">
              <p className="truncate text-[14px] font-semibold leading-tight tracking-[-0.01em] text-foreground">
                {displayName}
              </p>
              <p className="mt-0.5 flex items-center gap-1.5 truncate text-[11px] text-muted">
                <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', dotClass)} aria-hidden="true" />
                <span className="truncate">{stateText}</span>
              </p>
            </div>
          )}
        </button>
      </div>

      {/* 极简 5 大一级工作台导航 */}
      <div className={cn('scrollbar-thin min-h-0 flex-1 overflow-y-auto py-4', collapsed ? 'px-2' : 'px-3')}>
        <nav aria-label="主导航" className="space-y-1">
          {primaryNav.map((item) => (
            <NavLink
              key={item.href}
              href={item.href}
              label={item.label}
              icon={item.icon}
              active={item.match(path)}
              hint={item.hint}
              collapsed={collapsed}
              onNavigate={onNavigate}
            />
          ))}
        </nav>
      </div>

      {/* 底部轻状态 + 外观 + 折叠按钮 */}
      <div className={cn('shrink-0 border-t border-border/80', collapsed ? 'p-2' : 'p-3')}>
        {collapsed ? (
          <div className="flex flex-col items-center gap-1.5">
            <ThemeToggle />
            {onToggleCollapse ? (
              <Tooltip content="展开侧边栏" side="right">
                <button
                  type="button"
                  onClick={onToggleCollapse}
                  aria-label="展开侧边栏"
                  className="focus-ring flex h-8 w-8 items-center justify-center rounded-lg text-muted transition-colors hover:bg-surface hover:text-foreground"
                >
                  <PanelLeftOpen className="h-4 w-4" />
                </button>
              </Tooltip>
            ) : null}
          </div>
        ) : (
          <div className="space-y-2.5">
            <button
              type="button"
              onClick={() => {
                requestNavigation('/settings/qq');
                onNavigate?.();
              }}
              className="focus-ring flex w-full items-center gap-2.5 rounded-xl border border-border/80 bg-surface/85 px-3 py-2 text-left transition-colors hover:bg-surface"
            >
              <span className={cn('h-2 w-2 shrink-0 rounded-full', dotClass)} aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-[12px] font-medium text-foreground">
                  {connected ? 'QQ 通道正常' : '尚未连接 QQ'}
                </p>
                <p className="truncate text-[10.5px] text-muted">
                  {connectionState === 'connected'
                    ? '实时同步中'
                    : connectionState === 'demo'
                      ? '演示快照模式'
                      : '正在连接服务…'}
                </p>
              </div>
            </button>

            <div className="flex items-center justify-between px-1">
              <div className="flex items-center gap-1">
                <ThemeToggle />
                <span className="text-[11px] text-muted">外观</span>
              </div>
              {onToggleCollapse ? (
                <Tooltip content="收起侧边栏（适合半屏）">
                  <button
                    type="button"
                    onClick={onToggleCollapse}
                    aria-label="收起侧边栏"
                    className="focus-ring flex h-8 w-8 items-center justify-center rounded-lg text-muted transition-colors hover:bg-surface hover:text-foreground"
                  >
                    <PanelLeftClose className="h-4 w-4" />
                  </button>
                </Tooltip>
              ) : null}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export const AppSidebar = memo(AppSidebarInner);
