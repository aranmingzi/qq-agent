import { Suspense, lazy, useCallback, useDeferredValue, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type { AppStatus } from '@/types';
import { AppSidebar } from '@/components/app-sidebar';
import { AppSidebarMobile } from '@/components/app-sidebar-mobile';
import { CommandPalette } from '@/components/command-palette';
import { ConsoleHeader } from '@/components/console-header';
import { HubTabs } from '@/components/hub-tabs';
import { PageFallback } from '@/components/page-fallback';
import { RouteErrorBoundary } from '@/components/route-error-boundary';
import { useAppStatus } from '@/hooks/use-app-status';
import { useMediaQuery } from '@/hooks/use-media-query';
import { subscribeDesktopTrayActions } from '@/lib/desktop';
import { chatTabs, personaTabs, titleForPath, voiceTabs } from '@/lib/navigation';
import { useHashRoute } from '@/lib/router';
import { cn } from '@/lib/utils';
import { useNavigationGuard } from '@/providers/navigation-guard-provider';
import { useGlobalPrivacy } from '@/providers/privacy-provider';

const HomePage = lazy(() =>
  import('@/features/home/home-page').then((m) => ({ default: m.HomePage })),
);
const VoiceCallPage = lazy(() =>
  import('@/features/voice/voice-call-page').then((m) => ({ default: m.VoiceCallPage })),
);
const QqCallPage = lazy(() =>
  import('@/features/call/qq-call-page').then((m) => ({ default: m.QqCallPage })),
);
const VoiceSettingsPage = lazy(() =>
  import('@/features/settings/voice/voice-settings-page').then((m) => ({
    default: m.VoiceSettingsPage,
  })),
);
const PersonaPage = lazy(() =>
  import('@/features/settings/persona/persona-page').then((m) => ({ default: m.PersonaPage })),
);
const MemesPage = lazy(() =>
  import('@/features/memes/memes-page').then((m) => ({ default: m.MemesPage })),
);
const ExpressionsPage = lazy(() =>
  import('@/features/expressions/expressions-page').then((m) => ({
    default: m.ExpressionsPage,
  })),
);
const CorpusPage = lazy(() =>
  import('@/features/corpus/corpus-page').then((m) => ({ default: m.CorpusPage })),
);
const ArchivePage = lazy(() =>
  import('@/features/archive/archive-page').then((m) => ({ default: m.ArchivePage })),
);
const SessionsPage = lazy(() =>
  import('@/features/sessions/sessions-page').then((m) => ({ default: m.SessionsPage })),
);
const SettingsHubPage = lazy(() =>
  import('@/features/settings/settings-hub-page').then((m) => ({ default: m.SettingsHubPage })),
);

function RouteView({
  path,
  status,
  onRefreshStatus,
}: {
  path: string;
  status: AppStatus | null;
  onRefreshStatus: () => void;
}) {
  const { title } = titleForPath(path);

  let node: ReactNode;
  if (path === '/' || path === '/home') {
    node = <HomePage status={status} onRefreshStatus={onRefreshStatus} />;
  } else if (path.startsWith('/voice')) {
    const inner = path.startsWith('/voice/qq-call') ? (
      <QqCallPage />
    ) : path.startsWith('/voice/studio') ? (
      <VoiceSettingsPage />
    ) : (
      <VoiceCallPage />
    );
    node = (
      <div className="flex h-full min-h-0 flex-col">
        <HubTabs tabs={voiceTabs} path={path} />
        <div className="min-h-0 flex-1 overflow-hidden">
          <RouteErrorBoundary label={title}>
            <Suspense fallback={<PageFallback label={title} />}>{inner}</Suspense>
          </RouteErrorBoundary>
        </div>
      </div>
    );
  } else if (path.startsWith('/persona')) {
    const inner = path.startsWith('/persona/memes') ? (
      <MemesPage />
    ) : path.startsWith('/persona/expressions') ? (
      <ExpressionsPage />
    ) : path.startsWith('/persona/corpus') ? (
      <CorpusPage />
    ) : (
      <PersonaPage />
    );
    node = (
      <div className="flex h-full min-h-0 flex-col">
        <HubTabs tabs={personaTabs} path={path} />
        <div className="min-h-0 flex-1 overflow-hidden">
          <RouteErrorBoundary label={title}>
            <Suspense fallback={<PageFallback label={title} />}>{inner}</Suspense>
          </RouteErrorBoundary>
        </div>
      </div>
    );
  } else if (path.startsWith('/chats')) {
    const inner = path.startsWith('/chats/runs') ? <SessionsPage /> : <ArchivePage />;
    node = (
      <div className="flex h-full min-h-0 flex-col">
        <HubTabs tabs={chatTabs} path={path} />
        <div className="min-h-0 flex-1 overflow-hidden">
          <RouteErrorBoundary label={title}>
            <Suspense fallback={<PageFallback label={title} />}>{inner}</Suspense>
          </RouteErrorBoundary>
        </div>
      </div>
    );
  } else if (path.startsWith('/settings')) {
    node = <SettingsHubPage path={path} status={status} onRefreshStatus={onRefreshStatus} />;
  } else {
    node = <HomePage status={status} onRefreshStatus={onRefreshStatus} />;
  }

  return (
    <RouteErrorBoundary label={title}>
      <Suspense fallback={<PageFallback label={title} />}>{node}</Suspense>
    </RouteErrorBoundary>
  );
}

export default function App() {
  const { path } = useHashRoute();
  const deferredPath = useDeferredValue(path);
  const { status, loading, error, refresh } = useAppStatus();
  const { requestNavigation } = useNavigationGuard();
  const { toggle: togglePrivacy } = useGlobalPrivacy();

  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [pauseOpen, setPauseOpen] = useState(false);
  const [restartOpen, setRestartOpen] = useState(false);

  // 桌面端半屏（768px–1099px）自动收起侧栏成 68px 图标轨，宽屏（>=1100px）展开为 228px。
  const isWideDesktop = useMediaQuery('(min-width: 1100px)');
  const [manualCollapse, setManualCollapse] = useState<boolean | null>(null);
  const sidebarCollapsed = manualCollapse ?? !isWideDesktop;

  const toggleSidebarCollapse = useCallback(() => {
    setManualCollapse((prev) => {
      const current = prev ?? !isWideDesktop;
      return !current;
    });
  }, [isWideDesktop]);

  // 监听 Electron 系统托盘快捷动作
  useEffect(() => {
    return subscribeDesktopTrayActions((action) => {
      if (action === 'open-voice') requestNavigation('/voice');
      else if (action === 'toggle-privacy') togglePrivacy();
      else if (action === 'open-home') requestNavigation('/');
      else if (action === 'open-settings') requestNavigation('/settings/qq');
    });
  }, [requestNavigation, togglePrivacy]);

  const openSidebar = useCallback(() => setSidebarOpen(true), []);
  const openPalette = useCallback(() => setPaletteOpen(true), []);
  const refreshStatus = useCallback(() => void refresh(), [refresh]);

  const handlePaletteTogglePause = useCallback(() => {
    setPauseOpen(true);
  }, []);

  return (
    <div className="flex h-dvh overflow-hidden bg-background">
      <aside
        className={cn(
          'fixed inset-y-0 left-0 z-40 hidden border-r border-border/80 transition-[width] duration-200 md:block',
          sidebarCollapsed ? 'w-[68px]' : 'w-[228px]',
        )}
      >
        <AppSidebar
          path={path}
          status={status}
          collapsed={sidebarCollapsed}
          onToggleCollapse={toggleSidebarCollapse}
        />
      </aside>

      <div
        className={cn(
          'flex min-w-0 flex-1 flex-col transition-[padding] duration-200',
          sidebarCollapsed ? 'md:pl-[68px]' : 'md:pl-[228px]',
        )}
      >
        <ConsoleHeader
          path={path}
          status={status}
          statusLoading={loading}
          statusError={error}
          onOpenSidebar={openSidebar}
          onOpenCommandPalette={openPalette}
          onRefreshStatus={refreshStatus}
          restartOpen={restartOpen}
          onRestartOpenChange={setRestartOpen}
          pauseOpen={pauseOpen}
          onPauseOpenChange={setPauseOpen}
        />
        <main className="min-h-0 flex-1 overflow-hidden">
          <RouteView path={deferredPath} status={status} onRefreshStatus={refreshStatus} />
        </main>
      </div>

      <AppSidebarMobile
        open={sidebarOpen}
        onOpenChange={setSidebarOpen}
        path={path}
        status={status}
      />

      <CommandPalette
        open={paletteOpen}
        onOpenChange={setPaletteOpen}
        paused={status?.paused ?? false}
        onTogglePause={handlePaletteTogglePause}
        onRefreshStatus={refreshStatus}
        onRequestRestart={() => setRestartOpen(true)}
      />
    </div>
  );
}
