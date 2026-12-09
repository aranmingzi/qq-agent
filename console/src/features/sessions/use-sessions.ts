import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Mood, SessionDetail, SessionFilter, SessionSummary } from '@/types';
import { api, applyMoodToSessions } from '@/lib/api';
import { demoMoods, demoSessionSummaries, getDemoSessionDetail } from '@/lib/demo-data';
import { sleep } from '@/lib/utils';
import { useConsoleMode } from '@/providers/console-mode-provider';
import { useRealtimeEvent } from '@/providers/realtime-provider';
import { useMediaQuery } from '@/hooks/use-media-query';

type Phase = 'loading' | 'ready' | 'error';

/** 列表项的「变化指纹」：只有这些字段变了，行才需要重画。 */
function summarySignature(session: SessionSummary) {
  return [
    session.id,
    session.status,
    session.endedAt ?? '',
    session.rounds,
    session.usage.totalTokens,
    session.mood?.score ?? '',
    session.mood?.label ?? '',
    session.triggerSummary,
    session.model,
    session.chatName,
  ].join('\u0001');
}

function sameSummaries(prev: SessionSummary[], next: SessionSummary[]) {
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    if (summarySignature(prev[i]) !== summarySignature(next[i])) return false;
  }
  return true;
}

/** 详情的「变化指纹」：消息条数 + 最后一条的长度 + 状态，足够判断是否真有新内容。 */
function detailSignature(detail: SessionDetail) {
  const last = detail.messages[detail.messages.length - 1];
  const lastKey =
    last === undefined
      ? ''
      : last.kind === 'assistant'
        ? `a${last.content.length}`
        : last.kind === 'tool'
          ? `t${last.toolCall.name}`
          : `i${last.count}`;
  return [
    detail.id,
    detail.status,
    detail.messages.length,
    lastKey,
    detail.sent.length,
    detail.endedAt ?? '',
    detail.rounds,
    detail.mood?.score ?? '',
    detail.error ?? '',
  ].join('\u0001');
}

function pageHidden() {
  return typeof document !== 'undefined' && document.hidden;
}

