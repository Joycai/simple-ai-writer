# Docs

Two axes, encoded differently on purpose.

**Type is the folder.** A doc's kind does not change, so it is safe to put in the path:

| Folder | What lives here |
|---|---|
| [`reference/`](reference/) | Living truth about today's system. Read the relevant one **before** working in that area. |
| [`api/`](api/) | The LLM wire-protocol domain — protocol facts that would hold in any project, plus this project's provider decisions. |
| [`feature/`](feature/) | Per-subsystem dossiers: the design record for one part of the app, whatever stage it is at. |
| [`issues/`](issues/) | Open, unverified, or known-broken. Something here is a claim we have **not** confirmed — plus the few that got closed and stayed, because `vite.config.ts` and a regression test cite them by path. Their row says `fixed` / `clarified`. |
| `legacy/` | Superseded docs that no longer describe the system. Created when the first one earns it — an outdated file is worse than a missing one. |

**Status is a field, not a folder.** Status changes; paths cited from ~90 source comments should not. Each doc states its own status in the blockquote under its title, and the tables below are the scannable roll-up. A plan landing is a one-line edit here, not a move.

| Token | Means |
|---|---|
| `living` | Kept current. If it disagrees with the code, the doc is the bug. |
| `shipped` | Built. Kept as the design record — the "why not the other way" that is not in the code. |
| `partial` | Some phases built, some deliberately not. The doc says which. |
| `planned` | Decided, not built. |
| `proposal` | Not decided. Deliberately not linked from `AGENTS.md`. |
| `research` | An investigation, not a commitment. |
| `open` | `issues/` only: the claim stands and nothing has been done about it. |
| `fixed` · `clarified` | `issues/` only: the claim is closed — fixed, or shown not to be a defect. The file stays because the code cites it; see that section. |
| `unverified` | Modifier: built, but never confirmed against a real endpoint or a real machine. This is the spelling for "merged, waiting on a real-device check" — not `implemented`. |
| `stale` | Modifier: the conclusions may hold but the numbers in it were measured against a version far behind `main`. Re-measure before acting on it. |

The table above is the whole vocabulary. A token that is not in it (`implemented`,
`in-progress`, `待实施`) says nothing a reader can look up — whatever state it was
reaching for is one of the states above, plus a modifier if it needs one.

---

## 当前设计与改造计划

| Doc | Status | Scope |
|---|---|---|
| [architecture-remediation-plan.md](feature/architecture-remediation-plan.md) | `shipped` | 阶段 0–4 的规模门禁、正确性、性能整改、职责拆分和复核 |
| [architecture-acceptance.md](feature/architecture-acceptance.md) | `shipped` | 架构整改验收、长函数审查、可复跑证据和风险 |
| [architecture-performance-baseline.md](feature/architecture-performance-baseline.md) | `partial` | 桌面 IPC、编辑器、知识库检索及服务端审计写入的样本、实测和复跑方法 |
| [api-runtime-repair-plan.md](feature/api-runtime-repair-plan.md) | `shipped` | 模型组错误分类、聊天取消竞态、协议校验与模型配置校准的修复及复审计划 |
| [entry-presentation.md](feature/lore/entry-presentation.md) | `living` | 单条知识库阅读展示导出：HTML / Markdown / 打印 PDF，完整特征与内嵌图片 |
| [mac-app-store-acceptance.md](feature/mac-app-store-acceptance.md) | `partial` | 商店候选系统、合成样例、本地网络服务与逐项原生验收；交互验收待完成 |
| [app-store/native-acceptance-2026-11-04.md](feature/app-store/native-acceptance-2026-11-04.md) | `partial` | 2.0.15 build 3 ad-hoc 原生验收逐步记录；静态检查、启动及取消选择通过，其余交互继续验收 |
| [app-store/p5-release-runbook.md](feature/app-store/p5-release-runbook.md) | `partial` | P5 本地候选档案、测试用例与反馈 / 提审 / 维护交接；TestFlight 和正式提交待完成 |
| [app-store/README.md](feature/app-store/README.md) | `partial` | P4 双语商店资料、审核路径、构建号、独立准备流水线与授权 / 申报工作表；正式提交待完成 |
| [app-store/license-sources/README.md](feature/app-store/license-sources/README.md) | `partial` | 当前许可范围：直接依赖与实际使用字体；组件内声明归属、来源证据与待确认项 |
| [mac-app-store-plan.md](feature/mac-app-store-plan.md) | `partial` | Mac App Store 审查与 P0–P5 计划：P0–P3 代码及 P4 / P5 本地上架准备已实现；政策发布与原生验收待完成 |
| [privacy-policy-draft.md](feature/privacy-policy-draft.md) | `living` | 商店版正式中英文隐私政策入口与发布记录，隐私标签另行核对 |
| [model-groups-design.md](feature/model-groups-design.md) | `shipped` `unverified` | 模型组设置、入口选择、按序切换与结果反馈原型 |
| [context-ring-design.md](feature/agent/context-ring-design.md) | `shipped` | 分段上下文圆环、详情浮层与会话级 Compact 反馈 |

## reference/ — read before working

| Doc | Status | Read when |
|---|---|---|
| [network-diagnostics.md](reference/network-diagnostics.md) | `living` | HTTP 错误原因链、插件补丁维护与约一分钟断开的调查证据 |
| [codemap.md](reference/codemap.md) | `living` | Changing **any** directory: one section per `src/components/*`, `src/lib/*`, `src-tauri/` and `server/`, plus 能力包 — module split, invariants, why-not-the-other-way, and each subsystem's design-doc pointer. Moved out of `CLAUDE.md` on 2026-09-07 (it had grown to 73KB); `AGENTS.md` keeps one line per directory plus the hard rules |
| [architecture.md](reference/architecture.md) | `living` | Touching a mechanism that spans directories: DB schema, prefs, multi-instance, RAG and the budget planner, images in context, key storage, export / backup, transactions, CSP. Per-directory facts (the SSE adapters, the IPC commands, packs) are in `codemap.md` |
| [design-system.md](reference/design-system.md) | `living` | Building or restyling **any** UI |
| [prototyping.md](reference/prototyping.md) | `living` | Reviewing UX/UI before implementation: the local React studio, shared design tokens, simulated flows, and design-to-implementation workflow |
| [workflows.md](reference/workflows.md) | `living` | Adding an AI task type, a provider (platform or protocol family), a language, a capability pack |
| [terminology.md](reference/terminology.md) | `living` | Writing **any** user-facing string, or wondering which of 条目/词条/设定 to use. §2 rules, §3 word list, §4 what `localeTerms.test.ts` guards (the ten retired words, zh-CN values + `defaultValue` literals only) and what it does not, §6 how docs handle retired words. How the 2026-08 calibration got there is in `feature/terminology-calibration.md` |
| [tool-presence.md](reference/tool-presence.md) | `living` | 改 preset、往 `routeTools` 加分支、加一种子代理，或写任何工具的 description / 结果文本。一次运行说的话必须和它能做的事一致——四种失败形状、判据取哪个变量、十四条先例 |
| [agent-instructions.md](reference/agent-instructions.md) | `living` | Maintaining project instructions: `AGENTS.md` is authoritative, `CLAUDE.md` imports it, and no generation step is needed; includes the 2026-10-01 migration rationale |
| [ci.md](reference/ci.md) | `living` | Changing the build, or wondering what the merge gate runs |
| [macos-signing.md](reference/macos-signing.md) | `partial` | Cutting a macOS release, or the Keychain starts asking for the login password again. Developer ID signing + API-key notarization entry points; real release artifact acceptance pending; historical ad-hoc / self-signed experiments retained |

## api/ — the wire-protocol domain

Facts first, then our choices. [`README.md`](api/README.md) is the entry point.

