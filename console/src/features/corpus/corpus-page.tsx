import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  AlertCircle,
  Check,
  MessageSquareText,
  RefreshCw,
  ToggleRight,
} from 'lucide-react';
import type { TiebaCorpusMode, TiebaCorpusState, TiebaCorpusStrength } from '@/lib/api';
import { api } from '@/lib/api';
import { useConsoleMode } from '@/providers/console-mode-provider';
import { PageHeader } from '@/components/page-header';
import { SectionCard } from '@/components/section-card';
import { EmptyState } from '@/components/empty-state';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

const MODE_LABEL: Record<TiebaCorpusMode, string> = {
  hint: '只要结论',
  sample: '只要例句',
  both: '结论 + 例句',
};

const MODE_HINT: Record<TiebaCorpusMode, string> = {
  hint: '只给「句子短、爱反问、别总结」这类特征，最省 token，也最不容易被抄。',
  sample: '只给几条真实楼层当节奏参考，特征靠模型自己归纳。',
  both: '特征打底 + 例句佐证，中等强度，默认就是这个。',
};

const STRENGTH_LABEL: Record<TiebaCorpusStrength, string> = {
  light: '轻',
  medium: '中',
  strong: '重',
};

const STRENGTH_HINT: Record<TiebaCorpusStrength, string> = {
  light: '只留最稳的两条规律，几乎不会盖住人设。',
  medium: '画像 + 3 条例句，日常聊天够用。',
  strong: '画像全文 + 5 条例句；话会明显更冲、更短，正经场景可能显得敷衍。',
};

function pct(v: number) {
  return `${Math.round(v * 100)}%`;
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-lg border border-border bg-surface-muted/40 px-3 py-2.5">
      <p className="text-[11px] text-muted">{label}</p>
      <p className="mt-0.5 text-[15px] font-medium leading-6 text-foreground">{value}</p>
      {hint ? <p className="text-[10.5px] leading-4 text-muted/80">{hint}</p> : null}
    </div>
  );
}

function Row({
  title,
  description,
  children,
  htmlId,
}: {
  title: string;
  description?: string;
  children: ReactNode;
  htmlId?: string;
}) {
  return (
    <div className="flex flex-col gap-2.5 px-5 py-3.5 sm:flex-row sm:items-start sm:justify-between sm:gap-6">
      <div className="min-w-0">
        <label htmlFor={htmlId} className="text-[13px] font-medium text-foreground">
          {title}
        </label>
        {description ? (
          <p className="mt-0.5 max-w-xl text-[11.5px] leading-5 text-muted">{description}</p>
        ) : null}
      </div>
      <div className="shrink-0 sm:w-[190px]">{children}</div>
    </div>
  );
}

