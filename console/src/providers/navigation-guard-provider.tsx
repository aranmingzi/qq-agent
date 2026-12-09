import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { ConfirmDialog } from '@/components/ui/dialog';
import { navigateTo } from '@/lib/router';

interface NavigationGuard {
  dirty: boolean;
  discard?: () => void;
}

interface NavigationGuardContextValue {
  registerGuard: (guard: NavigationGuard | null) => void;
  requestNavigation: (href: string) => void;
}

const NavigationGuardContext = createContext<NavigationGuardContextValue | null>(null);

export function NavigationGuardProvider({ children }: { children: ReactNode }) {
  // guard 存在 ref 里而不是 state：注册/注销 guard 不该让整棵导航树重渲染。
  // 侧栏每个 NavLink 都消费这个 context，之前 requestNavigation 依赖 guard，
  // 于是「模型 API 页脏了」→ guard 变 → context value 变 → 所有导航项重渲染。
  const guardRef = useRef<NavigationGuard | null>(null);
  const [pendingHref, setPendingHref] = useState<string | null>(null);

  const registerGuard = useCallback((next: NavigationGuard | null) => {
    guardRef.current = next;
    // 只在「是否脏」这个布尔值真的翻转时同步一次 UI，供对话框使用。
    setPendingHref((current) => (current && !next?.dirty ? null : current));
  }, []);

  const requestNavigation = useCallback((href: string) => {
    if (guardRef.current?.dirty) {
      setPendingHref(href);
      return;
    }
    navigateTo(href);
  }, []);

  const confirmLeave = useCallback(() => {
    guardRef.current?.discard?.();
    setPendingHref((current) => {
      if (current) navigateTo(current);
      return null;
    });
  }, []);

  // value 依赖全为空数组内的稳定引用 → 永远不换 identity。
  const value = useMemo(
    () => ({ registerGuard, requestNavigation }),
    [registerGuard, requestNavigation],
  );

  return (
    <NavigationGuardContext.Provider value={value}>
      {children}
      {/* 对话框只在真的要拦截时才挂载：没打开时不占 Radix Portal 与焦点陷阱。 */}
      {pendingHref ? (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open) setPendingHref(null);
          }}
          title="有未保存的更改"
          description="当前页的模型参数或密钥修改尚未保存。离开后这些修改会丢失，已保存的配置不会被改动。"
          confirmLabel="放弃更改并离开"
          cancelLabel="继续编辑"
          tone="danger"
          onConfirm={confirmLeave}
        />
      ) : null}
    </NavigationGuardContext.Provider>
  );
}

export function useNavigationGuard() {
  const value = useContext(NavigationGuardContext);
  if (!value) throw new Error('useNavigationGuard 必须在 NavigationGuardProvider 内使用');
  return value;
}
