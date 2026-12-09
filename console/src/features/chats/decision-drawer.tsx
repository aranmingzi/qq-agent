import { useCallback, useEffect, useMemo, useState } from 'react';
import { HelpCircle, Loader2, RefreshCw } from 'lucide-react';
import { api, type GateDecision, type SkipRecord } from '@/lib/api';
import { chatLabel, relativeTime } from '@/lib/format';
import { cn } from '@/lib/utils';
import { useConsoleMode } from '@/providers/console-mode-provider';
import { SensitiveText } from '@/components/sensitive-text';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';

interface DecisionDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  chatKey?: string | null;
}

/**
 * 事发现场内嵌诊断抽屉：「TA 刚才为什么回 / 没回？」
 * 直接把运行体检里的闸门判定和跳过记录带到当前群聊旁边，排障不再来回切页。
 */
export function DecisionDrawer({ open, onOpenChange, chatKey }: DecisionDrawerProps) {
  const { mode } = useConsoleMode();
  const [scope, setScope] = useState<'current' | 'all'>(chatKey ? 'current' : 'all');
  const [loading, setLoading] = useState(false);
  const [gates, setGates] = useState<GateDecision[]>([]);
  const [skips, setSkips] = useState<SkipRecord[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setScope(chatKey ? 'current' : 'all');
  }, [chatKey]);

  const load = useCallback(async () => {
    if (mode === 'demo') {
      setGates([]);
      setSkips([]);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [g, s] = await Promise.all([api.gateDecisions(), api.skips(40)]);
      setGates(g);
      setSkips(s.items);
    } catch (err) {
      setError(err instanceof Error ? err.message : '诊断记录读取失败');
    } finally {
      setLoading(false);
    }
  }, [mode]);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  const visibleGates = useMemo(
    () => (scope === 'current' && chatKey ? gates.filter((g) => g.chatKey === chatKey) : gates).slice(0, 12),
    [gates, scope, chatKey],
  );

  const visibleSkips = useMemo(
    () => (scope === 'current' && chatKey ? skips.filter((s) => s.chatKey === chatKey) : skips).slice(0, 20),
    [skips, scope, chatKey],
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="left-auto right-0 top-0 flex h-dvh w-full max-w-[460px] translate-x-0 translate-y-0 flex-col rounded-none border-y-0 border-r-0 p-0">
        <DialogHeader className="border-b border-border px-5 py-4">
          <div className="flex items-center justify-between gap-2 pr-6">
            <DialogTitle className="flex items-center gap-2 text-[15px]">
              <HelpCircle className="h-4 w-4 text-accent" />
              刚才为什么回 / 没回
            </DialogTitle>
            <Button variant="ghost" size="icon-sm" onClick={() => void load()} disabled={loading} aria-label="刷新诊断">
              <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />
            </Button>
          </div>
          <DialogDescription className="text-[12px]">
            查看机器人收到消息后的闸门判定与沉默原因，无需切去运行体检。
          </DialogDescription>
          {chatKey ? (
            <div className="mt-2 flex items-center gap-1.5 pt-1">
              <button
                type="button"
                onClick={() => setScope('current')}
                className={cn(
                  'rounded-lg px-2.5 py-1 text-[12px] transition-colors',
                  scope === 'current'
                    ? 'bg-accent-soft font-medium text-accent'
                    : 'text-muted hover:bg-surface-muted hover:text-foreground',
                )}
              >
                只看当前聊天
              </button>
              <button
                type="button"
                onClick={() => setScope('all')}
                className={cn(
                  'rounded-lg px-2.5 py-1 text-[12px] transition-colors',
                  scope === 'all'
                    ? 'bg-accent-soft font-medium text-accent'
                    : 'text-muted hover:bg-surface-muted hover:text-foreground',
                )}
              >
                全部最近记录
              </button>
            </div>
          ) : null}
        </DialogHeader>

        <div className="scrollbar-thin min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4">
          {mode === 'demo' ? (
            <p className="rounded-xl bg-surface-muted/60 px-4 py-6 text-center text-[12.5px] text-muted">
              演示模式下不产生真实判定记录。
            </p>
          ) : loading && visibleGates.length === 0 && visibleSkips.length === 0 ? (
            <div className="flex items-center justify-center gap-2 py-12 text-[13px] text-muted">
              <Loader2 className="h-4 w-4 animate-spin" />
              正在读取判定记录…
            </div>
          ) : error ? (
            <p className="rounded-xl border border-danger/25 bg-danger-soft px-3.5 py-2.5 text-[12.5px] text-danger">
              {error}
            </p>
          ) : (
            <>
              <section>
                <h4 className="mb-2 text-[12px] font-semibold text-muted">最近闸门判定</h4>
                {visibleGates.length === 0 ? (
                  <p className="rounded-xl border border-dashed border-border px-3.5 py-4 text-center text-[12px] text-muted">
                    暂无匹配的判定记录
                  </p>
                ) : (
                  <ul className="space-y-2">
                    {visibleGates.map((g, idx) => (
                      <li
                        key={`${g.chatKey}-${g.at}-${idx}`}
                        className="rounded-xl border border-border bg-surface p-3 text-[12px]"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate font-medium text-foreground">
                            <SensitiveText
                              value={chatLabel(g.chatKey)}
                              stableKey={g.chatKey}
                              kind={g.chatKey.startsWith('group:') ? 'group' : 'friend'}
                            />
                          </span>
                          <Badge variant={g.wake ? 'success' : 'neutral'}>
                            {g.wake ? '决定回复' : '保持沉默'}
                          </Badge>
                        </div>
                        <p className="mt-1 text-[11.5px] leading-5 text-muted">
                          {g.reason || (g.toOther ? '对方在和其他人对话' : g.sideTalk ? '旁听中未插话' : '按常规规则判定')}
                          {g.probability !== null ? ` · 概率 ${Math.round(g.probability * 100)}%` : ''}
                        </p>
                        {g.at ? (
                          <p className="mt-1 text-[10.5px] text-muted/75">{relativeTime(g.at)}</p>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section>
                <h4 className="mb-2 text-[12px] font-semibold text-muted">没开口的具体原因</h4>
                {visibleSkips.length === 0 ? (
                  <p className="rounded-xl border border-dashed border-border px-3.5 py-4 text-center text-[12px] text-muted">
                    暂无跳过记录
                  </p>
                ) : (
                  <ul className="space-y-2">
                    {visibleSkips.map((item, idx) => (
                      <li
                        key={`${item.chatKey}-${item.at}-${idx}`}
                        className="rounded-xl border border-border/80 bg-surface-muted/45 p-3 text-[12px]"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate font-medium text-foreground">
                            <SensitiveText
                              value={chatLabel(item.chatKey)}
                              stableKey={item.chatKey}
                              kind={item.chatKey.startsWith('group:') ? 'group' : 'friend'}
                            />
                          </span>
                          <span className="shrink-0 rounded bg-surface px-1.5 py-0.5 text-[10.5px] font-medium text-muted">
                            {item.label || item.stage}
                          </span>
                        </div>
                        <p className="mt-1 text-[11.5px] leading-5 text-muted">
                          {item.hint || item.reason || '触发静音或防刷屏条件'}
                        </p>
                        {item.action ? (
                          <p className="mt-1 text-[11px] text-accent">建议：{item.action}</p>
                        ) : null}
                        {item.at ? (
                          <p className="mt-1 text-[10.5px] text-muted/75">{relativeTime(item.at)}</p>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
