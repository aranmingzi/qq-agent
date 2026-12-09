import { useEffect } from 'react';
import { Loader2, Save, Undo2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

interface FloatingSaveBarProps {
  dirty: boolean;
  saving?: boolean;
  disabled?: boolean;
  errorText?: string | null;
  saveLabel?: string;
  onSave: () => void;
  onDiscard?: () => void;
  className?: string;
}

/**
 * 统一底部悬浮保存条：
 * 仅在表单有未保存更改时优雅浮现，并自动绑定 Ctrl+S / Cmd+S 快捷键，
 * 让用户在长页面任意位置都能顺手保存，不再来回翻到顶部找按钮。
 */
export function FloatingSaveBar({
  dirty,
  saving = false,
  disabled = false,
  errorText,
  saveLabel = '保存修改',
  onSave,
  onDiscard,
  className,
}: FloatingSaveBarProps) {
  useEffect(() => {
    if (!dirty) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        if (!saving && !disabled) onSave();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [dirty, saving, disabled, onSave]);

  if (!dirty) return null;

  return (
    <div
      className={cn(
        'pointer-events-none sticky bottom-4 z-30 mt-6 flex justify-center px-3',
        className,
      )}
    >
      <div className="pointer-events-auto flex flex-wrap items-center gap-3 rounded-2xl border border-border-strong/90 bg-elevated/95 px-4 py-2.5 shadow-float backdrop-blur-sm animate-scale-in">
        <div className="flex items-center gap-2 pr-1">
          <span
            className={cn(
              'h-2 w-2 rounded-full',
              errorText ? 'bg-danger' : 'bg-accent animate-pulse',
            )}
            aria-hidden="true"
          />
          <span className={cn('text-[12.5px] font-medium', errorText ? 'text-danger' : 'text-foreground')}>
            {errorText || '有未保存的修改'}
          </span>
        </div>

        <div className="flex items-center gap-2">
          {onDiscard ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={onDiscard}
              disabled={saving}
              className="h-8 gap-1.5"
            >
              <Undo2 className="h-3.5 w-3.5" />
              放弃
            </Button>
          ) : null}
          <Button
            variant="primary"
            size="sm"
            onClick={onSave}
            disabled={saving || disabled}
            className="h-8 gap-1.5 bg-accent text-accent-foreground hover:bg-accent-strong"
          >
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
            {saveLabel}
            <kbd className="ml-0.5 hidden rounded bg-white/15 px-1 py-0.5 font-mono text-[10px] sm:inline">
              Ctrl S
            </kbd>
          </Button>
        </div>
      </div>
    </div>
  );
}
