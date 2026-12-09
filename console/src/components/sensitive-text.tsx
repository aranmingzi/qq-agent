import { cn } from '@/lib/utils';
import { useGlobalPrivacy, type SensitiveKind } from '@/providers/privacy-provider';

interface SensitiveTextProps {
  value: string | null | undefined;
  /** 用于生成稳定别名的标识（如 chatKey / groupId / userId），不传则回退 value。 */
  stableKey?: string | null;
  kind?: SensitiveKind;
  fallback?: string;
  className?: string;
  /** mode='message' 用于聊天正文遮罩，mode='id' 用于 QQ/群号脱敏，mode='name' 用于群名/昵称别名。 */
  mode?: 'name' | 'id' | 'message';
}

export function SensitiveText({
  value,
  stableKey,
  kind = 'chat',
  fallback = '—',
  className,
  mode = 'name',
}: SensitiveTextProps) {
  const { enabled, maskName, maskId, maskMessage } = useGlobalPrivacy();
  const raw = String(value ?? '').trim();

  if (!enabled) {
    return <span className={className}>{raw || fallback}</span>;
  }

  let masked = fallback;
  if (mode === 'id') {
    masked = maskId(raw);
  } else if (mode === 'message') {
    masked = raw ? maskMessage(raw) : fallback;
  } else {
    masked = maskName(stableKey || raw, kind);
  }

  return (
    <span
      className={cn(
        mode === 'message' && 'italic text-muted/80',
        mode === 'id' && 'font-mono tracking-wider text-muted',
        className,
      )}
    >
      {masked}
    </span>
  );
}

interface SensitiveAvatarProps {
  src?: string | null;
  name?: string | null;
  stableKey?: string | null;
  kind?: SensitiveKind;
  size?: 'sm' | 'md' | 'lg';
  className?: string;
}

const SIZE_CLASSES: Record<'sm' | 'md' | 'lg', string> = {
  sm: 'h-7 w-7 text-[11px]',
  md: 'h-9 w-9 text-[13px]',
  lg: 'h-12 w-12 text-[16px]',
};

export function SensitiveAvatar({
  src,
  name,
  stableKey,
  kind = 'chat',
  size = 'md',
  className,
}: SensitiveAvatarProps) {
  const { enabled, maskName } = useGlobalPrivacy();
  const label = enabled ? maskName(stableKey || name, kind) : String(name ?? '').trim() || 'TA';
  const glyph = enabled
    ? kind === 'group'
      ? '群'
      : kind === 'account'
        ? 'TA'
        : '友'
    : label.slice(0, 1);

  if (!enabled && src) {
    return (
      <img
        src={src}
        alt={label}
        loading="lazy"
        className={cn(
          'shrink-0 rounded-full object-cover ring-1 ring-border',
          SIZE_CLASSES[size],
          className,
        )}
      />
    );
  }

  return (
    <span
      aria-label={label}
      className={cn(
        'inline-flex shrink-0 items-center justify-center rounded-full bg-accent-soft font-semibold text-accent ring-1 ring-accent/15',
        SIZE_CLASSES[size],
        className,
      )}
    >
      {glyph}
    </span>
  );
}
