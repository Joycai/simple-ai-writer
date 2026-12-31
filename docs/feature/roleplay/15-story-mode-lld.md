# 剧场「故事」模式：多角色与时间线编排 — LLD

> **状态**：`shipped` —— 已依据 [14-story-mode-hld.md](14-story-mode-hld.md)（D1–D8）完成 PR0–PR6 模块实现与单测验证。
> 前置阅读：[14-story-mode-hld.md](14-story-mode-hld.md)（高层架构与十条不变量）、[02-design.md](02-design.md)（单人剧场数据结构与会话格式）、[13-scene-memory-and-narrator-archive-plan.md](13-scene-memory-and-narrator-archive-plan.md)（场次坐标与四档身份）。

---

## §1 文件清单与影响边界

### 1.1 既有文件最小增量改动（Table A）

| 文件 | 改动性质 | 具体内容与兼容约束 |
|---|---|---|
| `src/lib/roleplay/model.ts` | 增量字段 | `MemoryRecord` 增加可选 `storySceneId?: string \| null` 与 `resolvedInSceneId?: string \| null`。单人剧场写入时不传或置 `null` |
| `src/lib/roleplay/memory.ts` | 增量文法 + 过滤 | 新增 `STORY_SCENE_PREFIX = "storyScene="` 与 `RESOLVED_SCENE_PREFIX = "resolvedIn="`；**坑点必守**：两个前缀必须在 `parseMemory` 的 `subject` 排除条件里先于 `subject` 过滤，否则会被误认为主语；缺席时不输出该字段，保证单人剧场 `memory.md` 往返逐字节不变 |
| `src/lib/roleplay/area.ts` | 可选根路径参数 | `areasRoot`、`areaDir`、`loadAreaMeta`、`saveAreaMeta`、`listAreas`、`createArea`、`scanArea`、`addAreaEntry`、`updateAreaEntry`、`deleteAreaEntry` 末尾增加可选 `rootDir?: string`；`NewAreaEntry` 增加可选 `storySceneId?: string` frontmatter。缺省沿用 `${projectPath}/.ai-writer/roleplay/areas` |
| `src/lib/roleplay/recap.ts` | 增量入口 | `runSceneRecap` 新增可选 `transcriptText?: string` 与 `accounting?: StreamAccounting`，按角色各自可见多角色切片独立生成第一人称前情（同步受 `RECAP_INPUT_CHAR_CAP` 尾取截断） |
| `src/lib/roleplay/facetState.ts` | 暂缓未接入 | 单人剧场叙事状态组模块保持原状未改动；故事模式状态组集成延期至后续迭代 |
| `src/lib/roleplay/knowledge.ts` | 类型导出 | 导出 `ResolvedCharacterKnowledge` 供 `story/knowledge.ts` 复用 |
| `src/lib/roleplay/scheduler.ts` | 跨 store 信号量 | `tryAcquireRoleplaySlot` / `releaseRoleplaySlot` / `onRoleplaySlotReleased`（基于 `lib/agent/scheduler.ts` 的 `MAX_CONCURRENT_RUNS = 3`），由 `roleplayStore` 与 `storyRoleplayStore` 共用 |
| `src/stores/roleplayStore.ts` | 槽位共守 + 重置顺序 | 接入 `scheduler.ts` 共享信号量并在 `load`/`reset` 时先清状态后释池，防止同步再入队 |
| `src/stores/aiTaskBadge.ts` / `projectLifecycle.ts` | 指示与生命周期 | `isAiRunning()` 计入故事活跃运行；切项目时调用 `useStoryRoleplayStore.getState().reset()` |
| `src/components/layout/TitleBar.tsx` | 顶栏指示点 | 汇总 `unreadByScene` 与故事活跃生成态进 `roleplayAttention` |
| `src/lib/prefs.ts` | 偏好键 | `PREF_KEYS` 新增 `"app:roleplayMode"`（`"solo" \| "story"`，默认 `"solo"`），严禁直调 `localStorage` |
| `src/lib/staleRefs.ts` | 失效引用清理 | `sweepStories` 就地扫描 `.ai-writer/roleplay/stories/*/story.json` 中失效的 `primaryDirPath`、`sharedKnowledge.pool` 与 `cast[*].knowledge.pool` |
| `src/components/roleplay/MemoryPanel.tsx` 与 `AreaBrowser.tsx` | 适配器化 | `MemoryPanel` 增加可选 `adapter?: MemoryNotebookAdapter`（`scopeKey`、`title`、`records`、`memoryStale`、`compacting`、`areaId`、`areaRootDir`、`areaRevision`、`variant`、`readOnly`、`describeRecord`、`onAdd`、`onRevise`、`onRefresh`、`onJump`、`onAreaMutated`）；`AreaBrowser` 增加可选 `rootDir?: string`、`onAreaMutated?: () => void \| Promise<void>` 与 `readOnly?: boolean`；未传时回退 `useRoleplayStore`，单人剧场行为零变化 |
| `src/components/roleplay/RoleplayPanel.tsx` | 顶栏模式切换 | 顶部提供「自由扮演 \| 故事」切换器（读写 `app:roleplayMode`），故事模式下挂载 `StoryTheaterPanel` |

**零改动清单（显式锁定）**：`src/lib/agent/*`、`src/lib/roleplay/presets.ts`（`ROLEPLAY_PRESET` / `NARRATOR_PRESET` / `subAgentsFor`）、`src/lib/agent/toolTable/roleplay.ts`（工具名与 JSON Schema 零增量，守住 `agentToolBudget.test.ts` 与 `toolDefinitionsSnapshot.test.ts` 棘轮）。

