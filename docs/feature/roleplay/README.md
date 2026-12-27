# 互动式角色扮演创作

> **状态：`shipped`——已实现**（Beta 开关后面，Settings → AI 配置 → 实验室），含角色记忆。
> UI 设计稿：claude.ai/design 的 `04a 扮演 · 主界面 Roleplay A.dc.html`（TURN 1，1a–1i 九屏）；
> 记事本面板设计稿里没有，是按现有视觉语言自己定的，理由见
> [05-implementation-notes.md](05-implementation-notes.md)。

让作者以第一人称走进自己写的条目里，和笔下的角色直接对话。每个角色有自己的长期记忆（约定 / 待办 / 事件 / 关系），聊多久都不会忘；再由一个能看见全场的「旁白」和作者讨论故事、把精彩的互动梳理成正文。

## 文档

| 文件 | 内容 | 什么时候读 |
|---|---|---|
| [01-overview.md](01-overview.md) | 概要设计：是什么 / 不是什么、**三条不变量**、架构总览、磁盘布局、五个决策、被否掉的五个方案 | 动手前必读 |
| [02-design.md](02-design.md) | 详细设计：模块清单、数据模型、transcript 格式、上下文装配、preset、旁白工具、并发、测试点 | 写代码时对照 |
| [03-plan.md](03-plan.md) | 执行方案：6 个 PR 的切分、逐条验收标准、风险清单、回归重点 | 排期和 review 时 |
| [04-ui-brief.md](04-ui-brief.md) | 给 Claude Design 的自包含设计任务书 | 做 UI 时 |
| [05-implementation-notes.md](05-implementation-notes.md) | **实现记录**：这一轮做了什么、与设计的差异、新增令牌、验证到哪一步 | 接着往下做之前 |
| [06-scene-and-memory-area.md](06-scene-and-memory-area.md) | 转场与记忆区：为什么不需要「场」这根轴、沉降规则、前情由角色自己写 | 改转场 / `lib/roleplay/area.ts` 前 |
| [07-area-ui-brief.md](07-area-ui-brief.md) | TURN 2 的 UI 任务书（转场与记忆区），自包含 | 做记忆区 UI 时 |
| [08-verification-checklist.md](08-verification-checklist.md) | 给作者试用的验证清单——**问法比条目重要** | 交给作者试之前 |
| [09-runjob-refactor-lld.md](09-runjob-refactor-lld.md) | `runJob` 的历史准备路径抽进 `lib/roleplay/run.ts`：只动形状，不动行为 | 改 `runJob` 的排序前 |
| [10-memory-system.html](10-memory-system.html) | **记忆系统全景图**（浏览器打开）：五张图讲清哪三块永不出上下文、压缩在什么时刻按什么阈值触发、角色私有记忆的四个刷新时刻、转场沉降与记忆区检索 | 想一次看懂记忆系统时；改 `context.ts` / `memory.ts` / `compact.ts` 之前 |
| [11-lore-binding-lld.md](11-lore-binding-lld.md) | **绑定与自动注入的粒度**（`shipped`）：主角条目正文常驻、勾中的特征常驻、**其余照常自动注入**——账本下沉到特征级、`selectLore` 的 `coreDone` / `excludeFacets`、四片 PR 与逐条验收 | 改绑定语义、`selectLore` 的入参、或 `lib/agent/compact.ts` 的注入账本之前 |
| [12-context-trace-plan.md](12-context-trace-plan.md) | **取材事实**（`shipped`，含设计稿 04c 的界面）：每一轮命中了哪些条目/特征、被什么关键字激活、什么没进去；以及首轮发送之前的**预估**（`history` 还是 null 时构成条只画得出工具 schema）。含「常驻与本轮为何必须分栏」「记忆区为何不能并栏」「`BoundContent` 为何长出第二个字段」 | 改 `lib/roleplay/trace.ts` / `traceView.ts`、`components/roleplay/TurnTrace.tsx`、`ContinueOutcome` / `SeedOutcome` 的出口、或 `checkBindings` 的跳过条件之前——**四种装订的口径在 §7.1，三句不能混的话在 §7.2** |
| [13-scene-memory-and-narrator-archive-plan.md](13-scene-memory-and-narrator-archive-plan.md) | **场次记忆与旁白归档**（`shipped`）：作者预期与实现的七处差异，其中两处语义装反——「另起一场」实际没丢弃任何东西、`none` 身份是陌生人而非导演。含**场次地址 `<agentId>#<N>`** 的定义、`MemoryRecord.scene` 这一个字段为何同时是三条需求的地基、六片 PR 的切分与逐条验收、以及八条「不做什么」的围栏 | 改 `sceneTools.ts` / `conversationTools.ts` / `newSession` 的分拣分支 / `AuthorPersona` / `renderMemoryBlock` 之前——**「另起一场」＝作废、废弃场次默认不可见、记忆区只走显式读路径，这三条在 §2/§3** |
| [14-story-mode-hld.md](14-story-mode-hld.md) | **故事模式 HLD**（`shipped`）：独立故事容器、可选公共知识、多角色建档、非线性时间线、三姿态切换、受限自主互动与四重结构隔离记忆 | 改故事模式顶层架构、公共/私有知识边界或时间线因果不变量之前 |
| [15-story-mode-lld.md](15-story-mode-lld.md) | **故事模式 LLD**（`shipped`）：磁盘目录、极性投影、`[@角色名]` 路由器、`runSceneOrchestration` 状态机、多角色前情沉降、`storySceneReader` 与记事本适配器 | 改 `lib/roleplay/story/*` 或 `storyRoleplayStore` 持久化文法与编排状态机之前 |
| [16-story-mode-plan.md](16-story-mode-plan.md) | **故事模式实施计划**（`shipped`）：PR0–PR6 切片、验收标准、十个跨模块回归暗坑与真机端到端验收清单 | 复盘切片验收或追踪回归防线时 |

