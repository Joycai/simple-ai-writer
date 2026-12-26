# 剧场「故事」模式 — 实施计划

> **状态**：`shipped` —— PR0–PR6 已全部完成实现、Code Review 修复与本地门禁验证。
> 前置阅读：[14-story-mode-hld.md](14-story-mode-hld.md)（架构与不变量）、[15-story-mode-lld.md](15-story-mode-lld.md)（详细设计与持久化文法）、[03-plan.md](03-plan.md)（单人剧场分期先例）。

---

## §0 交付策略、分支与统一门禁

1. **分支与 PR 策略（对齐 [03-plan.md](03-plan.md)）**：
   - 仓库不做 stacked PR，每个实施 PR 都以可独立合入 `main` 为标准：前序 PR 不破坏现有单人「自由扮演」，中间态可通过实验室总开关或内部子开关藏起未完结入口。
   - 前序设计文档与原型 PR0、PR1–PR5（实现与单测）、PR6（文档收尾）已全部落地并并入本地 `main`；本计划记录分期契约与回归防线。
2. **开关与渐进可见性**：
   - 统一复用 Settings → AI 配置 → 实验室 的剧场 Beta 开关（`app:roleplayBeta`）；在 PR1–PR3 尚未跑通真实模型端到端闭环前，可保留一个内部子开关（或仅在开发环境暴露入口）确保主分支始终处于可发布状态。
3. **每个 PR 的统一合并门禁（Merge Gate）**：
   - `pnpm exec tsc --noEmit`（零 unused locals/params、严格模式通过）
   - `pnpm test`（全量 Vitest 单测 + 护栏测试通过）
   - `pnpm build`（含 `tsc && vite build && pnpm prototypes:build`）

---

## §1 依赖关系与里程碑节奏

```mermaid
flowchart LR
    PR0["PR0 · 设计与交互原型 (已完成)"] --> PR1["PR1 · 数据底座与时间线/角色管理"]
    PR1 --> PR2["PR2 · 多角色投影、隔离与记事本复用"]
    PR2 --> PR3["PR3 · 显式点名与实时可调轮数编排"]
    PR3 --> PR4["PR4 · 多角色结算、作废与回退"]
    PR3 --> PR5["PR5 · 故事旁白与文稿闭环"]
    PR4 --> PR6["PR6 · 文档收尾与全面验收"]
    PR5 --> PR6
```

| PR | 主题 | 预估规模 | 可独立合入 | 核心风险级别 |
|---|---|---|---|---|
| **PR0** | HLD / LLD / 实施计划 / `#story-theater` 交互原型 | 文档 + 原型 | 是（零生产代码改动） | 低 |
| **PR1** | 数据底座、故事公共知识、时间线与角色管理 | ~1,400 行 | 是（入口收在故事模式切换后） | 低 |
| **PR2** | 一对多投影、四重隔离、三姿态与 1:1 记事本复用 | ~1,600 行 | 是（单步对话完整可用） | **高（架构核心）** |
| **PR3** | 显式 `[@目标]` 互动、导演拉人/插话与实时轮数控制 | ~1,100 行 | 是（多角色互动核心闭环） | **中** |
| **PR4** | 多角色结算预览、作废、按轮回退与上游标脏 | ~950 行 | 是 | 中 |
| **PR5** | 故事旁白接入 `NARRATOR_PRESET` 与写文稿审批 | ~450 行 | 是（功能完整） | 低 |
| **PR6** | `codemap.md` / `README.md` / 状态升 `shipped` 与全量回归 | 文档 | 是 | 低 |

> **关键检查点（PR3 合入后暂停实测）**：强烈建议在 PR3 合入后用真实模型连跑 2–3 天多角色场景（重点核对 `[@目标]` 命中率、互动中增减轮数上限、导演插话、四重隔离与接管缓存前缀稳定性），确认体感与成本后再推进 PR4–PR5。

---

## §2 分期实施清单（PR0–PR6）