### 1.2 新增模块清单（Table B）

| 目录 / 文件 | 职责 |
|---|---|
| `src/lib/roleplay/story/model.ts` | 故事核心类型、ID 正则校验（`st-` / `tn-` / `sc-` / `sn-`）、并发与轮数硬上限常量（`MAX_AUTO_TURNS = 10`、`DEFAULT_AUTO_TURNS = 3`） |
| `src/lib/roleplay/story/store.ts` | `.ai-writer/roleplay/stories/` 磁盘 CRUD（原子写盘 `replaceFile`）、`stories.json` / `story.json` / `timeline.json` 损坏恢复，与 `agent.md` 人设卡及故事旁白 `narrator/memory.md` 路径工具 |
| `src/lib/roleplay/story/timeline.ts` | 时间线节点任意位置插删、游标推进、`nodeOrderMap`、因果记忆/记忆区过滤纯函数、上游标脏 `markDownstreamStale` |
| `src/lib/roleplay/story/transcript.ts` | 多角色 `transcript.md` 渲染、容错解析、在场区间推算 `derivePresenceSpans`、按轮回退截断 `truncateStoryTurns` |
| `src/lib/roleplay/story/knowledge.ts` | `mergeStoryKnowledge`（故事公共知识与角色私有知识池合并、私有覆写优先）与 `storyContextSignature` |
| `src/lib/roleplay/story/router.ts` | 尾行指定协议 `parseAddresseeTag`（含流式尾行防闪烁 `StreamTailGuard`）、`parseAuthorMentions`、轮询/导演兜底路由 |
| `src/lib/roleplay/story/projection.ts` | `projectDeltaForActor`（一对多视角增量投影、连续非己方轮次合并、玩家接管极性对齐）、缓存损坏回放 `selectStoryReplayTurns` |
| `src/lib/roleplay/story/context.ts` | `buildStorySystemPrompt`（无系统时钟、无玩家姿态）、`seedStoryActorHistory`、`seedStoryNarratorHistory`、刷新 `[1]` 合并知识块与 `[2]` 因果记忆块 |
| `src/lib/roleplay/story/run.ts` | `prepareStorySeededHistory`、`prepareStoryContinuedHistory`、`inspectStoryActor` 与 `sessions/<castId>.json` 序列化持久化 |
| `src/lib/roleplay/story/orchestrator.ts` | `runSceneOrchestration` 状态机、优先级队列、实时读取 `autoTurnLimit`、防垄断与抢占中止 |
| `src/lib/roleplay/story/settlement.ts` | `previewStorySettlement`、`commitStorySettlement`（含预校验与异常回滚）、`discardStoryScene`、`rewindStoryScene` |
| `src/lib/roleplay/story/readers.ts` | `storyConversationReader`（角色回看自己参演且不超前时间线的历史）与 `storySceneReader`（P5 故事旁白） |
| `src/stores/storyRoleplayStore.ts` | 故事模式 Zustand 状态树、跨 store 并发调度（通过 `lib/roleplay/scheduler.ts`）、故事旁白与记忆记事本动作 |
| `src/components/roleplay/story/` | `StoryTheaterPanel.tsx`、`StorySidebar.tsx`、`StoryTimelineRail.tsx`、`StoryStage.tsx`、`StoryComposer.tsx`、`StoryDirectorPane.tsx`、`StorySharedKnowledgeModal.tsx`、`StoryCastEditor.tsx`、`StorySettlementModal.tsx`、`StoryNarratorPane.tsx` |

---

## §2 数据契约、ID 校验与持久化文法

### 2.1 ID 规则（校验，不转义）

所有实体 ID 均拼入文件路径或注释元数据，沿用 `model.ts` 中 `isValidAgentId` 的纪律；内部正则表达式维持私有，对外导出校验函数 `isValidStoryId` / `isValidNodeId` / `isValidCastId` / `isValidSceneId` 及上限常量：

```ts
// 内部校验模式：st-[a-z0-9-]{1,60} / tn-... / sc-... / sn-...
export function isValidStoryId(id: string): boolean;
export function isValidNodeId(id: string): boolean;
export function isValidCastId(id: string): boolean;
export function isValidSceneId(id: string): boolean;
export const MAX_AUTO_TURNS = 10;
export const DEFAULT_AUTO_TURNS = 3;
```

### 2.2 JSON 清单结构

1. **`stories.json`（故事索引）**：
   ```ts
   export interface StoriesIndex {
     activeStoryId: string | null;
     order: string[]; // 故事 id 列表，决定切换器展示顺序
   }
   ```
2. **`<storyId>/story.json`**：
   ```ts
   export interface StoryFile {
     meta: StoryMeta; // 含 sharedKnowledge: { premise, notes, pool }
     cast: StoryCastMember[]; // 数组顺序即花名册顺序；扮演指令正文存 cast/<castId>/agent.md
   }
   ```
3. **`<storyId>/timeline.json`**：
   ```ts
   export interface TimelineFile {
     nodes: TimelineNode[];   // 数组下标即为因果序 order (0, 1, 2, ...)
     scenes: StoryScene[];    // 所有场景元数据（含 timelineNodeId 与 status）
   }
   ```