export function useSessions() {
  const { mode } = useConsoleMode();
  const isDesktop = useMediaQuery('(min-width: 1024px)');
  const [summaries, setSummaries] = useState<SessionSummary[]>([]);
  const [listPhase, setListPhase] = useState<Phase>('loading');
  const [listError, setListError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [detailPhase, setDetailPhase] = useState<Phase>('loading');
  const [detailError, setDetailError] = useState<string | null>(null);
  const [resetting, setResetting] = useState(false);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<SessionFilter>('all');
  const requestId = useRef(0);
  const detailRequest = useRef(0);
  const autoSelected = useRef(false);
  const detailRef = useRef<SessionDetail | null>(null);
  detailRef.current = detail;

  const loadSessions = useCallback(
    async (options: { quiet?: boolean } = {}) => {
      const current = ++requestId.current;
      // 静默轮询不再点亮「刷新中」：那个 state 每 4 秒翻转两次，
      // 会让整个列表头部白白重渲染两遍，而用户根本等不到这点延迟。
      if (!options.quiet) setListPhase('loading');
      try {
        let next: SessionSummary[];
        if (mode === 'demo') {
          await sleep(220);
          next = applyMoodToSessions(demoSessionSummaries, demoMoods);
        } else {
          const [sessions, moods] = await Promise.all([api.sessions(80), api.moods()]);
          next = applyMoodToSessions(sessions, moods);
        }
        if (current !== requestId.current) return;
        // 数据没变就不 setState：4 秒一次的轮询在「机器人没在跑」时
        // 拿回来的东西跟上次一模一样，凭新数组引用重画 80 行纯属浪费。
        setSummaries((prev) => (sameSummaries(prev, next) ? prev : next));
        setListPhase('ready');
        setListError(null);
      } catch (error) {
        if (current !== requestId.current) return;
        setListPhase('error');
        setListError(error instanceof Error ? error.message : '会话列表加载失败');
      } finally {
        if (current === requestId.current) setRefreshing(false);
      }
    },
    [mode],
  );

  useEffect(() => {
    autoSelected.current = false;
    setSelectedId(null);
    setDetail(null);
    void loadSessions();
  }, [mode, loadSessions]);

  useEffect(() => {
    if (listPhase !== 'ready' || autoSelected.current) return;
    if (!isDesktop) return;
    autoSelected.current = true;
    const candidate = summaries.find((session) => session.status === 'running') ?? summaries[0];
    if (candidate) setSelectedId(candidate.id);
  }, [isDesktop, listPhase, summaries]);

  const loadDetail = useCallback(
    async (id: string, options: { quiet?: boolean } = {}) => {
      const current = ++detailRequest.current;
      const previous = detailRef.current;
      if (!options.quiet) {
        setDetailPhase('loading');
        setDetailError(null);
        setDetail(null);
      }
      try {
        let next: SessionDetail | null;
        if (mode === 'demo') {
          if (!options.quiet) await sleep(180);
          next = getDemoSessionDetail(id);
          if (next) {
            next = { ...next, mood: demoMoods[next.chatKey] ?? next.mood ?? null };
          }
        } else {
          next = await api.sessionDetail(id);
          // 轮询里情绪不可能比上一次的还新（情绪只在对话后变），
          // chatKey 没变就直接复用上一次的结果，省掉一半的轮询请求。
          if (previous && previous.chatKey === next.chatKey && options.quiet) {
            next = { ...next, mood: previous.mood };
          } else {
            try {
              const mood = await api.mood(next.chatKey);
              next = { ...next, mood };
            } catch {
              // 情绪接口失败不阻塞会话详情展示。
            }
          }
        }
        if (current !== detailRequest.current) return;
        if (!next) throw new Error('会话不存在或已被清理');
        // 同上：没有新消息就不换引用，避免 1.5 秒一次把整页消息流重画一遍。
        setDetail((prev) =>
          prev && prev.id === next!.id && detailSignature(prev) === detailSignature(next!)
            ? prev
            : next,
        );
        setDetailPhase('ready');
      } catch (error) {
        if (current !== detailRequest.current) return;
        setDetailPhase('error');
        setDetailError(error instanceof Error ? error.message : '会话详情加载失败');
      }
    },
    [mode],
  );

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      setDetailPhase('loading');
      return;
    }
    void loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  // 实时 SSE 事件：新思考开始/更新/结束时毫秒级刷新，告别高频空轮询
  useRealtimeEvent(['session-start', 'session-end'], () => {
    if (mode !== 'live') return;
    void loadSessions({ quiet: true });
    if (selectedId) void loadDetail(selectedId, { quiet: true });
  });

  useRealtimeEvent('session-update', (payload) => {
    if (mode !== 'live') return;
    const sid = typeof payload.sessionId === 'string' ? payload.sessionId : '';
    if (selectedId && (!sid || sid === selectedId)) {
      void loadDetail(selectedId, { quiet: true });
    }
  });

  // SSE 兜底安全轮询拉长至 15 秒 / 4 秒，切后台暂停。
  useEffect(() => {
    if (mode !== 'live') return;
    const tick = () => {
      if (pageHidden()) return;
      void loadSessions({ quiet: true });
    };
    const timer = window.setInterval(tick, 15_000);
    const onVisible = () => {
      if (!pageHidden()) void loadSessions({ quiet: true });
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [mode, loadSessions]);

  useEffect(() => {
    if (mode !== 'live' || !selectedId || detail?.status !== 'running') return;
    const tick = () => {
      if (pageHidden()) return;
      void loadDetail(selectedId, { quiet: true });
    };
    const timer = window.setInterval(tick, 4_000);
    const onVisible = () => {
      if (!pageHidden()) void loadDetail(selectedId, { quiet: true });
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [mode, selectedId, detail?.status, loadDetail]);

  // 列表项点击：传 id 而不是「每行各造一个闭包」，配合 memo 后
  // 点一行不会让剩下 79 行重新执行渲染函数。
  const selectSession = useCallback((id: string) => setSelectedId(id), []);
  const clearSelection = useCallback(() => setSelectedId(null), []);

  const resetMood = useCallback(async () => {
    if (!selectedId) return false;
    const current = summaries.find((session) => session.id === selectedId);
    if (!current) return false;
    setResetting(true);
    try {
      let mood: Mood | null;
      if (mode === 'demo') {
        await sleep(260);
        mood = {
          score: 50,
          label: '平静',
          lastInteractionAt: Date.now(),
          lastUpdatedAt: Date.now(),
          decayStage: 0,
        };
      } else {
        mood = await api.resetMood(current.chatKey);
      }
      if (!mood) throw new Error('情绪接口未返回状态');
      setSummaries((items) =>
        items.map((item) => (item.chatKey === current.chatKey ? { ...item, mood } : item)),
      );
      setDetail((value) => (value ? { ...value, mood } : value));
      return true;
    } catch {
      return false;
    } finally {
      setResetting(false);
    }
  }, [mode, selectedId, summaries]);

  const counts = useMemo(() => {
    const base: Record<SessionFilter, number> = {
      all: summaries.length,
      running: 0,
      done: 0,
      noreply: 0,
      error: 0,
      aborted: 0,
    };
    for (const session of summaries) base[session.status] += 1;
    return base;
  }, [summaries]);

  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword && filter === 'all') return summaries;
    return summaries.filter((session) => {
      if (filter !== 'all' && session.status !== filter) return false;
      if (!keyword) return true;
      return (
        session.chatName.toLowerCase().includes(keyword) ||
        session.chatKey.toLowerCase().includes(keyword) ||
        session.triggerSummary.toLowerCase().includes(keyword) ||
        session.model.toLowerCase().includes(keyword)
      );
    });
  }, [filter, query, summaries]);

  const selectedSummary =
    summaries.find((session) => session.id === selectedId) ?? (detail ? detail : null);

  const retryDetail = useCallback(() => {
    if (selectedId) void loadDetail(selectedId);
  }, [selectedId, loadDetail]);
  const reload = useCallback(() => void loadSessions(), [loadSessions]);

  return {
    mode,
    isDesktop,
    summaries,
    filtered,
    counts,
    listPhase,
    listError,
    refreshing,
    query,
    setQuery,
    filter,
    setFilter,
    selectedId,
    selectSession,
    clearSelection,
    selectedSummary,
    detail,
    detailPhase,
    detailError,
    resetting,
    reload,
    retryDetail,
    resetMood,
  };
}