### PR0 — 设计文档与可交互原型（已完成）

- **交付物**：[14-story-mode-hld.md](14-story-mode-hld.md)、[15-story-mode-lld.md](15-story-mode-lld.md)、[16-story-mode-plan.md](16-story-mode-plan.md)、`prototypes/src/StoryTheater.tsx`、`prototypes/src/storyTheaterFixtures.ts`、`prototypes/src/story-theater.css`、`prototypes/src/Studio.tsx`、`prototypes/README.md`。
- **验收**：`pnpm prototypes:build`、`docStatus.test.ts`、`docSourceRefs.test.ts` 与禁用词扫描全绿；浏览器 `#story-theater` 可跑通全部核心流。

---

### PR1 — 数据底座、公共知识与时间线/角色管理（P1）

- **目标**：建立 `.ai-writer/roleplay/stories/` 持久化底座，完成多故事切换、公共背景/知识配置、故事内独立角色（含从知识库/单人剧场复制导入）及非线性时间线与平行场景骨架 UI。
- **前置依赖**：PR0。
- **既有文件改动**：
  - `src/lib/roleplay/area.ts`：为 `areasRoot`、`areaDir`、`loadAreaMeta`、`saveAreaMeta`、`listAreas`、`createArea`、`scanArea`、`addAreaEntry`、`updateAreaEntry`、`deleteAreaEntry` 增加末尾可选 `rootDir?: string`；`NewAreaEntry` 增加可选 `storySceneId?: string`。
  - `src/lib/prefs.ts`：`PREF_KEYS` 新增 `"app:roleplayMode"`（`"solo" | "story"`）。
  - `src/lib/staleRefs.ts`：新增 `sweepStories`，沿用 `sweepRoster` 的原始 JSON 就地修剪模式清理 `stories/*/story.json` 中已删除的 `primaryDirPath`、`sharedKnowledge.pool` 与 `cast[*].knowledge.pool`。
  - `src/components/roleplay/RoleplayPanel.tsx`：顶部增加「自由扮演 | 故事」切换器（读写 `app:roleplayMode`），故事态渲染 `StoryTheaterPanel`。
- **新增文件**：
  - `src/lib/roleplay/story/model.ts`、`store.ts`、`timeline.ts`、`knowledge.ts`
  - `src/stores/storyRoleplayStore.ts`（仅含加载、故事 CRUD、角色增删改/导入、公共知识更新、时间线节点插删与平行场景切换）
  - `src/components/roleplay/story/`：`StoryTheaterPanel.tsx`、`StorySidebar.tsx`、`StoryTimelineRail.tsx`、`StorySharedKnowledgeModal.tsx`、`StoryCastEditor.tsx` 及配套 CSS Modules
  - `src/i18n/locales/zh-CN.json` 与 `en.json` 对应文案键（严守 `terminology.md`）。
- **验收标准**：
  1. 开启剧场 Beta 后可在顶部切换「自由扮演 | 故事」，切换不影响已有单人角色对话。
  2. 新建两个独立故事，分别为各自编辑公共背景、公共知识池、添加 AI 角色与玩家角色（含从单人剧场复制导入），重启应用后全部保留且互不串线。
  3. 可在时间线最前、中段与末尾任意插入节点，并在同一节点下创建多个平行场景，磁盘 `.ai-writer/roleplay/stories/<storyId>/` 结构符合 LLD。
  4. **负向验收**：损坏 `stories.json` 后重启，能通过 `rebuildStoriesIndex` 从 `stories/*/story.json` 无损恢复索引。
- **单测与护栏**：`story/__tests__/store.test.ts`、`timeline.test.ts`、`knowledge.test.ts`；回归 `prefs.test.ts`、`staleRefs.test.ts`、`localeTerms.test.ts`、`localeParity.test.ts`。
- **预估规模**：约 1,400 行。

---

### PR2 — 一对多投影、四重隔离、三姿态与 1:1 记事本复用（P2）

