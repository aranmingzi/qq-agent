# Estrella-Bot 0.1.8 控制台架构借鉴 · 落地记录（2026-11-07）

来源：`D:\Downloads\Estrella-Bot-0.1.8.zip`。压缩包实际是 NSIS 安装包与说明页，不是源码压缩包；
本轮只选择性解包 `app/panel/lib/`、`app/panel/next/` 等源码用于阅读，没有复制其二进制、视觉资源或运行时。

## 一、学什么，不学什么

值得迁移的是工程边界，不是另一套皮肤：

- **单一事实源**：预设展示值必须来自实际应用的 preset patch，能力参数必须来自工具自己的 JSON Schema。
- **路由与投影分离**：路由负责鉴权、读取实时配置和调度状态；纯模块负责生成控制台视图，便于无网络测试。
- **白名单式响应**：只暴露控制台需要的字段，不把工具 execute、完整配置、密钥或环境变量名一起序列化。
- **稳定入口 + 内部小模块**：前端调用方继续从 `@/lib/api` 导入，归一化实现内部拆分，避免一次重构污染所有页面。
- **安静的工作台**：保留暖纸面、墨色主按钮、语义色与 reduced-motion；不照搬玻璃、光标特效和大幅入场动画。
- **真实浏览器自检**：架构改动必须落到可搜索、可展开、窄屏不溢出的界面，而不是只看模块文件数量。

明确没做：没有重写 orchestrator，没有把 4,000 行 `app.js` 一次性拆碎，没有把 React 页面改成大 schema，
没有引入新依赖，也没有改变会话、模型设置、能力浏览和存档的现有工作流。

## 二、后端：控制台视图契约

### `src/brain-presets.js`

`presetList()` 现在复用 `presetPatch()` 的输出，返回 temperature、maxOutputTokens、complexMaxOutputTokens、
thinkingMode 与 maxRounds。内部 `modelHint` 和 `preset` 控制字段不下发。

这消除了「后端一套预设、前端 demoPresets 再抄一套数值」的漂移源。旧后端仍只有名称时，前端保留回退。

### `src/capabilities-view.js`（新增）

零依赖纯投影模块：

- `projectToolParameters(parameters)`：读取 JSON Schema 的 properties/required/type/description/enum，
  支持数组类型与 oneOf/anyOf 联合类型；说明限长 240 字。
- `buildCapabilitiesView(...)`：组合工具分组、能力状态、策略与定时任务；人设只回名字，不回正文。

`src/app.js` 的 `/api/capabilities` 保留鉴权、实时 buildToolDefs/getConfig 和错误处理，只把视图构造委托给该模块。
响应逐工具白名单为 name/group/description/masterOnly/params/policy，不下发 execute 或完整配置。

## 三、前端：稳定 facade、可读参数与标题层级

### 归一化模块

- `console/src/lib/api/primitives.ts`：共享宽容转换。
- `console/src/lib/api/presets.ts`：优先服务端真实预设；忽略无法写回配置的未知 preset id。
- `console/src/lib/api/capabilities.ts`：兼容旧字符串参数和新完整参数，保留 options；
  identityModes 同时兼容对象与旧字符串，不再出现 `[object Object]`。
- `console/src/lib/api.ts`：仍是唯一 facade，re-export 上述归一化函数，21 个现有调用方无需改路径。

`ToolParam` 新增 `options?: (string | number | boolean)[]`。BrainPreset.id 保持四档 PresetId，
因为配置写回只接受这四个值；放宽展示类型会让用户选到一个无法应用的选项。

### 界面

- 能力参数在窄屏改为两列、桌面恢复三列，长联合类型允许换行；说明和 enum 可选值独立跨行。
- 搜索从工具名/用途/分组扩展到参数名、类型、说明和可选值。
- 预设卡片提高 9.5–10.5px 小字与行距，数字使用 tabular-nums；保留 RadioGroup 和当前参数匹配逻辑。
- 顶栏只在 sessions/archive 承担 h1；其它页面使用自己的 PageHeader h1，修掉重复主标题。

## 四、验证与可重复命令

```text
npm run test:console-contracts
  → 4 项通过：预设同源、Schema 投影、字段白名单、秘密不泄露。

node test/test-mobile-console.mjs
  → 33 通过，0 失败；其中新增真实隔离进程的 /api/presets 与 /api/capabilities 检查。

npm --prefix console run verify:contracts
  → 2 组通过：新服务端优先、旧服务端/字符串参数回退。

npm --prefix console run build:electron
  → tsc --noEmit + Vite 生产构建通过，1756 modules，产物在 ui-console/。

BASE_URL=http://127.0.0.1:5173 npm --prefix console run verify:contracts:ui
  → 真实浏览器验证参数搜索、展开和 390px 无横向溢出，errors(0)。
  → 当前已安装 3210 实例仍是旧载荷，因此这次浏览器链路明确命中「旧字符串参数回退」；
    新接口的完整元数据由上面的隔离进程测试验证，不把两者混成一枚假绿灯。

BASE_URL=http://127.0.0.1:5173 node console/scripts/design-audit.mjs
  → 7 个桌面路由 + 3 个 390px 路由 PROBLEMS(0)；每页恰好一个 h1，暖色令牌、对比度、横向溢出均通过。

python C:\Users\<user>\.dsh\skills\frontend-craft\scripts\audit_ui.py console/src
  → 80/100（改前 78）；余项主要是组件文件无 h1 的静态误报和既有语义色数量。
```

改前/改后截图位于 `console/screenshots/estrella-before-*.png` 与 `estrella-after-*.png`，
覆盖桌面八个设置/工作路由及 sessions、model、capabilities 三个移动视图。

## 五、后续边界

下一步若继续拆后端，应沿用这次方式：先抽无 I/O 的纯投影/判据，配契约测试，再让路由委托；
不要按行数机械拆文件，也不要在没有回归证据时改 Agent 核心状态机。运行态单例、日志丢弃计数等
Estrella 纪律可借鉴其不变量，但不复制它的全局状态实现。
