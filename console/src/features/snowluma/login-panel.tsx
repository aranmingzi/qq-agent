import { useCallback, useEffect, useRef, useState } from 'react';
import md5 from 'blueimp-md5';
import {
  CheckCircle2,
  ExternalLink,
  KeyRound,
  Loader2,
  LogIn,
  QrCode,
  RefreshCw,
  ShieldAlert,
  Smartphone,
} from 'lucide-react';
import type { AppStatus, SnowLumaLoginInfo, SnowLumaQrInfo } from '@/types';
import { api } from '@/lib/api';
import { useToast } from '@/providers/toast-provider';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { SecretInput } from '@/features/settings/model-api/secret-input';

declare global {
  interface Window {
    TencentCaptcha?: new (
      aid: string,
      callback: (result: { ret: number; ticket?: string; randstr?: string }) => void,
      options?: Record<string, unknown>,
    ) => { show: () => void; destroy?: () => void };
  }
}

function loadScript(src: string) {
  return new Promise<void>((resolve, reject) => {
    if (window.TencentCaptcha) return resolve();
    const script = document.createElement('script');
    script.src = src;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('验证码脚本加载失败'));
    document.head.appendChild(script);
  });
}

function parseCaptchaUrl(url: string) {
  try {
    const query = url.includes('?') ? url.split('?')[1].split('#')[0] : '';
    const params = new URLSearchParams(query);
    return {
      aid: params.get('aid') || '2081081773',
      sid: params.get('sid') || '',
    };
  } catch {
    return { aid: '2081081773', sid: '' };
  }
}

