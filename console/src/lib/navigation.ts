import {
  AudioLines,
  BookMarked,
  Cpu,
  HeartPulse,
  Home,
  LayoutGrid,
  MessageSquare,
  MessagesSquare,
  MessageSquareText,
  Mic,
  Monitor,
  PhoneCall,
  PhoneIncoming,
  Plug,
  Quote,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  UserRound,
  Waypoints,
  Wrench,
  type LucideIcon,
} from 'lucide-react';

export interface NavItem {
  label: string;
  shortLabel?: string;
  href: string;
  icon: LucideIcon;
  match: (path: string) => boolean;
  hint: string;
  keywords?: string[];
}

export interface SubTabItem {
  id: string;
  label: string;
  href: string;
  icon: LucideIcon;
  description: string;
  match: (path: string) => boolean;
  group?: string;
  keywords?: string[];
}

/** 极简 5 大一级工作台：面向新手直觉，不再把 18 个页面堆在侧边栏里。 */
export const primaryNav: NavItem[] = [
  {
    label: '首页',
    href: '/',
    icon: Home,
    match: (path) => path === '/' || path === '/home',
    hint: '伴侣概览、今日动态与开机引导',
    keywords: ['home', '首页', '工作台', '概览', '引导', '伴侣'],
  },
  {
    label: '通话与声音',
    shortLabel: '声音',
    href: '/voice',
    icon: AudioLines,
    match: (path) => path.startsWith('/voice'),
    hint: '语音通话、QQ 接听电话、音色与唱歌',
    keywords: ['voice', '语音', '通话', '电话', '音色', '唱歌', '翻唱', 'gsv', 'rvc', '点歌'],
  },
  {
    label: '角色与记忆',
    shortLabel: '角色',
    href: '/persona',
    icon: Sparkles,
    match: (path) => path.startsWith('/persona'),
    hint: '人设模板、群梗口癖与语料养成',
    keywords: ['persona', '人设', '角色', '性格', '群梗', '表达', '语料', '记忆'],
  },
  {
    label: '聊天动态',
    shortLabel: '动态',
    href: '/chats',
    icon: MessagesSquare,
    match: (path) => path.startsWith('/chats'),
    hint: 'QQ 消息流、AI 思考过程与回复诊断',
    keywords: ['chats', 'sessions', 'archive', '聊天', '会话', '存档', '消息', '动态'],
  },
  {
    label: '偏好与连接',
    shortLabel: '设置',
    href: '/settings/qq',
    icon: SlidersHorizontal,
    match: (path) => path.startsWith('/settings'),
    hint: 'QQ 登录、白名单、模型大脑与高级选项',
    keywords: ['settings', '设置', '连接', 'qq', 'snowluma', 'onebot', '模型', 'api', '白名单'],
  },
];

export const voiceTabs: SubTabItem[] = [
  {
    id: 'call',
    label: '语音通话',
    href: '/voice',
    icon: PhoneCall,
    description: '在桌面端直接跟 TA 语音对话',
    match: (p) => p === '/voice' || p === '/voice/call',
    keywords: ['语音通话', '打电话', 'voice'],
  },
  {
    id: 'qq-call',
    label: 'QQ 接听电话',
    href: '/voice/qq-call',
    icon: PhoneIncoming,
    description: '让 TA 在真实 QQ 客户端里替你接电话',
    match: (p) => p.startsWith('/voice/qq-call'),
    keywords: ['qq通话', '接电话', '虚拟声卡', 'vb-cable'],
  },
  {
    id: 'studio',
    label: '声音与唱歌',
    href: '/voice/studio',
    icon: Mic,
    description: '说话本音、语气试听、翻唱规格与进阶引擎',
    match: (p) => p.startsWith('/voice/studio'),
    keywords: ['音色', '说话', '唱歌', '翻唱', 'gsv', 'rvc', 'seedvc', '点歌队列'],
  },
];