4. **`<storyId>/scenes/<sceneId>/sessions/<castId>.json`**：
   在 `story/context.ts` 定义 `StoryActorSessionMeta`（扩展 `ChatSessionMeta`），由 `story/run.ts` 复用 `chatSession.ts` 的 `serializeChatSession` / `deserializeChatSession` 序列化持久化：
   ```ts
   export interface StoryActorSessionMeta extends ChatSessionMeta {
     boundBlock: StreamMessage | null;
     memoryBlock: StreamMessage | null;
     lastSyncedTurnIndex: number;   // 已投影进该角色 wire history 的最高 transcript 轮号
     sharedKnowledgeHash: string;   // 故事公共背景/知识池哈希
     contextHash?: string;          // 完整上下文指纹（驱动重载后的「设定已更新」提示）
     causalUpstreamIds?: string[];  // 非作废上游场景 ID 集合（上游变更时强制重播清除过期缓存）
     upstreamMemoryHash?: string;   // 因果上游与跨场记忆内容指纹（上游结算/编辑后自动刷新记忆块）
   }
   ```

**崩溃重建机制（`rebuildStoriesIndex`）**：当 `stories.json` 缺失、格式受损或有效 ID 为空时，扫描 `.ai-writer/roleplay/stories/` 下的合法 `st-*` 目录；`loadStoryFile` / `loadTimelineFile` 分别通过 `coerceStoryMeta`、`coerceTimelineNode`、`coerceScene` 对缺省字段兜底，并在 `story.json` 或 `timeline.json` 损坏时分别从 `cast/sc-*/agent.md` 与 `scenes/sn-*/scene.json` 尽力恢复。

### 2.3 多角色 `transcript.md` 持久化文法

每轮以 `## [index]` 开头，行尾 HTML 注释携带机器字段（顺序可容错，解析失败时整段归入上一轮或兜底单轮，绝不丢字）：

```markdown
<!-- roleplay-story-transcript v1 story=st-abc scene=sn-xyz -->

## [1] 导演 · 2026-12-27 00:10 <!-- kind=director by=author -->

雾港码头只剩一盏风灯在摇晃。

## [2] 沈砚 · 2026-12-27 00:11 <!-- kind=dialogue actor=sc-shen by=agent to=sc-lin -->

*他收起伞，望向栈桥尽头。*
「你迟到了半刻。」

## [3] 导演 · 私密提示 · 2026-12-27 00:11 <!-- kind=director by=author vis=sc-lin -->

你袖中的密信边缘已经被雨水打湿。

## [4] 系统 · 入场 · 2026-12-27 00:12 <!-- kind=system by=author event=enter actor=sc-wei -->

魏三披着蓑衣从货棚后方走出。
```

**字段文法与在场推算（`derivePresenceSpans`）**：
- `kind`：`director | dialogue | system`
- `by`：`author | agent`（区分作者接管/玩家输入与模型生成）
- `actor`：`sc-...`（`dialogue` 与 `enter`/`leave` 事件必填）
- `to`：`sc-a,sc-b`（逗号分隔的显式指定回复目标）
- `vis`：`sc-a,sc-b`（缺省为 `"public"`；存在时仅列表内角色可见）
- `event`：`enter | leave | beat`
- `reply-to` & `roleplay-facets`：沿用单人剧场状态组回溯文法。

`derivePresenceSpans(initialCastIds, turns)` 从场景初始 `castIds` 出发（初始在场者 `[1, Infinity)`），顺序扫描 `kind === "system"` 的 `enter` / `leave` 轮次，输出 `Map<castId, Array<{ fromTurn: number; toTurn: number }>>`，既用于投影过滤，也用于 UI 实时展示「当前在场角色」与「回退到第 K 轮时自动还原在场集合」。

---

## §3 核心算法规格

### 3.1 时间线与四重因果过滤（`story/timeline.ts`）

1. **`nodeOrderMap(nodes)`**：生成 `Map<nodeId, number>`（下标 `0..N-1`）。进一步结合 `scenes` 生成 `sceneOrder(sceneId)`。
2. **`insertNodeAt(timeline, index, node)`**：支持在 `0..nodes.length` 任意位置插入节点，数组原生移位即重排全部 `order`，无需迁移任何场景或记忆目录的物理路径。
3. **`filterCausalRecords(records, currentSceneId, timeline)`**：
   - 计算 `currentOrder = sceneOrder(currentSceneId)`；
   - `record.storySceneId` 为空（无场次归属的手写初始记录）→ **保留**；
   - `record.storySceneId === currentSceneId` → **保留**；
   - `sceneOrder(record.storySceneId) < currentOrder` → **保留**；
   - 对无修订历史的旧记录，若 `resolvedInSceneId` 所在场不可见，投影为 `open`。已在旧存档中被覆盖的正文无法推断还原。
   - 角色调用 `revise_memory` 时保留原文，用 `storyEdits=` 逐次记下来源场景、原始轮号及发生变化的字段。字段用 URI 编码的 JSON 保存，防止换行和分隔符误拆条目。重读时作者看到完整记事本的最新内容。角色从原文开始，按时间线只应用可见场次的修订，再去掉修订历史。后补早场、平行场、仅改状态或重新生效时都不能带入另一场的正文。旁白可见所有有效场景，仍须排除作废和已删除场景。
   - 作者在记事本改正文属于全局校订，替换该字段的原文和历史，其他字段独立保留。作者手动兑现仍标记所在场。回退只移除起始轮及之后的角色修订，作废或删除清除整场修订。涉及后续、平行或尚未结算场次修订的记录留在记事本，避免提前沉降。带修订的记录沉降时归入结算场，防止未来正文经记忆区回流。
   - 其余（同节点平行场景、或 `order >= currentOrder` 的未来节点、或所属场景为 `discarded` / 已删除节点）→ **过滤屏蔽**。
