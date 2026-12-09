import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CornerDownLeft,
  Eye,
  EyeOff,
  Moon,
  Pause,
  Play,
  Power,
  RefreshCw,
  Search,
  Sun,
  type LucideIcon,
} from 'lucide-react';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { commandJumpItems } from '@/lib/navigation';
import { cn } from '@/lib/utils';
import { useNavigationGuard } from '@/providers/navigation-guard-provider';
import { useGlobalPrivacy } from '@/providers/privacy-provider';
import { useTheme } from '@/providers/theme-provider';

interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  paused: boolean;
  onTogglePause: () => void;
  onRefreshStatus: () => void;
  onRequestRestart: () => void;
}

interface CommandItem {
  id: string;
  label: string;
  section: string;
  icon: LucideIcon;
  keywords: string[];
  shortcut?: string;
  run: () => void;
}

export function CommandPalette({
  open,
  onOpenChange,
  paused,
  onTogglePause,
  onRefreshStatus,
  onRequestRestart,
}: CommandPaletteProps) {
  const { requestNavigation } = useNavigationGuard();
  const { enabled: privacyEnabled, toggle: togglePrivacy } = useGlobalPrivacy();
  const { resolvedTheme, setTheme } = useTheme();
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        onOpenChange(!open);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onOpenChange]);

  useEffect(() => {
    if (open) {
      setQuery('');
      setActiveIndex(0);
      window.setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [open]);

  const items = useMemo<CommandItem[]>(() => {
    const actions: CommandItem[] = [
      {
        id: 'action:privacy',
        label: privacyEnabled ? '退出隐私 / 录屏模式' : '开启隐私 / 录屏模式',
        section: '快捷操作',
        icon: privacyEnabled ? EyeOff : Eye,
        keywords: ['隐私', '录屏', '打码', '脱敏', 'privacy'],
        shortcut: 'Ctrl+Shift+P',
        run: () => {
          togglePrivacy();
          onOpenChange(false);
        },
      },
      {
        id: 'action:pause',
        label: paused ? '恢复机器人回复' : '暂停机器人回复',
        section: '快捷操作',
        icon: paused ? Play : Pause,
        keywords: ['暂停', '恢复', 'pause', 'resume'],
        run: () => {
          onOpenChange(false);
          onTogglePause();
        },
      },
      {
        id: 'action:theme',
        label: resolvedTheme === 'dark' ? '切换到浅色「暖纸」外观' : '切换到深色「暖墨」外观',
        section: '快捷操作',
        icon: resolvedTheme === 'dark' ? Sun : Moon,
        keywords: ['主题', '深色', '浅色', '暗黑', 'theme', 'dark', 'light'],
        run: () => {
          setTheme(resolvedTheme === 'dark' ? 'light' : 'dark');
          onOpenChange(false);
        },
      },
      {
        id: 'action:refresh',
        label: '立即刷新运行状态',
        section: '快捷操作',
        icon: RefreshCw,
        keywords: ['刷新', '状态', 'refresh'],
        run: () => {
          onRefreshStatus();
          onOpenChange(false);
        },
      },
      {
        id: 'action:restart',
        label: '重启 QQ Agent 服务',
        section: '快捷操作',
        icon: Power,
        keywords: ['重启', 'restart'],
        run: () => {
          onOpenChange(false);
          onRequestRestart();
        },
      },
    ];

    const seen = new Set<string>();
    const navs: CommandItem[] = [];
    for (const nav of commandJumpItems) {
      const dedupeKey = `${nav.href}:${nav.label}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      navs.push({
        id: `nav:${dedupeKey}`,
        label: nav.label,
        section: nav.section,
        icon: nav.icon,
        keywords: nav.keywords,
        run: () => {
          onOpenChange(false);
          requestNavigation(nav.href);
        },
      });
    }

    return [...actions, ...navs];
  }, [
    privacyEnabled,
    togglePrivacy,
    paused,
    onTogglePause,
    resolvedTheme,
    setTheme,
    onRefreshStatus,
    onRequestRestart,
    onOpenChange,
    requestNavigation,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items.slice(0, 12);
    return items.filter((item) => {
      if (item.label.toLowerCase().includes(q)) return true;
      if (item.section.toLowerCase().includes(q)) return true;
      return item.keywords.some((kw) => kw.toLowerCase().includes(q));
    });
  }, [items, query]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  const runActive = () => {
    const target = filtered[activeIndex];
    if (target) target.run();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="top-[22%] max-w-[520px] translate-y-0 overflow-hidden p-0 shadow-float">
        <DialogTitle className="sr-only">快速跳转与命令面板</DialogTitle>
        <div className="flex items-center gap-2.5 border-b border-border px-4 py-3">
          <Search className="h-4 w-4 shrink-0 text-muted" aria-hidden="true" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setActiveIndex((idx) => (filtered.length ? (idx + 1) % filtered.length : 0));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setActiveIndex((idx) =>
                  filtered.length ? (idx - 1 + filtered.length) % filtered.length : 0,
                );
              } else if (e.key === 'Enter') {
                e.preventDefault();
                runActive();
              }
            }}
            placeholder="搜索页面、功能或快捷操作（如：语音、扫码、隐私、人设…）"
            className="w-full bg-transparent text-[13.5px] text-foreground outline-none placeholder:text-muted/75"
          />
          <kbd className="hidden rounded border border-border bg-surface-muted px-1.5 py-0.5 font-mono text-[10px] text-muted sm:inline">
            ESC
          </kbd>
        </div>

        <div className="scrollbar-thin max-h-[340px] overflow-y-auto p-2">
          {filtered.length === 0 ? (
            <div className="py-10 text-center text-[12.5px] text-muted">
              没有找到匹配「{query}」的入口或操作
            </div>
          ) : (
            <ul role="listbox" className="space-y-0.5">
              {filtered.map((item, idx) => {
                const Icon = item.icon;
                const active = idx === activeIndex;
                return (
                  <li key={item.id} role="option" aria-selected={active}>
                    <button
                      type="button"
                      onMouseEnter={() => setActiveIndex(idx)}
                      onClick={item.run}
                      className={cn(
                        'flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-[13px] transition-colors',
                        active
                          ? 'bg-accent-soft text-foreground'
                          : 'text-foreground/85 hover:bg-surface-muted',
                      )}
                    >
                      <Icon
                        className={cn('h-4 w-4 shrink-0', active ? 'text-accent' : 'text-muted')}
                        strokeWidth={1.8}
                      />
                      <span className="min-w-0 flex-1 truncate font-medium">{item.label}</span>
                      <span className="shrink-0 text-[11px] text-muted">{item.section}</span>
                      {item.shortcut ? (
                        <kbd className="hidden rounded border border-border bg-surface px-1.5 py-0.5 font-mono text-[10px] text-muted sm:inline">
                          {item.shortcut}
                        </kbd>
                      ) : active ? (
                        <CornerDownLeft className="h-3.5 w-3.5 shrink-0 text-accent" />
                      ) : null}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-border bg-surface-muted/50 px-4 py-2 text-[11px] text-muted">
          <span>↑↓ 选择 · Enter 执行</span>
          <span>随时按 Ctrl+K 唤起</span>
        </div>
      </DialogContent>
    </Dialog>
  );
}