export const personaTabs: SubTabItem[] = [
  {
    id: 'role',
    label: '人设与性格',
    href: '/persona',
    icon: UserRound,
    description: '角色名称、性格模板与对话原则',
    match: (p) => p === '/persona' || p === '/persona/role',
    keywords: ['人设', '角色', '模板', 'prompt'],
  },
  {
    id: 'memes',
    label: '群梗库',
    href: '/persona/memes',
    icon: BookMarked,
    description: '群里学到的梗与黑话审核',
    match: (p) => p.startsWith('/persona/memes'),
    keywords: ['群梗', '黑话', 'meme'],
  },
  {
    id: 'expressions',
    label: '表达口癖',
    href: '/persona/expressions',
    icon: Quote,
    description: '说话风格与常用口头禅',
    match: (p) => p.startsWith('/persona/expressions'),
    keywords: ['表达', '口癖', '口头禅'],
  },
  {
    id: 'corpus',
    label: '语料与学习',
    href: '/persona/corpus',
    icon: MessageSquareText,
    description: '扩展语料库与风格参考',
    match: (p) => p.startsWith('/persona/corpus'),
    keywords: ['贴吧', '语料', '学习'],
  },
];

export const chatTabs: SubTabItem[] = [
  {
    id: 'messages',
    label: '消息流',
    href: '/chats',
    icon: MessagesSquare,
    description: '查看各群/好友真实消息、唤醒或发一条测试消息',
    match: (p) => p === '/chats' || p === '/chats/messages',
    keywords: ['存档', '消息', '群聊', '测试发送', '唤醒'],
  },
  {
    id: 'runs',
    label: '思考过程',
    href: '/chats/runs',
    icon: Sparkles,
    description: '查看每次回复调用的工具、耗时与完整推理记录',
    match: (p) => p.startsWith('/chats/runs'),
    keywords: ['会话', '运行', '工具调用', '思考', 'token'],
  },
];

export const settingsTabs: SubTabItem[] = [
  {
    id: 'qq',
    group: '基础配置',
    label: 'QQ 账号与连接',
    href: '/settings/qq',
    icon: Waypoints,
    description: '扫码登录 QQ、连接服务状态与网关日志',
    match: (p) => p.startsWith('/settings/qq'),
    keywords: ['snowluma', 'qq登录', '扫码', '网关', '日志'],
  },
  {
    id: 'chat',
    group: '基础配置',
    label: '聊天范围与习惯',
    href: '/settings/chat',
    icon: ShieldCheck,
    description: '允许聊天的群和好友、回复几率与情感强度',
    match: (p) => p.startsWith('/settings/chat'),
    keywords: ['白名单', '群聊', '好友', '回复几率', '聊天设置', '情绪'],
  },
  {
    id: 'model',
    group: '基础配置',
    label: '模型与大脑',
    href: '/settings/model',
    icon: Cpu,
    description: '选择服务商、API 密钥、脑力预设与进阶参数',
    match: (p) => p.startsWith('/settings/model'),
    keywords: ['模型', 'api', 'key', '密钥', '预设', '温度', 'openai', 'deepseek', 'claude'],
  },
  {
    id: 'health',
    group: '诊断与能力',
    label: '运行体检与能力',
    href: '/settings/health',
    icon: HeartPulse,
    description: '风控自检、卡住的发送、判定记录与工具清单',
    match: (p) => p.startsWith('/settings/health'),
    keywords: ['体检', '风控', '为什么不回', '能力总览', '工具', '跳过'],
  },
  {
    id: 'capabilities',
    group: '诊断与能力',
    label: '能力与工具清单',
    href: '/settings/capabilities-list',
    icon: LayoutGrid,
    description: '查看机器人具备的全部工具与参数说明',
    match: (p) => p.startsWith('/settings/capabilities-list'),
    keywords: ['能力', '工具', '插件', '搜索', '知识库', '定时任务'],
  },
  {
    id: 'advanced',
    group: '桌面与高级',
    label: '桌面端与高级',
    href: '/settings/advanced',
    icon: Monitor,
    description: '开机自启、托盘、OneBot 高级端口与开发者选项',
    match: (p) => p.startsWith('/settings/advanced'),
    keywords: ['桌面', '托盘', '自启', 'onebot', '演示模式', '旧版', '开发者'],
  },
];