4. **`filterCausalAreaEntities(entities, sceneIdByEntryDir, currentSceneId, timeline)`**：基于 `run.ts` 预读的条目 frontmatter `storySceneId` 映射 `sceneIdByEntryDir`，仅保留满足 `sceneOrder(storySceneId) < currentOrder` 或无 `storySceneId` 且非作废场景的条目（读取失败的条目 fail-closed 过滤）。
5. **`markDownstreamStale(scenes, nodes, settledSceneId, affectedCastIds, downstreamParticipants?)`**：当节点 `order = k` 上的场景完成结算并产生记忆变更时，对 `order > k` 且 `status === "settled"` 且与 `affectedCastIds` 共享参演角色（含通过 `downstreamParticipants` 识别的中途入场角色）的下游场景置 `staleUpstream = true`。

### 3.2 故事公共知识合并（`story/knowledge.ts`）

```ts
export interface MergedStoryKnowledge {
  resolved: ResolvedCharacterKnowledge;
  sharedResidentPaths: string[];   // 归入【故事公共知识】块
  privateResidentPaths: string[];  // 归入【绑定条目】块
  sharedHash: string;
}
```

- 将 `sharedKnowledge.pool` 与角色 `cast.knowledge.pool` 按 `dirPath` 合并：
  - 对公共池中存在而私有池未提及的条目，即使 `cast.knowledge.mode === "restricted"` 也加入 `effectiveIndex`；
  - 若同一 `dirPath` 在两者同时出现，私有池的 `core` 与 `facets` 覆写优先于公共池（例如公共池某条目开放，角色私有将特定特征设为 `"hidden"` 时仍屏蔽）；
  - 公共池标为 `resident` 的主条目/特征拆分进 `sharedResidentPaths`，私有常驻项留在 `privateResidentPaths`，使 `TurnTrace` 能明确区分来源。

### 3.3 回复对象尾行协议与流式防闪烁（`story/router.ts`）

```ts
export interface ParsedAddresseeResult {
  cleanText: string;
  targetActorIds: string[];
  explicitPause: boolean;
}
```

- **解析规则（`parseAddresseeTag`）**：检查模型输出末尾非空行（允许前导空格、全角或半角括号 `[...]` / `【...】`、中文或英文逗号分隔 `@名字`）：
  - 若匹配 `[@停顿]` / `[@pause]` → `explicitPause = true`，`targetActorIds = []`，剥离该行；
  - 若匹配 `[@林晚]` 或 `[@林晚, @魏三]` → 对照当前在场角色列表（排除发言者自身）精确匹配 `name` 或主条目别名，生成 `targetActorIds` 并剥离该行；
  - 无法匹配在场角色或无尾行 → 保持原文不变，`targetActorIds = []`。
- **流式防闪烁（`StreamTailGuard`）**：流式推送片段给稿面渲染时，若末尾最后一行以 `[` 或 `【` 开头且尚未出现闭合括号，暂留于尾部缓冲区（最多 80 字符），避免稿面上短暂闪现原始协议标签 `[@林...`。

### 3.4 一对多视角增量投影（`story/projection.ts`）

`projectDeltaForActor({ turns, lastSyncedTurnIndex, actorId, castMap, presenceSpans, previousRole, hasOpenUserTurn?, directorNote? })`：

1. 取 `index > lastSyncedTurnIndex` 的新增轮次，按在场区间 `presenceSpans.get(actorId)` 与 `visibility` 过滤：仅保留发生在 `actorId` 在场期间（含自己的 `enter` 轮）且 `visibility === "public" || visibility.only.includes(actorId)` 的轮次。
2. 逐条扫描过滤后轮次并累积非己方片段队列 `pendingUserLines`：
   - 若轮次为 `kind === "director"`：格式化为 `【导演・场面】...` 或 `【导演・仅你可见】...` 推入 `pendingUserLines`；
   - 若轮次为 `kind === "system"`：格式化为 `【场景动态】...` 推入 `pendingUserLines`；
   - 若轮次为他人对话（`turn.actorId !== actorId`）：若含 `targetActorIds` 则标为 `【${turn.actorName} → ${targetNames}】\n${turn.text}`，否则 `【${turn.actorName}】\n${turn.text}` 推入 `pendingUserLines`；
   - 若轮次为**玩家接管自身**（`turn.actorId === actorId && turn.controlledBy === "author"`）：
     - 先将累积的 `pendingUserLines` flush 为一条 `role: "user"` 消息；
     - 检查当前投影末尾消息极性：若末尾是 `"user"`（含刚 flush 的那条），直接压入一条 `role: "assistant"` 消息（`content: turn.text`），让模型无缝接续自己；若末尾已是 `"assistant"`（极少见：连续两轮代演），则折叠进下一条 `user` 消息前缀（`【你刚才的接续动作与台词】${turn.text}`），确保绝不违背全协议族的交替轮次要求。
3. 循环结束后若 `pendingUserLines` 非空，flush 为末尾一条 `role: "user"` 消息（若末尾无任何新增他人发言但轮到自己开口，例如刚入场或被导演要求插话，补充提示句 `（轮到你作出反应。）` 作为 `user` 驱动消息）。

