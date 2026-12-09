import { cn } from '@/lib/utils';

interface BrandMarkProps {
  size?: number;
  online?: boolean;
  className?: string;
}

/**
 * 墨章：一个实心墨色圆 + 纸色双环轨道与节点。
 * 墨色令牌反转时（深色模式）自动变成粉笔色印章，无需二套图形。
 */
export function BrandMark({ size = 32, online, className }: BrandMarkProps) {
  return (
    <span
      className={cn('relative inline-flex shrink-0', className)}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <svg viewBox="0 0 32 32" width={size} height={size} fill="none">
        <circle cx="16" cy="16" r="15" className="fill-primary-strong" />
        <circle
          cx="16"
          cy="16"
          r="9.5"
          stroke="rgb(var(--primary-foreground))"
          strokeOpacity="0.9"
          strokeWidth="1.5"
        />
        <circle cx="16" cy="16" r="2.4" fill="rgb(var(--primary-foreground))" />
        <circle
          cx="23.6"
          cy="8.4"
          r="1.9"
          fill="rgb(var(--primary-foreground))"
          fillOpacity="0.9"
        />
        <path
          d="M22.2 9.8C20.9 11.6 18.7 13 16 13.4"
          stroke="rgb(var(--primary-foreground))"
          strokeOpacity="0.5"
          strokeWidth="1.2"
          strokeLinecap="round"
        />
      </svg>
      {online != null ? (
        <span
          className={cn(
            'absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-sidebar',
            online ? 'bg-success' : 'bg-muted',
          )}
        />
      ) : null}
    </span>
  );
}