- **目标**：跑通多角色场景的单步发言闭环，落地 `transcript.md` 一对多增量投影、四重结构隔离、三种玩家姿态（含零缓存失效接管）及复用 1:1 `MemoryPanel` / `AreaBrowser`。
- **前置依赖**：PR1。
- **既有文件改动**：
  - `src/lib/roleplay/model.ts`：`MemoryRecord` 增加可选 `storySceneId?: string | null` 与 `resolvedInSceneId?: string | null`。
  - `src/lib/roleplay/memory.ts`：新增 `STORY_SCENE_PREFIX = "storyScene="` 与 `RESOLVED_SCENE_PREFIX = "resolvedIn="`，并在 `parseMemory` 的 `subject` 排除列表中**先于 `subject` 排除**；单人旧字段缺席时不输出该片段。
  - `src/lib/roleplay/scheduler.ts`：提供跨 `roleplayStore` 与 `storyRoleplayStore` 的统一信号量槽位计数（共守只读常量 `lib/agent/scheduler.ts` 的 `MAX_CONCURRENT_RUNS = 3`）。
  - `src/components/roleplay/MemoryPanel.tsx`：支持可选 `adapter?: MemoryNotebookAdapter`（展示节点/场景来源标签，并在早期节点下对未来/平行节点记录标注「本场上下文未生效」）；缺省仍走 `useRoleplayStore`。
  - `src/components/roleplay/AreaBrowser.tsx`：支持可选 `rootDir?: string` 与 `onAreaMutated?: () => void`，使记忆区编辑能通知故事 Store。
  - `src/lib/context/__tests__/currentTime.test.ts`：将 `"src/lib/roleplay/story/context.ts"` 加入 `EXEMPT` 并注明理由（故事角色活在叙事时间线中，禁止注入现实系统时钟）。
- **新增文件**：
  - `src/lib/roleplay/story/transcript.ts`、`projection.ts`、`context.ts`、`run.ts`、`readers.ts`（`storyConversationReader`）
  - `src/components/roleplay/story/StoryStage.tsx`、`StoryComposer.tsx`（含导演/玩家角色/接管切换、公开与私密提示选择、`@` 点名单步触发）
  - 右侧抽屉接入记事本页签（复用 `MemoryPanel` + 角色切换胶囊）与取材追溯页签（复用 `TurnTrace` 语汇展示公共知识与私有知识池分层）。
- **验收标准**：
  1. 场景内可完成「导演指令 → 角色 A 回应」「玩家角色发言 → 角色 B 回应」「导演私密提示（仅角色 B 可见）→ 角色 B 回应而角色 A 不可见」。
  2. **缓存稳定性验收**：在导演 / 玩家角色 / 接管角色之间切换，角色会话 `history[0]` 字节完全不变，Prompt 缓存不作废。
  3. **四重隔离负向验收**：角色 C 未参与 `T1` 场景，进入 `T2` 后直接询问 `T1` 发生的事，C 答不出且其记忆区检索为 0 命中；在 `T1` 场景运行角色 A 时，`T3` 下游节点中已写下的记录不进入其上下文。
  4. 玩家可在右侧记事本切换查看并手动增删改任意 AI 角色的记录，并可点击「刷新记忆」立即使其在本场生效（「主动告知」路径之一）。
  5. 删掉 `sessions/<castId>.json` 后再次发送，系统从 `transcript.md` 投影回放重建上下文，对话不断裂。
- **单测与护栏**：`memory.test.ts`（往返与字段不混淆）、`projection.test.ts`（入离场、私密、接管极性对齐、回放重排）、`context.test.ts`（压缩保留 prelude + 公共知识）；回归 `currentTime.test.ts`、`focusRing.test.ts`、`uiContract.test.ts`。
- **预估规模**：约 1,600 行。

---

### PR3 — 显式点名互动、导演拉人/插话与实时可调轮数编排（P3）