## 一分钟版本

**能复用的**：agent 运行时（`runAgent` 只吃 `messages + preset + toolContext + 回调`，完全解耦）、lore 命中与钉住（`selectLore` 的 pinned/auto 两条路本来就是一个函数的两个入参）、会话序列化、折叠压缩、`@` 注入、审批卡、执行日志。**`lib/agent/*` 一行不改。**

**要新建的**：`lib/roleplay/`（领域逻辑）、`stores/roleplayStore.ts`（多会话 + 并发闸）、`components/roleplay/`（UI）、registry 里 3 个记忆工具 + 5 个只读 scene 工具。约 4650 行。

**四条不变量**（违反任何一条，功能就退化成聊久了会失忆的玩具）：

1. **`transcript.md` 是资产，wire history 是缓存。** 前者只追加、永不删；后者可压缩、可丢、可从前者重建。
2. **绑定内容和记忆块进 prelude 的独立消息，永不进 seed 块。** `buildCompactedHistory` 只丢 `seedContext` 和旧 summary，`trimHistory` 只动 tool 结果和图片——所以放对位置就永久存活，**不需要给压缩加白名单**（已核对代码确认）。
3. **旁白读的是别人的 transcript / memory，永远不是别人的 wire history。** 隔离是结构性的，不靠 prompt 约定：扮演 agent 的工具集里根本没有 scene 工具。
4. **记忆是记录，不是摘要。** 摘要有损、会被再压缩，回答「之前大致发生了什么」；记忆只增改不删、恒在 prelude，回答「现在有哪些还在生效的约定 / 待办 / 关系」。一条约定被折进摘要，三轮后就变成「他们聊了一些计划」。

## 五个已定的决策

| # | 决策 |
|---|---|
| 1 | 旁白用**工具式**读取（列表 / 按轮号读 / 全文检索 / 读摘要），不用注入式 |
| 2 | 落盘 `.ai-writer/roleplay/`，**不用 `chat_sessions` 表**（那张表只保留最新 5 个会话，会吃掉作者的创作） |
| 3 | 「把对话写进正文」**复用现有的 `create_chapter` / `append_file` / `propose_edit`**，不新建写工具 |
| 4 | 并发上限 3，实现为信号量而非硬编码分支 |
| 5 | 每个 agent 独立选 / 切模型；子代理（识图、联网）沿用全局设置——但有个 `routeTools` 的坑，见 02-design §8 |
| 6 | 记忆的注入块**只在四个时刻刷新**（播种 / 压缩后 / 恢复 / 作者手动），绝不在写入的当下刷新——见 02-design §5.5 |

### 角色编辑器与已确认的交互原型

工作台入口为 `#role-editor`。编辑已有角色时，模型选择器固定在顶栏，允许指定模型或跟随全局。正文默认打开记事本，将新增、修改记录放到一次操作可达的位置。宽屏展示肖像档案，窄屏收为身份摘要，保留顶栏和保存入口。

正式应用在扮演抽屉内切换对话与编辑页，只保留外层遮罩。宽窗保留花名册，窄窗把整块内容区留给编辑；身份摘要和模型选择放在编辑顶栏。从记事本浏览长期记忆时，沿用同一内容区，返回后继续编辑。退出角色编辑时保留对话位置，未保存的修改由同一个离开确认处理。