export function CorpusPage() {
  const { mode } = useConsoleMode();
  const [state, setState] = useState<TiebaCorpusState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState('');

  const load = useCallback(async () => {
    if (mode === 'demo') {
      setState(null);
      setLoading(false);
      setError(null);
      return;
    }
    setLoading(true);
    try {
      setState(await api.tiebaCorpus());
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '读不到语料库状态');
    } finally {
      setLoading(false);
    }
  }, [mode]);

  useEffect(() => {
    void load();
  }, [load]);

  const patch = async (
    key: string,
    body: { enabled?: boolean; mode?: TiebaCorpusMode; strength?: TiebaCorpusStrength },
  ) => {
    setBusy(key);
    setNotice('');
    try {
      const next = await api.updateTiebaCorpus(body);
      setState(next);
      setNotice(
        body.enabled === false
          ? '已关：这段不再进提示词（下一句回复就不带贴吧味了）'
          : '已保存，下一句回复生效',
      );
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : '保存失败');
      await load();
    } finally {
      setBusy('');
    }
  };

  const enabled = state?.enabled ?? false;
  const stats = state?.stats ?? null;
  const text = state?.text ?? '';

  const sources = useMemo(
    () => (state?.sources ?? []).slice().sort((a, b) => b.count - a.count),
    [state],
  );

  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow="设置 · 智能体"
        title="贴吧语料库"
        description="从贴吧楼层里洗出来的一份「语气画像」：句子多短、爱不爱反问、句尾挂什么词。只学说话方式，不抄内容；闲聊时注入，办事时自动让位。"
        actions={
          <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
            <RefreshCw className={loading ? 'h-3.5 w-3.5 animate-spin' : 'h-3.5 w-3.5'} />
            刷新
          </Button>
        }
      />

      {notice ? (
        <div className="rounded-lg border border-primary/25 bg-primary-soft/50 px-3 py-2 text-[11.5px] text-primary">
          {notice}
        </div>
      ) : null}

      {error ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-danger/25 bg-danger-soft px-3 py-2.5 text-[12px] text-danger"
        >
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          {error}
        </div>
      ) : null}

      {loading && !state ? (
        <div className="space-y-3">
          <Skeleton className="h-28 w-full" />
          <Skeleton className="h-40 w-full" />
        </div>
      ) : !state?.installed ? (
        <EmptyState
          icon={MessageSquareText}
          title="还没装语料"
          description="src/data/tieba-corpus/corpus.json 不存在或读不出来。跑一次 node tools/tieba-corpus.mjs 就会生成。"
        />
      ) : (
        <div className="space-y-4">
          <SectionCard
            title="开关"
            description={
              enabled
                ? '现在开着：闲聊时这段话会进提示词'
                : '现在关着：提示词里没有这一段，回复回到默认风格'
            }
            contentClassName="p-0"
          >
            <div className="divide-y divide-border">
              <Row
                htmlId="corpus-enabled"
                title="启用贴吧语料库"
                description="关掉就是纯人设；随时可以再打开，配置会记住。"
              >
                <div className="flex items-center gap-2 sm:justify-end">
                  {busy === 'enabled' ? (
                    <span className="text-[11px] text-muted">保存中…</span>
                  ) : enabled ? (
                    <span className="inline-flex items-center gap-1 text-[11px] text-primary">
                      <Check className="h-3 w-3" /> 已启用
                    </span>
                  ) : (
                    <span className="text-[11px] text-muted">已停用</span>
                  )}
                  <Switch
                    id="corpus-enabled"
                    checked={enabled}
                    disabled={busy === 'enabled'}
                    onCheckedChange={(next) => void patch('enabled', { enabled: next })}
                    aria-label="启用贴吧语料库"
                  />
                </div>
              </Row>

              <Row
                htmlId="corpus-mode"
                title="注入方式"
                description={MODE_HINT[state.mode]}
              >
                <Select
                  value={state.mode}
                  disabled={!enabled || busy === 'mode'}
                  onValueChange={(value) =>
                    void patch('mode', { mode: value as TiebaCorpusMode })
                  }
                >
                  <SelectTrigger id="corpus-mode" aria-label="注入方式">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {(['hint', 'sample', 'both'] as TiebaCorpusMode[]).map((item) => (
                      <SelectItem key={item} value={item}>
                        {MODE_LABEL[item]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Row>

              <Row
                htmlId="corpus-strength"
                title="浓度"
                description={STRENGTH_HINT[state.strength]}
              >
                <Select
                  value={state.strength}
                  disabled={!enabled || busy === 'strength'}
                  onValueChange={(value) =>
                    void patch('strength', { strength: value as TiebaCorpusStrength })
                  }
                >
                  <SelectTrigger id="corpus-strength" aria-label="浓度">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {(['light', 'medium', 'strong'] as TiebaCorpusStrength[]).map((item) => (
                      <SelectItem key={item} value={item}>
                        {STRENGTH_LABEL[item]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Row>
            </div>
          </SectionCard>

          <SectionCard
            title="提示词里实际长这样"
            description={
              enabled
                ? `${text.length} 字，按当前设置实时渲染`
                : '开关关着，所以这段话是空的 —— 它确实没进提示词'
            }
            actions={
              <Badge variant={text ? 'primary' : 'neutral'}>
                {text ? '会注入' : '不注入'}
              </Badge>
            }
          >
            {text ? (
              <pre className="overflow-x-auto whitespace-pre-wrap rounded-lg border border-border bg-surface-muted/50 px-3.5 py-3 text-[11.5px] leading-6 text-foreground/90">
                {text}
              </pre>
            ) : (
              <p className="flex items-center gap-2 text-[12px] text-muted">
                <ToggleRight className="h-3.5 w-3.5" />
                打开上面的开关，这里就会显示将要注入的那段话。
              </p>
            )}
          </SectionCard>

          <SectionCard
            title="画像"
            description={`${stats?.total ?? 0} 条楼层 · ${
              state.builtAt ? new Date(state.builtAt).toLocaleString('zh-CN') : '构建时间未知'
            }`}
          >
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <Stat
                label="平均长度"
                value={`${stats?.avgLen ?? 0} 字`}
                hint={`中位 ${stats?.median ?? 0} 字`}
              />
              <Stat label="短句占比" value={pct(stats?.shortRatio ?? 0)} hint="≤14 字" />
              <Stat label="问句占比" value={pct(stats?.questionRatio ?? 0)} hint="反问是主要语气" />
              <Stat
                label="句尾不带标点"
                value={pct(stats?.noEndPunctRatio ?? 0)}
                hint="聊天不写句号"
              />
            </div>

            <div className="mt-4 space-y-3">
              <div>
                <p className="mb-1.5 text-[11px] text-muted">来源吧</p>
                <div className="flex flex-wrap gap-1.5">
                  {sources.map((item) => (
                    <Badge key={item.forum} variant="neutral">
                      {item.forum} · {item.count}
                    </Badge>
                  ))}
                </div>
              </div>
              <div>
                <p className="mb-1.5 text-[11px] text-muted">句尾常挂</p>
                <div className="flex flex-wrap gap-1.5">
                  {state.enders.map((word) => (
                    <Badge key={word} variant="outline">
                      {word}
                    </Badge>
                  ))}
                </div>
              </div>
              {state.openers.length ? (
                <div>
                  <p className="mb-1.5 text-[11px] text-muted">开口词</p>
                  <div className="flex flex-wrap gap-1.5">
                    {state.openers.map((word) => (
                      <Badge key={word} variant="outline">
                        {word}
                      </Badge>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          </SectionCard>

          {state.patterns.length ? (
            <SectionCard
              title="语气套路"
              description="按类型从语料里挑出的代表句，用来告诉模型「可以这么拐弯」"
            >
              <ul className="space-y-2.5">
                {state.patterns.map((item) => (
                  <li key={item.label} className="flex flex-wrap items-baseline gap-2">
                    <Badge variant="outline">{item.label}</Badge>
                    <span className="text-[12px] leading-6 text-muted">
                      {item.examples.join(' / ')}
                    </span>
                  </li>
                ))}
              </ul>
            </SectionCard>
          ) : null}

          <SectionCard
            title={`例句（${state.samples.length}）`}
            description="只感受节奏，不照抄；同一条不会连续出现两次"
          >
            <ul className="grid gap-x-6 gap-y-1.5 sm:grid-cols-2">
              {state.samples.map((line) => (
                <li
                  key={line}
                  className="truncate text-[12px] leading-6 text-foreground/85"
                  title={line}
                >
                  · {line}
                </li>
              ))}
            </ul>
          </SectionCard>

          <p className="px-1 text-[10.5px] leading-5 text-muted/80">
            语料在{' '}
            <code className="rounded bg-surface-muted px-1">src/data/tieba-corpus/corpus.json</code>，
            构建脚本 <code className="rounded bg-surface-muted px-1">node tools/tieba-corpus.mjs</code>；
            模型看不到原始楼层，只看到上面那段渲染结果。
          </p>
        </div>
      )}
    </div>
  );
}