**缓存损坏重建（`selectStoryReplayTurns`）**：当 `sessions/<castId>.json` 丢失或损坏时，沿用 `RESTORE_REPLAY_CHAR_CAP = 12000` 从当前场景 `transcript.md` 倒序取最近对 `actorId` 可见的轮次，经同款投影器折叠成合法的 `user`/`assistant` 交替序列并放回播种历史。

### 3.5 上下文装配与运行准备（`story/context.ts` & `story/run.ts`）

- **`buildStorySystemPrompt`**：包含角色身份 + 主条目正文 + `agent.md` 扮演指令 + `sharedKnowledge.premise/notes` + 多角色剧本格式说明（含 `[@角色名]` 尾行协议）+ 记忆与事实隔离声明。**不包含真实世界系统时间（满足 `currentTime.test.ts` 护栏）**，也**不包含玩家当前姿态**。
- **`prepareStorySeededHistory`**：
  `[0] system` → `[1] user (【故事公共知识】+【绑定条目】)` → `[2] user (【记忆】经 filterCausalRecords 过滤后的两级清单)` → `[3] user (meta.seedContext: 首轮自动命中知识库 + premise + 在场名单)` → `[4..] selectStoryReplayTurns + 本轮 delta` → 在末尾 `user` 前插入因果过滤后的记忆区检索结果（`filterCausalAreaEntities`）。
- **`prepareStoryContinuedHistory`**：严格遵循保序与不污染规则：
  `repairToolCallPairing` → `compactChatHistory` →（若发生了压缩）通过 `filterCausalRecords` 刷新 `[2]` 记忆块 → 先压入前置非末尾 `delta` 轮次 → `assembleTurnInjection`（基于合并后的 `MergedStoryKnowledge`，单独作为 `user` 载体）→ 故事记忆区因果检索（单独 `user` 载体）→ 最后压入本轮驱动 `user` 消息并标记 `turnStart`（检索载体绝不与对话 `turnStart` 合并，防止压缩误删轮次）。

### 3.6 场景编排器与实时轮数控制（`story/orchestrator.ts`）

```ts
export type OrchestratorPauseReason =
  | "idle"
  | "limit"
  | "awaiting-player"
  | "natural"
  | "aborted";

export interface OrchestratorRequest {
  trigger: "author-turn" | "director-join" | "auto-step" | "continue";
  explicitTargets?: string[];   // 来自作者 @ 或导演面板点名
  directorNote?: string;        // 导演要求插话时附带的局部引导
  requestedLimit?: number;      // 单次点「推进 1 轮」等固定步数时覆盖本波上限
}
```

调度循环核心步骤（单场景内严格串行）：
1. 构造本波状态：`burstCompleted = 0`，`consecutiveSameActor = 0`，`lastActorId = null`，创建场景级 `AbortController`。
2. 循环入口优先消费 `priorityQueue`（导演面板「要求 TA 插话」或「拉入后发言」写入的队列项）。
3. 若队列为空，取上一轮 `targetActorIds`：
   - 过滤不在场或等于上一位发言者的目标；
   - 若命中**玩家角色**或**当前处于接管状态的角色** → 返回 `"awaiting-player"` 并退出循环；
   - 若命中 AI 角色 → 加入待发言队列。
4. 若既无队列也无 `targetActorIds`：
   - 当 `trigger === "auto-step"` 或非 `"pause"` 模式时按 `scene.interaction.fallbackMode` 兜底（`heuristic`：匹配公开发言中的角色名，否则选在场最久未发言的 AI；`director`：调 `structured.ts` 轻量判断）；
   - 否则按 `pause` 自然停下（`"natural"`）。
5. 预算与防垄断实时校验：
   - **每次启动下一位角色前，实时读取 Store 中的最新 `liveConfig = getLiveInteractionConfig()`**：
   - 若非首次作者/导演直接触发且 `!liveConfig.autoInteract` → 停下（`"natural"`）；
   - 若 `burstCompleted >= (requestedLimit ?? liveConfig.autoTurnLimit)` → 停下（`"limit"`，支持调高上限后继续）；
   - 若 `nextActorId === lastActorId && consecutiveSameActor >= 2` 且场内存在其他活跃 AI → 改选次优在场 AI 或自然暂停。
6. 通过 `lib/roleplay/scheduler.ts` 的 `MAX_CONCURRENT_RUNS = 3` 跨 store 全局信号量申请执行槽位，运行该角色一轮；完成后将清洗后文本与 `targetActorIds` 串行追加写入 `transcript.md`，`burstCompleted++`，进入下一循环迭代。
7. 作者点击「停止」、提交新输入、将目标角色切为「接管」或移出场景时，调用 `abort()` 立即中止在途模型请求并清空 `priorityQueue`。

### 3.7 结算、作废与按轮回退（`story/settlement.ts`）

仅 `draft` 和 `active` 可改变场内事实。结算后继续发言会让摘要、记忆和原稿相互矛盾，且无法再按轮回退。输入框、导演面板和记事本共用 `isSceneEditable`。状态层从提交结算或作废起就暂停新请求，持久化失败后释放限制，避免界面尚未切换时又发起付费生成。已结算场景仍可浏览记录、取材追溯、确认上游提示，以及使用或关闭先前生成的转场建议。故事旁白独立于场内发言，可继续查阅故事。

转场建议可以由作者修改后应用。应用和关闭建议都在写队列中执行，避免回退前排队的操作沿用旧稿。若计划里只有建议，应用或关闭后直接移除计划文件，删除成功后才清空内存中的计划。有节拍的计划继续保留。