绑定条目拥有独立浏览空间。搜索覆盖集合名、条目名与特征名，还可限定集合、只看已绑定，再逐条展开选择正文或特征。主角正文常驻。扮演设置集中主角条目、记忆区和指令。此次评审以已有角色为范围，所有保存与撤销均作用于内存示例。

#### 2026-12-04 功能对照（编辑已有角色）

核对依据为当前仓库的界面入口及其调用的 store。表中「原入口」是正式应用接入这次重排时的验收位置。「示例」项可在工作台操作，数据仅在本次预览内有效。正式编辑器直接使用当前项目的知识库、角色与模型配置；应用主题通过既有的颜色、排版及焦点令牌生效。

| 功能 | 原入口 | 设计去向及验收点 |
| --- | --- | --- |
| 创建、编辑、取消与类型 | RoleplayPanel、AgentComposer | 本原型演示编辑已有角色。类型在编辑时锁定，设置页可更换主角；模型可跟随全局；扮演指令可编辑。新建时选角色或旁白，旁白无主角和记忆区，继续使用原入口。正式接入时，保存后关闭，取消退出并丢弃草稿。 |
| 绑定与解绑定 | AgentComposer | 独立页签保留分类、搜索、整条、正文、单段特征、已选清单和用量估算，新增集合筛选。整条与正文共用一份绑定，特征单独勾选。主角正文常驻；失效绑定也要能从清单移除。原型估算使用示例值。 |
| 记忆区归属 | AreaPicker | 设置中可搜索、新建、继承、查看占用并禁止选择其他角色占用的区。正式接入时还要呈现条数、上任角色、最后场次及历史角色无绑定时的提示。 |
| 转场 | AgentComposer、SceneTransition | 固定功能区左侧「转场」进入选择，模型继续可见。接续可填写侧重、预览并编辑前情和关键字、重新生成、跳过前情或封存。另起一场将本场标为作废，可清空更早记忆。空场禁用接续。示例使用固定前情；真实生成的等待、取消、失败重试与存档由原流程承担。 |
| 删除 | AgentComposer、roleplayStore.removeAgent | 固定功能区「删除」显示角色名和备份去向，确认后移出示例花名册。恢复预览仅用于重复评审。正式删除会停止运行、清队列和草稿、更新花名册，并尝试将角色目录移入项目备份。 |
| 记事本 | RoleplayChat、MemoryPanel | 编辑器增加直达入口。约定、待办可兑现；记录可作废或重新生效。正式对话页保留按轮跳转、旧场来源、已了结折叠、记忆变更刷新、进入长期记忆区。 |
| 长期记忆 | AreaBrowser | 原入口。搜索条目和关键字，查看来源及归属，手写、编辑、删除记忆和维护关键字；与项目知识库分开。 |
| 花名册与状态 | RoleplayPanel、RoleplayRoster | 原入口。无项目、空花名册、新建与选择、搜索、角色与旁白分组、头像、未读、绑定过时、主角缺失、并发槽位与排队。 |
| 对话与作者身份 | RoleplayChat、ScriptText | 原入口。全局或单角色身份，可选导演、陌生人、自定义或知识库人物；剧本行格式、选区、引用与图片、提示词、子代理开关、发送、停止、重试、排队取消与提前、折叠旧轮、回退重说。 |
| 模型、取材与诊断 | RoleplayChat、TurnTrace | 原入口。对话内切换模型、查看或刷新绑定、首轮预算、上下文圆环与压缩、执行日志、逐轮核对常驻/命中/记忆区/引用/未纳入原因，保留解绑定、改绑定和提高预算操作。 |
| 存档与前情 | RoleplayChat、ArchiveViewer | 原入口。查看封存场次及作废标记、逐场读原文、从场首查看或修改前情。 |
| 角色与旁白权限 | lib/roleplay/presets、conversationTools、sceneTools、roleplayStore | 原运行时。角色读取自己的互动与记忆，旁白可跨角色查有效场次、摘要和场记并提出写入正文；继续沿用审批、实验室及分发开关。 |

正式编辑器保留记事本原有的逐条保存方式，避免保存角色设置时以旧快照覆盖互动中新写的记录。主角、额外绑定、模型、记忆区与扮演指令在保存角色时一起提交，读取指令或切换记忆区失败时保留编辑内容供重试。转场在本场归档成功后收起；失败时恢复本次更改的记忆内容，保留前情预览。长期记忆区的标题、正文和关键字按条目保存，读取失败可以重试，写入失败保留草稿。按轮回退只撤销本场的相关记录，让上一场仍生效的约定继续留在记事本里。工作台用于验证入口位置和关键操作。文件恢复、记忆沉入磁盘、跨会话刷新、真实模型生成与失败恢复，均在正式应用联调时验证。