// 保留少量精细子入口用于命令面板直达
export const commandJumpItems: Array<{
  label: string;
  section: string;
  href: string;
  icon: LucideIcon;
  keywords: string[];
}> = [
  ...primaryNav.map((item) => ({
    label: item.label,
    section: '主页面',
    href: item.href,
    icon: item.icon,
    keywords: item.keywords ?? [],
  })),
  ...voiceTabs.map((item) => ({
    label: item.label,
    section: '通话与声音',
    href: item.href,
    icon: item.icon,
    keywords: item.keywords ?? [],
  })),
  ...personaTabs.map((item) => ({
    label: item.label,
    section: '角色与记忆',
    href: item.href,
    icon: item.icon,
    keywords: item.keywords ?? [],
  })),
  ...chatTabs.map((item) => ({
    label: item.label,
    section: '聊天动态',
    href: item.href,
    icon: item.icon,
    keywords: item.keywords ?? [],
  })),
  ...settingsTabs.map((item) => ({
    label: item.label,
    section: '偏好与连接',
    href: item.href,
    icon: item.icon,
    keywords: item.keywords ?? [],
  })),
  {
    label: '聊天习惯参数',
    section: '偏好与连接',
    href: '/settings/chat-behavior',
    icon: MessageSquare,
    keywords: ['活跃度', '随机回复', '主动搭话', '防刷屏'],
  },
  {
    label: 'OneBot 连接协议参数',
    section: '桌面与高级',
    href: '/settings/advanced?tab=onebot',
    icon: Plug,
    keywords: ['onebot', 'ws', '端口', 'token'],
  },
  {
    label: '开发者与演示模式',
    section: '桌面与高级',
    href: '/settings/advanced?tab=dev',
    icon: Wrench,
    keywords: ['demo', '演示', 'legacy', '旧版'],
  },
];

export function titleForPath(path: string): { title: string; section: string } {
  if (path === '/' || path === '/home') return { title: '首页', section: '伴侣工作台' };
  if (path.startsWith('/voice/qq-call')) return { title: 'QQ 接听电话', section: '通话与声音' };
  if (path.startsWith('/voice/studio')) return { title: '声音与唱歌', section: '通话与声音' };
  if (path.startsWith('/voice')) return { title: '语音通话', section: '通话与声音' };
  if (path.startsWith('/persona/memes')) return { title: '群梗库', section: '角色与记忆' };
  if (path.startsWith('/persona/expressions')) return { title: '表达口癖', section: '角色与记忆' };
  if (path.startsWith('/persona/corpus')) return { title: '语料与学习', section: '角色与记忆' };
  if (path.startsWith('/persona')) return { title: '人设与性格', section: '角色与记忆' };
  if (path.startsWith('/chats/runs')) return { title: '思考过程', section: '聊天动态' };
  if (path.startsWith('/chats')) return { title: '聊天动态', section: '聊天动态' };
  if (path.startsWith('/settings/qq')) return { title: 'QQ 账号与连接', section: '偏好与连接' };
  if (path.startsWith('/settings/chat')) return { title: '聊天范围与习惯', section: '偏好与连接' };
  if (path.startsWith('/settings/model')) return { title: '模型与大脑', section: '偏好与连接' };
  if (path.startsWith('/settings/health')) return { title: '运行体检', section: '偏好与连接' };
  if (path.startsWith('/settings/capabilities')) return { title: '能力与工具', section: '偏好与连接' };
  if (path.startsWith('/settings/advanced')) return { title: '桌面端与高级', section: '偏好与连接' };
  return { title: 'QQ Agent', section: '伴侣控制台' };
}