- **`previewStorySettlement`**：
  - 筛选本场 `transcript.md` 中发言轮数 `>= 1` 的 AI 角色（0 轮角色自动标注跳过）；
  - 按时间线顺序为每位发言角色单独过滤出其可见的 `transcript` 片段（受 `RECAP_INPUT_CHAR_CAP` 尾取截断），调用 `recap.ts` 生成第一人称 `{ title, body, keys }`；同时汇总场景 `summaryDraft`。
- **`commitStorySettlement`**：
  1. 预校验草稿（非跳过草稿 `title`/`body` 必填）并预读取相关角色的 `memory.md`（禁止对已结算或已作废场景重复提交）；
  2. 对每位未跳过角色先 `backupFile` 再通过 `partitionSinkableForScene` 分拣出严格早于或属于本场的 `event` / `note` / 已完成记录（绝不误沉平行或下游记录），沉降该记录及本场第一人称前情至 `stories/<storyId>/areas/<areaId>/`，并写回 `memory.md`；任意角色写入报错时按回滚日志还原；
  3. 写入场景 `summary.md`；
  4. 更新 `timeline.json` 与 `scene.json` 中该场景 `status = "settled"`（同节点全部非作废场景都结算时节点置 `settled`），清理当前场及所有下游场景的 `sessions/<castId>.json` 缓存以强制按最新因果重播，并执行 `markDownstreamStale` 提示受影响下游场景。
- **`discardStoryScene`**：
  - 对所有相关角色的 `memory.md` 执行 `backupFile` → 剔除 `r.storySceneId === sceneId` 的记录（并将 `resolvedInSceneId === sceneId` 还原为 `open`）→ `scene.status = "discarded"`（不沉降记忆区，保留 `transcript.md` 资产）。
- **`rewindStoryScene`**（`story/rewind.ts`，原入口仍由 `settlement.ts` 导出）
  1. 持有场景、记事本与导演计划的写队列，严格读取本场原稿，并通过 `statPath` 区分可选文件缺失和访问失败。截断和 `backupText` 共用同一份原文，避免展示用的容错读取把 I/O 错误转成空场。所有受影响文件先读完再备份，备份全部成功才改原件。
  2. 只移除本场从指定轮起的记忆及修订，保留 `turn: 0` 的手写记录。已有场景摘要可能含撤销的内容，备份后移除。导演计划同步撤销对应节拍的产出，重算互动次数。单独起草的转场建议可能只挂在已有计划上，没有节拍记录衔接段的轮号，因此每次截断原稿都清除本场转场建议。若计划只有建议，备份后移除计划文件。旧版应用或关闭建议后留下的空计划同样处理，但必须核对原始文件的完整 v1 字段、本场 ID、空的 `beats` 数组和显式的 `transitionSuggestion: null`，避免误删因解析失败而看起来为空的计划。
  3. 写入或会话缓存清理报错时，按尝试写入的逆序恢复原文，包括出错时可能只写了一半的文件。恢复失败会提示检查项目备份。已删除的会话缓存可从原稿重建。排队中的导演修改可能先在界面生效，遇到这种冲突也放弃本次回退，保留作者的修改。
  4. 只有完成上述操作后，才在内存里替换对话和计划、修剪取材记录、刷新角色上下文。此机制可恢复运行时的读写失败，跨文件写入中途退出仍可能需要从备份恢复。

### 3.8 1:1 记事本适配器（`MemoryPanel.tsx`）

```ts
export interface MemoryNotebookAdapter {
  scopeKey: string;                 // 如 `${storyId}:${castId}`
  title: string;                    // 角色名
  records: readonly MemoryRecord[];
  memoryStale: boolean;
  compacting: boolean;
  areaId: string | null;
  areaRootDir?: string;             // 指向 stories/<storyId>/areas
  areaRevision?: number;            // 结算或浏览变更后递增，触发记忆区重扫
  variant?: "drawer" | "embedded";  // 抽屉模式隐藏编辑器独立提示
  readOnly?: boolean;               // 作废场景只读保护，禁用增删改与记忆区写入
  /** 解析每条记录的展示标签与是否超出当前时间线因果边界 */
  describeRecord?: (rec: MemoryRecord) => {
    sourceLabel: string;            // 如 "第一夜 · 客栈"
    futureLocked: boolean;          // true = 属于下游或作废节点，本场上下文未生效
    canJumpTurn: boolean;           // 仅当属于当前正在查看的场景时允许跳转
  };
  onAdd: (draft: { kind: MemoryKind; title: string; body: string; subject: string | null }) => Promise<void>;
  onRevise: (id: string, patch: MemoryPatch) => Promise<void>;
  onRefresh: () => Promise<void>;
  onJump?: (turn: number) => void;
  onAreaMutated?: () => void | Promise<void>;
}
```

### 3.9 故事读取器（`story/readers.ts`）

