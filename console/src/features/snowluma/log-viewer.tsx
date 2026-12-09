import { useEffect, useRef, useState } from 'react';
import { Highlight, themes } from 'prism-react-renderer';
import {
  ArrowDownToLine,
  Braces,
  RefreshCw,
  Terminal,
  Trash2,
} from 'lucide-react';
import type { SnowLumaLogLine } from '@/types';
import { formatClock } from '@/lib/format';
import { redactSecrets } from '@/lib/redact';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { ConfirmDialog } from '@/components/ui/dialog';
import { CopyButton } from '@/components/copy-button';

const levelMeta = {
  info: { label: 'INFO', className: 'border-sky-400/20 bg-sky-400/10 text-sky-300' },
  debug: { label: 'DEBUG', className: 'border-slate-400/20 bg-slate-400/10 text-slate-300' },
  warn: { label: 'WARN', className: 'border-amber-400/20 bg-amber-400/10 text-amber-300' },
  error: { label: 'ERROR', className: 'border-rose-400/25 bg-rose-400/10 text-rose-300' },
} as const;

function JsonLine({ text }: { text: string }) {
  return (
    <Highlight theme={themes.vsDark} code={text} language="json">
      {({ className, style, tokens, getLineProps, getTokenProps }) => (
        <pre
          className={cn(
            className,
            'm-0 whitespace-pre-wrap break-words bg-transparent p-0 font-mono text-[11px] leading-[1.7]',
          )}
          style={{ ...style, background: 'transparent' }}
        >
          {tokens.map((line, index) => (
            <span key={index} {...getLineProps({ line })}>
              {line.map((token, tokenIndex) => (
                <span key={tokenIndex} {...getTokenProps({ token })} />
              ))}
            </span>
          ))}
        </pre>
      )}
    </Highlight>
  );
}

interface LogViewerProps {
  logs: SnowLumaLogLine[];
  loading?: boolean;
  onRefresh: () => void;
}