- **目标**：实现基于尾行声明 `[@角色]` 的多角色连续互动、互动中实时可调的轮数上限防失控闸门，以及导演「要求未点名角色插话 / 拉入未入场角色」面板。
- **前置依赖**：PR2。
- **既有文件改动**：
  - `src/components/layout/TitleBar.tsx`：将 `storyRoleplayStore` 的运行态/未读态汇总进 `roleplayAttention` 指示点。
  - `src/stores/storyRoleplayStore.ts`：接入 `runSceneOrchestration` 循环、优先级插队队列与实时交互配置更新 `setLiveInteractionConfig`。
  - `src/components/roleplay/story/StoryComposer.tsx`：底栏集成「自主互动开关 + 1–10 步进器 + 本波进度 + 停止接力」。
- **新增文件**：
  - `src/lib/roleplay/story/router.ts`（`parseAddresseeTag`、`StreamTailGuard`、`heuristic`/`director` 兜底路由）
  - `src/lib/roleplay/story/orchestrator.ts`（`runSceneOrchestration` 状态机与并发抢占）
  - `src/components/roleplay/story/StoryDirectorPane.tsx`（场景目标、在场未点名角色一键「要求插话」、未入场角色「拉入并出场」）
- **验收标准**：
  1. 角色 A 在台词末尾指定 `[@角色 B]`，开启自主互动（默认 3 轮）时 B 自动接力回应，达到实时上限 `N/N` 后安全停下。
  2. **互动中实时调参验收**：在 AI 第 2 轮流式输出过程中，将上限从 `3` 调高到 `6`，本波无缝继续到 `6` 轮；在另一波进行中把上限调小或关闭开关，当前轮完成后立即停止；点击「停止」或切入接管则毫秒级中止。
  3. **玩家交棒验收**：当 AI 指定的回复对象为玩家角色或当前正被玩家接管的角色时，编排器立刻暂停并提示「等待你回应」。
  4. **导演干预验收**：两 AI 对戏期间，在导演面板点击第三位未发言角色的「要求插话」（附简短动机提示），下一轮立刻切给第三人发言。
  5. **负向验收**：验证任意条件下都不存在无限互相唤醒路径（硬上限 `MAX_AUTO_TURNS = 10`，同角色连续超过 2 轮触发防垄断）。
- **单测与护栏**：`router.test.ts`、`orchestrator.test.ts`。
- **预估规模**：约 1,100 行。

---

### PR4 — 多角色结算、作废、按轮回退与时间线因果联动（P4）

- **目标**：补全场景完整生命周期——多角色主观前情结算（预览与跳过）、作废清空本场记忆、按轮回退及中段插场结算后的下游提示。
- **前置依赖**：PR3。
- **既有文件改动**：
  - `src/lib/roleplay/recap.ts`：新增支持传入预过滤多角色文本的 `transcriptText` 与 `accounting` 参数，并对文本做尾取 `RECAP_INPUT_CHAR_CAP` 保护。
  - `StoryStage.tsx` & `StoryTimelineRail.tsx`：挂接「结算本场 / 作废本场 / 回退到此轮」动作及下游 `staleUpstream` 提示横幅（`facetState.ts` 状态组集成暂缓）。
- **新增文件**：
  - `src/lib/roleplay/story/settlement.ts`（`previewStorySettlement`、`commitStorySettlement`、`discardStoryScene`、`rewindStoryScene`）
  - `src/components/roleplay/story/StorySettlementModal.tsx`
- **验收标准**：
  1. 对有 2 名 AI 发言、1 名 AI 零发言的场景点击「结算本场」，零发言角色自动跳过前情生成，其余角色各自生成第一人称前情并允许作者修改或勾选跳过。
  2. 确认结算后，各角色 `event`/`note`/`done` 记录沉降入故事内私有记忆区并带 `storySceneId`，场景 `summary.md` 落盘，状态变为 `settled`。
  3. 回到早期插入的 `T1.5` 节点完成结算后，曾共同参演的下游已结算场景出现 `staleUpstream` 温和提示，且原有记录不被静默改写。
  4. **回退与作废负向验收**：按轮回退至第 `K` 轮前或作废本场，先走 `backupFile` 备份，精准清除对应 `storySceneId`（或 `turn >= K`）的记录，早期场景的约定完好无损。
