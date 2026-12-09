import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  Check,
  CheckCircle2,
  Cpu,
  ExternalLink,
  Loader2,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Users,
} from 'lucide-react';
import type { HomeSummary, OneBotAccountItem, PersonaTemplate, Provider } from '@/types';
import { api } from '@/lib/api';
import { cn } from '@/lib/utils';
import { useConsoleMode } from '@/providers/console-mode-provider';
import { useNavigationGuard } from '@/providers/navigation-guard-provider';
import { useRealtimeEvent } from '@/providers/realtime-provider';
import { useToast } from '@/providers/toast-provider';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

interface OnboardingWizardProps {
  summary: HomeSummary;
  onRefresh: () => void;
  onDismiss: () => void;
}

type StepIndex = 1 | 2 | 3;

function firstIncompleteStep(summary: HomeSummary): StepIndex {
  if (!summary.onboarding.qqLoggedIn) return 1;
  if (!summary.onboarding.modelConfigured) return 2;
  return 3;
}

/**
 * 3 步新手开机引导流：
 * 1. 连上 QQ（一键启动网关并出码，扫码成功 SSE 自动晋级）
 * 2. 装上大脑（选服务商 + 填 Key + 测试并套用「均衡」默认参数）
 * 3. 选角色 & 允许谁聊（人设模板卡 + 直接勾选群/好友，告别冷启动迷路）
 */
