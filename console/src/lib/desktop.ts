export type DesktopTrayAction = 'open-voice' | 'toggle-privacy' | 'open-home' | 'open-settings';

interface QqAgentDesktopBridge {
  isElectron?: boolean;
  platform?: string;
  setThemeOverlay?: (theme: 'light' | 'dark') => void;
  onTrayAction?: (handler: (action: DesktopTrayAction) => void) => () => void;
}

declare global {
  interface Window {
    qqAgentDesktop?: QqAgentDesktopBridge;
  }
}

export function isElectronDesktop(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean(window.qqAgentDesktop?.isElectron);
}

/** Windows Electron 启用了 titleBarOverlay，顶栏右侧需要留出原生三键安全区。 */
export function hasWinTitleBarOverlay(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean(window.qqAgentDesktop?.isElectron && window.qqAgentDesktop.platform === 'win32');
}

export function syncDesktopThemeOverlay(resolvedTheme: 'light' | 'dark'): void {
  try {
    window.qqAgentDesktop?.setThemeOverlay?.(resolvedTheme);
  } catch {
    // 浏览器访问或旧壳层忽略
  }
}

export function subscribeDesktopTrayActions(
  handler: (action: DesktopTrayAction) => void,
): () => void {
  if (typeof window === 'undefined' || !window.qqAgentDesktop?.onTrayAction) {
    return () => {};
  }
  return window.qqAgentDesktop.onTrayAction(handler);
}
