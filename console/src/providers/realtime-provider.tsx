import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useConsoleMode } from '@/providers/console-mode-provider';

export type RealtimeConnectionState = 'connected' | 'connecting' | 'offline' | 'demo';

export type RealtimeEventType =
  | 'status'
  | 'onebot-status'
  | 'onebot-health'
  | 'onebot-exhausted'
  | 'snowluma-status'
  | 'snowluma-log'
  | 'session-start'
  | 'session-update'
  | 'session-end'
  | 'chat-update'
  | 'skip'
  | 'feedback'
  | 'job.queued'
  | 'job.started'
  | 'job.stage'
  | 'job.progress'
  | 'job.done'
  | 'job.failed'
  | 'job.canceled'
  | 'vision-scan';

export type RealtimeListener = (payload: Record<string, unknown>, type: RealtimeEventType) => void;

const SUBSCRIBED_EVENTS: RealtimeEventType[] = [
  'status',
  'onebot-status',
  'onebot-health',
  'onebot-exhausted',
  'snowluma-status',
  'snowluma-log',
  'session-start',
  'session-update',
  'session-end',
  'chat-update',
  'skip',
  'feedback',
  'job.queued',
  'job.started',
  'job.stage',
  'job.progress',
  'job.done',
  'job.failed',
  'job.canceled',
  'vision-scan',
];

interface RealtimeContextValue {
  connectionState: RealtimeConnectionState;
  subscribe: (types: RealtimeEventType | RealtimeEventType[], listener: RealtimeListener) => () => void;
}

const RealtimeContext = createContext<RealtimeContextValue | null>(null);

function parseData(raw: string): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : { value: parsed };
  } catch {
    return { text: raw };
  }
}

export function RealtimeProvider({ children }: { children: ReactNode }) {
  const { mode } = useConsoleMode();
  const [connectionState, setConnectionState] = useState<RealtimeConnectionState>(
    mode === 'demo' ? 'demo' : 'connecting',
  );
  const listenersRef = useRef<Map<RealtimeEventType, Set<RealtimeListener>>>(new Map());
  const cursorRef = useRef<number | null>(null);

  const dispatch = useCallback((type: RealtimeEventType, payload: Record<string, unknown>) => {
    const bucket = listenersRef.current.get(type);
    if (!bucket || bucket.size === 0) return;
    for (const listener of bucket) {
      try {
        listener(payload, type);
      } catch {
        // 单个订阅者出错不影响其他模块接收事件
      }
    }
  }, []);

  const subscribe = useCallback(
    (types: RealtimeEventType | RealtimeEventType[], listener: RealtimeListener) => {
      const list = Array.isArray(types) ? types : [types];
      for (const type of list) {
        let bucket = listenersRef.current.get(type);
        if (!bucket) {
          bucket = new Set();
          listenersRef.current.set(type, bucket);
        }
        bucket.add(listener);
      }
      return () => {
        for (const type of list) {
          listenersRef.current.get(type)?.delete(listener);
        }
      };
    },
    [],
  );

  useEffect(() => {
    if (mode === 'demo') {
      setConnectionState('demo');
      return;
    }
    if (typeof EventSource === 'undefined') {
      setConnectionState('offline');
      return;
    }

    let closed = false;
    let source: EventSource | null = null;
    let retryTimer: number | null = null;
    let retryDelay = 1500;

    const connect = () => {
      if (closed) return;
      setConnectionState('connecting');
      const query = cursorRef.current !== null ? `?after=${cursorRef.current}` : '';
      const es = new EventSource(`/api/events${query}`);
      source = es;

      es.addEventListener('hello', (ev) => {
        const data = parseData((ev as MessageEvent).data);
        const cur = Number(data.cursor);
        if (Number.isFinite(cur) && cur >= 0) cursorRef.current = cur;
        retryDelay = 1500;
        setConnectionState('connected');
        // 若断线期间有游标缺口，主动触发一次全量状态对齐
        if (data.gap === true) {
          dispatch('status', { gap: true });
        }
      });

      es.onopen = () => {
        retryDelay = 1500;
        setConnectionState('connected');
      };

      for (const eventType of SUBSCRIBED_EVENTS) {
        es.addEventListener(eventType, (ev) => {
          const msg = ev as MessageEvent;
          const seq = Number(msg.lastEventId);
          if (Number.isFinite(seq) && seq > 0) cursorRef.current = seq;
          dispatch(eventType, parseData(msg.data));
        });
      }

      es.onerror = () => {
        if (closed) return;
        setConnectionState('offline');
        try {
          es.close();
        } catch {
          // ignore
        }
        if (source === es) source = null;
        if (retryTimer !== null) window.clearTimeout(retryTimer);
        retryTimer = window.setTimeout(connect, retryDelay);
        retryDelay = Math.min(retryDelay * 1.6, 15_000);
      };
    };

    connect();

    return () => {
      closed = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      try {
        source?.close();
      } catch {
        // ignore
      }
    };
  }, [mode, dispatch]);

  const value = useMemo<RealtimeContextValue>(
    () => ({ connectionState, subscribe }),
    [connectionState, subscribe],
  );

  return <RealtimeContext.Provider value={value}>{children}</RealtimeContext.Provider>;
}

export function useRealtime() {
  const ctx = useContext(RealtimeContext);
  if (!ctx) throw new Error('useRealtime 必须在 RealtimeProvider 内使用');
  return ctx;
}

export function useRealtimeEvent(
  types: RealtimeEventType | RealtimeEventType[],
  handler: RealtimeListener,
) {
  const { subscribe } = useRealtime();
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  const key = Array.isArray(types) ? types.join(',') : types;

  useEffect(() => {
    const list = key.split(',') as RealtimeEventType[];
    return subscribe(list, (payload, type) => handlerRef.current(payload, type));
  }, [key, subscribe]);
}