- **单测与护栏**：`settlement.test.ts`（跳过零轮、失败中止原子性、回退/作废精准清理）。
- **预估规模**：约 950 行。

---

### PR5 — 故事旁白与文稿闭环（P5）

- **目标**：让作者能用「故事旁白」读取整个故事时间线下的多角色场记与私有记忆，梳理成正式章节写进项目文稿。
- **前置依赖**：PR3（建议在 PR4 之后合入）。
- **既有文件改动**：
  - `src/lib/roleplay/story/readers.ts`：实现面向故事的 `storySceneReader`（`SceneReader` 接口）。
  - `StoryTheaterPanel.tsx` / `StoryDirectorPane.tsx`：增加故事旁白会话入口，复用 `NARRATOR_PRESET` 与现有 `ApprovalCard`（`create_chapter` / `append_file` / `propose_edit`）。
- **验收标准**：
  1. **工具预算棘轮零增量**：`agentToolBudget.test.ts` 与 `toolDefinitionsSnapshot.test.ts` 无需修改阈值或快照即全绿通过。
  2. 旁白调用 `list_scenes` 能按时间线顺序看到已结算与进行中场景（默认过滤作废场景），调用 `read_scene_memory` 读取角色记忆时返回「主观以为、未必等同客观事实」提示，并能通过审批卡写入项目正文。
- **单测与护栏**：`readers.test.ts`；必跑 `agentToolBudget.test.ts`、`toolDefinitionsSnapshot.test.ts`、`presets.test.ts`。
- **实际交付补充**：额外补齐了 [run.test.ts](../../../src/lib/roleplay/story/__tests__/run.test.ts)、[settlement.test.ts](../../../src/lib/roleplay/story/__tests__/settlement.test.ts)、[readers.test.ts](../../../src/lib/roleplay/story/__tests__/readers.test.ts) 与 [storyRoleplayStore.test.ts](../../../src/stores/__tests__/storyRoleplayStore.test.ts) 集成回归测试，并将故事模式 `agentMemory` / `repairToolCallPairing` 与跨视图后台保活（不在组件卸载时误调 `reset()`）一并闭环。
- **预估规模**：约 450 行。

---

### PR6 — 文档收尾与全面验收

- **目标**：将实现过程中的真实出入同步写回 `docs/reference/codemap.md`、`docs/feature/roleplay/README.md`、`docs/README.md`，把 `14` / `15` / `16` 三份文档状态更新为 `shipped`。
- **前置依赖**：PR4、PR5。
- **验收标准**：`docStatus.test.ts`、`docSourceRefs.test.ts`、`localeTerms.test.ts` 与全量 `ci.md` 门禁通过。

---

## §3 跨模块回归接触面与十个已知暗坑