export function OnboardingWizard({ summary, onRefresh, onDismiss }: OnboardingWizardProps) {
  const { mode } = useConsoleMode();
  const { requestNavigation } = useNavigationGuard();
  const toast = useToast();

  const [step, setStep] = useState<StepIndex>(() => firstIncompleteStep(summary));

  // Step 1: QQ 扫码
  const [qrLoading, setQrLoading] = useState(false);
  const [qrReady, setQrReady] = useState(false);
  const [qrStamp, setQrStamp] = useState(0);
  const [qrHint, setQrHint] = useState('');

  // Step 2: 模型大脑
  const [providers, setProviders] = useState<Provider[]>([]);
  const [selectedProviderId, setSelectedProviderId] = useState('');
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [modelSaving, setModelSaving] = useState(false);
  const [modelMsg, setModelMsg] = useState('');

  // Step 3: 角色 & 白名单
  const [templates, setTemplates] = useState<PersonaTemplate[]>([]);
  const [selectedTemplateId, setSelectedTemplateId] = useState('');
  const [groups, setGroups] = useState<OneBotAccountItem[]>([]);
  const [friends, setFriends] = useState<OneBotAccountItem[]>([]);
  const [pickedGroups, setPickedGroups] = useState<string[]>([]);
  const [pickedFriends, setPickedFriends] = useState<string[]>([]);
  const [allowAllWhenEmpty, setAllowAllWhenEmpty] = useState(false);
  const [step3Loading, setStep3Loading] = useState(false);
  const [step3Saving, setStep3Saving] = useState(false);

  // SSE 检测到 QQ 登录成功后，自动刷新并顺滑推进到第 2 步
  useRealtimeEvent(['onebot-status', 'onebot-health'], () => {
    if (mode !== 'live') return;
    onRefresh();
  });

  useEffect(() => {
    if (step === 1 && summary.onboarding.qqLoggedIn) {
      toast({
        title: 'QQ 已连接成功',
        description: '继续第 2 步：给 TA 装上 AI 大脑。',
        variant: 'success',
      });
      setStep(summary.onboarding.modelConfigured ? 3 : 2);
    }
  }, [step, summary.onboarding.qqLoggedIn, summary.onboarding.modelConfigured, toast]);

  // 进入第 2 步时加载可用服务商
  useEffect(() => {
    if (step !== 2 || mode === 'demo') return;
    let alive = true;
    api
      .config()
      .then((bundle) => {
        if (!alive) return;
        const list = bundle.providers ?? [];
        setProviders(list);
        const cur = bundle.api.provider || list[0]?.id || '';
        setSelectedProviderId((prev) => prev || cur);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [step, mode]);

  // 进入第 3 步时加载人设模板 + 群聊列表
  useEffect(() => {
    if (step !== 3 || mode === 'demo') return;
    let alive = true;
    setStep3Loading(true);
    Promise.all([
      api.personaTemplates().catch(() => []),
      api.onebotGroups().catch(() => []),
      api.onebotFriends().catch(() => []),
      api.rawConfig().catch(() => null),
    ])
      .then(([tpls, grpList, frdList, rawCfg]) => {
        if (!alive) return;
        setTemplates(tpls.slice(0, 6));
        setGroups(grpList.slice(0, 24));
        setFriends(frdList.slice(0, 12));
        if (rawCfg?.allow) {
          setPickedGroups(Array.isArray(rawCfg.allow.groups) ? rawCfg.allow.groups.map(String) : []);
          setPickedFriends(Array.isArray(rawCfg.allow.private) ? rawCfg.allow.private.map(String) : []);
        }
        setAllowAllWhenEmpty(Boolean(rawCfg?.allowAllWhenEmpty));
      })
      .finally(() => {
        if (alive) setStep3Loading(false);
      });
    return () => {
      alive = false;
    };
  }, [step, mode]);

  const handleEnsureQr = useCallback(async () => {
    if (mode === 'demo') {
      toast({ title: '演示模式无需真实扫码', description: '切回本地服务后可扫码登录 QQ。', variant: 'info' });
      return;
    }
    setQrLoading(true);
    setQrHint('正在启动 QQ 连接服务并生成登录二维码，请稍候…');
    try {
      const res = await api.ensureSnowlumaQr();
      if (res.alreadyLoggedIn) {
        setQrHint('QQ 已经在线了！');
        onRefresh();
        return;
      }
      if (!res.ok) {
        setQrHint(res.error || '暂时没拿到二维码，可以点右下角前往完整登录页重试。');
        return;
      }
      if (res.qr?.exists) {
        setQrReady(true);
        setQrStamp(Date.now());
        setQrHint('打开手机 QQ 扫一扫，确认登录后会自动进入下一步。');
      } else {
        setQrHint('连接服务已启动，但二维码还在生成中，稍等两秒点刷新即可。');
      }
    } catch (err) {
      setQrHint(err instanceof Error ? err.message : '获取二维码失败');
    } finally {
      setQrLoading(false);
    }
  }, [mode, onRefresh, toast]);

  const handleRefreshQr = useCallback(async () => {
    setQrLoading(true);
    try {
      await api.snowlumaRefreshQr().catch(() => {});
      setQrStamp(Date.now());
      setQrReady(true);
      setQrHint('二维码已刷新，请用手机 QQ 扫描。');
    } finally {
      setQrLoading(false);
    }
  }, []);

  const selectedProvider = useMemo(
    () => providers.find((p) => p.id === selectedProviderId) ?? providers[0] ?? null,
    [providers, selectedProviderId],
  );

  const handleSaveModel = async () => {
    if (mode === 'demo') {
      setStep(3);
      return;
    }
    if (!selectedProvider) {
      setModelMsg('请先选择一个模型服务商，或点击下方去高级设置添加自定义服务商。');
      return;
    }
    const trimmedKey = apiKeyInput.trim();
    if (!trimmedKey && !selectedProvider.hasKey) {
      setModelMsg('请先粘贴该服务商的 API Key。');
      return;
    }
    setModelSaving(true);
    setModelMsg('正在校验连接并保存…');
    try {
      const firstModel = selectedProvider.models?.[0] || '';
      if (trimmedKey && selectedProvider.baseURL && firstModel) {
        const testRes = await api.testChat({
          baseUrl: selectedProvider.baseURL,
          apiKey: trimmedKey,
          model: firstModel,
        });
        if (testRes && testRes.ok === false) {
          setModelMsg(String(testRes.error || '密钥测试未通过，请检查 Key 是否复制完整。'));
          setModelSaving(false);
          return;
        }
      }
      if (trimmedKey) {
        await api.updateProviderMeta({
          providerId: selectedProvider.id,
          apiKey: trimmedKey,
        });
      }
      await api.saveConfig({
        api: {
          provider: selectedProvider.id,
          ...(selectedProvider.baseURL ? { baseUrl: selectedProvider.baseURL } : {}),
          ...(firstModel ? { model: firstModel } : {}),
          preset: 'balanced',
        },
      });
      toast({
        title: 'AI 大脑已装好',
        description: `已启用 ${selectedProvider.displayName || selectedProvider.id}（均衡模式）。`,
        variant: 'success',
      });
      onRefresh();
      setStep(3);
    } catch (err) {
      setModelMsg(err instanceof Error ? err.message : '保存失败，请稍后重试');
    } finally {
      setModelSaving(false);
    }
  };

  const toggleGroup = (id: string) => {
    setPickedGroups((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const handleFinishStep3 = async () => {
    if (mode === 'demo') {
      toast({ title: '引导完成', description: '现在就可以体验各项功能了。', variant: 'success' });
      onDismiss();
      return;
    }
    setStep3Saving(true);
    try {
      const patch: Record<string, unknown> = {
        allow: {
          groups: pickedGroups,
          private: pickedFriends,
        },
        ...(pickedGroups.length === 0 && pickedFriends.length === 0
          ? { allowAllWhenEmpty }
          : {}),
      };
      const tpl = templates.find((t) => t.id === selectedTemplateId);
      if (tpl) {
        patch.persona = {
          botName: tpl.name.replace(/（.*?）|\(.*?\)/g, '').trim() || summary.botName,
          roleText: tpl.text,
          ...(tpl.customRules ? { customRules: tpl.customRules } : {}),
        };
      }
      await api.saveRawConfig(patch);
      toast({
        title: '全部准备就绪！',
        description: 'TA 已经可以正常陪伴聊天了，试试点上面的「发起语音通话」打个招呼吧。',
        variant: 'success',
      });
      onRefresh();
    } catch (err) {
      toast({
        title: '保存失败',
        description: err instanceof Error ? err.message : '请稍后重试',
        variant: 'error',
      });
    } finally {
      setStep3Saving(false);
    }
  };

  const stepsMeta = [
    { num: 1 as StepIndex, label: '连上 QQ', done: summary.onboarding.qqLoggedIn, icon: QrCode },
    { num: 2 as StepIndex, label: '装上大脑', done: summary.onboarding.modelConfigured, icon: Cpu },
    { num: 3 as StepIndex, label: '选角色与群', done: summary.onboarding.allowlistConfigured, icon: Sparkles },
  ];

  return (
    <section className="overflow-hidden rounded-2xl border border-accent/25 bg-surface shadow-card animate-slide-up">
      {/* 顶栏进度条 */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/80 bg-accent-soft/45 px-5 py-3.5">
        <div>
          <p className="text-[13.5px] font-semibold text-foreground">只需 3 步，让 TA 活起来</p>
          <p className="text-[12px] text-muted">每步几秒钟，配完立刻就能在 QQ 聊天、语音通话和唱歌</p>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          className="focus-ring rounded-lg px-2.5 py-1 text-[12px] text-muted transition-colors hover:bg-surface hover:text-foreground"
        >
          稍后配置
        </button>
      </div>

      {/* 步骤切换标签 */}
      <div className="grid grid-cols-3 border-b border-border/70 bg-surface-muted/40">
        {stepsMeta.map((item) => {
          const active = step === item.num;
          const Icon = item.icon;
          return (
            <button
              key={item.num}
              type="button"
              onClick={() => setStep(item.num)}
              className={cn(
                'focus-ring flex items-center justify-center gap-2 px-3 py-2.5 text-[12.5px] transition-colors',
                active
                  ? 'border-b-2 border-accent bg-surface font-medium text-foreground'
                  : 'text-muted hover:text-foreground',
              )}
            >
              {item.done ? (
                <CheckCircle2 className="h-4 w-4 text-success" />
              ) : (
                <Icon className={cn('h-4 w-4', active ? 'text-accent' : 'text-muted')} />
              )}
              <span>
                {item.num}. {item.label}
              </span>
            </button>
          );
        })}
      </div>

      {/* 步骤正文 */}
      <div className="p-5 sm:p-6">
        {step === 1 ? (
          <div className="flex flex-col items-center gap-5 text-center sm:flex-row sm:items-start sm:text-left">
            <div className="flex h-44 w-44 shrink-0 items-center justify-center overflow-hidden rounded-2xl border border-border bg-surface-muted/60">
              {summary.onboarding.qqLoggedIn ? (
                <div className="flex flex-col items-center gap-2 text-success">
                  <CheckCircle2 className="h-10 w-10" />
                  <span className="text-[13px] font-medium">QQ 已在线</span>
                </div>
              ) : qrReady ? (
                <img
                  src={`/api/snowluma/qr.png?t=${qrStamp}`}
                  alt="QQ 登录二维码"
                  className="h-full w-full object-contain bg-white p-2"
                />
              ) : (
                <QrCode className="h-12 w-12 text-muted/45" />
              )}
            </div>

            <div className="min-w-0 flex-1 space-y-3">
              <div>
                <h3 className="text-[15.5px] font-semibold text-foreground">
                  用手机 QQ 扫一扫，登录机器人账号
                </h3>
                <p className="mt-1 text-[13px] leading-relaxed text-muted">
                  建议用小号登录更安心。点下面按钮会自动拉起本地 QQ 连接服务并弹出二维码，不需要手动折腾网关。
                </p>
              </div>

              {qrHint ? (
                <p className="rounded-xl bg-surface-muted/75 px-3 py-2 text-[12.5px] text-foreground/90">
                  {qrHint}
                </p>
              ) : null}

              <div className="flex flex-wrap items-center justify-center gap-2.5 sm:justify-start">
                {!summary.onboarding.qqLoggedIn ? (
                  <>
                    <Button
                      variant="primary"
                      onClick={() => void handleEnsureQr()}
                      disabled={qrLoading}
                      className="gap-2 bg-accent text-accent-foreground hover:bg-accent-strong"
                    >
                      {qrLoading ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <QrCode className="h-4 w-4" />
                      )}
                      {qrReady ? '重新检测并拉码' : '一键获取登录二维码'}
                    </Button>
                    {qrReady ? (
                      <Button variant="outline" size="sm" onClick={() => void handleRefreshQr()} disabled={qrLoading}>
                        <RefreshCw className="h-3.5 w-3.5" />
                        刷新二维码
                      </Button>
                    ) : null}
                  </>
                ) : (
                  <Button variant="primary" onClick={() => setStep(2)} className="gap-1.5">
                    下一步：装上大脑
                    <ArrowRight className="h-4 w-4" />
                  </Button>
                )}

                <button
                  type="button"
                  onClick={() => requestNavigation('/settings/qq')}
                  className="inline-flex items-center gap-1 text-[12px] text-muted underline-offset-2 hover:text-foreground hover:underline"
                >
                  用账号密码或快速登录
                  <ExternalLink className="h-3 w-3" />
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {step === 2 ? (
          <div className="space-y-4">
            <div>
              <h3 className="text-[15.5px] font-semibold text-foreground">给 TA 接一个 AI 大脑</h3>
              <p className="mt-1 text-[13px] text-muted">
                选一家你手头有 API Key 的服务商贴进去即可，温度和轮数会自动套用最稳妥的「均衡」组合。
              </p>
            </div>

            {providers.length > 0 ? (
              <div className="grid gap-2 sm:grid-cols-3">
                {providers.slice(0, 6).map((p) => {
                  const active = (selectedProvider?.id || '') === p.id;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => {
                        setSelectedProviderId(p.id);
                        setModelMsg('');
                      }}
                      className={cn(
                        'focus-ring flex items-center justify-between gap-2 rounded-xl border px-3 py-2.5 text-left transition-colors',
                        active
                          ? 'border-accent/50 bg-accent-soft/55 text-foreground'
                          : 'border-border bg-surface hover:bg-surface-muted',
                      )}
                    >
                      <span className="min-w-0 truncate text-[13px] font-medium">
                        {p.displayName || p.id}
                      </span>
                      {p.hasKey ? (
                        <span className="shrink-0 rounded-full bg-success-soft px-1.5 py-0.5 text-[10px] font-medium text-success">
                          已有密钥
                        </span>
                      ) : active ? (
                        <Check className="h-3.5 w-3.5 shrink-0 text-accent" />
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ) : null}

            <div className="flex flex-col gap-2.5 sm:flex-row">
              <Input
                type="password"
                value={apiKeyInput}
                onChange={(e) => setApiKeyInput(e.target.value)}
                placeholder={
                  selectedProvider?.hasKey
                    ? '该服务商已保存密钥（留空直接复用，或粘贴新密钥替换）'
                    : '粘贴 API Key（如 sk-…）'
                }
                className="flex-1"
              />
              <Button
                variant="primary"
                onClick={() => void handleSaveModel()}
                disabled={modelSaving}
                className="shrink-0 gap-2 bg-accent text-accent-foreground hover:bg-accent-strong"
              >
                {modelSaving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
                验证并下一步
              </Button>
            </div>

            {modelMsg ? <p className="text-[12.5px] text-warning">{modelMsg}</p> : null}

            <div className="flex items-center justify-between pt-1 text-[12px] text-muted">
              <button
                type="button"
                onClick={() => requestNavigation('/settings/model')}
                className="hover:text-foreground hover:underline"
              >
                需要添加自定义中转 / 详细参数？前往「模型与大脑」→
              </button>
              <button
                type="button"
                onClick={() => setStep(3)}
                className="hover:text-foreground hover:underline"
              >
                先跳过这步
              </button>
            </div>
          </div>
        ) : null}

        {step === 3 ? (
          <div className="space-y-5">
            <div>
              <h3 className="text-[15.5px] font-semibold text-foreground">挑一个喜欢的性格，再选让 TA 在哪聊</h3>
              <p className="mt-1 text-[13px] text-muted">
                之后随时可以在「角色与记忆」和「聊天范围」里精细调整。
              </p>
            </div>

            {step3Loading ? (
              <div className="flex items-center gap-2 py-4 text-[13px] text-muted">
                <Loader2 className="h-4 w-4 animate-spin" />
                正在加载角色模板与 QQ 群列表…
              </div>
            ) : (
              <>
                {templates.length > 0 ? (
                  <div className="space-y-2">
                    <p className="text-[12px] font-medium text-muted">选择初始角色（可选，不选则保持当前人设）</p>
                    <div className="grid gap-2.5 sm:grid-cols-3">
                      {templates.map((tpl) => {
                        const active = selectedTemplateId === tpl.id;
                        return (
                          <button
                            key={tpl.id}
                            type="button"
                            onClick={() => setSelectedTemplateId(active ? '' : tpl.id)}
                            className={cn(
                              'focus-ring rounded-xl border p-3 text-left transition-colors',
                              active
                                ? 'border-accent/50 bg-accent-soft/55'
                                : 'border-border bg-surface hover:bg-surface-muted',
                            )}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="truncate text-[13px] font-semibold text-foreground">
                                {tpl.name}
                              </span>
                              {active ? <Check className="h-3.5 w-3.5 shrink-0 text-accent" /> : null}
                            </div>
                            <p className="mt-1 line-clamp-2 text-[11.5px] leading-4 text-muted">
                              {tpl.text}
                            </p>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="flex items-center gap-1.5 text-[12px] font-medium text-muted">
                      <Users className="h-3.5 w-3.5" />
                      允许回复的群聊（已选 {pickedGroups.length} 个）
                    </p>
                    <label className="inline-flex cursor-pointer items-center gap-2 text-[12.5px] text-foreground">
                      <input
                        type="checkbox"
                        checked={allowAllWhenEmpty}
                        onChange={(e) => setAllowAllWhenEmpty(e.target.checked)}
                        className="h-4 w-4 rounded border-border accent-[rgb(var(--accent))]"
                      />
                      名单为空时允许所有群和好友
                    </label>
                  </div>

                  {groups.length > 0 ? (
                    <div className="scrollbar-thin grid max-h-40 gap-2 overflow-y-auto pr-1 sm:grid-cols-3">
                      {groups.map((g) => {
                        const checked = pickedGroups.includes(g.id);
                        return (
                          <button
                            key={g.id}
                            type="button"
                            onClick={() => toggleGroup(g.id)}
                            className={cn(
                              'focus-ring flex items-center gap-2 rounded-xl border px-3 py-2 text-left text-[12.5px] transition-colors',
                              checked
                                ? 'border-accent/50 bg-accent-soft/55 font-medium text-foreground'
                                : 'border-border bg-surface text-muted hover:bg-surface-muted hover:text-foreground',
                            )}
                          >
                            <ShieldCheck
                              className={cn('h-3.5 w-3.5 shrink-0', checked ? 'text-accent' : 'text-muted/60')}
                            />
                            <span className="truncate">{g.name || g.id}</span>
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="rounded-xl border border-dashed border-border px-3.5 py-3 text-[12.5px] text-muted">
                      {summary.onboarding.qqLoggedIn
                        ? `暂未读到群聊列表（已读到 ${friends.length} 位好友），可先开启私聊或稍后在「聊天范围与习惯」里添加。`
                        : '完成第 1 步登录 QQ 后，这里会自动列出你的全部 QQ 群供勾选。'}
                    </p>
                  )}
                </div>

                <div className="flex flex-wrap items-center justify-end gap-2.5 pt-1">
                  <Button
                    variant="primary"
                    onClick={() => void handleFinishStep3()}
                    disabled={step3Saving}
                    className="gap-2 bg-accent text-accent-foreground hover:bg-accent-strong"
                  >
                    {step3Saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
                    完成设置，开始陪伴
                  </Button>
                </div>
              </>
            )}
          </div>
        ) : null}
      </div>
    </section>
  );
}
