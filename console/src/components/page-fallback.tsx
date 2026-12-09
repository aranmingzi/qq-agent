import { Skeleton } from '@/components/ui/skeleton';

/**
 * 路由级骨架。页面 chunk 下载/解析期间显示，尺寸贴近真实页面避免跳动：
 * 一条页面标题（h-5）+ 两块卡片，和绝大多数页面的第一屏结构一致。
 */
export function PageFallback({ label }: { label: string }) {
  return (
    <div
      className="mx-auto w-full max-w-[1080px] px-4 py-6 sm:px-6 lg:px-8"
      aria-busy="true"
      aria-label={`正在加载${label}`}
    >
      <Skeleton className="h-5 w-32" />
      <Skeleton className="mt-2 h-3.5 w-64 max-w-full" />
      <div className="mt-6 grid gap-4">
        <div className="rounded-xl border border-border bg-surface p-4 shadow-card">
          <Skeleton className="h-3.5 w-24" />
          <Skeleton className="mt-3 h-24 w-full" />
        </div>
        <div className="rounded-xl border border-border bg-surface p-4 shadow-card">
          <Skeleton className="h-3.5 w-20" />
          <Skeleton className="mt-3 h-16 w-full" />
        </div>
      </div>
    </div>
  );
}