- **`storyConversationReader(projectPath, storyId, currentSceneId, castId, timeline, castMap)`** 实现 `ConversationReader`。角色仅可查阅本场及参演过的有效上游场，排除同节点平行场。先按在场区间和可见范围过滤，再为场次和轮次分别连续编号。没有任何可见轮次的过去场次不占号。
  - 磁盘保留 `storySceneId` 和原始轮号，供回退、作废和重排时间线使用。`remember`、`recall` 和 `revise_memory` 的返回值根据同一套映射展示角色可读的场号和轮号。手写记录、尚未落盘的回复或不可见的轮次省略相应坐标，避免角色读到另一行。
  - 角色先记事再发言时，先写 `turn: 0`，用 `pendingTurn` 记下回退所需的临时轮号。仅当台词追加成功，才将这次运行实际新增的记录绑定到真实轮号。停顿、取消或生成失败时不显示跳转，后来者占用同一轮号也不会指错人。
  - 角色修订记忆时，原记录的来源场景和轮号保持不变。每次修订先记下预计轮号和本次生成的 `pendingRunId`。台词追加成功后，只将本场、本次生成的所有修订改为真实发言轮号，并移除标识。这样即使中途有人出入场，回退台词也能一并撤销对应的正文和状态修改。上次停顿时留下的修订即使预计轮号相同，也保留原来的回退位置。
  - 每次搜索或读取都独立创建一份可见场景快照，列出场次、核对场号和读取各场共用它。这样一次无命中搜索对每个候选场只读一次，下一次调用仍能看见刚落盘的新对话。
- **`storySceneReader(projectPath, storyId, getStory, getTimeline)`（P5）**：实现 `SceneReader`，挂载给 `NARRATOR_PRESET` 使用的 5 个既有只读 tool；`list_scenes` 按时间线节点依次列出活跃与已结算场景，`read_scene_memory` 与 `area` 在时间线就绪前 fail-closed 返回空列表，就绪后自动过滤已作废或已删除时间线节点的记录并附加「角色主观以为，未必等于客观事实」声明。

---

## §4 Store 契约（`src/stores/storyRoleplayStore.ts`）

核心状态树与关键 Action：

```ts
export interface StoryRoleplayState {
  loaded: boolean;
  projectPath: string | null;
  storiesIndex: StoriesIndex;
  activeStory: StoryFile | null;
  activeTimeline: TimelineFile | null;
  activeSceneId: string | null;
  stance: PlayerStance;
  /** 每个场景的活跃多角色场记与编排运行时态 */
  sceneRuns: Record<string, {
    turns: StoryTurn[];
    runningActorId: string | null;
    streamingText: string;          // 经过 StreamTailGuard 清洗后的实时预览文本
    burstCompleted: number;
    pauseReason: "idle" | "limit" | "awaiting-player" | "natural" | "aborted";
    awaitingTargetName: string | null;
    priorityQueue: Array<{ actorId: string; directorNote?: string }>;
  }>;
  /** 每个角色在本场景的会话上下文状态（供 TurnTrace / MemoryPanel 读取） */
  actorContexts: Record<string, {
    memory: MemoryRecord[];
    memoryStale: boolean;
    contextStale: boolean;
    contextTraceByTurn: Record<number, TurnContextTrace>;
  }>;
}
```

关键 Actions：`loadStories`、`createStory`、`updateSharedKnowledge`、`upsertCastMember`、`insertTimelineNode`、`createScene`、`advanceCursor`、`toggleCastInScene`（写入 `enter`/`leave` 轮）、`setStance`、`setLiveInteractionConfig`（互动中即时写入并触发状态条刷新）、`sendAuthorTurn`、`requestDirectorChimeIn`、`stopSceneRun`、`rewindScene`、`discardScene`、`previewSettlement`、`commitSettlement`、`addCastMemory`、`reviseCastMemory`、`refreshCastMemory`。全局并发通过 `src/lib/roleplay/scheduler.ts`（底层复用 `lib/agent/scheduler.ts` 的 `MAX_CONCURRENT_RUNS`）与 `roleplayStore` 共用信号量，确保单人剧场与故事并行运行也不越界。

---

## §5 测试矩阵与 CI 护栏

| 测试文件 | 覆盖重点 |
|---|---|
| `src/lib/roleplay/__tests__/memory.test.ts` | 扩展 `storyScene=` 与 `resolvedIn=` 往返、不与 `subject` 混淆、`reviseRecord` 重开清除 `resolvedInSceneId` |
| `src/lib/roleplay/story/__tests__/store.test.ts` | `stories.json` / `story.json` / `timeline.json` 持久化、部分损坏恢复、备份删除 |
| `src/lib/roleplay/story/__tests__/timeline.test.ts` | 任意位置插节点重排、`filterCausalRecords` 屏蔽未来与平行场景、无归属/本场未来已兑现记录还原为 `open`、中段插场标脏下游 |
| `src/lib/roleplay/story/__tests__/knowledge.test.ts` | 公共知识放行 `restricted` 角色、私有 `hidden` 覆写优先于公共、主角公共特征及 `mode: "all"` scope 兼容 |
| `src/lib/roleplay/story/__tests__/transcript.test.ts` | 多角色 `transcript.md` 渲染与解析、含 `·` 角色名、代码围栏与正文标题转义、入离场区间、私密 `vis=none` 与代演密语可见性 |
| `src/lib/roleplay/story/__tests__/projection.test.ts` | 增量投影极性对齐、连续非己方合并、空自言与超长单轮重播 |
| `src/lib/roleplay/story/__tests__/context.test.ts` | 常驻公共知识与因果记忆压缩存活、`refreshStoryStaticContext` 主角账本刷新、叙事时钟隔离 |
| `src/lib/roleplay/story/__tests__/run.test.ts` | `sessions/<castId>.json` 序列化恢复、`prepareStoryContinuedHistory` 压缩保轮、重播不泄漏 `summary.md`、`contextHash` 一致性 |
| `src/lib/roleplay/story/__tests__/router.test.ts` | `[@目标]` 解析（含多词名与别名）、`StreamTailGuard` 流式缓冲、`parseAuthorMentions` 边界、`director` 兜底路由 |
| `src/lib/roleplay/story/__tests__/orchestrator.test.ts` | 显式目标接力、多 `@` 豁免、目标为玩家/接管时停止、导演插话与失败保留队列、互动中实时增减 `autoTurnLimit`、`AbortError` 收尾 |
| `src/lib/roleplay/story/__tests__/settlement.test.ts` | 跳过 0 轮角色、平行场景不提前沉降、失败回滚原子性、作废与按轮回退精准清理（保留 `turn: 0`） |
| `src/lib/roleplay/story/__tests__/readers.test.ts` | `storyConversationReader` 稀疏轮号重排、`storySceneReader` 关键字检索、作废场景隔离与无失效 `sc-*#N` 链接 |
| `src/stores/__tests__/storyRoleplayStore.test.ts` | 故事 Store 因果 `agentMemory`、超前会话重播、并发抢占防护、旁白 `rejectAll` 与配对修复、非阻塞发送与跨 store 信号量竞争 |
| **既有仓库护栏（必跑）** | `agentToolBudget.test.ts`、`toolDefinitionsSnapshot.test.ts`、`currentTime.test.ts`、`localeTerms.test.ts`、`localeParity.test.ts`、`docStatus.test.ts`、`docSourceRefs.test.ts`、`uiContract.test.ts`、`focusRing.test.ts` |

