import { memo } from 'react';
import type { SubTabItem } from '@/lib/navigation';
import { cn } from '@/lib/utils';
import { useNavigationGuard } from '@/providers/navigation-guard-provider';

interface HubTabsProps {
  tabs: SubTabItem[];
  path: string;
  className?: string;
}

/** 工作台顶部柔和分段标签栏：用于通话与声音、角色与记忆、聊天动态的清爽切换。 */
export const HubTabs = memo(function HubTabs({ tabs, path, className }: HubTabsProps) {
  const { requestNavigation } = useNavigationGuard();

  return (
    <div
      className={cn(
        'flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border/80 bg-background/80 px-4 py-2 no-scrollbar lg:px-6',
        className,
      )}
      role="tablist"
    >
      {tabs.map((tab) => {
        const Icon = tab.icon;
        const active = tab.match(path);
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => requestNavigation(tab.href)}
            title={tab.description}
            className={cn(
              'focus-ring inline-flex shrink-0 items-center gap-2 rounded-lg px-3 py-1.5 text-[13px] transition-all duration-150',
              active
                ? 'bg-surface font-medium text-foreground shadow-card ring-1 ring-border'
                : 'text-muted hover:bg-surface-muted hover:text-foreground',
            )}
          >
            <Icon
              className={cn('h-3.5 w-3.5', active ? 'text-accent' : 'text-muted')}
              strokeWidth={active ? 2 : 1.75}
            />
            <span>{tab.label}</span>
          </button>
        );
      })}
    </div>
  );
});