| # | 暗坑位置 | 具体风险 | 规避措施 |
|---|---|---|---|
| 1 | `memory.ts` 的 `parseMemory` | `subject` 是排除其他具名字段后「剩下的那个字段」 | 必须把 `storyScene=` 与 `resolvedIn=` **先于 `subject` 排除**，并加单测回归 |
| 2 | `currentTime.test.ts` 源码守卫 | 新增构建 `role: "system"` 的文件未登记会直接触发测试失败 | PR2 新建 `story/context.ts` 时同步加入 `EXEMPT` 并写明理由 |
| 3 | `AreaBrowser.tsx` 耦合单人 Store | `AreaBrowser` 内部直接调 `useRoleplayStore` 的 `refreshAreas` | 适配器化时注入可选 `onAreaMutated` 回调，故事模式下不误刷单人花名册 |
| 4 | 双 Store 共享并发上限 | `roleplayStore` 与 `storyRoleplayStore` 若各自计数会把并发撑到 6 个 | 两个 Store 统一向 `scheduler.ts` 的共享信号量注册在途任务 |
| 5 | `TitleBar.tsx` 的 `roleplayAttention` | 仅监听 `roleplayStore` 时故事模式后台生成完成不会亮提示点 | PR3 将两处 Store 状态合并后再驱动 `roleplayAttention` |
| 6 | `staleRefs.ts` 清理策略 | 用高版本类型解析再回写会擦掉不认识的新字段 | `sweepStories` 严格仿照 `sweepRoster` 对原始 JSON 做就地局部清理 |
| 7 | `localeTerms.test.ts` 禁词护栏 | 测试同时扫 `zh-CN.json` 值和组件 `defaultValue` 单行双引号字面量 | 新增文案严禁出现十个退役词；PR 提审前必跑 `localeTerms` 与 `localeParity` |
| 8 | `docSourceRefs.test.ts` 行号护栏 | 文档或注释里出现「文件名 + 冒号 + 行号」会触发全库测试失败 | 全部改用「文件名 + 符号名」引用 |
| 9 | `PREF_KEYS` 规范 | 组件里新增本地持久化开关若顺手写 `localStorage` 会违反仓库硬规矩 | 全部模式偏好收进 `lib/prefs.ts` 的 `PREF_KEYS` |
| 10 | 玩家接管极性对齐 | 接管 AI 角色发言后紧接着由该 AI 或另一事件触发生成，若直接压两条同极性消息会导致 Anthropic / Gemini 报错 | `projection.ts` 在投影阶段强制检查末尾消息 `role`，相同极性时并入下一条 `user` 前缀引导 |

---

## §4 交付前真机端到端验收剧本（8 条）

在真实模型（非原型模拟）上逐条手工跑通并勾选：

1. **双故事完全隔离**：新建「雾港暗潮」与「雪原旧约」，两边均有同名人物；在第一部产生大量记忆后切到第二部提问，模型完全不知第一部剧情。
2. **公共知识生效与私有覆盖**：修改故事公共背景介绍后全员 `context` 提示更新；公共知识条目在 `restricted` 模式下仍能被角色命中，但被单个角色设为 `hidden` 的秘密特征不出现。
3. **非线性回插与因果隔离**：在 `T1` → `T2`（已结算）之间插入 `T1.5` 并开演；`T1.5` 内角色看不到 `T2` 记下的事；`T1.5` 结算后 `T2` 顶部亮起「上游前置已变更」温和提示。
4. **显式指定接力 + 互动中调轮数**：开启自主互动（默认 3 轮），由 A 指定 B 触发接力；在第 2 轮生成时直接把上限从 `3` 调到 `5` 观察无缝跑完 5 轮；另一波在中途把上限调回 `1` 或关开关，观察当前轮结束即停。
5. **导演拉人与要求插话**：两人对戏中，在导演面板点第三位在场未发言角色的「要求插话」，或把未入场角色「拉入本场」，确认系统入场分隔线落盘且下一轮立刻由该角色回应。
6. **玩家接管与交回**：对话中途点击「接管：沈砚」代发两轮台词，确认角色随后发言自然承接刚代演的话语，切回「导演」后该角色恢复 AI 接力，且切换过程未引发整段上下文重新播种。
7. **1:1 记事本跨角色查看与修改**：在右侧记事本切到未参与 `T1` 的角色 C，确认无 `T1` 记录；手动为 C 新增一条记录并刷新后，C 下一轮开口立刻体现该信息（「主动告知」生效）。
8. **崩溃重建、压缩存活与单人零回归**：长对话触发 `compactChatHistory` 后角色仍记得人设与约定；手删 `sessions/<castId>.json` 重启恢复不断线；切回「自由扮演」验证原有单人角色对话、转场与旁白一切正常。