---

## §6 分期 PR 切分（P1–P5）

1. **PR 1（P1 · 底座与管理）**：`area.ts` 参数化、`story/{model,store,timeline,knowledge}.ts`、`prefs.ts`（`app:roleplayMode`）、`staleRefs.ts`、P1 store 骨架、左栏故事/公共知识/角色/时间线与平行场景 UI、`RoleplayPanel` 模式切换。验收：可新建多故事、导入/创建角色、配置公共知识、任意插入节点与平行场景，单人剧场无回归。
2. **PR 2（P2 · 投影、隔离与记事本复用）**：`memory.ts` 扩展、`story/{transcript,projection,context,run,readers}.ts`、`MemoryPanel` / `AreaBrowser` 适配器化、中栏剧本稿面与三种姿态切换（含接管）。验收：单步发言完美运转；未入场/私密/未来节点严格隔离；切换姿态零系统消息重算；玩家可查看与修改任意角色记事本。
3. **PR 3（P3 · 显式互动与导演编排）**：`story/{router,orchestrator}.ts`、`[@目标]` 解析、底栏实时可调自主互动与轮数步进器、右栏「导演与进度」面板（要求在场未发言角色插话、拉入未入场角色）。验收：两 AI 自动接力至上限停下，点向玩家立即交棒，互动中动态调整轮数实时生效。
4. **PR 4（P4 · 结算、作废与回退）**：`story/settlement.ts`、`StorySettlementModal` 多角色预览落盘、作废与按轮回退、中段回插下游 `staleUpstream` 提示条（状态组 `facetState` 集成暂缓）。验收：结算写入各自记忆区与场记摘要；回退与作废保留备份且不误伤早期记录。
5. **PR 5（P5 · 故事旁白闭环）**：`storySceneReader` 接入 `NARRATOR_PRESET`，验证工具预算与快照零增量后开放故事旁白转写正文。

---

## §7 交互原型验收说明

与本 LLD 同步产出的交互原型位于工作室路由 **`/#story-theater`**（`prototypes/src/StoryTheater.tsx` + `storyTheaterFixtures.ts` + `story-theater.css`），采用全内存模拟数据验证以下核心体验与边缘场景：

1. **多故事切换与故事公共知识编辑**：在「雾港暗潮」与「雪原旧约」间切换验证隔离性，打开公共信息弹窗实时增删公共背景与公共知识条目。
2. **非线性时间线与平行场景**：在 `T1`/`T2`/`T3` 任意间隙插入时间点，在 `T2` 下并列切换 `码头密会` 与 `灯塔值守室` 两个平行场景。
3. **显式指定对象互动 + 互动中实时调轮数**：触发 `沈砚 → 林晚` 连续模拟对话；在流式/接力进行中直接加减轮数上限或关掉开关，验证即时停下或延续；触发指向玩家角色 `许砚` 时验证自动交棒暂停。
4. **导演拉人与要求插话**：在右侧「导演与进度」面板点击在场未发言角色的「要求 TA 插话」，或把未入场角色「拉入本场」，观察系统入场事件与下一轮插队响应。
5. **三种姿态切换与无缝接管**：在「导演 / 玩家角色：许砚 / 接管：沈砚」间随时切换，接管状态下发送的台词渲染作者代演左规并自动暂停该 AI。
6. **复用 1:1 记事本查看与修改**：在右侧「角色记事本」切换沈砚 / 林晚 / 魏三，直观验证魏三没有 `T1 客栈暗谈` 的记忆；站在早期节点查看未来节点记录时呈现「下游节点 · 本场未生效」标示，支持增删改记录与浏览记忆区条目。
7. **多角色结算预览、作废与按轮回退**：打开「结算本场」预览各参演角色第一人称前情并提交；支持按轮回退截断与宽/窄屏（900px）、六套内置明暗主题预览。

> **原型与正式应用的有意差异**：原型中的 AI 回复、前情生成与取材追溯数字由内存确定性模拟器生成，不接触磁盘、SQLite、`runAgent` 或外部模型 API；正式实现时将由 `storyRoleplayStore` 对接真实文件存储与并发调度器。
