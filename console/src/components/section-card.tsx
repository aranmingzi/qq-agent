import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

interface SectionCardProps {
  title: string;
  description?: ReactNode;
  /** 兼容旧调用：图标不再渲染（排版承担层级，不留图标片）。保留 prop 避免全量改调用方。 */
  icon?: unknown;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  contentClassName?: string;
  id?: string;
}

export function SectionCard({
  title,
  description,
  icon: _icon,
  actions,
  children,
  className,
  contentClassName,
  id,
}: SectionCardProps) {
  return (
    <section
      id={id}
      className={cn(
        'overflow-hidden rounded-xl border border-border bg-surface shadow-card',
        className,
      )}
      aria-labelledby={id ? `${id}-title` : undefined}
    >
      <div className="flex flex-col gap-3 border-b border-border px-5 py-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h2
            id={id ? `${id}-title` : undefined}
            className="text-[14px] font-semibold leading-6 tracking-[-0.01em] text-foreground"
          >
            {title}
          </h2>
          {description ? (
            <p className="mt-0.5 text-[12px] leading-5 text-muted">{description}</p>
          ) : null}
        </div>
        {actions ? <div className="flex shrink-0 items-center gap-2">{actions}</div> : null}
      </div>
      <div className={cn('p-5', contentClassName)}>{children}</div>
    </section>
  );
}