export function SnowLumaLoginPanel({
  status,
  onRefreshStatus,
  onLoginComplete,
}: {
  status: AppStatus | null;
  onRefreshStatus: () => void;
  onLoginComplete?: () => void;
}) {
  const toast = useToast();
  const [info, setInfo] = useState<SnowLumaLoginInfo | null>(null);
  const [qr, setQr] = useState<SnowLumaQrInfo | null>(null);
  const [qrLoading, setQrLoading] = useState(true);
  // 手动刷新有自己的忙碌态：只看 qrLoading 会把"重读元数据"和"真的让 NapCat 换码"混成一件事
  const [qrRefreshing, setQrRefreshing] = useState(false);
  // 刷新序号：NapCat 落盘新图与上一张撞在同一秒时，光用 qrAt 做缓存破坏会继续显示旧图
  const [qrBust, setQrBust] = useState(0);
  // 4 秒轮询会和手动刷新抢同一个 state；刷新期间让轮询让位，否则它把忙碌态提前清掉
  const refreshingRef = useRef(false);
  const [quickList, setQuickList] = useState<string[]>([]);
  const [uin, setUin] = useState('');
  const [password, setPassword] = useState('');
  const [passwordMd5, setPasswordMd5] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; tone: 'ok' | 'err' | 'warn' } | null>(null);
  const [captcha, setCaptcha] = useState<{
    proofWaterUrl: string;
    aid: string;
    sid: string;
  } | null>(null);
  const [newDevice, setNewDevice] = useState<{
    jumpUrl: string;
    sig: string;
    qrImage?: string;
    bytesToken: string;
    hint: string;
  } | null>(null);
  const captchaRef = useRef<{ show: () => void; destroy?: () => void } | null>(null);
  const refreshRef = useRef(onRefreshStatus);
  const completeRef = useRef(onLoginComplete);

  useEffect(() => {
    refreshRef.current = onRefreshStatus;
    completeRef.current = onLoginComplete;
  }, [onRefreshStatus, onLoginComplete]);

  const loggedIn =
    status?.onebot.account.online === true ||
    status?.onebot.connected === true ||
    qr?.loggedIn === true;
  const account = status?.onebot.self;
  const loginUnavailable = info !== null && !info.available;
  const webuiStopped = info?.running === false;
  const loginDisabled = loginUnavailable || webuiStopped || busy;

  const loadQr = useCallback(async () => {
    setQrLoading(true);
    try {
      const next = await api.snowlumaQr();
      setQr(next);
      if (next.loggedIn) completeRef.current?.();
    } catch {
      setQr(null);
    } finally {
      setQrLoading(false);
    }
  }, []);

  // 手动刷新：真的让 NapCat 换一张码。
  // 以前右上角那个按钮只是重读元数据（loadQr），图一个像素都不变——
  // 用户点下去只看到图标转一下，于是"刷新坏了"。刷新是"换码"不是"重读"。
  const refreshQr = useCallback(async () => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setQrRefreshing(true);
    try {
      const result = await api.snowlumaRefreshQr();
      if (!result.ok) throw new Error(result.error || '刷新失败');
      // NapCat 把新图落盘要一点时间：立刻重读会拿到旧文件（mtime 还没变），
      // 于是"刷新成功但图还是旧的"。等一拍再读，并递增 qrBust 强制浏览器重新取图。
      await new Promise<void>((resolve) => {
        window.setTimeout(() => resolve(), 900);
      });
      await loadQr();
      setQrBust((n) => n + 1);
    } catch (error) {
      toast({
        title: '刷新二维码失败',
        description: error instanceof Error ? error.message : '请稍后重试',
        variant: 'error',
      });
    } finally {
      refreshingRef.current = false;
      setQrRefreshing(false);
    }
  }, [loadQr, toast]);

  const loadMeta = useCallback(async () => {
    if (status?.onebot.connected) {
      setInfo(null);
      return;
    }
    try {
      const [nextInfo, loginStatus] = await Promise.all([
        api.snowlumaLoginInfo().catch(() => null),
        api.snowlumaLoginStatus().catch(() => null),
      ]);
      if (nextInfo) setInfo(nextInfo);
      if (loginStatus?.quickList) setQuickList(loginStatus.quickList);
      else if (loginStatus?.ok === false) setQuickList([]);
    } catch {
      // 登录信息失败不阻塞扫码区。
    }
  }, [status?.onebot.connected]);

  useEffect(() => {
    void loadQr();
    void loadMeta();
  }, [loadQr, loadMeta]);

  useEffect(() => {
    if (loggedIn) return;
    const timer = window.setInterval(() => {
      // 手动刷新期间让位：否则轮询会在 refreshQr 的等待窗口里把 qrLoading 清掉，
      // 界面看起来"刷新完了"，其实新码还没读回来。
      if (refreshingRef.current) return;
      void loadQr();
    }, 4_000);
    return () => window.clearInterval(timer);
  }, [loadQr, loggedIn]);

  useEffect(() => {
    if (!captcha) return;
    let disposed = false;
    loadScript('https://captcha.gtimg.com/TCaptcha.js')
      .catch(() => loadScript('https://ssl.captcha.qq.com/TCaptcha.js'))
      .then(() => {
        if (disposed || !window.TencentCaptcha) return;
        captchaRef.current?.destroy?.();
        const cap = new window.TencentCaptcha(
          captcha.aid,
          (result) => {
            if (result.ret === 0 && result.ticket) {
              void submitCaptcha(result.ticket, result.randstr || '');
            } else {
              setMessage({ text: '人机验证未通过或已取消', tone: 'warn' });
            }
          },
          {
            type: 'popup',
            showHeader: false,
            uin,
            sid: captcha.sid,
          },
        );
        captchaRef.current = cap;
        cap.show();
      })
      .catch(() => {
        setMessage({ text: '验证码脚本加载失败，请打开验证链接手动完成', tone: 'warn' });
      });
    return () => {
      disposed = true;
    };
  }, [captcha]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!newDevice) return;
    const timer = window.setInterval(async () => {
      try {
        const result = await api.snowlumaNewDevicePoll(uin, newDevice.bytesToken);
        if (!result.ok || !result.poll) return;
        const state = Number(result.poll.uint32_guarantee_status ?? 0);
        if (state === 3) {
          setNewDevice((current) =>
            current ? { ...current, hint: '已扫描，请在手机上确认…' } : current,
          );
        } else if (state === 1) {
          window.clearInterval(timer);
          const sig = String(result.poll.str_nt_succ_token || newDevice.bytesToken);
          const done = await api.snowlumaNewDeviceLogin({
            uin,
            passwordMd5,
            newDevicePullQrCodeSig: sig,
          });
          if (!done.ok) {
            setMessage({ text: `设备验证后登录失败：${done.error || '未知错误'}`, tone: 'err' });
            setNewDevice(null);
            return;
          }
          setNewDevice(null);
          setMessage({ text: '登录成功，正在等待账号上线…', tone: 'ok' });
          setBusy(false);
          refreshRef.current();
          completeRef.current?.();
        }
      } catch {
        // 轮询失败继续，用户可关闭弹窗重试。
      }
    }, 2_500);
    return () => window.clearInterval(timer);
  }, [newDevice, uin, passwordMd5]);

  const finishSuccess = () => {
    setCaptcha(null);
    setNewDevice(null);
    setBusy(false);
    setPassword('');
    setPasswordMd5('');
    setMessage({ text: '登录请求已提交，正在等待账号上线…', tone: 'ok' });
    refreshRef.current();
    toast({
      title: '登录请求已提交',
      description: '账号上线后连接状态会自动更新；若长时间未上线请查看运行日志。',
      variant: 'info',
    });
    window.setTimeout(() => {
      refreshRef.current();
      completeRef.current?.();
    }, 2_000);
  };

  const submitCaptcha = async (ticket: string, randstr: string) => {
    if (!uin || !passwordMd5) return;
    setBusy(true);
    try {
      const result = await api.snowlumaCaptchaLogin({
        uin,
        passwordMd5,
        ticket,
        randstr,
        sid: captcha?.sid,
      });
      if (!result.ok) {
        setMessage({ text: `人机验证登录失败：${result.error || '未知错误'}`, tone: 'err' });
        return;
      }
      if (result.needNewDevice && result.jumpUrl) {
        await openNewDevice(result.jumpUrl, result.newDevicePullQrCodeSig || '');
        return;
      }
      finishSuccess();
    } catch (error) {
      setMessage({
        text: error instanceof Error ? error.message : '验证码登录失败',
        tone: 'err',
      });
    } finally {
      setBusy(false);
    }
  };

  const openNewDevice = async (jumpUrl: string, sig: string) => {
    const result = await api.snowlumaNewDeviceQr(uin, jumpUrl);
    if (!result.ok || !result.qr) {
      setMessage({ text: `获取设备验证二维码失败：${result.error || ''}`, tone: 'err' });
      return;
    }
    const qrRecord = result.qr as Record<string, unknown>;
    setNewDevice({
      jumpUrl,
      sig,
      qrImage: result.qrImage,
      bytesToken: String(qrRecord.bytes_token || ''),
      hint: '等待手机 QQ 扫码…',
    });
  };

  const doPasswordLogin = async () => {
    const value = uin.trim();
    if (!/^\d{5,12}$/.test(value)) {
      setMessage({ text: 'QQ 号格式不正确', tone: 'err' });
      return;
    }
    if (!password) {
      setMessage({ text: '请输入 QQ 密码', tone: 'err' });
      return;
    }
    const hash = md5(password);
    setPasswordMd5(hash);
    setPassword('');
    setBusy(true);
    setMessage({ text: '正在登录…', tone: 'ok' });
    try {
      const result = await api.snowlumaPasswordLogin(value, hash);
      if (!result.ok) {
        setMessage({ text: `登录失败：${result.error || '未知错误'}`, tone: 'err' });
        return;
      }
      if (result.needNewDevice && result.jumpUrl) {
        setMessage({ text: '检测到新设备，请用手机 QQ 扫码验证。', tone: 'warn' });
        await openNewDevice(result.jumpUrl, result.newDevicePullQrCodeSig || '');
        return;
      }
      if (result.needCaptcha && result.proofWaterUrl) {
        const parsed = parseCaptchaUrl(result.proofWaterUrl);
        setMessage({ text: '需要人机验证，请在弹出的验证码窗口中完成。', tone: 'warn' });
        setCaptcha({ proofWaterUrl: result.proofWaterUrl, ...parsed });
        return;
      }
      finishSuccess();
    } catch (error) {
      setMessage({
        text: error instanceof Error ? error.message : '登录失败',
        tone: 'err',
      });
    } finally {
      if (!newDevice && !captcha) setBusy(false);
    }
  };

  const doQuickLogin = async (quickUin: string) => {
    setUin(quickUin);
    setBusy(true);
    setMessage({ text: `正在快速登录 ${quickUin}…`, tone: 'ok' });
    try {
      const result = await api.snowlumaQuickLogin(quickUin);
      if (!result.ok) {
        setMessage({ text: `快速登录失败：${result.error || '未知错误'}`, tone: 'err' });
        return;
      }
      setMessage({ text: '已请求快速登录，请稍候观察状态…', tone: 'ok' });
      refreshRef.current();
      window.setTimeout(() => refreshRef.current(), 2_500);
    } catch (error) {
      setMessage({
        text: error instanceof Error ? error.message : '快速登录失败',
        tone: 'err',
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      {loggedIn ? (
        <div className="flex items-center gap-2 rounded-lg border border-success/20 bg-success-soft/60 px-3 py-2.5 text-[12px] text-success">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>
            已登录{account ? `：${account.nickname}（${account.userId}）` : ''}。需要换号时可继续使用下方登录。
          </span>
        </div>
      ) : (
        <div className="rounded-lg border border-border bg-surface p-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <QrCode className="h-4 w-4 text-muted" />
              <span className="text-[12.5px] font-medium text-foreground">扫码登录</span>
            </div>
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={() => void refreshQr()}
              aria-label="刷新登录二维码"
              title="换一张新的登录二维码"
              disabled={qrLoading || qrRefreshing}
            >
              <RefreshCw className={qrLoading || qrRefreshing ? 'animate-spin' : ''} />
            </Button>
          </div>
          <div className="mt-3 flex flex-col items-center justify-center rounded-lg border border-dashed border-border bg-surface-muted/30 px-3 py-5">
            {qrLoading && !qr ? (
              <Skeleton className="h-40 w-40 rounded-lg" />
            ) : qr?.exists ? (
              <>
                <img
                  src={`/api/snowluma/qr.png?t=${encodeURIComponent(`${qr.qrAt || ''}-${qrBust}`)}`}
                  alt="QQ 登录二维码"
                  className="h-40 w-40 rounded-md border border-border bg-white object-contain"
                />
                <p className="mt-2 text-[10.5px] text-muted">
                  用手机 QQ 扫码 · {Math.max(0, Math.round((qr.ageMs || 0) / 1000))}s 前刷新
                </p>
              </>
            ) : (
              <div className="text-center">
                <p className="text-[11.5px] text-muted">暂无二维码</p>
                <p className="mt-1 text-[10.5px] text-muted/80">
                  请确认 SnowLuma 正在运行，或点击右上角刷新。
                </p>
                <Button
                  variant="secondary"
                  size="sm"
                  className="mt-2"
                  onClick={() => void refreshQr()}
                  disabled={qrRefreshing}
                >
                  <RefreshCw className={qrRefreshing ? 'animate-spin' : ''} />
                  刷新二维码
                </Button>
              </div>
            )}
          </div>
        </div>
      )}

      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="flex items-center gap-1.5 text-[12px] font-semibold text-foreground">
            <KeyRound className="h-3.5 w-3.5 text-muted" />
            账号密码登录
          </h3>
          <span className="text-[10px] text-muted">密码只在本机浏览器计算 MD5</span>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="login-uin">QQ 号</Label>
          <Input
            id="login-uin"
            inputMode="numeric"
            autoComplete="username"
            value={uin}
            onChange={(event) => setUin(event.target.value.replace(/\D/g, ''))}
            placeholder="如 10000002"
            className="font-mono text-[12px]"
            disabled={loginDisabled}
          />
        </div>
        <SecretInput
          id="login-password"
          label="QQ 密码"
          configured={false}
          value={password}
          onChange={setPassword}
          placeholder="密码不会离开浏览器"
          description="提交时只发送 MD5；明文不会写入日志或 URL。"
          disabled={loginDisabled}
          required
        />
        <Button
          variant="primary"
          size="md"
          className="w-full"
          onClick={() => void doPasswordLogin()}
          disabled={loginDisabled}
        >
          {busy ? <Loader2 className="animate-spin" /> : <LogIn />}
          登录
        </Button>
        {loginUnavailable ? (
          <p className="flex items-start gap-1.5 text-[10.5px] leading-4 text-warning">
            <ShieldAlert className="mt-0.5 h-3 w-3 shrink-0" />
            未找到 NapCat WebUI 配置，无法使用账密登录；可先使用扫码或检查 SnowLuma 目录。
          </p>
        ) : webuiStopped ? (
          <p className="flex items-start gap-1.5 text-[10.5px] leading-4 text-warning">
            <ShieldAlert className="mt-0.5 h-3 w-3 shrink-0" />
            NapCat WebUI 未运行。请先在 SnowLuma 页签启动网关。
          </p>
        ) : null}
        {quickList.length ? (
          <div className="rounded-lg border border-border bg-surface-muted/30 px-3 py-2">
            <p className="mb-1.5 text-[10.5px] text-muted">已登录过的号，可快速登录：</p>
            <div className="flex flex-wrap gap-1.5">
              {quickList.map((quickUin) => (
                <Button
                  key={quickUin}
                  variant="secondary"
                  size="sm"
                  className="h-7 font-mono text-[11px]"
                  onClick={() => void doQuickLogin(quickUin)}
                  disabled={busy}
                >
                  {quickUin}
                </Button>
              ))}
            </div>
          </div>
        ) : null}
        {message ? (
          <p
            className={
              message.tone === 'err'
                ? 'text-[11px] leading-5 text-danger'
                : message.tone === 'warn'
                  ? 'text-[11px] leading-5 text-warning'
                  : 'text-[11px] leading-5 text-success'
            }
            role={message.tone === 'err' ? 'alert' : 'status'}
          >
            {message.text}
          </p>
        ) : null}
        {captcha ? (
          <div className="rounded-lg border border-warning/25 bg-warning-soft/50 px-3 py-2 text-[11px] leading-5 text-warning">
            人机验证窗口未出现？
            <a
              href={captcha.proofWaterUrl}
              target="_blank"
              rel="noreferrer"
              className="ml-1 inline-flex items-center gap-0.5 underline underline-offset-2"
            >
              打开验证链接
              <ExternalLink className="h-3 w-3" />
            </a>
          </div>
        ) : null}
      </div>

      <Dialog open={Boolean(newDevice)} onOpenChange={(open) => !open && setNewDevice(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Smartphone className="h-4 w-4" />
              新设备验证
            </DialogTitle>
            <DialogDescription>
              QQ 检测到新设备，请用手机 QQ 扫描下面的二维码完成设备验证（不是登录二维码）。
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col items-center gap-3 py-2">
            {newDevice?.qrImage ? (
              <img
                src={newDevice.qrImage}
                alt="新设备验证二维码"
                className="h-52 w-52 rounded-md border border-border bg-white object-contain"
              />
            ) : (
              <div className="flex h-52 w-52 items-center justify-center rounded-md border border-dashed border-border text-center text-[11px] text-muted">
                正在获取验证二维码…
              </div>
            )}
            <p className="text-[11px] text-muted">{newDevice?.hint}</p>
            {newDevice?.jumpUrl ? (
              <a
                href={newDevice.jumpUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-[10.5px] text-primary hover:underline"
              >
                扫码不了？打开验证链接
                <ExternalLink className="h-3 w-3" />
              </a>
            ) : null}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