export function LogViewer({ logs, loading, onRefresh }: LogViewerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [autoScroll, setAutoScroll] = useState(true);
  const [following, setFollowing] = useState(true);
  const [clearAt, setClearAt] = useState<number | null>(null);
  const [clearOpen, setClearOpen] = useState(false);

  const visible = (clearAt == null ? logs : logs.slice(clearAt)).slice(-400);

  const scrollToBottom = () => {
    const node = containerRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  };

  useEffect(() => {
    if (autoScroll && following) scrollToBottom();
  }, [autoScroll, following, logs]);

  const handleScroll = () => {
    const node = containerRef.current;
    if (!node) return;
    const distance = node.scrollHeight - node.scrollTop - node.clientHeight;
    if (distance < 28) {
      if (!following) setFollowing(true);
    } else if (following) {
      setFollowing(false);
    }
  };

  const clearView = () => {
    setClearAt(logs.length);
    setClearOpen(false);
    setFollowing(true);
  };

  const copyText = visible
    .map((log) => `[${formatClock(log.at)}] ${log.level.toUpperCase()} ${redactSecrets(log.text)}`)
    .join('\n');

  return (
    <div className="overflow-hidden rounded-xl border border-border bg-surface shadow-card">
      <div className="flex flex-col gap-3 border-b border-border px-4 py-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex items-center gap-2">
          <span className="flex h-7 w-7 items-center justify-center rounded-md bg-surface-muted text-muted">
            <Terminal className="h-3.5 w-3.5" />
          </span>
          <div>
            <h2 className="text-[13px] font-semibold text-foreground">运行日志</h2>
            <p className="text-[10.5px] text-muted">
              终端视图 · 最近 {logs.length} 行 · 密钥与 Token 已脱敏
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label
            htmlFor="auto-scroll"
            className="flex h-8 cursor-pointer items-center gap-2 rounded-md px-2 text-[11.5px] text-muted"
          >
            <Switch
              id="auto-scroll"
              checked={autoScroll}
              onCheckedChange={(checked) => {
                setAutoScroll(checked);
                if (checked) {
                  setFollowing(true);
                  scrollToBottom();
                }
              }}
              aria-label="自动滚动日志"
            />
            自动滚动
          </label>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setClearAt(null);
              onRefresh();
            }}
            disabled={loading}
            className="text-muted"
          >
            <RefreshCw className={loading ? 'animate-spin' : ''} />
            刷新
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setClearOpen(true)}
            className="text-muted"
          >
            <Trash2 />
            清空视图
          </Button>
          <CopyButton
            text={copyText}
            label="复制日志"
            variant="secondary"
            size="sm"
          />
        </div>
      </div>

      <div className="relative">
        <div
          ref={containerRef}
          onScroll={handleScroll}
          role="log"
          aria-label="SnowLuma 运行日志"
          aria-live="off"
          className="log-terminal scrollbar-thin h-[420px] overflow-y-auto border-0"
        >
          {visible.length ? (
            <div className="min-w-0 py-2">
              {visible.map((log, index) => {
                const clean = redactSecrets(log.text);
                const trimmed = clean.trim();
                const isJson = trimmed.startsWith('{') && trimmed.endsWith('}');
                const meta = levelMeta[log.level];
                return (
                  <div
                    key={log.id}
                    className="group flex items-start gap-2 px-3 py-1 hover:bg-white/[0.035]"
                  >
                    <span className="w-9 shrink-0 select-none pt-0.5 text-right font-mono text-[10px] tabular-nums text-slate-500">
                      {String(index + 1).padStart(2, '0')}
                    </span>
                    <span className="hidden w-[58px] shrink-0 select-none pt-0.5 font-mono text-[10px] tabular-nums text-slate-500 sm:block">
                      {formatClock(log.at)}
                    </span>
                    <span
                      className={cn(
                        'mt-0.5 hidden w-[46px] shrink-0 rounded border px-1 text-center font-mono text-[9px] leading-4 sm:block',
                        meta.className,
                      )}
                    >
                      {meta.label}
                    </span>
                    <div className="min-w-0 flex-1">
                      {isJson ? (
                        <JsonLine text={clean} />
                      ) : (
                        <p className="m-0 whitespace-pre-wrap break-words font-mono text-[11px] leading-[1.7] text-slate-300">
                          {clean}
                        </p>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="flex h-full flex-col items-center justify-center gap-2 text-slate-500">
              <Braces className="h-5 w-5" />
              <p className="text-[11.5px]">当前视图没有日志</p>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setClearAt(null);
                  onRefresh();
                }}
                className="text-slate-300 hover:bg-white/10 hover:text-white"
              >
                <RefreshCw />
                重新读取
              </Button>
            </div>
          )}
        </div>

        {!following && visible.length ? (
          <div className="pointer-events-none absolute bottom-3 left-0 right-0 flex justify-center">
            <Button
              variant="primary"
              size="sm"
              className="pointer-events-auto shadow-popover"
              onClick={() => {
                setFollowing(true);
                setAutoScroll(true);
                scrollToBottom();
              }}
            >
              <ArrowDownToLine />
              返回最新日志
            </Button>
          </div>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-surface-muted/40 px-4 py-2 text-[10.5px] text-muted">
        <span className="flex items-center gap-1.5">
          <span className="h-1.5 w-1.5 rounded-full bg-success" />
          {following ? '正在跟随最新日志' : '已暂停跟随，向上查看历史'}
        </span>
        <span>清空视图只影响本页，不删除服务端或磁盘日志</span>
      </div>

      <ConfirmDialog
        open={clearOpen}
        onOpenChange={setClearOpen}
        title="清空当前日志视图？"
        description="只会清空这个浏览器页面里的日志视图，不会删除服务端内存日志或 snowluma/logs 下的磁盘记录。新产生的日志仍会继续显示。"
        confirmLabel="清空视图"
        tone="danger"
        onConfirm={clearView}
      />
    </div>
  );
}
