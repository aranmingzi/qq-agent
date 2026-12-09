import { startTransition, useCallback, useEffect, useState } from 'react';

export const HOME_ROOT = '/';
export const SETTINGS_ROOT = '/settings/qq';

/**
 * 旧路由 → 新 5 大一级工作台的平滑映射。
 * 保留所有历史书签、自动化脚本和内部跳转兼容，同时让主路由体系干净收敛。
 */
const LEGACY_REDIRECTS: Array<[string, string]> = [
  ['/sessions', '/chats/runs'],
  ['/archive', '/chats'],
  ['/health', '/settings/health'],
  ['/snowluma', '/settings/qq'],
  ['/qq-call', '/voice/qq-call'],
  ['/settings/voice', '/voice/studio'],
  ['/settings/persona', '/persona'],
  ['/settings/memes', '/persona/memes'],
  ['/settings/expressions', '/persona/expressions'],
  ['/settings/corpus', '/persona/corpus'],
  ['/settings/allowlist', '/settings/chat'],
  ['/settings/capabilities', '/settings/health'],
  ['/settings/desktop', '/settings/advanced'],
  ['/settings/onebot', '/settings/advanced'],
];

export function normalizeRoutePath(rawHash: string): string {
  const cleaned = rawHash.replace(/^#/, '').trim();
  if (!cleaned || cleaned === '/' || cleaned === '/home') return '/';
  const normalized = cleaned.startsWith('/') ? cleaned : `/${cleaned}`;
  if (normalized === '/settings') return SETTINGS_ROOT;
  for (const [legacy, target] of LEGACY_REDIRECTS) {
    if (normalized === legacy || normalized.startsWith(`${legacy}/`) || normalized.startsWith(`${legacy}?`)) {
      return target;
    }
  }
  return normalized;
}

function readPath(): string {
  if (typeof window === 'undefined') return HOME_ROOT;
  return normalizeRoutePath(window.location.hash);
}

export function navigateTo(path: string, options: { replace?: boolean } = {}) {
  const target = normalizeRoutePath(path);
  const next = `#${target}`;
  if (options.replace) {
    window.location.replace(next);
  } else {
    window.location.hash = target;
  }
}

export function useHashRoute() {
  const [path, setPath] = useState(readPath);

  useEffect(() => {
    const sync = () => {
      const raw = window.location.hash.replace(/^#/, '').trim();
      const next = normalizeRoutePath(raw);
      startTransition(() => setPath(next));
      if (raw && raw !== next && next !== '/') {
        window.location.replace(`#${next}`);
      }
    };
    window.addEventListener('hashchange', sync);
    sync();
    return () => window.removeEventListener('hashchange', sync);
  }, []);

  const navigate = useCallback((next: string) => navigateTo(next), []);
  return { path, navigate };
}

export function isSettingsPath(path: string) {
  return path.startsWith('/settings');
}