| Doc | Status | What it settles |
|---|---|---|
| [README.md](api/README.md) · [landscape.md](api/landscape.md) | `living` | The four protocol families, deployment variants, the "OpenAI-compatible" gaps |
| [streaming.md](api/streaming.md) · [reasoning.md](api/reasoning.md) · [tools.md](api/tools.md) · [structured.md](api/structured.md) · [usage.md](api/usage.md) | `living` | Per-topic protocol facts |
| [responses.md](api/responses.md) | `living` | The ② Responses family's protocol facts on its own page, measured on GPT-5.4 / 5.5 / 5.6 through a relay (2026-09-03). Facts only — this project's choices are in `qianwen-compat-plan.md` §4. §9 is backfilled from a live run that still needs an `OPENAI_KEY` |
| [retrieval.md](api/retrieval.md) | `living` `unverified` | OpenAI/Ollama/DashScope embedding and Cohere/DashScope rerank contracts; Ark and Qwen text smoke measurements |
| [tool-search.md](api/tool-search.md) | `living` `unverified` | Tool search / deferred tool loading across the families from the vendors' docs (2026-09-14): OpenAI GPT-5.4+ (`tool_search`, client execution, `additional_tools`), Anthropic 4.5+ (regex / bm25, `tool_reference`), xAI (spec only), none on Gemini or Chat Completions — and how that meets this project's own run-state loading and the rejected `load_tools` |
| [gpt56-plan.md](api/gpt56-plan.md) | `partial` (P2–P4 shipped; P1 / P5–P7 deliberately not) | GPT-5.6 (sol / terra / luna) support audit after the 2026-09-14 relay run: what already works on the Responses family, the gaps (Chat + tools while thinking, the reasoning echo nobody reads, verbosity, OpenAI's hosted `web_search`), and one proposal per gap, each marked by what it still needs an official key for |
| [zhipu-plan.md](api/zhipu-plan.md) | `partial` | 智谱 BigModel (2026-09-19 live on glm-4.5-air / 4.7 / 5.3-flash): what the ① adapter already does unchanged, ten gaps against the current code (the four silent ones: an off switch 4.x ignores, forcing ignored or refused without naming `tool_choice`, `json_schema` ignored, mid-stream failure only in `finish_reason`), P1 built (the `zhipu` platform, `glm-switch` / `glm-effort`, a per-platform model-id calibration table that prefills a hand-added model (G11), auto-only tool choice, the three finish reasons, caps, starters), P6 built (DashScope's hi-res / clip-fps knobs gated by platform, G12) and P2–P5 proposed (web search, the Coding Plan's routes, preserved thinking, a `json_schema` cap) |
| [capability-matrix.md](api/capability-matrix.md) | `living` (generated) | 能力矩阵：`src/lib/ai/capabilities.ts` 两张表的渲染结果（每个能力一张 平台 × 协议族 的表，带原因码与「按模型」标记），`capabilities.test.ts` 保证与代码一致；勿手改，重新生成的命令在该测试的头注里 |
| [capability-gating-plan.md](api/capability-gating-plan.md) | `shipped` (C0–C4) | 模型能力判定的系统化：今天「能不能 X」在抽屉、适配器、「将发送」摘要、会话面各算一遍（十种能力、十种签名，`family === "…"` 在画像之外 50 余处），由此而来的三类缺陷（层级放错——G12 与当时仍按族放行的视频；提问者之间不一致；「没测过」无法表达）。目标：一张能力登记表（`origin: native / private` 让私有字段缺省只在点名的平台出现）、平台画像一个 `capabilities` 槽、一个三值裁决函数加原因码（句子只在语言文件）、抽屉三态一条规则；三道闸（矩阵快照、对登记表遍历的一致性测试、源码扫描棘轮）；C0 已落成（`capabilities.ts`：平台 × 协议族 × 能力、第三轴模型 id，服务端工具也在表里；与旧判据 4480 余格逐格等价）；C1–C3 已落成（调用点直接问表、一致性测试、采样与输出进表、原因码进语言文件、可用性矩阵成为标准组件 `CapabilityMatrix`、源码棘轮）；C4 视频按平台已落地（第一次行为变化：实测收的平台点名、拒收的写格、未测的不发、中继照发；抽屉的「不发送」按原因码说）；§7 记作者的三条决定，§8 记 C1–C3，§9 记 C4 |
| [capability-resolution-hld.md](api/capability-resolution-hld.md) · [capability-resolution-lld.md](api/capability-resolution-lld.md) | `shipped` (D1–D7 decided, D3 revised to persist · P0–P7 + P6b built · B6 built · thinking fallback on lowest-level categories built · learned ceilings kept in config.db, 7-day expiry) | 能力解析层的模块级重构（2026-09-27 盘点之后）：能力表只答「有没有」，值类决定（思考类目、JSON 档位、输出上限、窗口、`include`、提示缓存）各有函数；模型 id 轴散在七处、四种匹配；回退五套互不可见；「将发送」摘要复刻适配器。目标：事实登记表（开关 / 枚举 / 数值，传输类与固有类）、格作为唯一数据单元（上游 × 平台 × 族 × 模型模式）、一条固定裁决链加出处、意图策略（gate / override / tier）与出处信任、`wireThinks` 唯一的思考状态、学到的降级一个存储一张分类表、请求计划让适配器只拼 body。HLD §6 记作者定下的七个决定（全部按推荐）；LLD 给类型、逐格复现今天行为的算法、符号迁移表、行为变化账本（B1–B16）、P0–P7 分期（先上请求体金标） |
| [provider-layering.md](api/provider-layering.md) | `living` | **Which layer a new field belongs to.** The arbitration rule for adding a provider, family, or capability |
| [provider-standards.md](api/provider-standards.md) | `shipped` | 3 protocols × official/compat (PR #119–#122) |
| [anthropic-plan.md](api/anthropic-plan.md) | `shipped` `unverified` | The Anthropic family, incl. MiniMax-M3's dialect (§10). §7 needs live requests |
| [orcarouter-probe-plan.md](api/orcarouter-probe-plan.md) | `shipped` | The 2026-09-26 paid probe of OrcaRouter's four surfaces (GPT-6 / GPT-5.6-terra, Claude Sonnet 5 · Opus 5.5 · Fable 5.1, Gemini 3.8 Flash): what was measured, which observations count as vendor behaviour (③④ bodies are Vertex / Anthropic verbatim; ① and ②'s default route are an OpenRouter-shaped layer; requests are re-serialized), the three fixes it forced, and (§8) tuning it as a built-in channel: upstream-reported cost trusted per platform, paid-model calibration and starters, PDF cells, Gemini's built-in tools; and (§9, 2026-09-27) the sweep of all six GPT-6 / GPT-5.6 ids on Chat and Responses — three backends behind one gateway, and the two effort cells it forced. Facts in landscape.md §7 第十八个样本 |
| [gemini-plan.md](api/gemini-plan.md) | `shipped` `unverified` | The Gemini family. §5 needs live requests |
| [reasoning-plan.md](api/reasoning-plan.md) | `shipped` `unverified` | Reasoning effort + chain-of-thought. All four families have the write side, the read side, the round-trip and the panel control; the write side is per-vendor **thinking categories** rather than one abstract six-value vocabulary (§0). What is left is live verification — `issues/thinking-verification.md` |
| [dashscope-native-plan.md](api/dashscope-native-plan.md) | `shipped` `unverified`（Token Plan） | 百炼换到 maas.qianwenaiapi.com（旧 host 照认、不迁移）、Token Plan 单列一个平台（只开 ① ④，未实测）、DashScope 原生协议作为第五个协议族（只接 multimodal-generation 端点，参数与 ① 同名所以共用 `chatParams` / `chatDelta`，只有 `dashscope_compat` 没有官方的一半，思考借用 ① 的类目，视频 / PDF / 代码解释器 / 网页抓取这次不在原生线路上开）；事实在 landscape.md §7 第二十一个样本 |
| [refusal-plan.md](api/refusal-plan.md) | `shipped` | 被拒请求的报文由一个读取器读（`refusal.ts`，五个适配器的非 2xx 分支共用）：整段或 `data:` 行里的 `{error:{…}}` / `[{error}]` / `{error:"…"}` / 裸 `{code, message}`；`message` 一字不改，`param`、`request_id`、OpenRouter 的 `metadata.raw` 留下，因为学到的降级与安全记忆在报错原文上匹配；不与 `providerProbe.apiErrorMessage` 合并（那个判的是「是不是 API」） |
| [qianwen-compat-plan.md](api/qianwen-compat-plan.md) | `shipped` `unverified` | 千问AI平台 (百炼/DashScope) measured model by model on the ① and ④ faces, and the decision to add the ② Responses family. §6's A–H all merged (#466 · #468 · #469 · #472–#476): the DeepSeek `thinking:{type:"disabled"}` fix, the Claude-format preset + output caps, and the whole Responses adapter (plumbing → tools → effort → JSON → images). I is the live run that needs an `OPENAI_KEY` |
| [structured-output-plan.md](api/structured-output-plan.md) | `shipped` `unverified` | Per-model 结构化输出 declaration (自动 / 关闭 / JSON 模式 / JSON Schema). §1 audits what the lore features used before (`json_object` + forced tools, never `json_schema`); §5 the auto tier (family default → id table → learn from the 400, remembered per endpoint+model for the session). All three slices built — the model-drawer row, the lore-entity schema, skipping the forced-tool attempt where the downgrade is predictable and strict schema is available, and Gemini's `responseJsonSchema`; the five live checks in §11 are not run |

## feature/ — per-subsystem dossiers

### feature/agent/ — the unified runtime

| Doc | Status | What it settles |
|---|---|---|
| [generate-workspace-design.md](feature/agent/generate-workspace-design.md) | `shipped` | 生成页的任务选择、任务配置、参考资料与运行设置 |
| [mcp-support.md](feature/agent/mcp-support.md) | `partial` | Streamable HTTP MCP discovery, Desktop OAuth 2.0 (PKCE + loopback + RFC 9728/8414 discovery, including Google Slides MCP), keyring credentials, approved calls, session grants and image assets; chat shortcuts `/help`, `/mcp`, `/imageGen`, and server/tool commands; no stdio, legacy SSE, DCR, form elicitation, or stateless transport |
| [mcp-management-ui-plan.md](feature/agent/mcp-management-ui-plan.md) | `shipped` | MCP 管理页重设计：表单添加/编辑、服务详情、工具浏览、持久目录缓存与刷新、错误归属和验收标准 |
| [long-output-recovery.md](feature/agent/long-output-recovery.md) | `shipped` | 流式正文定期保存、重启后续写与按大纲分节生成 |
| [unified-agent-plan.md](feature/agent/unified-agent-plan.md) | `shipped` | One tool loop under every AI feature; the two-stage evolution to a chat assistant |
| [subagent-plan.md](feature/agent/subagent-plan.md) | `shipped` | High-level design. Kept for the feasibility reasoning; the LLD supersedes its detail |
| [subagent-lld.md](feature/agent/subagent-lld.md) | `shipped` | Task workspaces + per-kind subagents (PR-A…PR-E) |
| [chat-memory-plan.md](feature/agent/chat-memory-plan.md) | `shipped` | Layered chat memory: stable prefix → summary → verbatim turns → per-turn injection |
| [agent-tool-context.md](feature/agent/agent-tool-context.md) | `shipped` | Measurement of what tool schemas + briefing actually cost per round. The §1 figures are the 2026-08 snapshot the proposal was argued from; today's resident size is what `agentToolBudget.test.ts` ratchets |
| [agent-tool-context-lld.md](feature/agent/agent-tool-context-lld.md) | `shipped` | The PR-by-PR execution plan for the above. PR1–PR5a landed (plus a later 5c), PR5b deliberately not — §7 carries the measured per-round saving, −4,553 tok (−37%) |
| [measurements/briefing-ab-2026-08.md](feature/agent/measurements/briefing-ab-2026-08.md) | `research` | briefing A/B on gemma4:12b-mlx, 2026-08-21 |
| [measurements/small-model-gaps-2026-08.md](feature/agent/measurements/small-model-gaps-2026-08.md) | `research` | gemma4:12b on ollama, 2026-08-21：read 档 briefing 6/10 → 9/10；具名 `tool_choice` 被 ollama 静默忽略；温度不改工具选择（8/8 对 8/8），反而压窄多版本的差异。规则在 `architecture.md` → 小模型 / 本地端点 |
| [measurements/search-tools-ab-2026-09.md](feature/agent/measurements/search-tools-ab-2026-09.md) | `research` | `search_tools` A/B on spark-x2.5-4b, 2026-09-17：常驻 39/50 · 延迟第一版 30/50 · 第二版 33/50；不需要延迟工具的两格不掉分，需要的三格掉一到两次。附 qwen3.8-27b 方向性对照（每格 5 次）：常驻 7/15 · 延迟 9/15 |
| [measurements/read-cost-2026-09.md](feature/agent/measurements/read-cost-2026-09.md) | `research` | search_text 与分页读的代价，2026-09-07：搜索 304 文件 / 2.32MB 只要 17ms（`fs_grep` 不写，押错的先验记在文里），分页读今天便宜但**是二次的**（200KB→10MB、1MB→256MB），拐点是「工作区出现 ≥500KB 的单文件」，真到那天修法也是 `fileio` 里一个读合并器而不是 Rust。harness `scripts/read-cost.ts`，永不进 CI |
| [workflow-cards-plan.md](feature/agent/workflow-cards-plan.md) | `shipped` | 工作流卡：内置开箱即用、项目文件可覆盖的任务套路（best-effort 提示注入，两级渐进披露）；与 B 类"流水线进工具"的分工 |
| [parallel-tools-plan.md](feature/agent/parallel-tools-plan.md) | `shipped` | 同轮工具调用并行执行：read 层（含 delegate）并发、写工具作屏障；history 顺序/配对不变量与 writeChain 的重入禁令 |
| [edit-loop-plan.md](feature/agent/edit-loop-plan.md) | `partial` | agent 的编辑回路，尺子是「省一轮 ≈ 15.1k token」：①行号契约（read_file 逐行行号、read_slides 行区间、写入回执带回位移与应用后片段）②结构读（read_file 的标题索引、search_text 的命中上下文）③验证回路（`inspect_html` 把页面真渲染出来报溢出/空白页/坏图，三条导出线的提案时预检拉齐）④`write` 档（按任务收窄工具集：15,337 → 4,017，两份 roster 改成跟着工具走）|
| [html-read-edit-plan.md](feature/agent/html-read-edit-plan.md) | `shipped` | agent 侧 `.html` 的读写效率，尺子是「改某一部分时会不会退化成 read-all」：写的一侧与 `read_slides` 那一半本来就对，断的是①走 `read_file` 进来时没人把模型引到那份幻灯片目录上（edit-loop-plan §5.1 当初就假设有人引）②`inspect_html` 的发现只有页序号没有行区间，而切分结果就在调用方手里③超长单行读不全——`cutMidLine` 不给续读坐标，单行文件读不到第 4000 字符之后，这是正确性问题④非幻灯片页面没有结构坐标，且超大单页的续读提示指回自己的起始行⑤IPC 量级先量后改。贯穿全篇的约束是 schema 棘轮实测只剩 135 / **28**（续写档，最容易被漏掉的那个）/ 86 token，所以四片一律走结果文本、schema 成本全是 0——连片 3 的续读坐标也塞进已有的 `start_line`（小数游标：整数部分是行号，四位小数是这一行的第几页），弃掉了 `start_char` 参数 |
| [tool-pack-plan.md](feature/agent/tool-pack-plan.md) | `shipped` | 工具包：chat 主控只带读查 + 分发（常驻实测 ≈10k → ≈3.7k），写类工作经 `run_pack` 派给只带对应 pack 的子运行（跑主模型，审批通道透传）；台架过闸（gemma 级 30/30，qwen 级的失败与 pack 无关）；「助手工具包模式」Beta 默认关——分发可靠性按模型分档，默认开会让派不动的模型在 chat 里写不了任何东西 |
| [writer-subagent-plan.md](feature/agent/writer-subagent-plan.md) | `shipped` `unverified` | 写手子代理：收尾成文交给作者另绑的模型（`finishPolicy: "handoff"`），开关式硬委托、交接单、引用式写入；只做对话助手，roleplay/AiPanel 不在第一期 |
| [writer-subagent-ui-brief.md](feature/agent/writer-subagent-ui-brief.md) | `shipped` | 写手的 UI 任务书 + 设计稿回来之后：署名是左槽里那道**长度等于写手正文**的 1px 线；工单搬出执行日志；写手不是第七个芯片 |
| [approval-card-ui-brief.md](feature/agent/approval-card-ui-brief.md) | `shipped` `unverified` | 设计稿 02h 已按切片 A–F 落地（改动窗、重写 / 删除 / 插入卡、方案账本与破坏性步骤暂停、撤回、自动批准后的「本轮写入」、窄栏）；「最后改于」与撤回拒绝里的时间由后补的 `fs_stat` 补上。原任务书：编辑类的卡今天说得出「少了 812 字」却说不出少的是哪 812 字，知识库那一侧连一个字的将写入内容都不在卡上（L1 调用即落盘，方案卡只有模型自己写的一句承诺）。含发稿前查到的底稿（数据都已在手、待批准提案不落盘、仓库里没有 diff 算法）与要稿子回答的五个问题 |
| [skill-state-memory-plan.md](feature/agent/skill-state-memory-plan.md) | `shipped` `unverified` | 状态记忆：把 SKILL.state（arXiv:2608.26263）做成对话助手**按对话开启**的 Beta 记忆模式——每次发送前把上一轮之前的对话折进一份有 schema 的执行状态（目标 / 决定 / 事实 / 进展 / 文件 / 待决 / 上一轮结果），只留上一轮原文，每轮上下文 O(1)；状态由模型全量重写、由运行时校验（形状拒、长度裁），不合格退回普通归纳。复用归纳的折叠机器（`planFold` 只多一个 `keepTurns`），两种模式经 `summaryText` 互相接手。论文只读到摘要与二手摘录，§1 写明 |
| [compact-threshold-plan.md](feature/agent/compact-threshold-plan.md) | `shipped` | 归纳阈值：「上下文与记忆」页加「自动归纳」开关 + 两条滑块（8k–512k 对数刻度 · 50–80% 窗口比例，先到者生效）。给 Claude Design 的任务书（应用的第一个滑块，请求新开 `19 归纳阈值`）+ 三片 PR 的计划。要点：第三条线（0.7 × 消息上限）保留且默认赢，比例滑块在默认窗口占用 50% 下整段不生效，必须靠读数说清；折叠目标随触发线同比缩放；扮演页今天**没有**手动归纳按钮，要补 |
| [tool-progress-plan.md](feature/agent/tool-progress-plan.md) | `shipped` | 长任务的进度：等待按**发生在谁手里**分三类，各配一条缝——工具自己在循环（`ToolContext.onProgress`：translate 的块/行/字、`search_text` 的 N/M）、根本还没有工具（适配器的 `{toolArgs}` + 轮次秒表：模型把一章正文流进工具参数的那一两分钟）、工具卡在别人手里（审批把工具自己的回调递给 apply：生图轮询的「已等 / 上限」）。三条节流都是**时钟从构造那一刻起走**，所以快的那次一个字都不报。附带修掉「子运行卡按工具名判定」——`run_pack` 的整段子运行曾经在日志里不存在 |
| [context-meters.md](feature/agent/context-meters.md) | `living` | 三条上下文计量条（生成的分配条 / 助手+扮演的构成条 / 预估态）：哪些必须一致（颜色语汇 + 段的合计等于上限）、哪些故意不一致（控件 vs 读数），以及各自已知未做的部分 |
| [ask-author-plan.md](feature/agent/ask-author-plan.md) | `shipped` | `ask_author` 提问卡：模型出 2–4 个选项 + 恒在的自由输入，阻塞契约同 L2 审批；第五个待决队列，路由追加装载（批量/lore 弹窗拿不到工具），连批永不覆盖 |
| [lore-category-visibility-plan.md](feature/agent/lore-category-visibility-plan.md) | `shipped` | Agent 建重复分类的修复：模型从未见过分类标签、空分类在列表里隐形、`create_lore_category` 不查重、指令文案陈旧——PR-A 读侧 id↔标签对照（description + 结果文本，常驻预算随之放宽到 12,000），PR-B 写侧幂等查重 + 文案纠偏；与 lore-category-manage-plan 分片 3 互补 |
| [large-doc-formatting-plan.md](feature/agent/large-doc-formatting-plan.md) | `partial` | 大文档格式化（给无标题的巨型 md 加标题/区分段落）：现状轮数 O(文件)、正文两次过模型且有 paraphrase 风险——①`insert_lines` 插入清单（正文由运行时拼装，一轮一卡）②无标题文件的段落地图（零 schema，与标题索引同构）③指令层「分页读一轮多发」④确定性段落规范化做作者侧命令⑤实测复核 |
| [document-read-plan.md](feature/agent/document-read-plan.md) | `shipped` `unverified` | Agent 直读 .docx / .xlsx / .pdf：新只读工具 `read_document`（与 `read_file` / `read_slides` 两两改口，不扩 `read_file`），转换结果按内容哈希缓存在 `.ai-writer/tmp/convert/` 而不落工作区，PDF 默认本地 pdfjs、扫描件由结果指向 pdf 子代理；写的一半 `convert_document`（§10）：提卡时就转好、批准后从缓存搬出、照导入器命名 |
| [chat-sessions-plan.md](feature/agent/chat-sessions-plan.md) | `shipped` | 对话助手的会话：①作者起的**标题**（`title` 与 `preview` 两列两种寿命，命名的行不被自动清、配带确认的删除）②**多个活会话并发**——就是 `roleplayStore` 当年没做的那次 `agentStore` 重构：`chats: Record<key, LiveChat>` + `activeChatKey` 与 `running`/`queue` 两轴正交、`scheduler` 搬到 `lib/agent/` 两边共用、对话助手的卡片改打 `surface: chat:<key>`、自动批准 key 改 controller、`unread` 在「卡在等」时也置位；PR A→D 切片，B 是零行为变化的收敛写点。A–D 全部落地（§10 记 store 侧出入：自动批准 key 是 `chat:<key>` 而非 controller、resumeTask 开新会话、composer 草稿按 key；§11 记界面：横向标签条 / 三家记号 / 两种字 / 历史下拉三节 / 头部即会话名 / 换项目确认） |
| [chat-sessions-ui-brief.md](feature/agent/chat-sessions-ui-brief.md) | `shipped` | 上面那份的 UI 任务书（请求新开 `23 会话`）：没有身份的会话怎么并排（标签条 / 侧栏 / 升级下拉）、五个态的记号只靠实心/空心/动/静、打开-历史-固定-命名四词分清、改名的两个入口 |
| [window-edge-plan.md](feature/agent/window-edge-plan.md) | `shipped` `unverified`（六片全部合并，待真机） | 本地小模型「卡死 / 死循环 / 突然中断」的实测与方案（2026-09-11，qwen3.8-27b @ LM Studio 32k，DeepSeek 压到 32k 做对照）：六个机制里五个**跟窗口走不跟模型走**——`trimHistory` 会裁掉本轮刚到的结果（重读循环）、检查点提示每次裁剪后重新布防（轮次花在记账上）、只思考没正文的截断被报成 `completed`、流没有看门狗、小窗口上每次发送都先归纳；第六个是思考打转。同一 qwen 同一任务占用 50%→90%：223 秒零产出 → 49 秒改成。六片 PR，PR-4 上限保底要作者定。台架 `scripts/local-model-probe.ts`，永不进 CI |
| [chat-image-paste-plan.md](feature/agent/chat-image-paste-plan.md) | `shipped` `unverified` | 助手输入框直接贴图（⌘V，2026-09-23）：**贴图 = 会话暂存区里的一个真文件**（`.ai-writer/tmp/chat/<stashId>/`，内容哈希命名），于是整条 `@` 附图管线原样接住它；每条消息 5 张，与 `@` 共用一个数。暂存区的清理是**一条对账式清扫**而不是三个删除钩子（自动修剪是一句 SQL，没有回调），24 小时宽限防多开误删。上下文里的图按**轮**计租期（发送轮 + 之后 1 轮），只在新一轮开头淘汰；【附图】块带路径，所以退场后模型能按路径读回来（`read_image`，或委派看图子代理）。含「描述后丢弃」等四个否决方案的理由，以及待实测回填的 WebView 剪贴板行为（`VITE_PASTE_PROBE` 探针已在代码里）。落地时租期改挂在 `chatJob` 的新问题入历史处，§9 记了五处改动的理由；§10：只贴图不打字也能发（图本身就是问题），气泡显示作者附的全部图、取消排队连芯片一起还；回退也把提问的图还成芯片（编号不变） |
| [composer-chips-ui-brief.md](feature/agent/composer-chips-ui-brief.md) | `shipped` | 输入区那行芯片挤成四条横带 + 十六个控件的收拾：设计稿 `02g` 的方向 1c——消息材料 / 会话开关 / 模型设置 / 状态指示器各给一件衣服，框内框外是最硬的一道边 |
| [mention-scope-ui-brief.md](feature/agent/mention-scope-ui-brief.md) | `shipped` | `@` 引用选择器的作用域档位与排序（设计稿 `02i`，2026-09-26）：顶部一行 chip 全部 / 条目 / 文档 / 图片（候选里没有的类不画，「文档」有文件就在），语法照 ⌘K 的档位组，Tab 切档、只有 Enter 选中，每次打开回「全部」；空档不消失，一行 mono 事实报别处的数；排序复用 ⌘K 的 `matchText`（别名、分组路径与整条路径参与，一个词可跨 `/`），空查询按类交错。含六个被否方案（前缀 `@/`、恢复三个「+」、分组标题、记忆档位……）的理由 |
| [mention-fixes-retro.md](feature/agent/mention-fixes-retro.md) | `research` | `@` 引用三轮修复（#708、#709 两段）的复盘：为什么重复多轮、review 为什么总有新问题、修一轮为什么又冒一轮——根因是做法：需求变了（多实例、多方写入、异步读取）却一直在旧结构上打补丁，没在模块层面重构（草稿在 store、claim 在组件里的归属错位从未收拢）；review 总冒新问题、修法只冲反例、测试与修复同源都是它的表现。附错过的重构点、当时就有的信号、下次的做法与两个重构候选（未评估）。再碰 `MentionPicker` 的 claim / 落字之前读 |
| [token-estimate-calibration-plan.md](feature/agent/token-estimate-calibration-plan.md) | `partial` | 用 API 回报的 token 数校准 `estimateTextTokens`：**只改显示**、按 (协议族, 模型 id) 粒度、prefs 里存滚动中位数。S1 落地，S2 等真机跑够轮数攒出偏差再动 |
| [coding-session-permissions.md](feature/agent/coding-session-permissions.md) | `shipped` | 会话权限菜单：代码开发显式授权、生命周期、执行前复查与主题兼容。 |
| [acp-agy.md](feature/agent/acp-agy.md) | `partial` | 外部子代理（Beta，直销桌面版）：通过 ACP stdio 调用本机官方 `agy` 二进制，凭据零接触、每窗口单进程、权限卡片确认、会话级锁定与续接 |
| [shell-command-plan.md](feature/agent/shell-command-plan.md) | `shipped` (#561 · #563；2026-10-28 引号感知、文本处理只读子集与执行前路径 / 环境检查；可选流式未做) | `run_command`：Windows 走 PowerShell，macOS / Linux 走系统 shell。POSIX / PowerShell 封闭只读白名单免审批（程序须裸名、参数须留在项目内），未知、复合和带写入/执行参数的命令默认审批；单条普通写命令可按 1–5 条连批并绑定当前 run，复合或危险命令永远逐条看；作者可在实验室或卡上「始终允许」某个程序（机器本地，shell / 解释器不可加入），由这些程序和只读命令组成的单条或串联命令免审。stdin 关死、杀整个进程组、输出头尾截断 + 日志落 `tmp/cmd/`、`cwd` 双重围栏；Beta + Tauri + 能渲染卡的 surface 三者缺一即缺席。 |
| [mcp-tool-plan.md](feature/agent/mcp-tool-plan.md) | `proposal` | MCP 工具：应用作为 MCP 客户端（Rust `rmcp`，stdio + Streamable HTTP），每个服务是一个 `search_tools` 可搜组，工具按需展开成真实 wire 工具（`mcp__<服务>__<工具>`，schema 规整后上线）；调用默认过卡，免审只有作者按工具、按定义指纹给的信任清单与本次运行内连批；服务给的说明、注解、结果都按不可信文本处理，定义漂移即缺席。配置装机级、机密进 keyring；Beta + Tauri + 能渲染卡的 surface 缺一即缺席。实施前先过装载台架与四族 schema 探测 |

### feature/lore/ — the knowledge base

| Doc | Status | What it settles |
|---|---|---|
| [state-groups.md](feature/lore/state-groups.md) | `shipped` | 条目状态组替换互斥组，约定三个时间槽、按叙事位置取材、续写 / 重写 / 扮演接入与启动迁移 |
| [lore-avatar-generation.md](feature/lore/lore-avatar-generation.md) | `partial` | 条目头像和配图共用对话框、取材与改图、独立草稿和确认写入 |
| [lore-facet-plan.md](feature/lore/lore-facet-plan.md) | `shipped` | Facets: sub-entity granularity so injection isn't all-or-nothing |
| [facet-images.md](feature/lore/facet-images.md) | `shipped` | 特征关联条目配图、按本轮取材发送、模型能力和预算回退 |
| [lore-entry-type-plan.md](feature/lore/lore-entry-type-plan.md) | `partial` | Entry types as a category schema. Phases 1–4 built; `subtypes` deliberately dropped (§6) |
| [lore-collection-plan.md](feature/lore/lore-collection-plan.md) | `shipped` | Collections: the second axis (which body of work an entry belongs to) + the 取材范围 fence |
| [lore-collection-ui-brief.md](feature/lore/lore-collection-ui-brief.md) | `shipped` | The Claude Design brief for the collections UI turn (screens 24–31) |
| [lore-multi-scope-plan.md](feature/lore/lore-multi-scope-plan.md) | `shipped` | 取材范围从单选一个集合变成**多个集合的并集**，「未归集」也成为可勾选的范围成员（PR #443）。`lore-collection-plan.md` 的增量；切换器视觉按设计稿 03 屏 26 重绘 |
| [lore-browse-mode-ui-brief.md](feature/lore/lore-browse-mode-ui-brief.md) | `shipped` | 条目**阅读模式**（设计稿 03c → `LoreReadView`）：墙上摊开的一张纸把主条目 + 特征全文 + 配图一次排开，注入语义退成节头短线与 mono 边注（三种线靠粗细与断续区分，手动不降透明；互斥组是骑缝组边不是盒子）；只读不催。含任务书原文与八处设计稿出入 |
| [lore-category-dict-ui-brief.md](feature/lore/lore-category-dict-ui-brief.md) | `shipped` | 补稿任务书（设计稿 `03f 设定集 · 分类操作与词典 Lore C`，已回并对齐）：三个已实装、没有设计稿的面——删除分类（两张并列出口卡 / 空分类·orphan·无处可搬三种降级 / 「不可逆」不用红）、移到分类（影响面先于动作、点一下就搬、与归集清单并排却要分得开）、词典标准化（模型只搬运格式由代码渲染这句要被看见 / 结果是词表还是文本 / 「N 条逐字找不到」不是错误）+ 条目 AI 中心的第五格；含数据边界与不要做 |
| [semantic-retrieval-beta.md](feature/lore/semantic-retrieval-beta.md) | `shipped` `unverified` | Standalone semantic retrieval settings tab, project-scoped opt-in, typed embedding/rerank models, index preparation, separate score thresholds and chat progress; bounded KB additions and opt-in current-document background retrieval with stable chunks, cache LRU and fallback reporting |
| [lore-retrieval-plan.md](feature/lore/lore-retrieval-plan.md) | `shipped` | 取材准确度第 0–2 级：作者意图进匹配靶、`[[lore:…]]` 引用图扩展、查询扩展喂回子串匹配器。三条不变量（子串通道优先 · 每条命中都要可解释可动手 · 无静默截断）；向量通道为什么推迟，以及重启条件（§6.1）。实现出入在 §9——尤其 §9.1：引用带入的条目**不能**挂 L0 保底层，那一层不受预算限制 |
| [lore-granularity-research.md](feature/lore/lore-granularity-research.md) | `research` | Six directions surveyed. 1+3 became the facet plan; 2, 4, 6 are still open |
| [okf-folder-metadata-research.md](feature/lore/okf-folder-metadata-research.md) | `research` | 目录说明文件与 OKF 元数据（2026-09-22）：先核实助手只在自己调 `list_files` / `search_text` / `read_file` 时才碰工作区文档，从不整体注入；Google 的 Open Knowledge Format v0.2 是什么、知识库已经是它的形状而注入语义比它多；两处工程约束（`serializeEntityFrontmatter` 丢未知键、`parseFrontmatter` 读不了嵌套）；三步建议：条目 `status` → 工作区 `index.md` 说明文件（借取材范围围栏的两条不变量）→ 分类 `index.md`；明确不做 `log.md` 与数字参考度 |
| [folder-note-plan.md](feature/lore/folder-note-plan.md) | `shipped` | 目录说明文件 `index.md`（2026-09-22）：任意目录（含知识库分类文件夹）可放一份，`status: draft/stable/deprecated` 是唯一机读键、首段是摘要；读侧三处（`list_files` 挂摘要且 `deprecated` 不展开只报数、`search_text` 跳过并报数、当前文件简报多一行），书脊不读它；写侧工作区不加工具、分类走 `manage_category` 的 `describe`；入口是文件树目录右键与知识库墙分类右键，提示词作为一条消息发出、写入仍过卡；墙筛到某分类时 chip 行下显示说明首段（`loreStore.categoryNotes`，`describe` 写盘后逐出） |
| [lore-category-manage-plan.md](feature/lore/lore-category-manage-plan.md) | `shipped` | 分类的管理面三片：墙上多选批量改分类（含置顶重指）·「删除分类」的两出口确认（两扇门共用一次，orphan 拿到搬空这条出路）· agent 方案卡的分类 target 轴（一行替十二行，含「哪种步骤装哪组延迟工具」那条踩过的坑）。为什么分类和集合的管理面天生不对称 |

### feature/knowledge-base/ — the sync server

| Doc | Status | What it settles |
|---|---|---|
| [remote-knowledge-base-feasibility.md](feature/knowledge-base/remote-knowledge-base-feasibility.md) | `research` | Can it be done, what blocks it, in what order. **§13–§19 have since shipped as `server/`** — the file's own status line predates that |
| [kb-admin-console.md](feature/knowledge-base/kb-admin-console.md) | `shipped` | Why the `/admin` console looks the way it does; TOML config, two separate credentials |
| [config-backup-plan.md](feature/knowledge-base/config-backup-plan.md) | `shipped` | 应用配置（供应商 / 模型 / Prompt / 偏好 + API Key）备份到服务端：信封格式、带 Key 必须加密、服务端为什么不解析它 |
| [sync-lore-ui-brief.md](feature/knowledge-base/sync-lore-ui-brief.md) | `shipped` | 同步与备份设置页重整（锚点卡 + 两张纸、唯一的连接入口）+ 知识库墙同步状态件：任务书与实现出入 |
| [kb-server-tray.md](feature/knowledge-base/kb-server-tray.md) | `shipped` | Windows 托盘启动器 `aiw-kb-tray`：为什么是同 crate 第二个 bin、进程内跑 axum、首启凭据弹窗、HKCU Run 键自启 |

### feature/ — single-doc subsystems

| Doc | Status | What it settles |
|---|---|---|
| [roleplay/](feature/roleplay/README.md) | `shipped` (Beta flag) | Interactive roleplay: transcript as asset, context layering, character memory, the narrator's isolation. 绑定粒度的返工（[11-lore-binding-lld.md](feature/roleplay/11-lore-binding-lld.md)）：主角正文常驻、勾中的特征常驻、其余照常自动注入；取材事实与首轮预估（[12-context-trace-plan.md](feature/roleplay/12-context-trace-plan.md)）：这一轮命中了什么、为什么，四种来源用**四种装订**而不是四种颜色分开；剧场「故事」模式（[14-story-mode-hld.md](feature/roleplay/14-story-mode-hld.md) / [15-story-mode-lld.md](feature/roleplay/15-story-mode-lld.md) / [16-story-mode-plan.md](feature/roleplay/16-story-mode-plan.md)）：独立故事容器、非线性时间线、多角三姿态互动、因果过滤私有记忆与零新增工具 schema 的故事旁白 |
| [translate/00-sakura-feasibility.html](feature/translate/00-sakura-feasibility.html) | `research` | Can SakuraLLM (日→中) be integrated, and where it lands. Twelve live tests against a local LM Studio — chunk sizes, degeneration, the glossary's real behaviour |
| [translate/01-execution-plan.md](feature/translate/01-execution-plan.md) | `shipped` (Beta flag) | The four PR slices, the six invariants, and why `top_p`/`frequency_penalty` belong to `StreamOptions` rather than `ConnOptions` |
| [pptx-plan.md](feature/pptx-plan.md) | `partial` (HTML Beta; P0–P5 implemented; native UI/approvals connected; Windows/other-font release validation pending) | Reading .pptx in Rust; shipped HTML export; §8 plans native editable PPTX; §8.7 records legacy regression evidence; §8.8 defines native v1 source; §8.9 records native layout/export, resource fence and Office font evidence; §8.10 defines six-layout capacities and native tables; §8.11 binds approvals to prepared native bytes; §8.12 adds native preview/export controls and records remaining release checks |
| [consistency-review-plan.md](feature/consistency-review-plan.md) | `shipped` | 一致性检查重设计：核对搬到统一运行时（助手的循环减写工具 + 两个收集器，子代理照装）、范围三档（全部 / 集合 / 条目）、核对重点经检索子代理展开、按预算切段并行（切段归代码）、引文在工具里校验、分配条而不是构成条；§15 记实现与方案的出入 |
| [consistency-review-ui-brief.md](feature/consistency-review-ui-brief.md) | `shipped` | 上面那份的 UI 任务书（设计稿 `22 一致性检查`）：四条张力——设置区在点开始那一刻折成一行、段条不画（段是日志里的工具行，结束后变成报告头的覆盖条）、停止住底栏、五张报告头靠统计行写法和覆盖条区分；文末记设计稿怎么答的与实现出入 |
| [billing/01-fee-groups.md](feature/billing/01-fee-groups.md) | `shipped` | 计费组（价格从模型行搬成可复用的组，三种计价模式）与两本用量账（项目 `.ai-writer/project.db` + 总账 `appDataDir/config.db`）：九条不变量、迁移为什么用 `fee_migrated` 而不是清零旧列、写模型行为什么必须自己盖这个章（1.76.1 修的 REPLACE 清标记）、老的 `price_cached_in` 的 0 为什么要迁成 null、备份 v3、厂商与搜索（自由文本、段序按首现、搜索连模型一起搜、版本号为什么不涨）、上游报价（信任边界在平台上、多次请求全报才加）、以及设计稿 05l 上的几个界面判断 |
| [docx/00-feasibility.md](feature/docx/00-feasibility.md) | `proposal` | 为什么「难的是读 docx，不是写 docx」；RTF / HTML-塞进-.doc / pandoc sidecar / Rust `docx-rs` 四条弃用理由；严格格式规格（公文级）的实测表达力，以及「校对规格表而不是校对产出」（§7） |
| [docx/01-agent-design.md](feature/docx/01-agent-design.md) | `shipped` | agent 产出 .docx（Beta）：四条不变量（模型只写 markdown · **格式是引用不是参数** · 三级来源纯函数解析 · Beta 关=工具缺席）、`export_docx` / `read_doc_format` 的工具形状、`DocxProposal` 卡为什么要显示格式来源、预设为什么落装机级 |
| [docx/02-ui-brief.md](feature/docx/02-ui-brief.md) | `shipped` | 给 Claude Design 的 UI 任务书（自包含）。设计稿已回（TURN 1，1a–1n），实现出入记在 01 的 §11 |
| [docx/03-header-numbering-ui-brief.md](feature/docx/03-header-numbering-ui-brief.md) | `shipped` | 补稿任务书（设计稿 `05h Word 排版格式（三）Word Format C`，已回并对齐）：三期做进抽屉、稿上还是「三期」占位卡的两组——标题自动编号（是 H1–H4 表的第七列还是自己一组 / 「不要手写序号」的分量）与页眉页脚（依赖行是出现还是虚线 / 「留空就一行都不发」住在哪 / 纸样画不画页码 / 奇偶页是规则不是字段），加上抽屉之外三处看不见它们的地方（列表与审批卡摘要 / 读取模态不读这两组 / 助手改不动）；含数据边界与不要做 |
| [xlsx-export-plan.md](feature/xlsx-export-plan.md) | `shipped` (Beta flag) | agent 产出 .xlsx（PR #394）：一张 markdown 表格 = 一个工作表，**数字必须是数字**（前导零 / 15 位以上 / 带单位一律留成文本，百分数存分数）；生成放 Rust 而 docx 放 TS 的同一条规则（方言不过界，D1）；工具预算 +274 与「为什么不走延迟装载」（§9） |
| [latex-pdf-plan.md](feature/latex-pdf-plan.md) | `proposal` | 用 LaTeX 排版出 PDF：为什么中间产物是**确定性转录**而不是「复制 md 再让模型改标记」（`%` 会静默吃掉半行中文）；正文/版式分家成两个文件，因此重转录不丢版式；**文字流不变式**把「不走形」变成纯函数判定；`compile_latex` 作为验而不写的工具（Missing character 必报）；为什么它不该是一个 `SubAgentKind`；pandoc / Typst / WASM-TeX 三条弃案 |
| [image-generation-plan.md](feature/image-generation-plan.md) | `shipped` | Generation/editing as the `imagegen` subagent |
| [image-route.md](feature/image-route.md) | `shipped` | 出图接口的**声明值与有效路线**：有效路线只由 `effectiveImageRoute` 一个函数给出（声明了用声明值，没声明按模型当前线路的协议族推，推导表是 `Record<ProtocolFamily, …>`），客户端、生图弹窗、抽屉的异步开关 / `asyncTask` 留存 / 改图与尺寸预填、「将发送」全部经它读；`chat` / `comfyui` / `ark` 永不被推出，所以对它们声明值 ≡ 有效路线由类型保证。为什么不只改推导规则（第 1 轮的回归）、为什么不把有效路线存进库 |
| [import-images-plan.md](feature/import-images-plan.md) | `shipped` | 导入 PDF/docx/pptx 时抽取内嵌图片（PR #389/#390/#392）：`ConvertResult` 接缝、pdfjs opList 抽取 + y 坐标定位、落 `assets/<文档名>/`；去重/装饰过滤/扫描件三个决策，矢量图明确不做；实现出入（mammoth 双 key 输入等）在 §8，pptx 的 Rust 侧抽取在 §9，pdfjs 为什么改走 legacy 构建（WebView2 < 140 的 `toHex`）在 §10，pdfjs 为什么改走 legacy 构建（WebView2 < 140 的 `toHex`）在 §10 |
| [video-input.md](feature/video-input.md) | `shipped` | 对话里 `@` 一段视频给声明了「视频输入」的模型（Chat Completions，按平台判定：百炼、智谱、火山方舟 Coding Plan 收，没测过的平台不发）：不加工具、芯片上标 ≈token、模型行声明 fps；每条消息 1 段、历史里只留最新 1 段、读字节前先查 15MB 上限；实测的时长下限 / data URI 上限 / token 与 fps 表和估算公式 |
| [image-normalize-plan.md](feature/image-normalize-plan.md) | `partial` | 入模图片规范化：超 4096 长边的图在**发送前**降采样（已发），HEIC 转码**明确不做**（LGPL，§3.0）。为什么阈值是 4096 而不是 2048、为什么没有 per-provider 上限表，以及三个读图函数按去向分开的理由 |
| [asr/00-research.md](feature/asr/00-research.md) | `research` | 音频转写（千问 / DashScope 录音文件识别）：临时上传 → 异步任务 → 轮询 → 结果 JSON 四步实测走通；两代 filetrans 模型请求 / 结果形状的差异表；落点照翻译 Beta（专用模型不进对话候选、`asr` 子代理档位、右键 + L2 工具两个入口）；探测脚本在同目录，真实结果夹具在 `src/lib/asr/__tests__/fixtures/` |
| [asr/01-execution-plan.md](feature/asr/01-execution-plan.md) | `shipped` (Beta flag, PR #514) | 五个开放问题的默认落定（只做异步、右键先确认、热词先测、默认 qwen-audio-3.0、时间戳开 / 分离关）、六条不变量、四片分片（PR 4 热词未做）；为什么**不**从 `image.ts` 抽轮询循环 |
| [asr/02-ui-brief.md](feature/asr/02-ui-brief.md) | `shipped` (设计稿 `02f`) | 任务书原文 + 设计稿的答复（五个张力、货币开放问题）+ 实现出入：确认条就地长在行下而不是浮卡、busy 走面板级条、审批卡批准后不在卡内变进度 |
| [comfyui-plan.md](feature/comfyui-plan.md) | `shipped` (Beta flag) | 本地 ComfyUI 作为第五条出图路由：一个 Model = 一张导出的 API 格式工作流，占位注入而非构图；参考图/图生图走 LoadImage 槽位，edit 能力从图推导；人设校准循环（清单 → vision 评审 → 修正重试，历史最佳兜底） |
| [html-artifact-plan.md](feature/html-artifact-plan.md) | `shipped` | AI-authored `.html` deliverables and their in-app preview |
| [library-plan.md](feature/library-plan.md) | `shipped` | 文库: book-spine ordering, per-collection resources；第四期（2026-09-24）改为作者挑选——成员表进 `outline.json`，续写只在文库里找 |
| [file-panel-pin-ui-brief.md](feature/file-panel-pin-ui-brief.md) | `shipped` | 「最近打开」加固定：**固定＝换节住**（两个小节，不是行上的标记）· 「清空最近」长在它清的那一节的标题行里（于是「全部都被固定」的禁用态根本不存在）· 一行只留一个有状态的图标。含与设计稿 01a 的七处出入，以及「撤销把 per-project 偏好的回收推迟到窗口关闭」那条时序 |
| [file-panel-redesign-brief.md](feature/file-panel-redesign-brief.md) | `shipped` | 「文件」面板重做 —— 给 Claude Design 的任务书（请求新开 `17 文件面板 Files Panel`）：顶部四层吃掉 216px · 工具栏 7 个图标在最窄档只有 116px 可用 · 悬停/多选/当前打开三态同底 · 一行 28px 里五样东西互相打架（章数一 hover 就消失）· 拖拽与剪贴板九种记号各自为政 · 「全部折叠」落在哪。含**数据边界**清单（节点只有 `{名字,路径,是否目录,子节点}`），防止设计出画不出来的东西。**文末是实现记录**：设计稿的主干决定（选中＝左槽 3px 赭石，赭石淡底只给「当前打开」）、落点表、与设计稿的十处出入，以及「容器查询不改变特异性，密度档必须写在文件末尾」那条实测 |
| [global-search-ui-brief.md](feature/global-search-ui-brief.md) | `shipped` | ⌘K 升级成全局搜索（文档 / 条目 / 当前文档正文，↵ 直达并让文件树自动定位；条目改去知识库墙而不是在编辑器里开 index.md；假前缀要么真做要么删）+ 文件树工具栏常驻「定位当前文档」按钮（动作已有三个入口，缺的是常驻按钮）。含需求梳理、数据边界（跨文档全文搜索本期不做）与给 Claude Design 的任务书（请求新开 `21 全局搜索`） |
| [file-tree-collapse-all-brief.md](feature/file-tree-collapse-all-brief.md) | `shipped` | 文件树工具栏加「全部折叠」：为什么**不能靠清空 `expandedDirs`**（默认值是 `stored ?? depth === 0`，清空会让顶层回弹成展开）· 为什么必须是一次 set · 折叠后选区要收敛到可见行（否则「删除 5 项」会出现在屏幕上只剩 1 项的时候）· 不做切换态 / 不做「全部展开」的理由。设计稿推翻了「不做切换态 / 不加快捷键」两条，都对（记在文首） |
| [file-tree-picture-folder-brief.md](feature/file-tree-picture-folder-brief.md) | `shipped` | 文件树认出「图片目录」（`images/` `截图/` …）：**不能复用 `assets` 种类**——它背后挂着失配判定与「重新关联」，会给作者自建的目录改名并改写无关文档的正文；改为新增只管外观的第七种 `pictures`。判据是**内容优先、名字兜底**（名单永远不全，而一个叫 `images` 却装章节的目录错标比漏标更糟），并写明「宁可漏标不可错标」那一处让步 |
| [file-tree-folder-note-brief.md](feature/file-tree-folder-note-brief.md) | `shipped` | 目录说明 `index.md` 的界面侧（2026-09-22）：设计稿 `17 文件面板` TURN 2 屏 2a/2b/2c/2e/2f/2z。主干：**说明行与章节行只差一枚图标（`NotebookText`）和右列一个词（说明 / NOTE）**，作者那一档灰、行上不显示 status；分组菜单「造」格第四项**一槽两标签**（`NotebookPen`，新建目录说明并交给助手 / 让助手更新目录说明）；点击链 = 写模板 → 树 → 编辑器 → 抽屉对话页里一条普通用户消息 → 整篇重写批准卡；知识库墙分类头「让助手写分类说明」一词覆盖两义，另提案筛到分类时显示说明摘要（唯一要新读盘的一处）。含数据边界清单、模板与提示词中英两套、落点表 |
| [topbar-doc-actions-brief.md](feature/topbar-doc-actions-brief.md) | `shipped` | 顶栏的文档动作：关闭文档、按文档类型出现的动作、窄窗时让位的顺序（设计稿 `01e`，TURN 1）。三处与稿子的出入记在文内 |
| [prompt-snippets-ui-brief.md](feature/prompt-snippets-ui-brief.md) | `shipped` | 提示词库（快捷片段）：右键存入、模型选择器同款的取用浮层、设置页重做，以及五件明确没做的事 |
| [model-catalog-plan.md](feature/model-catalog-plan.md) | `living` | 内置与用户模型包的格式、覆盖顺序和在线同步 |
| [model-drawer-redesign-brief.md](feature/model-drawer-redesign-brief.md) | `shipped` | 「模型」编辑抽屉重做（设计稿 05c → `ModelDrawer.tsx` + `ModelDrawerBits.tsx`）：按「有没有值」折叠 · **虚线 ＝ 什么都不发** · 实测值 vs 手填值（新增 `probedContextSize` / `probedMaxOutput`）· 两级提示 · 「将发送」用适配器自己的 body 函数算 · 列表行的声明标记。含任务书原文（24 个参数的数据边界表）与七处出入——最要紧的一处：结构化输出「自动」在未识别的模型上是 JSON 模式而不是设计稿写的「关闭」，摘要按真实解析显示 |
| [channel-model-route-plan.md](feature/channel-model-route-plan.md) | `shipped` | 「供应商与模型」重构为 **渠道 × 模型 × 线路**（界面词随之改为「渠道」）：渠道 = 一把 key + 一个平台（每个协议族一条线路），模型挂当前线路，思考 / 最大输出 / 结构化 / 温度按「模型×线路」各一份，服务端工具的授权挂模型、拼写由平台画像按「平台＋协议＋模型 id」决定。§11 P0（平台画像，修掉 `openai_compat` 一律发千问字段的缺陷）；§12 P1–P4（线路表与先选平台、模型切线路与差异卡、合并同一渠道 + 配置备份 v2、选择器线路签与同名提示），含与方案的出入：线路存成两个 JSON 列而不是两张表、旧列永远存当前线路、`providerFor` 是新接缝；§5.1.2 专用接口未做 |
| [settings-ai-tabs-ui-brief.md](feature/settings-ai-tabs-ui-brief.md) | `shipped` | 设置页「AI 配置」分组新增「实验室」（七个 Beta 开关从通用搬来）与「上下文与记忆」（图片最大长边搬来，且是将来知识库预算 / 默认最大输出 / 前情提要模型的家）：给 Claude Design 的任务书（请求新开 `18 设置 · AI 配置`）+ 两片 PR 的实施计划，含「Word 开关翻动时导航里的排版格式要即时出现」那条现有漏洞 |
| [markdown-colors.md](feature/markdown-colors.md) | `living` | Markdown 配色、界面配色与排版的独立选择及旧主题兼容 |
| [theme-system-plan.md](feature/theme-system-plan.md) | `shipped` (S1–S4) | 主题系统：令牌分三层（刻度 / 核心契约 37 个 / 其余 176 个**默认从核心推导**，内置两套的 139 个手调值原样保留），`@layer` 五层写死级联，`data-scheme` 承载明暗、`data-theme` 只是钥匙；外观主题 = 只声明令牌的 CSS 文件、排版主题 = 只作用于 `.md-body` 的 CSS 文件（Typora 的 `theme.css` + 同名文件夹约定，元数据是 `--theme-*` 自定义属性）；校验用浏览器自己的 `CSSStyleSheet` 遍历、越界规则丢弃并计数；导出改从注册表生成调色板。S1 已落地并附「`var(--x)` 必须解析到清单」的悬空引用守卫（首次运行就抓到三处）；S2 已落地：`appDataDir/themes/*.css` 扫描 / 校验 / 安装、`app:themeLight/Dark`、设置页两条带 + 三种坏卡 + 作者三动作、导出调色板改生成；S3 已落地：`--theme-kind: markdown` 的 `.md-body` 围栏校验、项目级 `.ai-writer/themes/`、沙箱 iframe 样张、资产内联成 `data:`（不走 `ai-writer-asset:`）、导出带文件自己的 CSS；S4 已落地：设置页开着时监听主题文件夹、坏主题的理由改成代码 + 中英句子、简写回收、样张与导出跟字体方案 |
| [theme-system-ui-brief.md](feature/theme-system-ui-brief.md) | `shipped` (设计稿 `05i 主题 Themes` 已回；S2–S4 实现落点记在文首) | 上面那份的 UI 任务书：五条张力——「跟随系统」是一对主题、三种来源并排不分组、坏主题不弹窗（三种坏法三种卡）、两种卡两种样张（令牌画的迷你窗口 / 隔离小窗里的一页文档）、「导出当前主题为文件」是唯一的上手路径。文首记设计稿的十二条决策与对方案的两处改动 |
| [downloadable-fonts-plan.md](feature/downloadable-fonts-plan.md) | `shipped` `unverified`（Windows / Linux） | 可下载字体方案 **鸿蒙黑体 / MiSans**（设计稿 `05n`）：字体栈在构建期写进 `tokens.css`，只有字节是运行期的，没下载时自然落到黑体栈；字节经窄协议 `ai-writer-font:` 按 `unicode-range` 懒加载（先按字面判定路径再碰磁盘、ACAO `*`、异步）；开发期锁定表钉住 420 个文件的大小与 sha256，源只送字节（鸿蒙在 npmmirror 上 403）；`.part` 改名、`faces.css` 存相对名、完成标记最后写；「选了」（偏好）与「有了」（磁盘）分开，焦点同步只看不下载；导出 .html 不带字节 |
| [theme-second-set-ui-brief.md](feature/theme-second-set-ui-brief.md) | `shipped` (设计稿 `05j 第二套主题 Second Theme` 已回，TURN 1；实现＝方案 §13 的 S5) | 第二套外观主题 **石 / 墨**（设计稿的「石墨 Graphite」：冷灰中性 + 青黛强调）的任务书与落地记录。它同时是推导层的验收——两张卡只写 37 个核心令牌、一个手调都没有，所以设置页、知识库分类点、同步风险条全部由 `tokens.derive` 算出来；实测六色分类比手调的纸 / 夜分得更开（ΔE 石 0.069 / 墨 0.047 vs 纸 0.073 / 夜 0.025）。`tokens.theme` 因此长出第二种块：**不是基底的内置主题在这一层写核心**，`contract.ts` 把核心从 `derived` 里减掉 |
| [code-structure-plan.md](feature/code-structure-plan.md) | `shipped` | 源码结构整改（2026-09-19 审查）：4 组循环依赖（24 个文件）→ 0、`lib → stores` 7 个文件 → 0、store 间 61 处动态导入 → 17（理由写在守卫里）、三个 3000+ 行的文件拆到 1500 行以下——P0–P7，§3 前后对照，§7 记偏离，`layering.test.ts` 守着。**§9 是整改前 → 整改后的位置对照表**：写在整改之前的设计文档不重写（重写会把设计记录改成假的），只在开头挂一行「位置注记」指回这张表 |
| [terminology-calibration.md](feature/terminology-calibration.md) | `shipped` | 2026-08 词表校准的执行记录：六个批次各改了哪些键（A 知识库 · B 前情 · C 撞车词 · D 英文歧义 · E 图片 · F 系统提示词）、护栏怎么加上的、文档侧执行表、落地后的全库复审。今天的词表在 `reference/terminology.md` |
| [ui-landing-records.md](feature/ui-landing-records.md) | `shipped` | 没有自己 brief 的界面落地记录（知识库设计稿 03a/03b 的 v1/v2 轮次：各 AI 弹窗对齐清单、有意不做的、680→760 页脚实测等），2026-09 从 `design-system.md` 移出；今天的规则仍在 `design-system.md` |
| [path-spelling-plan.md](feature/path-spelling-plan.md) | `shipped` `unverified` | Normalise at the door, one spelling app-wide. §6 needs a real Windows machine |
| [web-access-plan.md](feature/web-access-plan.md) | `research` `stale` | 局域网 Web 访问：桌面进程里嵌 axum、前端 transport 三态、绝对路径不上网线、API key 不下发浏览器。结论仍成立，但数字基于 v1.17.0——文首有复核表 |

## issues/ — open and unconfirmed

| Doc | Status | What is open |
|---|---|---|
| [review-790-799.md](issues/review-790-799.md) | `open` | Review verification, shipped fixes, rejected claims and remaining retrieval/cache/UX follow-ups |
| [thinking-verification.md](issues/thinking-verification.md) | `open` | Thinking support is implemented and unit-tested across three families, but unit tests prove *what we sent*, not *what the endpoint did*. MiniMax-M3 cleared part of §2.6; the rest stands |
| [css-modules-global-keyframes.md](issues/css-modules-global-keyframes.md) | `fixed` | CSS Modules 哈希化 animation-name、global.css 的 keyframes 悬空 —— 40+ 处入场/spinner 动画从未播过。已切 LightningCSS（`cssModules.animation: false`）修复；待一轮真机目检 |
| [css-module-dangling-class.md](issues/css-module-dangling-class.md) | `fixed` | `styles.foo` 指向 `.module.css` 里没有的类时会拼出字面量类名 `"undefined"`，元素一点样式都没有，三道门禁全绿。全库 11 处已清：九处是从未存在过规则的死类名，一处（`FeeGroupDrawer` 的 `.input` / `.unset`）是真缺陷——从 `ModelDrawer` 复制时抄错了模块前缀，修法与「为什么不借 `settingsCommon`」在文内。已上 AST 门禁 `cssModuleClassRefs.test.ts`，零误报怎么做到的、为什么不生成 `.d.ts`，同文 |
| [motion-enter-only-hidden-tab.md](issues/motion-enter-only-hidden-tab.md) | `clarified` | 「enter-only 的 keyed `motion.div` 在 reduced-motion 下停在 `initial`」是**测量产物**：预览面板标签页 `visibilityState === 'hidden'`，rAF 不派发。代码无缺陷，实测读数与正确的验动画方法记在文内 |
| [sync-execution-review.md](issues/sync-execution-review.md) | `fixed` | 同步执行器审查：拉取前本地目标复核、绑定服务器身份校验、唯一备份文件名（均已修复并补齐测试） |
| [asr-currency.md](issues/asr-currency.md) | `open` | 转写按人民币计费，却写进了 `cost_usd` 列：用量页合计是两种货币的和。两条出路（用量表记货币 / 设置里定汇率），作者定为不急的待办 |
| [tiered-pricing.md](issues/tiered-pricing.md) | `open` | 千问按输入长度分档计价（顶档 3×），平价 `priceIn/Out` 表达不了；显式缓存写入价同缺。只失真成本统计，典型任务不跨 256K 门槛，故仅留档 + 设计草案 |
| [volcengine-files-api.md](issues/volcengine-files-api.md) | `open` | 火山方舟 PDF 只走 base64 内联（<50MB），厂商推荐的 Files API / `file_id` 与 `file_url` 未支持；套餐 key 没有 Files API（`/api/plan/…/files` 全 404、`/api/v3/files` 401，2026-09-23 复测），只对按量 key 有意义——而按量线路整条都未实测；`file_url` 套餐三面都通但要公网 URL，对本地文件无用。前提是一把按量 key |
| [video-capability-per-platform.md](issues/video-capability-per-platform.md) | `fixed` | 能力判定 C4：视频输入原先按协议族放行（① 族任何平台），而 `video_url` 是厂商扩展。2026-09-28 补测（landscape §7 第十九个样本）后按平台落地：百炼 ×2、智谱、火山方舟 Coding Plan 收；DeepSeek、xAI 拒；OrcaRouter 的 Gemini 静默丢弃；没测过的不发，中继照发。遗留：OpenAI 官方与火山方舟按量付费的样本、火山方舟的 fps、按平台估 token |
| [relay-claude-channel-gating.md](issues/relay-claude-channel-gating.md) | `open` | 中转站上 Claude 的能力裁决。按上游裁决已做（作者在渠道上配前缀 → 上游，内置画像，capability-gating-plan §8.11）；仍未决的是 New API 的 ①→④ 转换层：① 面对所有上游都丢 `response_format`、`reasoning_effort: "max"` 等于不想，只有一台 New API 的样本，先补样本 |
| [anthropic-temperature-thinking-off.md](issues/anthropic-temperature-thinking-off.md) | `fixed` | 能力解析账本 B6：④ 族上 `minimax` / `doubao-switch` 设为「关闭」时线上真关思考，温度却仍按「类目不是 off 就在想」不发。两家实测结论相反（2026-09-28）：火山方舟关思考时温度生效但 `0` 等于没发，MiniMax 收下但不理会，开思考时两家都 200 而不收敛。按类目落地（LLD §9.11）：只有 `doubao-switch` 关闭时发温度，抽屉说明 0 等于没填 |

---

### Which doc owns a fact

One topic, one place; everywhere else carries a sentence and a link. Two copies of a fact drift, and the stale one still reads as authoritative — the 2026-09 review of `reference/` found the pack section, the billing modules, pptx/xlsx and the streaming notes each told twice, with the copies already disagreeing (`DEFAULT_TASKS` missing a task, Anthropic's JSON mode, the pptx entry points).

| Where | Holds | Not |
|---|---|---|
| `AGENTS.md` | Commands, hard rules (one line each), the map | Implementation detail, numbers |
| `reference/codemap.md` | Per-directory: module split, invariants, why-not-the-other-way. Anything true of one directory | Design history |
| `reference/architecture.md` | Mechanisms that span directories (schema, context assembly, key storage, CSP, …) | A directory's own file list or command list |
| `api/` | What a wire sends and accepts | This app's file names and choices (its README says so) |
| `feature/` | Design rationale, measurements, version history — and, for a subsystem with its own dossier (billing, docx), its module table | Restating `reference/` |

## Adding a doc

1. **Pick the folder by kind**, not by how finished it is. A plan that has shipped stays in `feature/`; it does not migrate.
2. **State the status in a blockquote under the title**, opening with a token from the table above (`> 状态：\`shipped\`——…`), then the nuance a token cannot carry — which phases, which PRs, what is still open. `src/lib/__tests__/docStatus.test.ts` holds the opening token to the vocabulary, keeps `open` / `fixed` / `clarified` inside `issues/`, and checks that this file's status column starts with the same token as the doc it links.
3. **Add a table row here or in a linked subsystem README.** Keep a row here for each subsystem so readers can reach every guide without duplicating the entire subsystem index. Stage new files before running [docLinks.test.ts](../src/lib/__tests__/docLinks.test.ts). It checks that tracked Markdown under `docs/` is reachable through the indexes and validates relative file links and images there and in the root README and AGENTS guides. It skips external URLs and does not validate heading anchors.
4. **Link it from `AGENTS.md`'s Detailed References only if it must be read before touching code.** `AGENTS.md` is the shared project instruction entry point; a `proposal` does not earn that seat.
5. **Cite it from the code** where the reasoning matters — `see docs/feature/lore/lore-facet-plan.md`. Those citations are the reason paths here are treated as an interface, not as filing.
6. **Cite source by name, never by line number.** `configDb.ts` 的 `defaultImageCaps`, never that path with a line number stuck on the end. Line numbers rot silently and keep looking valid: of the 346 `文件:行号` citations this tree carried in 2026-09, only 80 still landed on the right line. `src/lib/__tests__/docSourceRefs.test.ts` holds the line shut for `docs/` and for source comments; `design/` and `plans/` are outside it on purpose — they are dated records, and the coordinates in them were the scene at the time.
