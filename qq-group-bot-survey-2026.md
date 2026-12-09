# 中文社区 QQ / 微信「群聊 AI 机器人」赛道架构调研（截至 2026-10-31）

> 用途：给正在自研群聊 agent 的工程师做架构选型参考。每条先给「项目实际怎么做的」（文档/源码/配置级事实），再单列「社区真实吐槽」。查不到的写「未检索到公开资料」，不猜。

---

## 0. 先给五条已量化 / 已证实的结论

1. **这个赛道的技术分水岭不是 LLM 能力，是「协议端」。** 三条路的工程代价差一个数量级：OneBot v11 私有协议端（NapCat/Lagrange，能力全、封号风险高）> NTQQ hook（同上，本质相同）> QQ 官方开放平台（合规、但**群聊被动回复每条入站消息最多 5 次、主动消息每群每月 4 条**，做不了拟人群聊）。—[MaiBot 官方适配器文档](https://docs.mai-mai.org/manual/adapters/qq-official)
2. **「该不该说话」是全赛道最核心的架构件，且已经收敛出同一套做法**：消息防抖合批 → 打分/概率闸门 → 静默哨兵。MaiBot 用三层状态机（ABSENT/CHAT/FOCUSED）+ `talk_value` 概率（0~1）+ 指数退避；AstrBot 用 `possibility_reply`（默认 0.1）；LangBot 用 `group-respond-rules` 的 at/prefix/regexp/random 四元组。**没有一家是用「让模型自己决定要不要说话」实现的**——模型只在闸门放行后被调用。
3. **「多人同时说话」不是靠排队解决，是靠合批 + 定时投递**。MaiBot 的四档防抖（fast/natural/steady/off）定义到「同人续发 2s、换人 0.5s、整批最多 8s、被 @ 后最多 1s」这种颗粒度。—[bot_config 文档](https://docs.maibot.chat/manual/configuration/bot-config)
4. **记忆系统的真正难点是隔离粒度，不是检索算法**。LangBot LongTermMemory 插件 README 明确拒绝「单一 MEMORY.md 文本」方案，理由是典型部署是「一个 bot 服务多群 + 多私聊、一个插件实例处理多 session 多 speaker」，必须做会话/bot/speaker 三级隔离。MaiBot 默认「每个聊天流只能检索自己产生的记忆」，开 `global_memory_sharing_enabled` 就等于「A 群的私事会在 B 群说出来」。
5. **社区公认的最大痛点是 token 成本与「出戏」**，不是吞吐。linux.do 上一线用户的判词：「不管啥角色卡，只要 AI 没有深入理解群聊关系，回复的内容就很别扭……astrbot 的记忆系统和社区内的一些插件，但是它们都有个缺点：token 消耗太大了」。—[linux.do](https://linux.do/t/topic/2796988)

---

## 1. 赛道全景：三条协议路

| | OneBot v11（私有协议端） | NTQQ hook（客户端注入） | QQ 官方开放平台 |
|---|---|---|---|
| 代表 | Lagrange.Core（纯 .NET 自研协议栈） | NapCat（注入已装 QQNT） | bot.qq.com / q.qq.com |
| 群全量消息 | ✅ | ✅ | 需群主授权「获取群内全部消息」 |
| 群名/头像 | ✅ | ✅ | ❌ 只有 group OpenID，拿不到群名头像 |
| 用户昵称 | ✅ | ✅ | ❌ 显示为 OpenID |
| 引用/表情表态 | ✅（NapCat `reply` 优先用 `seq`） | ✅ | ❌ 无法获取回复消息和表情表态 |
| 主动发言 | ✅ 无限制 | ✅ 无限制 | 群聊每群每月 4 条 |
| 合规性 | 逆向，违反 QQ 用户协议 | 逆向，违反协议 | 官方 |
| 封号 | 有（机房 IP 更严） | 有（同左） | 无 |

- OneBot v11 **不是腾讯官方接口**，是社区在 CQHTTP 上发展的规范：事件 Event（私聊消息、群消息、群成员变动）+ 动作 Action（`send_group_msg` 等），另有 notice（群文件、管理员变动、撤回）与 request（加好友、入群邀请）——「很多第一次接协议的人只处理了 message，结果好友申请和群邀请全被静默忽略」。—[wmrh.cn](https://wmrh.cn/news/44572)
- QQ 官方平台的能力清单（第三方机器人项目在腾讯频道记的「QQ 群的能力限制」原文，与 QQ 官方 wiki、YuukaBot FAQ 三方口径一致）：不支持获取群信息、只能监听 @ 消息（未开全量时）、无法获取昵称、无法获取引用和表情表态、无法获取消息中 @ 其他人的内容、机器人回复强制开头 @ 发送者且不支持其余 @。—[腾讯频道 v2.0.0-alpha.6 更新日志](https://pd.qq.com/g/ir24a17s6a/post/B_9383af66762504001441152187137809450X60)
- 全量消息的开关在**群主**手机上：机器人头像 → 设置 →「机器人可获取的群聊消息范围」设为「获取群内全部消息」+ 打开「主动在群聊内发言」。需 QQ ≥ 9.2.90。—[YuukaBot FAQ](https://c1.yunmengdu.cn/FAQ)、[QQGroupAuthorize 插件文档](https://forum.olivos.run/d/932-qq-bot-qqgroupauthorize)
- 微信侧结论更硬：**腾讯至今没有开放面向个人微信号的官方 Bot API**，网上「官方 iLink / ClawBot 个人微信 API，合法无封号」是伪叙事；唯一合规出口是企业微信/公众号（公众号被动回复 5 秒超时且不支持群聊）。封号数据：约 15% 用户从未被封，极端案例被封 20 次，**超过 68% 的封号源于单账号短时间发送超过 50 条高度相似文本**。（来源：微信公众号长文《AI 接入个人微信：应用现状、瓶颈与腾讯的真实态度》；微信内链无稳定公开 URL，按标题可检索）

---

## 2. 逐项目

### 2.1 MaiBot（麦麦）

**定位**：唯一把「拟人」写在底层逻辑而不是插件里的项目。文档从 `docs.mai-mai.org` 迁到 `docs.maibot.chat`。当前 v1.2.4（2026-09-01），Python 3.12+。

- **整体架构**：单体进程 + 插件内嵌，但内部是自研的「心流」协调系统。`src/chat/heart_flow/heartflow.py` 是单例，维护 `heartflow_chat_list`，**按 stream_id 每个聊天流一个循环实例**（asyncio.Task 常驻）。分两支：`HeartFChatting`（群聊，`heartFC_chat.py`）与 `BrainChatting`（私聊，`brain_chat.py`）。消息入口 `HeartFCMessageReceiver`（`heartflow_message_processor.py`）做 mention 检测、图片描述替换（`[picid:...]` → Images 表）、引用归一化 `replace_user_references`、Person 注册。历史沿革：v0.5.15 时代是「NoneBot2 + MongoDB + NapCat」，现已演进为自研内核 + SQLite/FAISS。—[旧版 README](https://github.com/KX76/MaiMBot)、[DeepWiki](https://deepwiki.com/DrSmoothl/MaiBot/4.3-heartflow-coordination-system)
- **协议接入**：官方维护「统一 QQ 连接器」`MaiBot-SnowLuma-Adapter`，只有插件模式、在 MaiBot 进程内跑，链路 `QQ → SnowLuma/NapCat → 适配器插件 → MaiBot`。默认连 `ws://127.0.0.1:3001` 正向 WebSocket（OneBot v11）。`client_type=auto` 通过 `get_version_info` 自动判定 SnowLuma / NapCat。原 NapCat 适配器已归档停更，1.3.0 起必须用 v1.0.0+ 并重设黑白名单。—[qq-local-client 文档](https://docs.maibot.chat/manual/adapters/qq-local-client)
- **群聊「该不该说话」——HeartFlow 三层状态机**（这是全赛道最复杂的实现）：`ABSENT`（不在这个群的对话里）/ `CHAT`（在听）/ `FOCUSED`（准备说话）。`ABSENT→CHAT` 由 `SubHeartflowManager.sbhf_absent_into_chat` **调 LLM 判断「是否想在该群开始聊天」+ 名额上限**；`CHAT→FOCUSED` 由 `InterestChatting.start_hfc_probability` 做兴趣度/激活度打分达阈值 + FOCUSED 名额上限；回退由 `randomly_deactivate_subflows`（随机概率）或 `evaluate_and_transition_subflows_by_llm` 驱动；ABSENT 后 1 小时不活跃才被后台清理任务删除。**打分公式与权重未检索到公开资料**（DeepWiki 与第三方拆解文均只到「达阈值」这一层）。
- **发言概率与退避**：`[chat.reply_timing] talk_value` 0~1（越小越安静，默认 1）+ `talk_value_rules` 按时段/群覆盖（支持跨夜 `"23:00-02:00"`）；`inevitable_at_reply=true` 被 @ 尽量回；`mentioned_bot_reply` 提到名字更易回；`no_action_backoff_base_seconds=15` / `cap=300` / `start_count=2` / `bypass_pending_count=6`——**连续不回复则指数退避放慢检查**。
- **多人同时说话——四档防抖合批**（原文定义）：「上一条有效消息距今超过 30 秒（或没有历史）算安静，否则算活跃；续发与换人只和紧邻的上一条消息比较。裸图开启的新批次至少等 4 秒，批次内纯表情包不能延长等待；**整批从第一条实际收到起最多等 8 秒，被 @ 或提及后最多等 1 秒**。」`fast`=安静1s/活跃3s/续发1s/换人0.5s；`natural`=2s/5s/2s/0.5s（默认）；`steady`=4s/7s/4s/2s。`planner_message_steering=true` 时强制流式 + **思考/输出/wait 期间新消息立即中断当前轮重推理**，不等静默窗口、不限连续打断次数，被打断内容保留在历史。
- **@ 与引用**：`enable_reply_at` 控制回复开头是否 @；`[chat.reply_style] group_quote_frequency` = `never`/`occasionally`（默认）/`often`，**「经常」的引用概率是「偶尔」的两倍**，群聊按固定规律随机决定，私聊还结合连发条数与回复目标位置。`chat_prompts` 支持按群（platform/item_id/prompt 三项缺一不可）追加提示词。
- **上下文**：`max_context_size=40`（群）/ `max_private_context_size=60`；`context_compaction_summary_max_chars=6000`——用 utils 模型压成滚动状态摘要，**不是单纯截断**。
- **记忆 A_Memorix**（前代 LPMM = FAISS + 知识图谱 + OpenIE + PPR 个性化 PageRank）：默认 `[a_memorix.plugin] enabled=false`。存储 `data/a-memorix/`：`metadata/metadata.db`（SQLite：段落/关系/Episode/画像/事实账本/后台队列）+ `vectors/`（FAISS，**int8 SQ8 量化**，`runtime_train_threshold=256`，启动时向量数 ≥40 就尝试训练，未训练走暴力精确检索）+ `graph/`（关系图快照）。
- **检索管线**（原文顺序）：候选召回（向量+稀疏）→ 融合排序 → 段落/关系加权（alpha）→ PPR 图加权 → 阈值过滤 → 图谱兜底 → 截断 `top_k_final`。默认 `fusion.method=weighted_rrf`（`w×1/(rrf_k+rank)`，`rrf_k=60`，`vector_weight=0.7`，`bm25_weight=0.3`）、`alpha=0.5`、`enable_ppr=true`、`ppr_alpha=0.85`、`ppr_timeout_seconds=1.5`、`top_k_final=10`。双向量池 `dual`：paragraph 池 + graph 池（实体关系向量，命中后展开支撑段落作证据）。
- **记忆写入闭环**：`person_fact_writeback_enabled` / `chat_summary_writeback_enabled`（每 36 条消息写回一次摘要）/ `enable_memory_query_tool`（主动回忆，默认 5 条）/ `enable_person_profile_injection`（Planner 调用前注入画像，最多 3 个）/ `heuristic_memory_recall`（默认关，开了「每 Planner 轮次可能多一次 LLM 调用」）。另有 `feedback_correction`（默认全关）：**观察 query_memory 回答后用户的反应（"不对""记错了"）自动纠正旧记忆**。
- **隐私边界**（这条最关键）：默认每个聊天流只能检索自己产生的记忆；`global_memory_sharing_enabled` 默认 false，「开了 A 群私事会在 B 群说出来」；折中是 `shared_memory_groups` 白名单。`filter` 三档：`stream:/group:/user:/private:+ID`，被过滤的流「等于这个聊天在记忆系统里不存在」（摘要写回、查询、Episode 全跳过），且**「blacklist+空=全部放行；whitelist+空=全部拒绝（表现是记忆系统完全不工作但没有任何报错）」**。
- **人格**：`[personality]` 三段分工——`personality`（她是谁，1~2 句，「太长反而稀释效果」）/ `behavior_style`（行动准则，官方示例「不会没话题硬找话题：群里聊到感兴趣的内容再插话，冷场时安静旁观，不刷屏」）/ `reply_style`（示例「平淡简短，参考贴吧回复风格…视情况省略主语或者倒装」）；`multiple_reply_style` 数组 + `multiple_probability`（建议 0.1~0.3）做人格随机切换。官方群聊 prompt 明写：「控制回复的频率，不要每个人的消息都回复，优先回复你感兴趣的或者主动提及你的」。
- **多模态**：`[visual] image_quality=normal(512)/high(1024)`、`max_image_num=64`、`wait_image_recognize_max_time=32`、`max_image_size_mb=16`。「是否直接发送图片由模型能力自动决定：当任务（如 planner）配置的模型全部为 visual=true 时才启用多模态输入，否则退化为纯文本 + 识图结果。」**图片记忆**独立：`images/assets/` 按 SHA-256 内容寻址 + 独立图片向量池，`similarity_threshold=0.72`，先内容哈希精确匹配同图再找视觉相似，只收 BMP/JPEG/PNG/WEBP 静态图（GIF 与动图 WebP 直接拒绝），表情包默认不入。语音通话有独立适配器。
- **表情 / 学习**：`[emoji] steal_emoji=true` 自动偷群友表情（`max_reg_num=64`）；`[expression]` 表达学习（`expression_self_reflect=true` 写入前 AI 审核）+ `[jargon]` 黑话学习，作用域优先级「指定聊天 > 平台默认 > 全局默认」；`[experimental.attention_drift]` 注意力漂移四档（subtle/active/scattered/wild）。
- **工具**：`[chat_abilities]` 默认全关（私聊工具/poke/撤回/禁言/表情回应/合并转发）。会话 `[capabilities]`：`advanced_sub_agent` 让子代理后台跑，派发后立刻返回任务 ID 继续聊天，结论作为新消息送回并唤醒 Planner。`[experimental] focus_mode` 让同组聊天共享一个持续思考的 Planner。
- **部署与资源**：Python 3.12+，`config/bot_config.toml` + `config/model_config.toml` 两个 TOML，WebUI `http://127.0.0.1:8001`。一键包 `cnb.cool/Mai-with-u/MaiBotOneKey`。大部分配置热重载，`[webui]`/`[maim_message]` 端口、`[mcp]`、`[plugin_runtime]` IPC 需重启。**没有 docker compose 说明**，第三方评测原文：「repository README carries no architecture detail, no pip or docker compose instructions」。
- **社区优点**：「maibot 本体就是一个完整的应用，astrbot 本体做不了什么」（即开箱即用的完整拟人应用）；「我是为了模拟一个真人网友，这点对于 astrbot 属于高难操作」。（来源：微信公众号《MaiBot 换 AstrBot 又换回 MaiBot》实测长文；微信内链无稳定公开 URL，按标题可检索）
- **社区痛点（自述 FAQ）**：`database is locked`（多实例写同一 `data/MaiBot.db`，已默认 WAL）；回复变成「懒得说/不知道」短文本（回复分割器 `max_sentence_num` / `enable_overflow_return_all`）；**连发多条只处理第一条**（被防抖合并）；会回复自己的消息（适配器回灌 / `qq_account` 不匹配）；回复慢需分层定位（模型/工具/识图/适配器/Planner 等待）。
- **第三方批评**（[hysenlabs](https://hysenlabs.com/projects/mai-with-u-maibot)）：README 无架构细节、必须读外部文档；设计上明确不追求任务完成效率，**在客服/工作群是负债**；只聚焦 QQ 平台；模仿群友说话风格有内容审核风险，README 未讨论内容过滤。部署成本实测：「需要从 0 到 2 一口气成功部署两个程序，并且还要接好它们之间的端口」，作者自称 10~20 小时。

**来源**：[GitHub](https://github.com/Mai-with-u/MaiBot) · [bot_config.toml](https://docs.maibot.chat/manual/configuration/bot-config) · [a_memorix 配置](https://docs.maibot.chat/manual/configuration/amemorix-config) · [统一 QQ 连接器](https://docs.maibot.chat/manual/adapters/qq-local-client) · [旧版 QQ 官方适配器](https://docs.mai-mai.org/manual/adapters/qq-official)

---

### 2.2 AstrBot

**定位**：能力基座 + 插件市场。星数实测已在 **42–45k** 区间（任务描述的「38k 级」是旧数）：第三方记 41,500 stars / 3,024 forks / 1,622 open issues+PRs（2026-10-07），41,845（2026-10-14）。创建 2022-12-08，AGPL-3.0。**官方首页同页星数自相矛盾**：一处写「1.2k+ / 200k+ 周活」，页脚写 45.1k+/42.2k+。

- **整体架构**：Python + FastAPI 单进程（第三方 ARMv7 实测 7 个线程，idle 约 323 MiB）。插件体系走 WebUI + 插件市场（`cloud.astrbot.app`），1000+ 社区插件。Agentic 能力：Sub-Agents、workflows、tool calls、MCP 原生、Skills、Agent Sandbox 隔离运行时、Cron Jobs、Runtime Controls（运行时注入 prompt / 中断任务）、知识库（Markitdown 解析 PDF/DOCX/MD + dense+BM25 混合检索）。
- **协议接入**：QQ 走 `qq_official` 适配器（官方平台）或 OneBot v11 适配器（NapCat / Lagrange / LLOneBot）。微信个人号接入有明确封号风险。
- **群聊「该不该说话」**：`provider_ltm_settings.active_reply`——`enable` 默认 **false**，`method` 只有 `possibility_reply` 一种，`possibility_reply` 概率默认 **0.1**，`whitelist` 按会话 ID（`/sid` 获取）。另有 `image_caption`：用群聊图片转述模型生成描述注入上下文，默认 false（token 开销大）。**另有一条重要历史事实**：`qq_official` 适配器曾经只定义 `on_group_at_message_create()`，缺 `on_group_message_create()`，**即使 QQ 推送了全量群消息也会因为没有 handler 而静默丢弃，日志里什么都看不到**——2026-05-10 报告，2026-06 修复。—[issue #8131](https://github.com/AstrBotDevs/AstrBot/issues/8131)
- **上下文压缩**（这是它最值得抄的一块）：两种策略「按对话轮数截断」/「由 LLM 压缩」（新 profile 默认 LLM 压缩）。**触发点在每次向模型发送请求之前，包括 Agent 调工具后再次请求模型的步骤；用量超过模型窗口约 82% 触发**。压缩后复检，仍超则从最旧完整轮次开始删、保留最后一轮，**工具调用与结果成对处理，避免只剩一半调用记录**。参数：`保留最近上下文比例` 默认 0.15（0~0.3，按完整轮次）、`压缩前最多保留对话轮数` 默认 -1、`轮次超限时一次丢弃轮数` 默认 1、可指定独立压缩模型。回退链：压缩模型不可用 → 当前聊天模型 → 仍不行则回退为截断。`max_context_tokens=0` 时从内置 models.dev 元数据推断，兜底 128000——「设为 0 并不等于关闭压缩」。—[context-compress 文档](https://docs.astrbot.app/use/context-compress.html)
- **防刷屏**：`t2i` 文本转图（长回复直接渲染成图片，避免多行刷屏）；社区插件层另有各自的复读抑制。**官方内置的复读/重复抑制具体实现未检索到公开资料**。
- **记忆与人格**：官方内置人格编辑 + 知识库；记忆主要靠社区插件。最典型的「陪伴」类插件把群聊语义拆得很细：后台定时巡检主动开口；**「读空气」判断群气氛**（冷清暖场 / 正常 / 热闹不抢话 / 紧张僵持彻底闭嘴）；好感度五档（陌生→点头之交→熟人→亲近→挚友）；人物画像（昵称/ID/好感/互动量/标签/备注）；**`valence`（愉悦度）/`arousal`（唤醒度）双维情绪随互动漂移、随时间衰减**，并影响语气与发言频率；免打扰时段支持跨午夜（23:00–07:30）。
- **主动型能力 future_task**（v4.14.0，实验性）：「这不是一直运行的自主监控：需要先创建任务，并保持 AstrBot 运行」。Cron 五段，「间隔」是 Cron 步进而非计时器（每隔 2 小时 = 偶数整点执行）。权限：聊天内只能查改「当前会话、当前发送者创建的任务」。排错金句：「只回『已设置』但列表没有任务」→ 查配置是否启用、模型是否支持工具调用、是否真的调了 `future_task`。—[proactive-agent 文档](https://docs.astrbot.app/use/proactive-agent.html)
- **上下文注入开关**：群聊记录是否注入上下文可配；`content_safety` 支持内部关键词正则 + 百度 AIP 审核，`also_use_in_response` 控制是否也审回复；`admins_id` + `/op` `/deop`。
- **部署与资源**：一键 launcher / 桌面 app / Docker / uv / pip。与 NapCat 组合实测：需 x86_64 + Xvfb + QQ binary，**进程数 93**（Docker + Xvfb + QQ binary），AstrBot 本体单进程 7 线程 ~323 MiB。第三方实测「包含下载时间也不过 10 分钟……鲁棒性超强」。
- **社区优点**：**热重载是绝杀**——「所有设置包括插件的安装都可以热重载，一瞬间就重新设置好了……maibot 每次设置完我都不想重启让设置生效」。插件体量接近 1000（MaiBot 100 出头，「差 6 倍左右」）。
- **社区痛点**：1000+ 插件「可用不等于好用」，无统一 review，「引入来路不明的插件本质上是在给 Agent 增加攻击面」；Agent Sandbox 隔离深度（进程级/容器级）与逃逸风险原文语焉不详；「零代码」是营销用语，准确说是「配置驱动、无需写业务逻辑」；provider 表混入带 affiliate code 的返利链接（CompShare、302.AI、PPIO），第三方判词「treat the recommended gateways as sponsor relationships, not neutral picks」；**英文圈零技术审查**——「Algolia story search for AstrBot returns only astroturfing threads」「the vetting has happened in QQ groups you are probably not reading」。—[tomrochette 评测](https://tomrochette.com/agents/assistant-runtimes/astrbot)、[CSDN 评测](https://blog.csdn.net/design1985/article/details/163037022)

**来源**：[官网](https://astrbot.app) · [文档](https://docs.astrbot.app) · [上下文压缩](https://docs.astrbot.app/use/context-compress.html) · [主动型能力](https://docs.astrbot.app/use/proactive-agent.html) · [插件市场](https://cloud.astrbot.app)

---

### 2.3 LangBot

**定位**：「开源、生产级、LLM-native 即时通信机器人平台」，13+ 平台（Discord/Telegram/Slack/QQ/微信/企微/飞书/钉钉），20+ 模型供应商 + Dify/Coze/n8n/Langflow。前身 QChatGPT。

- **整体架构**：核心抽象是**流水线 Pipeline**——每个机器人绑定一条流水线，流水线管 AI 逻辑、触发条件、安全控制、输出格式（默认 ChatPipeline）。多运行器后端：内置 Agent 或接 Dify/n8n/Langflow/Coze。**插件跨进程隔离**（一个有问题的插件不会崩掉机器人，代价是插件改完必须 `docker restart` runtime 容器，约 5 秒重挂载；主容器不用重启）。
- **协议接入**：QQ 走 OneBot v11 适配器（填 Lagrange/NapCat 的地址 + token）。实测 @ 到回复约 2–5 秒，超过 10 秒先查 LangBot 与 OneBot 的连接（多半是 QQ 会话掉线）。
- **群聊「该不该说话」——触发规则四元组**：`{"group-respond-rules": {"at": true, "prefix": ["ai"], "random": 0.0, "regexp": []}}`，`random` 是 0.0–1.0 的随机响应概率。**关键分层（原文）**：「EventListener hooks like GroupMessageReceived fire regardless of trigger rules. Only the LLM processing (GroupNormalMessageReceived and beyond) requires trigger rules.」——即**插件钩子能看到全部群消息，只有 LLM 处理受触发规则约束**，这是「先记录、后决定是否说话」最干净的架构落点。v2 时代已有按群号覆盖默认规则的能力（`{"default": {...}, "12345678": {"at": False, ...}}`），且「由 prefix 匹配的消息中会删除此前缀，regexp 匹配的消息不会删除匹配的部分」「前缀匹配优先级高于正则表达式匹配」。—[插件开发 SKILL.md](https://github.com/langbot-app/LangBot/blob/master/skills/skills/langbot-plugin-dev/SKILL.md)
- **记忆 LongTermMemory 插件**（`langbot-team/LongTermMemory`）：**双层**——L1 core profile（姓名/偏好/身份/长期笔记，注入 system prompt）+ L2 episodic memory（时效性情事，向量检索按需注入）。工具 `remember` / `recall_memory`（带 filter）/ `update_profile` / `forget`。EventListener 在模型调用前检索并注入相关 episode，同时注入 profile 与**当前说话者身份**（群聊必需）。命令 `!memory list/forget/search/health/export/audit/consolidate/candidates`，带 Web Memory Console（分页 + 审计日志 + 导出 + metadata 隔离健康检查 + 上次注入快照）。**存储修正类事实时自动 supersede 旧 episode**。
- **该插件 README 的架构判词**（重要）：明确拒绝 OpenClaw 式「MEMORY.md 单文本文件」作为唯一真相来源，理由是 LangBot 典型部署是「一个 bot 服务多群 + 多私聊、一个插件实例处理多 session 多 speaker」，**需要会话 / bot / speaker 三级隔离与受控注入粒度**。这基本说清了群聊记忆与个人助理记忆的分野。—[插件页](https://space.langbot.app/market/langbot-team/LongTermMemory)
- **RAG 流水线**：`langbot-team/LangRAG`（文档摄取 + 向量检索）；向量库 Chroma / Qdrant / Milvus / pgvector / SeekDB；数据库 SQLite（开发）/ PostgreSQL（生产）。插件市场有 Certified Plugin 认证徽章。
- **人格**：Pipeline 级 prompt + 插件（如 `Liujiajiajia01/waifu_bot` 自带情绪/记忆/人格系统）。
- **部署与资源**：`docker compose up`（端口 5300，首启设邮箱密码）。调试可用 WebSocket 模拟群聊：`session_type=group` 走触发规则，`session_type=person`（私聊）总是触发流水线；需 Origin 头过 CORS。
- **优点**：多平台 + 流水线抽象最正规；插件跨进程隔离是同类里唯一的工程级隔离；`EventListener` 先于触发规则的分层设计是「全量观察 + 选择性发言」的教科书写法。
- **痛点**：QQ 是三端里配置最麻烦的（必须先有一个协议端）；插件无热重载；实测文建议「只响应 @ 或特定前缀——群聊里消息量很大，如果机器人每句话都接，不仅浪费 token 还会被群友投诉」。—[实测](https://www.lpqz.cn/news/83670)

**来源**：[官网](https://langbot.app) · [文档](https://docs.langbot.app) · [插件市场](https://space.langbot.app) · [GitHub](https://github.com/langbot-app/LangBot)

---

### 2.4 NoneBot2

**定位**：老牌 Python 异步机器人框架，**框架本身不带任何 adapter**。v2.5.0，`requires-python >=3.10`（2.5.0 移除 3.9），MIT。

- **整体架构**：四层——Driver（传输：FastAPI/Quart/AioHTTP/WebSocket，可 `combine_driver`）→ Adapter（平台翻译，Bot/Event 基类）→ Core（Matcher/Rule/Permission/DI/Message）→ Plugin（应用层）。
- **事件流**：接收 → 事件预处理器 → 命令解析（`TrieRule.get_value`，依赖 pygtrie 前缀树）→ 遍历 matchers 按 `priority` → 权限检查 `check_perm` → 规则检查 `check_rule` → 依赖注入 `Dependent.call` → handler 协程 → run 后处理 → 事件后处理。
- **matcher 模型**：`on_command` / `on_message` 等装饰器创建 Matcher（`rule + permission + handler` 三元组）。**同一事件可被多个 matcher 命中**（`block=False` 时继续向下传递）——这是它跟「一事件一处理器」框架最大的结构差异，也让「多插件同时监听群消息」天然可行。核心文件：`nonebot/matcher.py`（`matchers` dict + `MatcherManager`）、`nonebot/rule.py`（`Rule` + `TrieRule`）、`nonebot/message.py`（事件预处理/后处理管线）、`nonebot/config.py`（pydantic + python-dotenv，`ENVIRONMENT` 分层 `.env`/`.env.dev`/`.env.prod`，优先级：初始化参数 > 环境变量 > dotenv > 默认）。500+ 社区插件。
- **QQ 接入**：OneBot v11 适配器（`nonebot-adapter-onebot`，配 NapCat/Lagrange/LLOneBot，反向 WS `ws://127.0.0.1:8080/onebot/v11/ws/`）；官方平台走 `nonebot/adapter-qq`（v1.7.1，2026-05-22，最后功能提交 2026-06-28，176 commits）。`adapter-qq` 默认 Intent：`guilds/members/reactions/message_audit/at_messages=true`，`guild_messages/direct_message/group_members/c2c_group_at_messages=false`——**公域群机器人必须显式打开 `c2c_group_at_messages`，默认连群 @ 消息都收不到**。
- **群聊「该不该说话」**：**框架层完全没有**，这是它和 MaiBot/AstrBot 的根本区别。要靠插件自己写 Rule（正则/关键词）或第三方调度插件。所以 NoneBot2 社区里的「拟人」方案普遍是「上别人写的调度插件」或者干脆不做。
- **记忆与人格**：无内置。靠 `nonebot-plugin-*` 生态（数据库 + 各作者自研）。
- **多模态**：消息段能力由 OneBot 实现决定（`image` / `record` / `video` / `forward` / `face`），框架只做统一消息模型。
- **部署**：`nb create` 脚手架 + `nb run`；通常 `FastAPI` driver。资源占用取决于插件。
- **优点**：matcher/rule/DI 模型是 Python 生态里最干净的机器人事件模型；插件生态体量大；社区老、文档全。
- **痛点**（社区新手教程原文与第三方评测）：①只装 `nonebot2` 得到的是「没有传输层的插件系统」；②**所有 handler 必须是协程、driver 基于 anyio，handler 里阻塞调用会卡事件循环**，新人实际要先学 asyncio——「使用难度某种程度上甚至高于一些简单的机器学习框架」；③可选依赖分组选错会在启动时报 import 错误而非安装时报；④生态被认为「半死不活」、轮子不足，特殊需求要自己写；⑤**腾讯风控是生态级痛点**：野生机器人被「一棍子打死」，随时可能被风控导致发不出消息甚至账号冻结。—[NoobGuide](https://github.com/wrd01/NoneBot2_NoobGuide)、[hysenlabs](https://hysenlabs.com/projects/nonebot-nonebot2)

**来源**：[GitHub](https://github.com/nonebot/nonebot2) · [文档](https://nonebot.dev) · [adapter-qq](https://github.com/nonebot/adapter-qq)

---

### 2.5 Koishi

**定位**：TypeScript 全栈，跨平台可扩展。官方口径插件数 **3000+**（cookbook 原文「Koishi 已经有超过 3000 个插件，其中的依赖错综复杂」），第三方目录站记 1000+——**两个口径差了 3 倍，引用时标注区间**。MIT。

- **整体架构**：**依赖注入式插件架构**，跑在 Cordis 的 Context 上。插件用 `export const inject = { required: ['database'], optional: ['assets'] }` 声明服务依赖；`ctx.inject(['console'], ctx => {...})` 注册子插件做局部依赖；自定义服务通过 `Context.service('console')` 改 Context 原型链，或 `class Console extends Service { constructor(ctx) { super(ctx, 'console', true) } }`（参数 `ctx/name/immediate`），生命期钩子 `start()`（ready 触发）/ `stop()`（dispose）/ `fork()`。—[service 文档](https://koishi.chat/guide/plugin/service)
- **可逆性设计**（这是它最独特的工程约束）：任意次数加载卸载插件后内存不增长、无残留影响；**插件依赖决定加载与卸载顺序而非书写顺序**；带来热重载、异步加载、可追踪（指令/中间件/事件/本地化/页面/错误都能追踪来源）。实现基础是 Cordis 的「副作用纯化」`f : C×X → C×Y`。—[disposable](https://koishi.chat/cookbook/design/disposable)
- **零占用约束**：实例目录内不占用任何文件，可自更新/滚动更新；反之**占用 `node_modules` 的插件会被标记为「不安全」**（含 gyp/.node 原生模块的插件天然不安全），需换 JS 原生或 WASM 实现。—[storage](https://koishi.chat/cookbook/design/storage)
- **QQ 接入**：官方 `@koishijs/plugin-adapter-qq` 只覆盖 **QQ 和 QQ 频道的官方机器人 API**（`config.id/key/token/type: 'private'|'public'/sandbox 默认 true/endpoint 默认 https://api.sgroup.qq.com/`），内部接口分两套：群（平台名 `qq`，`internal.sendMessage`/`sendPrivateMessage`/`sendFilePrivate`…）与频道（`qqguild`，`createGuildRole`/`createPinsMessage`…）。**QQ 侧 OneBot 全靠社区插件**：老一代 `koishi-plugin-onebot` 配 `protocol=ws-reverse` + `gocqhttp.enable`；新插件如 `koishi-plugin-onebot-webqq` 自述「当前配置支持 NapCat 和 LLBot 两种协议模式，默认使用 NapCat」，并列出依赖的 action（`get_group_msg_history`/`get_msg`/`get_forward_msg`/`get_record`/`voice_msg_to_text`/`fetch_emoji_like` 等）——「以下能力按 OneBot 实现和配置情况启用，缺失时对应功能会降级或不显示」。**这条是「OneBot 实现之间能力不对齐」最具体的证据**。
- **群聊「该不该说话」**：框架层无。靠 `middleware` + 插件（`@koishijs/plugin-*` 或社区）。沙盒界面可模拟聊天预览调试。
- **记忆与人格**：无内置；`database` 服务抽象掉存储（memory/mongo/mysql/sqlite 四种驱动），插件自行建表。
- **多模态**：`assets` 服务统一资源定位；具体能力由 adapter 决定。
- **部署与资源**：Node.js，`koishi` 控制台（console/analytics/status/logger/explorer/insight/market/sandbox/hmr 等一批控制台插件）。**实测内存占用未检索到公开资料**（只有 NAS 用户主观陈述「插件太多会导致内存与 CPU 使用暴增」）。
- **优点**：插件可逆性 + 零占用 + 热重载三者合起来，是这一类里最工程化的插件模型；3000+ 插件；多数据库驱动。
- **痛点**：`inject` 体系学习曲线陡；「3000+ 插件，其中的依赖错综复杂」是官方自己说的；QQ 侧仍需社区 OneBot 插件兜底，能力随实现漂移；原生模块插件被判定不安全，限制了生态里能用什么。

**来源**：[官网](https://koishi.chat) · [插件清单](https://koishi.chat/plugins/) · [依赖注入](https://koishi.chat/guide/plugin/service) · [可逆性](https://koishi.chat/cookbook/design/disposable)

---

### 2.6 NapCat / Lagrange.Core（协议端）

这两个不是「机器人框架」，是**协议端**（把 QQ 翻译成 OneBot v11 JSON）。所有自研方案的成败一半在这里。

**NapCat**
- 基于 NTQQ 客户端的注入式协议端（TypeScript 写），Core/Adapter 架构支持多种 Bot 协议。宣传「天生无头，不依赖框架加载，不依赖 Electron，**内存占用低至 50~100 MB**」。—[官网](https://napneko.github.io)
- 三种包形态：`NapCat.Shell.Windows.OneKey.zip`（自带 QQ 内核，与日常 QQ 隔离）/ `NapCat.Shell.zip`（需自备 QQ 安装包）/ `NapCat.Framework.zip`（插件注入已装 QQNT）。配置文件 `onebot11_<uin>.json`；WebUI 默认 6099；HTTP 服务器默认 3000（发消息）、HTTP 客户端回调（收消息）、正向 WebSocket 3001。
- 与 AstrBot 组合实测：需 x86_64 + Xvfb + QQ binary，**进程数 93**（Docker + Xvfb + QQ binary）。**QQ 本体是 Electron 应用，光它就要 800M–1.5G**——「内存是重点，不是 CPU」，内存不足最典型表现是进程被 OOM 杀掉。
- **真实故障模式**（一篇 2026-10-29 的 8 小时上线长文，六个坑，值得抄成检查表）：
  1. **同一软件三种事件通道里两种是坏的**——`httpClients` 显示「已启动」但一条都没收到；SSE 每 3 秒重连一次永远拿不到数据；**只有 WebSocket 稳定**。
  2. **「假在线」最难查**：端口正常监听、`get_login_info` 返回昵称、`get_status` 返回 `online=True good=False` 看起来都对，实际发送返回 `{"status":"failed","retcode":200,"message":"Timeout: NTEvent serviceAndMethod:NodeIKernelMsgService/sendMsg ..."}`——**看门狗必须改成 `get_status(online+good)` + `get_group_list` 双验证**。
  3. 快速登录 `qq --no-sandbox -q <uin>` 隔夜/重启后令牌失效必须扫码，日志 `Login Error, ErrType: 1, ErrCode: 3`，**无被踢记录**（服务端直接作废会话）。
  4. 二维码每 2 分钟轮换，截图发给用户必然过期，要做自动刷新网页。
  5. WSL 被判定无人使用自动关机（每次只活 20–40 秒），需 `exec tail -f /dev/null` 挂住。
  6. `pkill -f 'qq --no-sandbox'` 会杀掉自己（命令行含匹配串），改 `pkill -x`。
- Windows 侧避坑：上线 2 分钟掉线（QQ 进程被 Windows 当高内存「优化」杀掉 → 改高性能电源计划）；**`send_group_msg` 的 `group_id` 传字符串会被静默转成 0 导致发不出**；Windows 更新后 `0xc000007b`（msvcp140.dll 版本不匹配）；沙盒里注入必失败（无图形子系统）；多开只有主号能连（默认只 hook 第一个 QQ 进程，需为每个实例独立目录 + 不同端口）。
- 发布节奏与许可（第三方评测的判词）：v4.18.26/27/28 全在 2026-09-14 一小时内打出——「patch releases arriving in the same hour usually mean a fix was published and then corrected again, so **pinning to a specific tag rather than tracking latest is the safer operating choice**」；root `package.json` 版本停在 0.0.1 而 release 走到 4.18.x；**无迁移指南、无回滚流程**；许可混合条款 + 衍生开发需作者授权（「no project may develop based on NapCat code without the author's authorisation」）；**无官方 Docker 镜像**。—[hysenlabs](https://hysenlabs.com/projects/napneko-napcatqq)

**Lagrange.Core**
- 纯 C# / .NET 8 **自研 NTQQ 协议栈**（Derived from Konata.Core），与 NapCat 完全无关。**单 .NET 进程**（进程数 1），无 GUI 依赖，官方有 linux-arm32/arm64/x64，`dotnet publish` 单 dll 部署。约 2,992 stars（2026-09-07 仍有推送），是唯一活跃的纯 .NET 独立 NTQQ 协议实现。
- `appsettings.json`：`Account{Uin, Password, Protocol:"Linux"|"Android"|"iPad", AutoReconnect, GetOptimumServer}` / `Message{IgnoreSelf, StringPost}` / `QrCode{ConsoleCompatibilityMode}` / `Implementations[{Type:"ReverseWebSocket"|"Http", Host, Port, Suffix, ReconnectInterval, HeartBeatInterval, AccessToken}]`。扫码登录（Linux 协议），需手机 QQ 同账号扫码。
- **能力进度**：接收文本/表情/at/图片 ✅；发送文本/表情/at/图片 ✅；语音、视频、文件、合并转发（部分）；好友主动 `pickUser(user_id).sendMsg()`、群主动 `pickGroup(group_id).sendMsg()` ✅；撤回 ✅。
- 架构分层：协议层（NTQQ 编解码与网络）→ 服务层（消息/好友/群操作）→ 事件层（`bot.OnGroupMessageReceived += ...`）→ 扩展层；性能手段 = 异步 IO、对象池减 GC、内存复用、批量处理。
- **生态约束（直接影响能不能公开写教程）**：作者不接受任何形式传播——Lain-plugin 文档原文：「请勿将 Lagrange.Core 在中国大陆任何公开的平台进行任何传播，特别是『B 站』……请勿对 Lagrange.Core 进行制作任何教程……谨记：上一个走的还是超时空猫猫。」（「超时空猫猫」= go-cqhttp 作者，项目已停更）。**这解释了为什么 B 站/抖音搜不到 Lagrange 的技术栈教程。**
- **NapCat vs Lagrange 定位**（第三方评测的原话最准）：「with Lagrange you are closer to the wire, and with NapCatQQ you are closer to the client, which is also what makes NapCat depend on NTQQ's behaviour」。工程取舍：NapCat 走官方新版客户端协议，功能相对完整（图片/文件/群管理都行）但内存偏高、登录通常要扫码；Lagrange 不依赖客户端，镜像小、启动快，**但部分新特性跟进延迟**。

**来源**：[NapCat 文档](https://doc.napneko.icu) · [NapCat 评测](https://hysenlabs.com/projects/napneko-napcatqq) · [Lagrange.Core](https://github.com/LagrangeDev/Lagrange.Core) · [协议科普](https://wmrh.cn/news/44572)

---

### 2.7 chatgpt-on-wechat / CowAgent（微信侧事实标准）

- 仓库 `github.com/zhayujie/chatgpt-on-wechat`，**已更名 CowAgent，约 4.6 万 star**。历史实现 `itchat`（`itchat-uos==1.5.0.dev0`）扫码登录网页版微信 + openai SDK；现支持个人微信 / 公众号 / 企业微信（wechaty 通道）多端。
- **群聊触发逻辑（文档原话）**：默认只要被 @ 就触发；另外检测到以 `@bot` 开头的内容也触发（方便自己触发）；群名需在 `group_name_white_list` 才开启。**「语音消息无法匹配前缀，开启后对所有语音自动回复」**——这是它最粗糙的一处。
- 配置项：`single_chat_prefix`（私聊触发前缀，默认 `["bot","@bot"]`）、`single_chat_reply_prefix`（`"[bot] "` 用于区分真人）、`group_chat_prefix`（`["@bot"]`）、`group_name_white_list`（`["ALL_GROUP"]` 全放行）、`group_name_keyword_white_list`、`group_chat_keyword`、**`group_chat_in_one_session`（群聊共享同一会话上下文）**、`conversation_max_tokens=1000`（超限优先移除最早一组对话）、`character_desc`（人格描述写进 system）、`rate_limit_chatgpt`/`rate_limit_dalle`（每分钟速率，超速排队）、`clear_memory_commands`、`speech_recognition`/`group_speech_recognition`（whisper）、`voice_reply_voice`、`hot_reload`。
- **插件**：`banwords`（敏感词，ignore/replace 两种动作，可 `reply_filter`）、`bdunit`（百度 UNIT 兜底）、多角色切换、文字冒险、聊天记录总结、`godcmd`；Tool 走 `chatgpt-tool-hub`。
- **微信路线的硬现实（2026）**：官方 issue 直接警告不要接入个人微信通道；社区大量 fork 已转向 `gewechat`（iPad 协议）或 `wcferry`（PC Hook）。Web 协议（itchat）**已死**——2025 年 1 月起扫码即被踢下线、批量封号。封号可能连带微信支付、小程序数据、全部聊天记录，可能永久。腾讯 2025-04 公告点名打击「AI 管理微信聊天记录」类工具；2025-12 豆包手机助手被强制下线。唯一被认可的路径是 A2A（用户授权 + 应用授权双授权）。
- **优点**：中文社区最广的部署面，配置项就是一本「微信群聊触发该怎么配」的教科书。
- **痛点**：语音无前缀匹配、群聊上下文默认全局共享（大群会串台）、itchat 只能发 mp3 语音（wechaty 才能发原生语音）、封号不确定性。

**来源**：[GitHub](https://github.com/zhayujie/chatgpt-on-wechat) · 微信接入现状长文（微信公众号《AI 接入个人微信》，微信内链无稳定公开 URL）

---

### 2.8 ATRI / infinite-chat（二次元陪伴向）

**ATRI（`houlin/ATRI`）**
- **不是 QQ 协议端接入型项目**，是「Android App + 自建后端」的分体架构：App（Kotlin / Jetpack Compose，Koin DI）+ Cloudflare Worker 后端（D1/SQLite）+ 可选 VPS 后端（Fastify + PostgreSQL + pgvector）。`shared/prompts.json` 统一人格定义与日记/记忆提示词。
- **记忆设计（这套是同类里最「有日程感」的）**：当天对话自动融入后续回复（今日+昨日）；**每晚 23:59（北京时间）cron 生成亚托莉视角的日记**；日记转成「回忆」，需要时自动唤醒（长期记忆 = 向量存储 + 实时事实）。8 个注册工具：`search_memory` / `read_diary` / `read_conversation` / `web_search` / `set_status` / `update_intimacy` / `remember_fact` / `forget_fact`。
- **状态与关系**：`Status Capsule` 动态心情（label + color，由模型通过 `set_status` 驱动）；`Intimacy System` 关系温度影响回复风格、**不维护会衰减**。
- 多上游：原生支持 OpenAI / Anthropic / Gemini，chat 与 diary 可走不同上游。许可 PolyForm Noncommercial 1.0.0（商用需授权）。多媒体：可发图片或文档。
- **对本赛道的启示**：「每天定时把对话压成日记，再把日记当长期记忆检索」这个模式，比直接用向量库存原始消息便宜得多，也更像人。

**infinite-chat（`lukelzlz/infinite-chat`，TypeScript）**
- 自述「类似 AstrBot 的聊天机器人框架」。分层：适配器层（Telegram/Discord/飞书/Misskey/Web Chat）→ **多 Agent 层（Agent 选择、群聊协作、链式响应，多 Agent 可互相响应）** → 核心引擎（无限上下文 = 短期滑动窗口 + Mem0 长期记忆 + 自动压缩；多用户会话隔离；消息路由）→ LLM 层（OpenAI/Anthropic/Ollama/SiliconFlow）→ 插件系统。Docker 部署。
- **注意同名不同物**：`K-692/InfiniteChat`（GROQ LLaMA3-8b-8192 + 向量库，两个 AI bot 无限对聊，Streamlit）与本赛道无关，检索时要区分。

**来源**：[ATRI](https://github.com/houlin/ATRI) · [infinite-chat](https://github.com/lukelzlz/infinite-chat)

---

### 2.9 附：暖屿 Warm Isle —— Java 系「陪聊而不是问答」的完整工程样本

不是最出名，但**架构分层与拟人细节是全赛道写得最清楚的**，值得单列。

- Java 21 · Spring Boot 3 · SQLite · Vue 3 · Docker Compose，AGPL-3.0。四层：手机 QQ → NapCat/SnowLuma（OneBot v11 WS）→ 暖屿 Spring Boot → 三分支（DeepSeek API / SQLite 记忆 / imageguard 本地预筛）。原文：「**协议端**：登录真实 QQ，把消息翻译成 OneBot v11 的 JSON；**暖屿**：负责人设、记忆、主动消息、表情、语音、图片；**DeepSeek**：只负责『根据上下文生成一句话』。」「协议端和业务层解耦：今天用 NapCat，明天换 SnowLuma，业务代码不用动。」
- **它自述要解决的三个问题**（对「为什么不能只做 API 转发脚本」的回答）：①记不住你（每次对话都是白纸）②不是「一个人」（说话没固定语气，一会儿像客服一会儿像 GPT，半夜还在问你早安）③**不会主动找你**——「这恰恰是陪聊和问答最大的区别」。
- **拟人细节**：回复拆 **1–3 条短句 + 打字延迟**、不发小作文；主动消息触发条件 = 早安 / 晚安 / 沉默 6 小时 / 跟进你提过的事，默认 23:30–08:00 静默、每天最多 3 条、两条间隔不少于 2 小时。
- **记忆**：每天中午自动提炼「事实卡 + 每日摘要」；**按「机器人账号 × 聊天对象」隔离，不串台**；知识库解析只在 00:05–06:05 跑、内存低于 500MB 自动暂停。
- **图片**：本地 CLIP/NSFW/OCR 预筛通过后再送视觉模型，**敏感图不下载、不上传**；三个 ONNX（clip_vision / clip_text / nsfw，约 900MB）。**语音**：MiMo TTS + 音色克隆 + 概率发送 + 每日上限；对方语音自动转文字进上下文。
- **部署**：Ubuntu 22.04/24.04，2C4G 起（2G 能跑但图片预筛易 OOM）；多账号每号独立 NapCat 容器 + 独立 SQLite，「3.6G 的机器建议不超过 3 个号」；只开 22/80/443。
- **运维故障口径**：①「显示在线但发消息不回」= 协议端连着、QQ 掉登录 → 刷新二维码重扫；②「过几小时又离线」= QQ 踢设备。看门狗每 5 分钟检查一次，掉线发邮件；「连得上但没登录」只发二维码、不反复重启容器。
- **人设 prompt 实测有效的四条**：「说话像发微信，短句为主，可以分几条发；对方说得少你就更少；不要用书面语、不要用列表、不要『作为 AI』；不确定就说『不太确定』，别编。」

**来源**：[稀土掘金](https://juejin.cn/post/7701269136324739107) · [Gitee 主仓](https://gitee.com/menran/warm_isle) · [GitHub 镜像](https://github.com/Anran3366/Warm-Isle)

---

### 2.10 B 站 / 抖音 UP 主方案 —— **基本没有独立技术栈分享**

- B 站唯一能引用的是 **MaiBot 作者本人**的官方部署教程：[BV1JC5E6REDY](https://www.bilibili.com/video/BV1JC5E6REDY)《教你如何在群里部署一只AI类人群友#3 (新1.0+)｜一键脚本｜云服务器麦麦部署教程》，描述「脚本适配全新1.0版本的MaiBot，小白也能轻松搞定」，挂官方文档、个人文档、云厂商注册链接、网盘。AI 配音用 GPT-SoVITS。
- 另有二创文字专栏（SLAPQ）：[bilibili.com/opus/1041609335464001545](https://www.bilibili.com/opus/1041609335464001545)。
- **结论：可检索到的 B 站「自搭 QQ AI 机器人」内容，主体是 MaiBot 作者及二创教程，不是独立 UP 主的技术栈复盘。抖音侧零命中。**
- **一个可解释的原因**：Lagrange.Core 作者明确要求「请勿将 Lagrange.Core 在中国大陆任何公开的平台进行任何传播，特别是『B 站』……请勿制作任何教程」，而 NapCat 社区同样偏保守——**主流协议端的作者不欢迎公开教程，所以这个赛道的知识沉淀集中在 QQ 群、GitHub README 和少数公众号，不在视频平台**。这是结构性事实，不是检索失败。

---

## 3. 横向对照表（群聊视角）

| | MaiBot | AstrBot | LangBot | NoneBot2 | Koishi |
|---|---|---|---|---|---|
| 谁决定「说不说话」 | 三层状态机 + LLM 意愿 + 打分 + talk_value 概率 | `possibility_reply` 概率（默认 0.1）+ 白名单 | `at/prefix/regexp/random` 四元组，按群覆盖 | **框架无**，插件自理 | **框架无**，插件自理 |
| 多人同时说话 | 四档防抖合批（续发 2s / 换人 0.5s / 整批 ≤8s / @ 后 ≤1s）+ 指数退避 | 会话级节流，无内置合批 | 无内置合批，靠触发规则过滤 | 无 | 无 |
| 全量群消息可见性 | ✅（适配器策略默认全放行） | ✅（插件层可见；LLM 层受开关） | ✅ **EventListener 永远先于触发规则** | ✅（matcher 全部可见） | ✅（middleware 全部可见） |
| 上下文压缩 | 滚动状态摘要（6000 字符上限） | 82% 触发 + LLM 压缩 + 保留 15% + 工具对成对 | Pipeline 级，靠插件 | 无 | 无 |
| 记忆隔离粒度 | chat stream（可白名单跨流） | 会话 ID | **会话 / bot / speaker 三级** | 无 | 无 |
| 热重载 | 大部分配置可，插件可 | ✅ 全量（社区称「绝杀」） | ❌ 插件需重启 runtime 容器 | 需重启 | ✅ hmr |
| 部署难度 | 高（两进程 + 端口对接） | 低（10 分钟） | 中（docker compose + 协议端） | 中高（要先懂 asyncio） | 中 |

---

## 4. 群聊场景的架构难题（与写代码 / 客服 agent 的根本差异）

这一节是全篇最有价值的部分。把问题拆成七条，每条给出「为什么 1:1 agent 的做法在这里直接失效」和「这个赛道已经收敛出的解法」。

### 4.1 输出端没有「不输出」这个选项（NO_REPLY Deficit）

LLM API 是 call-and-response 的：**你发一次请求，它一定吐 token**。写代码/客服 agent 里这没问题（用户问了就该答）；群里不行——绝大多数消息不需要机器人说话。

- 结构性问题（[airi 设计文档](https://github.com/sebastian-zm/airi/blob/main/docs/design-conversational-group-bot.md) 的原话叫 `Lack of Native Silence`）：没有架构级静默钩子时，被调用一次就必然产生 `"A."` `"Gm"` `"np"` 这种 filler。
- 赛道的解法是**把「说」与「不说」的决策上移到 LLM 之外**：概率闸门（MaiBot `talk_value`、AstrBot `possibility_reply`、LangBot `random`）、状态机（MaiBot 的 ABSENT 意味着这个群的循环**根本不进入 Planner**）、前缀/@ 白名单（chatgpt-on-wechat、LangBot）。真正让模型参与的只有「说话时说什么」。
- 代价（Continua 的判词）：主流绕法「只对带前缀的消息回应」导致「agent 对没点名的消息全盲，对对话的认知有巨大空洞」。**要么全看但贵，要么只看一点点但瞎。** 这是这个赛道至今没解开的死结。

### 4.2 多人并发说话：不是排队问题，是合批 + 定时投递问题

写代码/客服是严格 turn-taking；群聊里三个人可能同时打三句话，还互相打断。

- 三种失效形态（同上 airi 文档）：`Hyper-Reactivity`（每条人话都触发一个 LLM turn）、`Cost Explosion`（并发说话者让 token 用量**二次增长**，因为每人都要带一份完整上下文）、`Race Conditions`（推理要几百 ms 到几秒，模型回第 N 条时人已发 N+1/N+2/N+3，回复落地即错位）。
- 赛道解法：**合批（debounce）+ 延迟投递**。MaiBot 的防抖把「同一批」定义到「续发 vs 换人」这一层（同人续发 2s、换人 0.5s、整批上限 8s、被 @ 后上限 1s），并且**被 @ 时窗口收窄到 1 秒**——优先响应明确的点名声。暖屿的做法是回复拆 1–3 条短句 + 打字延迟，模拟人类多气泡。
- 语音场景的对应解法（[barge-in 工程文](https://dev.to/tashthemaker/barge-in-for-eight-ai-voices-what-it-took-to-let-people-interrupt-a-live-ai-group-call-4ll)）：服务端 conductor 持发言权、同一时刻只有一个声音；先 hold（~150ms）后 confirm（~700ms probe）；**「Pausing an agent for half a second by mistake costs almost nothing. Talking over a human costs a lot.」**；打断要判类型——Backchannel（"yeah"/"mm-hmm"）→ 把 turn 还回去，Noise（2.5 秒内无词）→ 同样还回去。

### 4.3 「谁在说话」是上下文的一等公民，但 LLM API 只有一个 user 身份

写代码 agent 的对话方永远是同一个人；群聊里每条消息来自不同人，而 API 只提供单一 `user` role。

- 后果：模型会把三个人说的话当成一个人在说。实际观测到的出戏（linux.do 用户 Haru762）：「有人说我回来了，结果 ai 就接了句：账号解封了？当时我就觉得太出戏了。」
- 赛道解法：**每条消息前置说话者标识 + 注入说话者画像**。MaiBot 用 `Person` 注册 + `replace_user_references` 做引用归一化 + `enable_person_profile_injection`（Planner 调用前注入最多 3 个画像）；LangBot LongTermMemory 明确「通过 EventListener 注入 profile 与当前说话者身份」；暖屿按「机器人账号 × 聊天对象」隔离记忆。
- 更深一层（Continua）：LLM 只针对单一用户偏好优化——**群里谁的利益优先**（说话最多的人？@ 你的人？所有人？）。这个问题在所有公开项目里都没有正面回答。

### 4.4 记忆：隔离与成本的三角困境

- 三角：**隔离性**（A 群的话不能出现在 B 群）× **可用性**（记得太少就像陌生人）× **成本**（记得太多 token 爆）。
- 三种落点：①最严——MaiBot 默认「每流只能检索自己产生的记忆」，开全局共享等于「A 群私事会在 B 群说出来」，折中是 `shared_memory_groups` 白名单；②中间——LangBot 三级隔离（session / bot / speaker）；③最松——chatgpt-on-wechat 的 `group_chat_in_one_session`（群聊共享同一上下文，大群必串台）。
- 成本侧的实证：linux.do 用户的判词是「astrbot 的记忆系统和社区内的一些插件……**token 消耗太大了**」；MaiBot 的 `heuristic_memory_recall` 直接标注「每 Planner 轮次可能多一次 LLM 调用」，默认关。
- 一个反直觉但有效的降本手段：**定时摘要 + 日记**。ATRI 每晚 23:59 生成日记再向量化；暖屿每天中午提炼「事实卡 + 每日摘要」。压一次读很多次，比每轮都检索原始消息便宜。

### 4.5 上下文压缩的触发点不在「发送前」，在「工具调用后」

这是群聊特有的：一个群聊 agent 每轮可能调多个工具（记忆查询、识图、表情），每次调完都要再请求模型一次。AstrBot 的做法是唯一把这个说清楚的：**「每次向模型发送请求之前检查上下文，包括 Agent 调用工具后再次请求模型的步骤」**，且「工具调用与结果成对处理，避免只剩一半调用记录」。MaiBot 则用「滚动状态摘要」（6000 字符）而不是截断——群聊对话没有明确的「任务边界」，截断会把正在进行的话题截断成半句。

### 4.6 「人设」不是 prompt 里的一句话，是三层职责分离

- MaiBot 的分离最干净：`personality`（她是谁）/ `behavior_style`（**何时参与、何时安静**）/ `reply_style`（说话风格）。注意第二层是**行为约束不是人格描述**——官方示例直接写「不会没话题硬找话题：群里聊到感兴趣的内容再插话，冷场时安静旁观，不刷屏」。写代码/客服 agent 的 system prompt 里没有这一层，因为它们不需要「决定不干活」。
- 群聊人设的写法共识（linux.do）：「人设个人感觉不需要写的特别多，几个词稍微点几句就好。我个人比较反感 AI 编造自己『现实』中的经历。」暖屿实测的四条更像工程规约（短句、可拆条、不用书面语、不确定就说「不太确定」）。
- **MaiBot 的设计哲学值得单独记**：作者千石可乐的「最像而不是好」——「并不是所有人都需要一个完美的、能解决所有问题的 helpful assistant，而是一个会犯错的、拥有自己感知和想法的『生命形式』」；且「代码会保持开源和开放，但个人希望运行时数据保持封闭，尽量避免以显式命令来对其进行控制和调试。我认为一个你无法完全掌控的个体才更能让你感觉到它的自主性」。这句话解释了为什么 MaiBot 的配置里全是「行为倾向」而不是「功能开关」。

### 4.7 工具与权限：群聊里的 agent 是「有写权限的陌生人」

这条是安全事故的高发点，且被严重低估。OpenClaw + Lagrange 的部署者原话：「接入 QQ 群以后，最大的问题是**群里所有人发的消息都会触发** OpenClaw。如果 OpenClaw 有执行命令、读写文件这类能力，那这个口子就太大了」。对策：转发脚本加白名单（只处理管理员或指定 QQ 号）+ 群成员只回文本不触发命令执行。

- MaiBot 的处理：`[chat_abilities]` 所有写操作**默认全关**；`[mute]` 有 `admin_users` 保护 + 时长上下限（60s ~ 2592000s）；撤回自己限 2 分钟内，撤他人需管理员。
- dsh-qqbot 的 `annihilate` 设计值得抄：遇到「主人」发送者**默认返回 false 并记审计 `refused-owner`**，引擎还有第二道兜底——「这两道一起保证了用户脚本坏了也吞不掉主人的话」，仅 `ownerAck:true` 可显式吞。

### 4.8 与写代码 / 客服 agent 的一句话对照

| 维度 | 写代码 / 客服 agent | 群聊 agent |
|---|---|---|
| 触发 | 用户提问即触发 | **绝大多数消息不该触发**，触发本身是产品决策 |
| 对象 | 单一用户，单一身份 | N 个说话者，身份要显式建模 |
| 成功标准 | 任务完成率 | **「像不像人」**，过度有用反而是缺点 |
| 上下文边界 | 任务边界清晰 | 无边界，靠时间窗 + 热度衰减 |
| 成本模型 | 每任务一次 | **每群每分钟一次候选判断**，闸门比模型更决定账单 |
| 失败模式 | 答错 | **插错话、复读、出戏、刷屏** |
| 权限 | 受控环境 | 陌生人可触发，写操作即风险面 |
| 协议 | 稳定 HTTP | 逆向私有协议，**随时可能被踢/封** |

---

## 5. 信息缺口（诚实标注）

以下四类**未检索到公开资料**，不做推测：

1. **MaiBot 激活度打分 `start_hfc_probability` 的具体公式与权重。** DeepWiki 与第三方源码拆解文都只到「达阈值 + FOCUSED 名额未满」这一层；`mkshell.com` 的拆解文明言「规划器的具体提示词、评分细节……不在本文断言范围内」。
2. **独立 B 站 / 抖音 UP 主（非 MaiBot 官方作者）讲自建 QQ AI 机器人技术栈的可引用页面。** B 站侧只有作者本人（BV1JC5E6REDY）与二创专栏；抖音侧零命中。原因见 §2.10（协议端作者明确拒绝公开传播）。
3. **NapCat 与 Lagrange.Core 在群聊语义上的逐项对照表**（能否稳定拿到未 @ 的群消息、引用、合并转发）。只能拼出碎片（NapCat `reply` 优先用 `seq`、扩展 `result_id`/`chain_count`；Lagrange 支持接收 at/图片/表情、合并转发「部分」），**没有权威对照表**。
4. **Koishi 的实测内存占用数字**；**AstrBot 内置复读/重复抑制的具体实现**（官方只有 `t2i` 文本转图防刷屏）。

另外两处需在引用时标注不确定性：

- **AstrBot 星数**：官方首页同页自相矛盾（1.2k+ / 45.1k+ / 42.2k+），第三方记 41,500（2026-10-07）与 41,845（2026-10-14）。任务描述里的「38k 级」是旧数。
- **Koishi 插件数**：官方 cookbook「3000+」，第三方目录站记 1000+，差 3 倍。
- **MaiBot 记忆后端**：部分公众号文章仍写「基于 MongoDB 的长期记忆」，那是旧版本口径，现为 SQLite + FAISS（A_Memorix）。

---

## 6. 如果现在要从零做一个群聊 agent，这个赛道给出的默认答案

1. **协议层**：NapCat（要功能全、能接受 Electron 内存）或 Lagrange（要轻、不介意新特性延迟）。**业务层与协议层必须解耦**（暖屿的原话），否则换协议端要重写。
2. **闸门（优先级最高）**：`@`/前缀（确定性）+ 概率（`talk_value` 0.1~0.3 起步）+ 防抖合批（续发 2s / 换人 0.5s / 整批 ≤8s / @ 后 ≤1s）+ 指数退避。**先做闸门再谈模型**。
3. **上下文**：滚动摘要（不是截断）+ 说话者标注 + 工具调用成对处理。
4. **记忆**：默认严格按会话隔离，跨会话共享必须走白名单；写入走「定时摘要 / 日记」，读走「按需检索」。
5. **拟人**：人设三层分离（是谁 / 何时安静 / 怎么说话）+ 回复拆条 + 打字延迟 + 静默时段 + 每日主动消息上限。
6. **安全**：群成员默认只能触发「说话」，不能触发「写操作」；写工具（禁言/撤回/文件）默认关，管理员白名单。

**最值得直接读源码的三处**：MaiBot `heartflow.py` + `heartFC_chat.py`（状态机与防抖）、AstrBot `context-compress` 实现（压缩触发点与回退链）、LangBot `group-respond-rules` 与 EventListener 的分层（先看后判）。
