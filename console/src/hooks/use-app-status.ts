import { useCallback, useEffect, useRef, useState } from 'react';
import type { AppStatus } from '@/types';
import { api } from '@/lib/api';
import { demoStatus } from '@/lib/demo-data';
import { useConsoleMode } from '@/providers/console-mode-provider';
import { useRealtimeEvent } from '@/providers/realtime-provider';

/**
 * 顶栏状态每 15 秒刷一次，而 status 对象里真正会变的就是这几个字段。
 * 把「有没有变」判断清楚，就不必因为一次成功请求而让整个 Header
 * 连同它的 Tooltip / Dropdown / Badge 全部重画。
 */
function sameStatus(prev: AppStatus | null, next: AppStatus): boolean {
  if (!prev) return false;
  return (
    prev.paused === next.paused &&
    prev.pauseReason === next.pauseReason &&
    prev.onebot.connected === next.onebot.connected &&
    prev.onebot.healthy === next.onebot.healthy &&
    prev.onebot.account.online === next.onebot.account.online &&
    prev.onebot.self?.nickname === next.onebot.self?.nickname &&
    prev.onebot.self?.userId === next.onebot.self?.userId &&
    prev.snowluma.running === next.snowluma.running &&
    prev.orchestrator.model === next.orchestrator.model &&
    prev.orchestrator.complexModel === next.orchestrator.complexModel &&
    prev.orchestrator.paused === next.orchestrator.paused &&
    prev.orchestrator.running?.length === next.orchestrator.running?.length &&
    prev.usage.runs === next.usage.runs &&
    prev.usage.totalTokens === next.usage.totalTokens &&
    prev.usage.dayKey === next.usage.dayKey
  );
}

export function useAppStatus() {
  const { mode } = useConsoleMode();
  const [status, setStatus] = useState<AppStatus | null>(mode === 'demo' ? demoStatus : null);
  const [loading, setLoading] = useState(mode === 'live');
  const [error, setError] = useState<string | null>(null);
  const requestId = useRef(0);

  const refresh = useCallback(
    async (options: { quiet?: boolean } = {}) => {
      if (mode === 'demo') {
        setStatus(demoStatus);
        setLoading(false);
        setError(null);
        return;
      }
      const current = ++requestId.current;
      if (!options.quiet) setLoading(true);
      try {
        const next = await api.status();
        if (current !== requestId.current) return;
        setStatus((prev) => (sameStatus(prev, next) ? prev : next));
        setError(null);
      } catch (cause) {
        if (current !== requestId.current) return;
        setError(cause instanceof Error ? cause.message : '状态读取失败');
      } finally {
        if (current === requestId.current) setLoading(false);
      }
    },
    [mode],
  );

  useEffect(() => {
    setStatus(mode === 'demo' ? demoStatus : null);
    setError(null);
    void refresh();
  }, [mode, refresh]);

  // 实时事件驱动：收到后端状态/连接/会话变更事件时立即对齐，无需傻等轮询。
  const debounceRef = useRef<number | null>(null);
  useRealtimeEvent(
    ['status', 'onebot-status', 'onebot-health', 'snowluma-status', 'session-start', 'session-end'],
    () => {
      if (mode !== 'live') return;
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
      debounceRef.current = window.setTimeout(() => {
        debounceRef.current = null;
        void refresh({ quiet: true });
      }, 220);
    },
  );

  useEffect(() => {
    return () => {
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
    };
  }, []);

  // 有 SSE 兜底后，后台定时轮询拉长到 45 秒做安全校验；切回前台时立即补一次。
  useEffect(() => {
    if (mode !== 'live') return;
    const tick = () => {
      if (document.hidden) return;
      void refresh({ quiet: true });
    };
    const timer = window.setInterval(tick, 45_000);
    const onVisible = () => {
      if (!document.hidden) void refresh({ quiet: true });
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [mode, refresh]);

  return { status, loading, error, refresh };
}
