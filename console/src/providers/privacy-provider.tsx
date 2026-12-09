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
import { useToast } from '@/providers/toast-provider';

export type SensitiveKind = 'group' | 'friend' | 'account' | 'chat';

interface PrivacyContextValue {
  /** 是否开启全局隐私/录屏模式（默认关闭；一键开启后全局脱敏）。 */
  enabled: boolean;
  setEnabled: (next: boolean) => void;
  toggle: () => void;
  /** 生成在当前会话内稳定的别名，避免列表重新渲染时编号乱跳。 */
  maskName: (rawIdOrName: string | null | undefined, kind?: SensitiveKind) => string;
  maskId: (rawId?: string | null) => string;
  maskMessage: (rawText?: string | null) => string;
}

const PrivacyContext = createContext<PrivacyContextValue | null>(null);

const GROUP_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

function formatAlias(kind: SensitiveKind, index: number): string {
  if (kind === 'account') return '我的 QQ 账号';
  if (kind === 'group') {
    const letter =
      index < GROUP_LETTERS.length ? GROUP_LETTERS[index] : `${index + 1}`;
    return `群聊 ${letter}`;
  }
  if (kind === 'friend') {
    return `好友 ${String(index + 1).padStart(2, '0')}`;
  }
  return `会话对象 ${String(index + 1).padStart(2, '0')}`;
}

export function PrivacyProvider({ children }: { children: ReactNode }) {
  const [enabled, setEnabledState] = useState(false);
  const enabledRef = useRef(false);
  const toast = useToast();
  const aliasMapRef = useRef<Map<string, string>>(new Map());
  const countersRef = useRef<Record<SensitiveKind, number>>({
    group: 0,
    friend: 0,
    account: 0,
    chat: 0,
  });

  const setEnabled = useCallback(
    (next: boolean) => {
      if (enabledRef.current === next) return;
      enabledRef.current = next;
      setEnabledState(next);
      toast({
        title: next ? '隐私 / 录屏模式已开启' : '已退出隐私模式',
        description: next
          ? '群名、昵称、QQ 号与聊天正文已全局脱敏，可安心截图或录屏。'
          : '已恢复显示真实群名、好友昵称与消息内容。',
        variant: 'info',
      });
    },
    [toast],
  );

  const toggle = useCallback(() => {
    setEnabled(!enabledRef.current);
  }, [setEnabled]);

  // 全局快捷键 Ctrl+Shift+P / Cmd+Shift+P 一键切换隐私模式
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'p') {
        event.preventDefault();
        toggle();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [toggle]);

  const maskName = useCallback(
    (rawIdOrName: string | null | undefined, kind: SensitiveKind = 'chat') => {
      const raw = String(rawIdOrName ?? '').trim();
      if (!enabled) return raw;
      if (kind === 'account') return '我的 QQ 账号';
      const key = `${kind}:${raw || 'default'}`;
      const existing = aliasMapRef.current.get(key);
      if (existing) return existing;
      const idx = countersRef.current[kind]++;
      const alias = formatAlias(kind, idx);
      aliasMapRef.current.set(key, alias);
      return alias;
    },
    [enabled],
  );

  const maskId = useCallback(
    (rawId?: string | null) => {
      const raw = String(rawId ?? '').trim();
      if (!enabled) return raw;
      return '••••••••';
    },
    [enabled],
  );

  const maskMessage = useCallback(
    (rawText?: string | null) => {
      const raw = String(rawText ?? '');
      if (!enabled) return raw;
      if (!raw.trim()) return '';
      return '••••••••（隐私模式已隐藏消息内容）';
    },
    [enabled],
  );

  const value = useMemo<PrivacyContextValue>(
    () => ({ enabled, setEnabled, toggle, maskName, maskId, maskMessage }),
    [enabled, setEnabled, toggle, maskName, maskId, maskMessage],
  );

  return <PrivacyContext.Provider value={value}>{children}</PrivacyContext.Provider>;
}

export function useGlobalPrivacy() {
  const ctx = useContext(PrivacyContext);
  if (!ctx) throw new Error('useGlobalPrivacy 必须在 PrivacyProvider 内使用');
  return ctx;
}
