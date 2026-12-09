# 开源 Agent 框架 / 通用 Agent 架构对照（截至 2026-10-31）

> 给正在自研 agent 的工程师看的架构对照。每条先给「官方怎么设计的」，再单列「社区/生产里被骂的点」。不写产品介绍。

## 0. 先给三条已量化的结论

1. **循环本身是平凡的，工程全在循环外的五个盒子**：压缩、工具路由、权限、状态持久化、错误恢复。Claude Code 源码逆向（Liu et al., VILA-Lab, 2026-04）量到 **1.6% 的 TS 代码是 LLM 决策逻辑，98.4% 是运营基础设施**——[rustman.org](https://rustman.org/wiki/claude-code-anatomy)
2. **context budget 才是架构，其余是 plumbing**。BrowseComp 上三因素解释 95% 方差，**token 用量单独解释 80%**；agent 用 4× chat token，multi-agent 用 15×。—[Anthropic](https://www.anthropic.com/engineering/built-multi-agent-research-system)
3. **多 agent 不是默认架构**。Cognition 主张默认排除，Anthropic 拿到 +90.2% 但明说 coding 不适用，Harvard CS2680 汇总的实证从 **+80.8%（可分解）到 −70.0%（顺序规划）**。—[CS2680](https://cs2680.seas.harvard.edu/readings/sep-23)

---

## 1. LangGraph / LangChain

**官方**
- **控制流**：typed `StateGraph`——`add_node` / `add_edge` / `add_conditional_edges`，`compile(checkpointer=MemorySaver())`。循环不是一个 while，而是条件边把控制权送回节点；**终止 = 路由函数返回 `END`**（不是硬编码 max_iterations），另有 `recursion_limit` 级别的硬熔断（超限抛 `GraphRecursionError`）。—[lmversity](https://lmversity.com/learn/agent-frameworks/langgraph-durable-agents)
- **状态/持久化**：每个 super-step 在 `thread_id` 下写 checkpoint（Memory / SQLite / Postgres saver），durable execution = 从最后 checkpoint 恢复；`interrupt()` 在 node 内部暂停等人审；time-travel = 回卷/分叉。这是它相对所有对手最硬的一块。
- **上下文**：靠 `State` + reducer 管——messages 用 append reducer 而非 replace，压缩要自己写（节点里塞 summarize 或 `RemoveMessage`），框架不代劳。
- **并行**：functional API `@entrypoint(checkpointer=...)` / `@task` 暴露 futures，可并行。（[docs.langchain.com](https://docs.langchain.com/oss/python/langgraph/use-functional-api)）
- **可观测性**：一等公民是 LangSmith（trace/span + eval），OSS 侧只有 callbacks。

**社区批评**
- **「把简单的事情做难」**：写 hello world 要理解 graph、reducer、checkpointer、thread 四层概念。agentrank 的原话是「makes simple things hard」「writing a compiler」；Reddit 上大量抱怨文档先讲 custom reducer 和三层 subgraph 嵌套，hello world 花一下午。单纯 tool-calling agent 用它属于 overkill。—[agentrank](https://www.agentrank.tech/blog/langgraph-honest-take-state-machine-agents)
- revuo.ai 打 39 分：学习曲线、抽象泄漏、版本/文档漂移。—[revuo.ai](https://www.revuo.ai/category/ai-agent-orchestration/langgraph)
- **计价陷阱**：LangGraph Plus 按 `$0.001/node execution` + `$0.0036/min standby` 计，且生产可观测实际上要 LangSmith Plus `$39/user/月`。

---

## 2. OpenAI Agents SDK / Swarm（Swarm 已是历史，SDK 是它的产品化）

**官方**
- **控制流**：极小原语集——Agents、Agents-as-tools vs Handoffs、Guardrails；内置 loop「continues until the task is complete」，`max_turns` 只是安全网。**终止 = 模型不再发 tool call / handoff 到终止 agent**。
- **Guardrails 与 agent 执行并行跑**，fail fast——这是设计上少见的「校验不占关键路径」。
- **上下文分两类**，这是它最有价值的抽象：`RunContextWrapper[T].context` 是本地对象，**永不发给 LLM**；Agent/LLM context 只能靠 conversation history 进入，四条注入途径（instructions 可传动态函数、input、FunctionTool 按需取、retrieval/web search）。会话状态另走 `result.to_input_list()` / Session / `previous_response_id`，Session 后端有 SQLAlchemy/SQLite/Redis/MongoDB/Dapr/Encrypted。—[context 文档](https://openai.github.io/openai-agents-python/context/)
- **可观测性**：trace 默认开启，层级 `Trace → TaskSpan → AgentSpan → TurnSpan → Generation/Function/Guardrail/Handoff Span`；`trace_id` 前缀 `trace_`，`group_id` 关联同一会话多条 trace；`includeTaskAndTurnSpans:false` 可瘦身；`flush_traces()` 给 Celery/FastAPI 后台任务；ZDR 组织不可用。—[tracing](https://openai.github.io/openai-agents-python/tracing/)
- 有 `tool_output_trimmer`、compaction capability、skills capability、sandbox memory capability 等扩展位。

**社区批评**
- 最深特性仍绑 OpenAI 模型；**无内置长时 checkpointing**（跨进程恢复要自己搭）；agent 间通信控制弱于 LangGraph；无 A2A。—[trendix](https://www.trendix.tech/langgraph-vs-crewai)
- OpenAI 论坛一线故障清单（作者结论「几个月了大部分仍未修」）：模型只输出「Hang tight, I'm fetching…」而不发 tool call；模型同时输出文本 + function_call，导致下一轮抛 `No tool output found for function call call_...`；`previous_response_id` 续跑失败；strict schema 不遵守。—[community.openai.com](https://community.openai.com/t/how-to-increase-reliability-lets-compile-best-practices/1355428)

---

## 3. Anthropic Claude Agent SDK / Claude Code

**官方（SDK 层）**
- **控制流**：单 agent 循环，每轮发**完整** history（模型无状态）；控制流靠 `stop_reason`（`end_turn` / `tool_use` / `max_tokens` / `stop_sequence`）驱动，**不解析文本**。**终止 = 模型驱动**，iteration cap 只是安全网。—[coddykit 课程整理](https://www.coddykit.com/courses/claude_architect/agent-sdk-building-blocks-9164561)
- **工具**：单 agent 4–5 个最优，18+ 因描述重叠导致误路由；`tool_choice` 支持 `auto`/`any`/指定 tool；JSON Schema 保证结构化输出。
- **确定性护栏 = Hooks**：概率性 prompt 到不了 100%，`PostToolUse` hook 在模型看到结果**之前**拦截（例：退款金额 > 500 直接 `{"deny": true}`）。
- **多 agent = hub-and-spoke**：coordinator + subagents，**subagent 不继承 coordinator 会话历史**，上下文必须显式写进 subagent prompt；coordinator 的 `allowedTools` 需含 `Task`；一次响应里多个 Task 调用**并行**。
- **错误契约**：`isError` / `errorCategory`（transient｜validation｜business｜permission）/ `isRetryable` / `partial_results`；瞬时错误在 subagent 本地重试，不可恢复的带 partial results 上抛。

**官方（context engineering 方法论，比 SDK 本身更值钱）**
- 「context rot」：token 越多召回越差，上下文是有限资源、边际收益递减。
- 三招：compaction（近窗上限时总结重启新窗口，**官方自己警告过度压缩会丢「后来才显得重要」的细节**）、structured note-taking（NOTES.md / to-do，Claude 玩 Pokémon 跨数千步维持计数）、sub-agent（subagent 烧数万 token，只回 1,000–2,000 token 摘要）。最轻的压缩是 tool result clearing；memory tool 是 client-side 的。—[Anthropic](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)

**Claude Code 实际实现（源码逆向，比官方文档详细得多）**
- 统一循环 `S_{t+1} = compact(S_t ∪ {A_t, O_t})`；主入口 `query.ts` 达 785KB / 5,594 行 / ~486 分支点，被多人评为 god file。
- **五层压缩 cheapest-first**：①Tool Result Budget（超限换引用指针 + 落盘，resume 可取回）②Snip（直接丢，无摘要）③Microcompact（只清 FILE_READ/GREP/SHELL/WEB_SEARCH 等可重放结果；**落在 cached prefix 区内的被 pin 住，清了净亏**；PRESERVED 含 AgentTool 与 MCP 输出）④Context Collapse（本地留全文，只把「读时视图」投影成一条摘要发给 API）⑤Autocompact（另起 agent 做 9 段式摘要：167K 旧历史 → ~20K 摘要 + 重新水合附件，净省 ~147K）。降级链末端是 PTL 头部截断 → 报错给用户。
- **工具并发**：读类并行（`CLAUDE_CODE_MAX_TOOL_USE_CONCURRENCY` 默认 10，`toolOrchestration.ts:10`），写类串行独占，`isConcurrencySafe` 抛异常则保守降级；`StreamingToolExecutor.ts:40` 在模型还在流式输出时，某个 tool_use 的 JSON 一闭合就立刻开跑——生成与执行重叠。
- **记忆三层**：`MEMORY.md`（~150 字符/条常驻索引）→ topic files（按需）→ raw transcripts（从不整读，只 grep 标识符）；「Skeptical Memory」把存下的信息当线索不当事实；AutoDream 后台整合（门控：距上次 24h 且已完成 5+ session，四阶段 Orient→Gather→Consolidate→Prune，以只读 fork subagent 跑）。
- **扩展机制按默认 token 成本排序**：Hooks（0）< Skills（懒加载）< Plugins < MCP（连接即 eager-load）。推论：150 个 skills 没事，10 个 MCP agent 还没开工上下文就半满。
- **Prompt cache 是一等公民**：代码标注 14 类 cache-break 向量（`DANGEROUS_uncachedSystemPromptSection()`）；sub-agent 共享 cache 前缀（「parallelism is basically free」via KV fork-join）；`promptCacheBreakDetection.ts:36` 监测 /clear 类破坏。—[anderson2805](https://anderson2805.github.io/claude-code-internals/docs/community-insights.html)、[deepwiki](https://deepwiki.com/openedclaude/claude-reviews-claude/4-context-memory-and-compaction)、[perfecxion](https://perfecxion.ai/articles/anatomy-01-architecture.html)

**被骂 / 被证伪的点**
- **~93% 的权限提示被用户点同意**，审批疲劳让 deny-first 闸门形同虚设——「more prompts ≠ more safety once fatigue saturates」。这是全行业最该抄的反面教训。—[mywrittenword](https://mywrittenword.com/2026/04/21/claude-code-architecture-five-layer-compaction-permission-design-2026/)
- **1,279 个 session 连续压缩失败 50+ 次**，全球每天浪费 ~250,000 次 API 调用；修法只有三行：`MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES = 3`。压缩必须熔断，宁可报错不要无限重试。
- MCP 的 eager-load 与 schema 膨胀已经是它的主要上下文污染源。
- 多 agent 协调「governed by prompt-based algorithms, not code」——不可测试、不可静态验证，只能靠 eval 兜。

---

## 4. Microsoft AutoGen / AG2

**官方**
- **控制流**：v0.4 起是**异步 actor 事件驱动核心** + 可插拔编排策略。GroupChat 三件套：`GroupChatManager`（选发言人 + 广播 + 判终止）、Agent 参与者、共享消息 topic（所有 agent 看同一份历史）。**终止 = max rounds 或完成信号**。发言人选择 = RoundRobin / `SelectorGroupChat`（LLM 选）/ 自定义函数。—[learnagent.wiki](https://learnagent.wiki/agent/cards/groupchat)
- **可观测性/状态**：官方继任者 **MAF 1.0（2026-04-03 GA）**三个原语 Agents / Harness / Workflows，内置 checkpointing、session state、middleware、telemetry、type-safe routing。—[alicelabs](https://alicelabs.ai/en/insights/langgraph-vs-autogen-2026)
- **AG2**（社区 fork，1.0.1 于 2026-07-29 上 PyPI，Apache 2.0）：AgentOS 定位——A2A + MCP 跨框架互操作、Universal Assistant（预训练路由层）、Remote Agent Bridge、Studio 逐步 trace、**Persistent & Resumable state**（把 workflow 当持久进程）、原生 OpenTelemetry。—[ag2.ai](https://www.ag2.ai/compare/autogen)

**批评**
- **classic AutoGen 进 maintenance（bug fix only）**，微软把新项目导向 MAF。v0.4 破坏性重写换掉了 `GroupChat/GroupChatManager` 与 `OpenAIWrapper + config_list`，Teachable Agents、cost tracking 等 v0.2 便利**没迁移**——「v0.2 → v0.4 的迁移量 ≈ 换一个框架」。
- **迁移陷阱**：AG2 1.0 不与 pre-1.0 autogen drop-in，经典 API 移到 `ag2-classic` 包；fork 期间 PyPI 上 `autogen` 在某些配置下**别名指向 AG2**，装到手的不是微软的。生产必须钉死版本。
- 文档碎片化：GitHub README / 研究博客 / docs site / learn.microsoft.com 互不一致，v0.2 与 v0.4 教程混杂，新手卡在版本不兼容。—[zerotoaiagents](https://zerotoaiagents.com/reviews/autogen)
- **LLM 选发言人会让对话跑偏，debug 要读几百条消息**；社区共识是「explicit routing graphs give better observability」，即自由对话拓扑的可观测性天然差于显式图。
- AG2 自己承认 AutoGen 0.2 的问题：debug 靠翻 dense JSON、workflow 通常 stateless（服务器重启全丢）、复杂拓扑要手写 Python selector、无原生 RPC 层。

---

## 5. CrewAI

**官方**
- **控制流**：双层——**Flows + Crews**。Flow 是确定性骨架（结构、state、循环、条件分支），Crew 只负责推理任务；state 支持 dict 与 Pydantic 两种；`@persist()` 自动存 workflow state 以便人审暂停后恢复。hierarchical manager-worker，支持 task 级 tool scoping。—[CrewAI blog](https://blog.crewai.com/orchestrating-self-evolving-agents-with-crewai-and-nvidia-nemoclaw/)
- **记忆**：Crew/Flow/agent 都有持久 cognitive memory 层，可跨会话保留、整合、**策略性遗忘**。
- 宣称 20 亿次 agentic execution、60%+ Fortune 500。

**批评（这一组是三家里最实的）**
- **agent 间直接对话改成共享 state 后 token 降 80%**——「every time agents talk directly, that's API calls on both sides」。这是 CrewAI 用户自己发的生产报告（GitHub Discussion #4232）。
- 嵌套 agent 里 **per-agent 成本归属崩坏**，除非把 root task ID 一路传播下去。
- handoff 处的 **memory poisoning 与 context leakage** 被标为真实生产风险。
- **Debugging 痛**：Task 内 print/log 不好使，「takes detective work」；复杂度上去后「can't clearly see what prompts are passed」「you start losing control」。—[similarlabs](https://similarlabs.com/blog/crewai-review)
- **Hierarchical manager 缺条件分支与真正的 delegation 强制**，最终答案由「最后跑完的那个 task」决定而非智能综合（GitHub issue #4783 仍未修）；复杂 hierarchical Crew 对 GPT-4o 可发 50–100+ 次调用（Vadim Nicolai）。
- OSS 版 **per-agent cost / runtime budget 可观测性缺口**，靠付费 AMP 补。
- 2026 年披露 4 个 CVE（CVE-2026-2275/2285/2286/2287，CERT/CC VU#221883）；sandbox 逃逸靠「移除工具」修，file-read/SSRF 靠路径与 URL 校验补。
- **memory 只在单 Crew 内**，跨 Crew 无联邦、无冲突解决（multi-agent memory silos）。—[atlan](https://atlan.com/know/ai-agent/what-is-crewai)

---

## 6. Google ADK

**官方**
- **控制流**：两条路——workflow agents（`Sequential` / `Parallel` / `Loop`，可预测流水线）与 LLM 驱动动态路由（`LlmAgent` transfer）；多 agent 层级组合；工具生态含「把其他 agent 当工具」。—[adk.wiki](https://adk.wiki)
- **上下文**：官方主张「把 context 当源代码」，把 session / memory / tool output / artifacts 组装成结构化视图，**自动过滤无关事件、总结较旧轮次、延迟加载 artifacts、跟踪 token 使用**。
- **可观测性/状态**：内置 eval（既评最终响应也评逐步执行轨迹）；`ManagedAgent` 走 Interactions API 数据平面，本地 session 只存 `previous_interaction_id` + `environment_id`，其余状态在服务端。—[adk.wiki](https://adk.wiki/agents/managed-agents)

**批评（cloudbelievers 逐条，很硬）**
- 默认**无结构化日志、无跨工具与嵌套调用 trace、无 token 用量与模型响应时间指标、无失败 prompt 记录、无法回放会话**——postmortem 无从下手。
- `AgentContext` 能存 memory 但**不强制任何边界**：密钥可能泄漏进无关 tool call、跨 session 不清、多用户无 session 隔离。
- 要跑 1 万 agent 得自建无状态执行、依赖注入、per-request 隔离 memory、async、限流、缓存——等于「build your runtime around ADK」。
- **无工具级权限、无 vault 集成、无运行时 token 吊销、无审计日志**——「ADK lets agents call tools. But it doesn't ask, 'Should they?'」
- 无官方测试框架：无 agent mocking、无 prompt 快照测试、无法模拟工具部分失败。—[cloudbelievers](https://cloudbelievers.blogspot.com/2025/12/googles-agent-dev-kit-feels-magical.html)

---

## 7. Letta / MemGPT

**官方**
- **控制流**：stateful agent 为主张核心（模型本身无状态，state 落在 server）。研究与产品时间线：MemGPT（2023-10 虚拟上下文管理）→ Sleep-time Compute（2025-04）→ Continual Learning in Token Space（2025-12）→ Context Repositories: Git-based Memory（2026-02）→ Context Constitution（2026-04）→ Memory Models / memory-native RL（2026-06）。—[letta.com](https://www.letta.com/)
- **上下文/记忆分层**：memory blocks（可 attach/detach 的命名块）+ archival memory（passages 可 search）+ shared memory + context hierarchy；messages 有独立 `compact` API；`runs → steps → trace` 三级资源，steps 带 metrics 与 feedback。
- **写入策略（最有特色的部分）**：**sleep-time compute**——创建 agent 时底层实际起**两个 agent**（primary + sleep-time agent），空闲期把 raw context 加工成 learned context，AIME/GSM 上做到 Pareto 改善（把算力从高延迟交互挪到空闲期）。前提是 stateful ——无状态的洞见于下次交互即消失。—[sleep-time compute](https://www.letta.com/blog/sleep-time-compute)
- **人机协作**：内置 human-in-the-loop 工具层、tool approval（`update_approval`）、sessions & durability。

**批评**
- **记忆整理质量直接绑模型能力**，弱模型产出脏 memory。
- 检索可比性差：截至 2026 初未发布 LongMemEval 成绩（对照 Mem0 49.0%、Zep Graphiti 71.2%）。
- **接入成本高**：必须整体采纳 Letta runtime，已用 LangChain/LlamaIndex 的要架构迁移；官方也承认面向新应用而非改造存量；Python 优先。
- **context poisoning at scale**：core memory blocks 变陈旧/矛盾/杂乱后质量退化；sleep-time 是解法但要额外配置与 LLM 预算。
- MemGPT 论文自身的局限（评审 + 后续评测）：评测集小、部分问题 LLM 生成且判分依赖 LLM judge、额外函数调用的成本与延迟**未报告**；working context 是定长自由文本块、无整合机制会 stale；存的记忆**缺时间信息**（时序推理差）；纯 embedding 检索不足以做细粒度 needle-in-a-haystack。DMR 上 Zep 94.8% vs MemGPT 93.4%。—[aiwiki](https://aiwiki.ai/wiki/letta)、[edgechat](https://www.edgechat.ai/memgpt)

---

## 8. OpenHands（原 OpenDevin）

**官方**
- **控制流**：CodeAct 风格——agent 的「动作」是可执行代码/命令而不是 JSON tool call，以 event stream 驱动循环；终止 = agent 主动 finish 或运行时超时。
- **沙箱即运行时**：V1 里 **sandbox 容器就是 agent-server 本身**（默认 `ghcr.io/openhands/agent-server:-python`，含 Python + Node），由 `AGENT_SERVER_IMAGE_REPOSITORY` / `AGENT_SERVER_IMAGE_TAG` 解析。**不能随便换基础镜像**，必须在其上叠 agent-server（Dockerfile 支持 `BASE_IMAGE` build arg，target 有 `binary` / `source` / `binary-minimal` / `source-minimal`，binary 含 VSCode + VNC）；启动后轮询 8000 端口 `/health`。—[openhands docs](https://docs.openhands.dev/openhands/usage/advanced/custom-sandbox-guide)
- **形态**：SDK / CLI / cloud 三形态；云或 VM 上隔离沙箱，可从 GitHub/Slack/Jira/Linear/定时触发；MIT 核心 + 企业目录 source-available（超一月需付费许可）。—[openhands.dev](https://www.openhands.dev/)

**批评（issue tracker 汇总）**
- **本地模型（Ollama）任务几分钟后被 kill 且无视 timeout 设置**，长期未修。
- 沙箱内的浏览器预览链接打不开；**沙箱重启后 session 不恢复**（session id 未持久化）。
- 改一个 model profile 会覆盖其他 profile；Web UI 设置会覆盖手改的 `settings.json`。
- 结论：**最顺的路径是托管前沿模型，不是本地模型**。—[ghtrends](https://www.ghtrends.dev/OpenHands/OpenHands)

---

## 9. Manus / Devin（闭源，但有公开架构文章）

**Manus（官方 blog，Yichao 'Peak' Ji, 2025-07-18）**
- **控制流**：不稳定于任何框架——**框架重建了 4 次**，自称 "Stochastic Graduate Descent"；赌 context engineering 而非训端到端模型（迭代小时级 vs 周级）。—[manus.im](https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus)
- **上下文**：**KV-cache 命中率是生产 agent 最重要的单一指标**。Manus 平均 input:output ≈ **100:1**；Claude Sonnet 缓存 0.30 vs 未缓存 3 USD/MTok（10×）。三条硬规矩：①prompt 前缀稳定（system prompt 开头别放精确到秒的时间戳）②上下文**只追加**（不改历史 action/observation，序列化必须确定性——很多语言/库 JSON key 顺序不稳，悄悄毁缓存）③需要时显式打 cache breakpoint。自托管 vLLM 要开 prefix caching 并用 session id 稳定路由到同一 worker。
- **工具层（最反直觉的结论）**：**遮蔽而非移除**——工具爆炸（MCP 加剧）会让模型选错动作或走低效路径，「over-armed agent 变笨」；试过 RAG 式按需动态加载工具，结论是「除非绝对必要，避免在迭代过程中动态增删工具」，因为工具定义位于上下文前部，任何变更让后续全部 KV 缓存失效。

**Devin / Cognition（官方 docs + 架构文）**
- **架构二分**：**Brain**（无状态云服务，永远在 Cognition Cloud，类比 GitHub Copilot）+ **Devbox**（安全虚拟环境，跑 shell/browser/editor）。部署两型：Enterprise Cloud（brain+devbox 都在多租户云，每 session 独立隔离机器）与 Customer Dedicated（单租户 VPC + AWS PrivateLink/IPSec）；Enterprise Assured 加 CMK。—[docs.devin.ai](https://docs.devin.ai/enterprise/vpc/requirements)
- **多模型路由**：Anthropic/OpenAI/Google + 自研 SWE-1.6，宣称无 vendor lock-in。—[devin.ai](https://devin.ai/ja)
- **架构立场（Cognition《Don't Build Multi-Agents》, 2025-06-12）**：两条原则——①**Share context, and share full agent traces, not just individual messages**；②**Actions carry implicit decisions, and conflicting decisions carry bad results**。推荐 **single-threaded linear agent**；长任务的解法不是拆 agent，而是**微调一个专用压缩模型**把 action+conversation 蒸馏成 key details/events/decisions（「This is hard to get right」）。对 Claude Code subagent 的评价是「purposefully simple」——调研用、不并行写代码。点名批评 openai/swarm 与 microsoft/autogen「actively push concepts which I believe to be the wrong way」。—[cognition.com](https://cognition.com/blog/dont-build-multi-agents)

---

## 10. Dify / Coze（低代码编排）

**Dify 官方**
- **控制流**：节点图，不是循环——起始（用户消息/API/定时/Webhook/插件事件/上传数据）→ LLM / 知识检索 / 问题分类器 / 条件分支 / 迭代 / 工具（含 MCP/HTTP/沙箱代码）/ 人工介入。Workflow（一次运行端到端）与 Chatflow（每条消息跑一遍、跨轮保留记忆）**共享同一节点库与执行模型**。—[dify.ai](https://dify.ai/zh/workflows)
- **可靠性**：LLM/HTTP/代码/工具节点可「停止 / 返回默认值 / 带类型化错误转入恢复分支」——这是图式编排比手写循环更容易做对的一部分。
- **可观测性**：不内建，外推 Langfuse / LangSmith / Arize / W&B Weave。版本可回滚、DSL 导出。

**Dify 批评**
- **性能**：官方在 GitHub 讨论区承认「简单查询和知识库检索的性能慢，这在社区版中是已知问题」，本地部署简单问答要等 **40–50 秒**，高性能优化只给企业版。—[joto.ai](https://joto.ai/blog/news-9e955bb49d6f5f6499)
- **架构层级不足**：核心聚焦**单应用级**开发部署，多 Agent 协作编排、项目级聚合监控、精细化权限与成本管控「架构上缺乏对应层级的设计」。一位架构师的原话：「低代码平台的『拖拽』背后，其实是一堵看不见的墙。它把工程细节都替你屏蔽掉了，连你想动手改的权利也一并拿走了」，最终改用 Kubernetes 自建沙箱——「隔离这件事，没有捷径可走」。
- **v0.14.2 生产实测三条硬伤**：①反馈闭环断裂——官方 API 只有「提交反馈」没有「查询反馈」，LLMOps 数据回流是断的，只能魔改后端直查 `message_feedbacks` 表 ②含复杂循环的 Agentic 工作流一进异常分支易死循环或 token 漂移，上下文被垃圾信息迅速填满 ③API-Key 机制过简、无企业级轮转，泄露后额度几分钟刷干。结论：缺二次开发能力时不要直接上高并发生产。—[tsight.io](https://tsight.io/articles/20446991)
- 正面对照（chatforest 4/5）：自托管是一等公民（Docker Compose 含 worker queue + 可选 Qdrant/Weaviate/Milvus/PGVector）；换模型是配置变更不是代码变更；**可视化调试优于对着 LangGraph 的 Python 图看 log 文件**（逐节点看 I/O、带改后输入重放、prompt 版本对比）。弱点：GUI 天花板（复杂分支/自定义重试/按 schema 动态生成代码 → 深嵌套节点或更别扭的 workaround）、大图渲染慢、生态薄、小团队云定价断层（Free → Pro `$59/月` → Team `$159/月`）。边界：「the control logic is the product」的场景不要用 Dify。—[chatforest](https://chatforest.com/reviews/dify-open-source-ai-workflow-agent-platform-review)

**Coze（扣子）官方硬限制**——这是少见的把运行时预算写进文档的
- **每次运行最多 1000 个节点**（含循环次数与子工作流）；每低代码工作流最多 **50 个代码节点**；代码节点并发每 workspace **500**；请求体上限 **20MB**（含输入参数与运行期全部消息历史）；节点 I/O 各 **10MB**，代码/插件入参 **2MB**；试运行 IDE 插件输出上限 **64KB**；用户变量约 **6 万字符**。—[coze 文档](https://www.coze.cn/open/docs/guides/workflow_limits)

**Coze 批评**
- 超过 10 个节点、四五层嵌套分支后画布变蜘蛛网，改一个输出格式下游七八个节点跟着重配；**报错没有断点、没有堆栈、没有单步回溯**，只能「试运行 + 看日志」——22 节点客户跟进流，报错只有一句「节点执行失败」，顺画布从入口捋到尾巴花两个半小时才发现是 JSON 处理节点少转一层数组。
- 硬边界：数据过平台（合同/薪资/未公开报价走扣子模型需法务确认）；高频跑不动（免费 1500 积分/天）；**vendor lock-in 明显**（工作流、技能、知识库都绑在扣子域，迁出≈重构）。—[toutiao](https://www.toutiao.com/a7677123047974896143)
- 反面观察：3.0（2026-05-29）后真正值钱的是「数据库监听驱动多 Agent」——不靠 agent 口头传话，靠同一张表不同字段状态接力（某 API 超时自动重试 3 次、失败落库），本质是**轻量事件驱动架构**，比任何 agent 对话拓扑都稳。
- 通用批评：prompt engineering 是黑盒，模型「变懒」或忽略复杂工作流某段时只能改 prompt；插件生态是「Wild West」，第三方插件维护差、常崩。—[aitoolbox](https://www.aitoolbox.hk/tools/coze/index.html)

---

## 11. 横向共性：已经是事实上标准做法的（做成，不要省）

1. **单 agent 循环 = Think-Act-Observe 状态机**，控制流靠结构化信号（`stop_reason` / 有没有 tool_call / 路由函数返回值），**不解析自然语言文本**。所有人一致。
2. **分级、cheapest-first 的上下文压缩阶梯**，而不是「到阈值就 summarize」。已经收敛到 4–5 层：结果预算/指针化 → 直接丢弃旧片段 → 按工具类型定点清（cache-aware）→ 读时投影 → LLM 全文摘要 → 应急头部截断。Claude Code 的五层是当前最完整的公开实现。
3. **压缩必须熔断**。连续失败 N 次就报错给用户，不要重试。Claude Code 用 1,279 个 session × 50 次的代价学到这条。
4. **KV / prompt cache 是成本架构的第一约束**：前缀稳定、只追加、序列化确定性、显式 breakpoint、避免中期动态增删工具定义。Manus 把这条推到极致（input:output ≈ 100:1）。
5. **工具输出必须默认截断/摘要化，全量走指针或按需**。Claude Code 的 Tool Result Budget、Turion 的 `summary_only`/`fields` 参数、Coze 的 10MB 节点上限，指向同一个物理事实。
6. **读类工具并行、写类工具串行**，并让工具自带 `isConcurrencySafe` 声明，异常时保守降级。Claude Code 与各家 MCP 生态都收束到这个模型。
7. **身份/权限与「发给模型的上下文」分离**：`RunContextWrapper.context` 这类本地对象永不进 prompt。这是 OpenAI SDK 贡献的最干净的一条抽象。
8. **结构化错误契约**（transient｜validation｜business｜permission + isRetryable + partial_results），把重试决策从 prompt 移进代码。
9. **checkpoint / 可恢复状态是生产分水岭**：LangGraph 每 super-step 落盘、MAF 内置 checkpointing、AG2 把 workflow 当持久进程、CrewAI 的 `@persist()`、Letta 的 sessions & durability。没有这一条的都还在 demo 段位。
10. **trace 层级模型基本统一**：trace → run/task → agent → turn → generation/tool/guardrail/handoff span，且 trace 与 span 可挂 group/session id。
11. **上下文只由「放进 prompt 的东西」构成**——所有号称「记忆」的机制最终都要回答「它在哪一轮被塞进了 token 窗口」。
12. **压缩/记忆的写入权正在从「模型自己决定」转向「后台 agent 定期整理」**：Letta 的 sleep-time agent、Claude Code 的 AutoDream/Auto memory、CrewAI 的 cognitive memory 都走这条路。

---

## 12. 分歧：真的没有定论

| 维度 | 分歧的两端 | 现状 |
|---|---|---|
| **控制流形态** | 显式图（LangGraph / MAF Workflows / Dify 节点图，可观测、可回放）↔ 自由循环（Claude Code / OpenAI SDK，「runtime is dumb, model is the CEO」） | 决定于「控制逻辑是不是产品」；图给可观测性，循环给模型自由度 |
| **多 agent 该不该默认上** | Cognition：默认排除，single-threaded + 专用压缩模型 ↔ Anthropic：orchestrator-worker 拿 +90.2% ↔ CrewAI/AutoGen：角色协作是一等范式 | 已收敛到「按可分解性选」：breadth-first 研究类收益最大，顺序/紧耦合 coding 类为负（−70%） |
| **subagent 之间要不要共享 trace** | Cognition：必须共享完整 trace，否则 Flappy Bird 式错配 ↔ Claude Code / OpenAI SDK：subagent 不继承父历史、只回摘要 | 未定论。usewire 的判断准则：isolation 的收益正比于子任务真正独立的程度 |
| **压缩由谁执行** | 应用侧确定性代码（Claude Code 五层、Snip）↔ 模型自己调工具（Anthropic memory tool、Letta memory blocks）↔ 服务端（ADK ManagedAgent / Anthropic server-side compaction 仍 beta） | 三种并存；确定性优先是主流，因为可测 |
| **对话式拓扑 vs 显式路由** | AutoGen `SelectorGroupChat`（LLM 选发言人）↔ AG2/MAF 改推 Studio 可视化 + StateFlow | 实践在往显式路由跑，原因是可观测性 |
| **记忆放服务端还是客户端** | Letta / ADK ManagedAgent：state 在 server，本地只留 id ↔ Claude Code：全在本地文件系统（MEMORY.md / CLAUDE.md / jsonl） | 未定论；本地换来可审计与零延迟，服务端换来跨设备 |
| **权限闸门的位置** | 声明式规则 + 分类器（Claude Code deny-first、`G(A_t,S_t)=1`）↔ 容器边界（OpenHands/SWE-Agent 重 Docker 化、Dify 用户自建 K8s 沙箱）↔ 基本没有（ADK 被批「不问你该不该」） | 边界派认为「隔离没有捷径」；规则派被 93% 通过率打脸 |
| **上下文预算是否显式建模** | Coze 直接写死数字（1000 节点 / 20MB / 10MB / 2MB）↔ 大多数框架只有「到阈值触发压缩」 | 只有把预算写成一等参数的系统才真正可控 |
| **工具动态加载** | 语义工具搜索 / 按需注入 schema（Claude Code `ToolSearch`、OpenAI skills capability）↔ Manus：**遮蔽而非移除**，迭代中避免增删工具定义 | 冲突点在于 cache 经济性；Manus 的约束更硬 |
| **长任务记忆写入权** | 模型主动写（Letta memory blocks、Anthropic memory tool）↔ 后台整合（sleep-time / AutoDream）↔ 人写（CLAUDE.md） | 正在从「模型主动」转向「后台定期 + 模型只读」 |

---

## 13. 给自研者的最小落地顺序

1. **先建压缩阶梯，再建第二个 agent**。压缩阶梯的层数与 cache 友好度决定你的成本曲线。
2. **把 tool result 的默认形态定为「摘要 + 指针」**，全量落外部存储，给按需取回工具。
3. **权限做成 deny-first + 声明式规则 + 每次执行的显式判定函数**，并且**知道 93% 的同意率会吃掉你的闸门**——高价值动作不要靠人点同意，靠不可逆性分级。
4. **状态落盘粒度 = 每一轮**，不是每个任务。thread_id / session_id / worktree 隔离三件套。
5. **多 agent 只在两种情况下加**：子任务真独立（可并行、少共享上下文），或者你需要「上下文隔离来省 token」。否则先做单线程 + 更好的压缩模型（Cognition 的做法）。
6. **上下文预算写成显式参数**（节点数、工具输出上限、subagent 回传上限、turn 上限、cost 上限），而不是让它漂到阈值再救火。
