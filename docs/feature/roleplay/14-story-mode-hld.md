# 剧场「故事」模式：多角色与时间线编排 — HLD

> **状态：`shipped`** —— 开放决策 D1–D8 已实施落地并完成单测与回归门禁；源码索引见 [README.md](README.md) 与 [15-story-mode-lld.md](15-story-mode-lld.md)。
> 前置阅读：[01-overview.md](01-overview.md)（四条核心不变量）、[06-scene-and-memory-area.md](06-scene-and-memory-area.md)（转场与记忆区）、[13-scene-memory-and-narrator-archive-plan.md](13-scene-memory-and-narrator-archive-plan.md)（场次坐标与四档身份）。

---

## §0 一句话定位

在「剧场」（`Cmd+3`）内新增与现有单人对话并行的**「故事」（Story）**模块：在一个独立故事容器内支持**多 AI 角色建档与修改**、**故事级可选公共背景与公共知识**、**可任意位置插入与推进的非线性时间线**、**支持平行分支的多角色场景**、**玩家在「导演 / 玩家角色 / 随时接管任一 AI 角色」三种姿态间零缓存失效切换**、**基于显式指定回复对象与导演点名加入的受限自主互动（轮数上限在互动中实时可调）**，以及**「故事 × 角色 × 在场 × 因果时间」四重结构隔离的私有记忆系统（直接复用 1:1 剧场记事本并支持玩家随时查看与编辑）**；底层完整复用 `runAgent`、`RoleKnowledgeConfig`、`ROLEPLAY_PRESET`、`memory.ts`、`area.ts` 与 `MemoryPanel`，零改动 `lib/agent/*`，不破坏现有单人扮演工作流。

---

## §1 起点分析：现有剧场的边界与可复用底座

### 1.1 为什么不能直接套用现有单人剧场数据结构

现有剧场（`src/lib/roleplay/` + `src/stores/roleplayStore.ts` + `src/components/roleplay/`）在架构上围绕「**玩家 ↔ 单个角色**」构建，存在五个结构性假设：

1. **扁平花名册与全局域隔离**：`agents.json` 是项目级单一清单，每个角色目录 `<agentId>/` 直接对应唯一一条对话线，缺乏「故事」这一级作用域与公共知识承载层。
2. **二元说话人模型**：`SceneTurn.speaker` 只有 `"author" | "agent"`，无法表达「多角色同场轮流发言」「角色显式对特定另一位角色说话」「角色中途入场/离场」「人类临时接管某个 AI 角色」或「仅对特定角色可见的导演私密提示」。
3. **1:1 会话绑定**：现行模型下「1 个角色 = 1 份 `transcript.md` = 1 份 `session.json` = 1 份 `memory.md` = 1 个 `areaId`」，而多角色场景是**一份权威场记（`transcript.md`）投影出 N 份各自私有的 `sessions/<castId>.json`**。
4. **单线程历史与无时间线轴**：现有归档（`archive/transcript-NN.md`）是线性追加的序号，无法在过去节点之间任意插场、无法在同一时间节点开出平行场景、也没有全局时间线游标。
5. **作者身份固化在 `history[0]`**：`AuthorPersona` 直接写进 `buildSystemPrompt`（`context.ts`），切换身份会触发「绑定内容已更新」并需要重写 `history[0]`、作废整条 Prompt 缓存前缀；而故事模式要求玩家在场景中途「随时接管某个角色或切回导演」。

### 1.2 复用与新建分层矩阵

| 层次 | 复用策略 | 模块 / 符号 | 说明 |
|---|---|---|---|
| **Agent 运行内核** | **直接复用（零改动）** | `lib/agent/runtime.ts` (`runAgent`)、`lib/roleplay/scheduler.ts`（共享 `MAX_CONCURRENT_RUNS = 3` 并发信号量）、`lib/agent/compact.ts`、`lib/agent/structured.ts` | `runAgent` 已与 UI / store 解耦；信号量由 `lib/roleplay/scheduler.ts` 在单人剧场与故事间全局共享，防止并发打满连接 |
| **扮演能力与知识隔离** | **直接复用（零改动）** | `lib/roleplay/presets.ts` (`ROLEPLAY_PRESET` / `NARRATOR_PRESET` / `subAgentsFor`)、`lib/roleplay/model.ts` (`RoleKnowledgeConfig`)、`lib/roleplay/knowledge.ts` (`resolveCharacterKnowledge`) | 角色与旁白的工具权限、白名单子代理与按角色收窄的知识池原样继承；公共知识池复用 `KnowledgePoolEntry` 结构 |
| **记忆区存储与检索** | **轻度参数化（向后兼容）** | `lib/roleplay/area.ts` (`areasRoot` 等路径函数增加可选 `rootDir`) | 允许故事记忆区落在 `.ai-writer/roleplay/stories/<storyId>/areas/` 下，与单人扮演物理隔离 |
| **常驻记忆模型** | **轻度参数化（向后兼容）** | `lib/roleplay/model.ts` (`MemoryRecord` 增加可选 `storySceneId`、`resolvedInSceneId`)、`lib/roleplay/memory.ts`（序列化，因果过滤纯函数位于 `lib/roleplay/story/timeline.ts`） | 单人扮演忽略新字段；故事模式用纯函数按时间线先后过滤可见记忆，未参与的场景自然无记录 |
| **1:1 记事本 UI** | **轻度适配器化（向后兼容）** | `components/roleplay/MemoryPanel.tsx`、`components/roleplay/AreaBrowser.tsx` | 抽离可选 `MemoryNotebookAdapter` 与 `areaRootDir` prop；缺省回退 `useRoleplayStore`，单人剧场零变化，故事模式直接复用并支持玩家跨角色查看与修改 |
| **摘要与读工具** | **轻度扩展（零新工具 Schema）** | `lib/roleplay/recap.ts`、`lib/roleplay/sceneTools.ts`、`lib/roleplay/conversationTools.ts` | 保持工具名与 JSON Schema 完全不变（守住 `agentToolBudget.test.ts` 与 `toolDefinitionsSnapshot.test.ts` 棘轮），仅在故事模式下注入面向故事的 `ConversationReader` / `SceneReader` 实现 |
| **故事领域层（新建）** | **全新模块** | `src/lib/roleplay/story/`（`model.ts`、`store.ts`、`timeline.ts`、`transcript.ts`、`knowledge.ts`、`projection.ts`、`context.ts`、`router.ts`、`orchestrator.ts`、`run.ts`、`settlement.ts`、`readers.ts`） | 承担故事容器、公共知识合并、时间线、多角色投影、四重隔离、显式点名与防失控编排、多角色结算与故事读取器 |
| **状态与界面（新建）** | **全新 Store + UI** | `src/stores/storyRoleplayStore.ts`、`src/components/roleplay/story/*` | UI 复用 `ScriptText`、`TurnTrace`、`MemoryPanel`、`AreaBrowser`、`RoleKnowledgePicker` |

---

## §2 目标、非目标与十条不变量

### 2.1 目标与非目标

| 目标（做什么） | 非目标（明确不做） |
|---|---|
| 支持创建/切换多个独立「故事」，故事内管理多个 AI 角色、可选公共背景/知识与可选玩家角色 | 不改动、不迁移现有单人剧场数据结构，两者在剧场内并行共存 |
| 支持非线性、可任意插入与并联的「时间线节点 + 场景」编排 | 不提供无上限的 AI 永久自嗨循环（必须受互动中可实时调节的有限轮数硬约束） |
| 支持单场景多 AI 角色通过显式指定回复对象互动、导演面板拉人/要求插话、及受控自主推进 | 不把故事记忆区并入项目 `loreIndex`，不引入跨角色共享动态记忆池 |
| 支持玩家在「导演 / 玩家角色 / 随时接管某 AI 角色」间无缝切换 | 不给 AI 角色下发「唤醒其他角色」或读取他人私有会话的工具 |
| 故事内每名 AI 角色拥有独立记事本与记忆区，未参与的场景与未告知的秘密彼此不知情；玩家可随时查看并修改任意角色记事本 | 时间线中段插入新场景时，不静默自动重写下游已结算场景的正文与记忆 |

### 2.2 十条架构不变量

继承剧场既有 7 条不变量（[01-overview.md](01-overview.md) §3、[06-scene-and-memory-area.md](06-scene-and-memory-area.md) §11、[13-scene-memory-and-narrator-archive-plan.md](13-scene-memory-and-narrator-archive-plan.md) §3）：
1. **资产与缓存分离**：场景 `transcript.md` 是只追加、永不静默丢字的创作资产；模型会话 `sessions/<castId>.json` 只是缓存，损坏或截断时可从 `transcript.md` 投影重建。
2. **常驻块永不出局**：角色绑定知识、故事公共知识与常驻记忆进 prelude 的独立消息，不进 `meta.seedContext`，确保上下文折叠时不会丢失人设、公共前提与未了结约定。
3. **结构性隔离**：角色间互不可见不靠系统提示词叮嘱，而靠工具集与投影过滤在代码层封死。
4. **记忆是记录，不是摘要**：未兑现约定（`pact` / `todo`）与关系（`bond`）保留在常驻层，不因滚动摘要被模糊化。
5. **记忆区绝不并入 `loreIndex`**：避免污染正典检索、知识库墙、一致性检查与同步导出。
6. **废弃场次默认不可见**：作废场景不进入常驻、记忆区与默认检索。
7. **不物理毁坏作者文字**：退回与作废操作前必先走 `backupFile`。

在此之上，故事模块新增 3 条核心不变量：

8. **不变量 8（一对多视角投影）**：一个场景仅有一份权威 `transcript.md`；但每个参演 AI 角色各自拥有一份私有 `sessions/<castId>.json` 与私有工具轨迹（`remember` / `recall` / `read_lore_entity`）。任何角色只看见经 `projectDeltaForActor` / `selectStoryReplayTurns` 过滤并重写视角后的消息流，绝不共享同一份 wire history。
9. **不变量 9（公共静态前提与四重动态隔离）**：作者配置的故事「公共背景与公共知识」对故事内全部参演角色可见且只读；所有**动态剧情记忆**（场景经历、记事本 `memory.md`、记忆区条目）则严格满足四重结构隔离——**属于当前故事 × 属于该角色自己 × 发生在其入场之后且对其可见 × 所属场景时间线严格早于当前场景（`order < currentOrder`）或无场景归属**。未参与的场景、同节点平行场景与未来时间线节点在注入与检索路径上被结构性屏蔽。
10. **不变量 10（有限预算与编排外置）**：角色只能在台词声明层面表达「正在对谁说话」（`targetActorIds`），工具集内**永不提供** `wake_agent` 类直接唤醒工具；是否激活下一位角色完全由外置 `runSceneOrchestration` 裁决，且必须满足实时可调的有限步数预算（`burstCompleted < liveAutoTurnLimit`），随时可被导演插话、停止或玩家接管抢占。

---

## §3 核心领域模型与概念关系

### 3.1 实体关系图

```mermaid
erDiagram
    STORY ||--|| STORY_SHARED_KNOWLEDGE : "可选公共背景与知识"
    STORY ||--o{ TIMELINE_NODE : "有序包含 (nodes)"
    STORY ||--o{ STORY_CAST_MEMBER : "拥有角色副本 (cast)"
    TIMELINE_NODE ||--o{ STORY_SCENE : "锚定 0..N 个平行场景"
    STORY_CAST_MEMBER ||--o| STORY_AREA : "1:1 绑定故事内私有记忆区"
    STORY_CAST_MEMBER }o--o{ STORY_SCENE : "入场/离场 (castIds)"
    STORY_SCENE ||--|| SCENE_TRANSCRIPT : "唯一权威资产 (transcript.md)"
    STORY_SCENE ||--o{ ACTOR_SESSION : "一对多投影缓存 (sessions/castId.json)"
```

### 3.2 核心 TypeScript 接口草图

```ts
export interface StorySharedKnowledge {
  /** 可选的故事总体背景介绍（所有参演角色共知）。 */
  premise: string;
  /** 可选的公共公开备忘/规则说明（自由文本）。 */
  notes: string;
  /** 可选的公共知识库条目/特征（复用 KnowledgePoolEntry 结构，全员可见）。 */
  pool: KnowledgePoolEntry[];
}

export interface StoryMeta {
  id: string;                 // st-<base36>-<rand4>
  title: string;
  sharedKnowledge: StorySharedKnowledge;
  cursorNodeId: string | null;// 当前故事推进游标所在的时间线节点
  activeSceneId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface TimelineNode {
  id: string;                 // tn-<id>
  label: string;              // 叙事时间标签，如 "第一夜 · 雨夜码头"
  summary: string;            // 节点概要
  status: "planned" | "active" | "settled";
}

export interface StoryCastMember {
  id: string;                 // sc-<id>
  control: "agent" | "player";
  name: string;
  primaryDirPath: string | null;
  knowledge?: RoleKnowledgeConfig; // 角色私有知识池配置（control === "agent" 时有效）
  modelId: string | null;          // null = 跟随全局模型
  areaId: string | null;           // 指向 stories/<storyId>/areas/<areaId>
  sourceAgentId?: string;          // 仅记录从单人剧场复制导入的来源，运行时无引用
  personaInstruction: string;      // 角色扮演指令（存入 cast/<id>/agent.md）
  createdAt: number;
  updatedAt: number;
}

export interface SceneInteractionConfig {
  autoInteract: boolean;      // 是否允许角色间按显式指定对象接力互动
  autoTurnLimit: number;      // 单波允许 AI 连续接力的上限（1..10，互动进行中可实时调节）
  fallbackMode: "pause" | "heuristic" | "director"; // 未指定对象时的兜底策略
  routerModelId: string | null;                     // fallbackMode === "director" 时可选轻量模型
}

export interface StoryScene {
  id: string;                 // sn-<id>
  title: string;
  timelineNodeId: string;     // 锚定到哪一个 TimelineNode
  premise: string;            // 场景开场环境与前提
  goal: string;               // 本场预期推进目标（供导演进度区参考）
  status: "draft" | "active" | "settled" | "discarded";
  castIds: string[];          // 初始/当前登记在场的角色 id 列表
  interaction: SceneInteractionConfig;
  staleUpstream?: boolean;    // 上游时间线发生回插或修改时置 true，提示作者而非静默重写
  createdAt: number;
  updatedAt: number;
}

export type TurnVisibility = "public" | { only: string[] };

export interface StoryTurn {
  index: number;              // 场景内单调递增（1-based）
  kind: "dialogue" | "director" | "system";
  actorId: string | null;     // dialogue 时为 castId；director / system 时可为 null
  actorName: string;
  controlledBy: "agent" | "author"; // 区分 AI 演出还是作者接管/玩家输入
  visibility: TurnVisibility; // 默认 "public"；私密提示或密语走 { only: [castId] }
  targetActorIds?: string[];  // 本轮显式指定回复的对象（来自作者 @ 或 AI 尾行协议）
  systemEvent?: { type: "enter" | "leave" | "beat"; actorId?: string };
  at: number;                 // Unix 秒（真实落盘时间，不直接当叙事时间喂给角色）
  text: string;
  replyTo?: number;
  facetStates?: FacetStateChange[];
}

export type PlayerStance =
  | { mode: "director"; targetCastId?: string | null } // 导演模式（可同时在输入栏指定点名目标）
  | { mode: "player-role"; playerCastId: string }      // 以玩家自建角色身份参与
  | { mode: "takeover"; castId: string };              // 临时接管某个 AI 角色代演
```

### 3.3 时间线机制与任意位置插场

1. **叙事时间与物理时间解耦**：`TimelineNode.label` 承载故事内的时间坐标（「三天前」「雨夜」「次日黎明」），排序由 `timeline.json` 中 `nodes` 数组的顺序（即 `order` 下标 `0, 1, 2...`）决定，不依赖现实系统时钟。
2. **任意位置插入节点与平行场景**：
   - 用户可在时间线任意两个节点之间（甚至最前端）插入新节点 `T_new`，或在已有节点下创建多个**平行场景**（例如同一时刻「码头暗巷」与「城主书房」两线并行）。
   - 时间线支持「推进游标」（将当前节点标为已完结并推进至下一节点），也允许用户手动切换回早期节点补拍过渡戏。
3. **中段回插（`T1.5`）的因果规则**：
   - 在 `T1.5` 演出的角色，通过因果过滤（`order < order(T1.5)`）**天然看不到** `T2` / `T3` 中已发生的未来事件，不会剧透；同时若角色**未参与** `T1` 中的某个平行场景，则 `T1` 该场景下的记录也不会出现在其记事本与记忆区中。
   - 对已在 `T2` / `T3` 结算过的下游场景：系统**不静默改写**其 `transcript.md` 与摘要，仅在 `T1.5` 结算产生新记忆后，为同一角色参演且 `order > order(T1.5)` 的下游场景标上 `staleUpstream: true` 温和提示，由作者决定是否重演或微调。

---

## §4 磁盘布局与多角色 Transcript 格式

### 4.1 目录树

所有数据落在项目 `.ai-writer/roleplay/stories/` 下，与既有单人扮演（`agents.json`、`areas/`、`<agentId>/`）平级且互不干扰：

```text
.ai-writer/roleplay/
├── agents.json                         # 既有：单人剧场花名册（不动）
├── areas/                              # 既有：单人剧场记忆区（不动）
├── <agentId>/                          # 既有：单人剧场角色目录（不动）
└── stories/                            # 新增：故事模块根目录
    ├── stories.json                    # 故事索引与最近打开 id
    └── <storyId>/
        ├── story.json                  # StoryMeta（含 sharedKnowledge）+ cast 顺序
        ├── timeline.json               # TimelineNode[] 有序数组 + 节点-场景索引
        ├── areas/                      # 故事作用域私有记忆区（与全局 areas/ 物理隔离）
        │   └── <areaId>/
        │       ├── meta.json
        │       └── history/<entry>/index.md
        ├── cast/
        │   └── <castId>/
        │       ├── agent.md            # frontmatter + 角色扮演指令
        │       └── memory.md           # 故事作用域常驻记忆（带 storySceneId / resolvedInSceneId）
        ├── narrator/
        │   └── memory.md               # 故事旁白记事本（narrator-st-xxx）
        └── scenes/
            └── <sceneId>/
                ├── scene.json          # StoryScene 元数据
                ├── transcript.md       # 唯一权威多角色剧本记录（只追加）
                ├── summary.md          # 结算/压缩时写出的场景客观提要
                └── sessions/
                    └── <castId>.json   # 该 AI 角色在本场景的私有 wire history + meta
```

**落盘原则**：沿用 `.ai-writer/` 文件夹机制（跟随项目走、`projectBackup` 自动打包、不被 `chat_sessions` 的 5 条上限裁剪、作者可用外部编辑器阅读与救援）。若 `stories.json` 损坏，可通过扫描 `stories/*/story.json` 与 `scenes/*/scene.json` 无损重建索引。

**同一项目的并发保存。** `replaceFile` 保证单份 JSON 完整，但两个场景分别保存时都会覆写整份 `timeline.json`，公共背景与角色模型也会覆写同一份 `story.json`。因此 `story/writeQueue.ts` 按完整项目文件路径排队，在队列内取最新状态、合并、写盘并发布。写失败只拒绝该次调用，后续操作仍能继续。重开项目也要等对应文件写完再读取，排队期间切换项目或故事不能把旧动作应用到新故事。

涉及多份文件时同步预留本次需要的元数据和对话记录，随后才可依次取记忆、导演计划，避免反向等待。独立项目互不阻塞。自主互动调整仍即时生效，轮到它落盘时会在最新场景上补回排队期间的改动。设置页清理失效绑定也使用同一故事文件队列，在释放前只通知当前故事剔除已确认失效的路径，避免随后保存模型时将旧绑定写回。队列在当前窗口内生效，外部编辑器不参与。

### 4.2 多角色 `transcript.md` 格式

在既有 `transcript.md`（[transcript.ts](../../../src/lib/roleplay/transcript.ts)）容错标题语法上扩展单行 HTML 注释元数据（人类阅读纯正剧本感，机器无损还原视角、指定对象与在场态）：

```markdown
<!-- roleplay-story-transcript v1 story=st-xxx scene=sn-yyy -->

## [1] 导演 · 2026-12-27 00:10 <!-- kind=director by=author -->

雨夜的码头只有一盏风灯在晃。

## [2] 沈砚 · 2026-12-27 00:11 <!-- kind=dialogue actor=sc-shen by=agent to=sc-lin -->

*他收拢伞骨，目光看向刚走上栈桥的林晚。*
「比约定的时刻晚了半刻，密信带来了吗？」

## [3] 导演 · 私密提示 · 2026-12-27 00:11 <!-- kind=director by=author vis=sc-lin -->

（仅林晚可见）你袖中暗藏的密信刚刚被雨水浸湿了边角。

## [4] 系统 · 入场 · 2026-12-27 00:12 <!-- kind=system by=author event=enter actor=sc-wei -->

魏三披着蓑衣从货棚阴影里走了出来。

## [5] 沈砚 · 2026-12-27 00:13 <!-- kind=dialogue actor=sc-shen by=author to=sc-wei -->

「老魏，货舱那边清场了？」
```

说明：
- `to=sc-lin` 记录该轮发言显式指定的回复对象；解析自导演/玩家的 `@` 点名，或 AI 输出末尾协议标签（落盘前剥离协议尾行，稿面仅渲染克制的 `→ 林晚` 徽标）。
- `[5]` 的 `by=author` 表示这一轮由**玩家接管沈砚**亲手打出；投影到沈砚自身历史时归为他自己的发言，投影到其他在场角色历史时与 AI 沈砚的发言一视同仁。
- 角色的「在场时间段」直接由初始 `scene.json.castIds` 与 `event=enter` / `event=leave` 轮次实时推算，回退时同步还原在场状态。

---

## §5 上下文装配、公共知识合并与记事本复用

### 5.1 单角色私有 Wire History 结构

每个参演 AI 角色 `C` 在场景 `S` 中维护自己独立的 `sessions/<C>.json`，严格保持 `01-overview.md` 不变量 2 的消息分层与 Prompt 缓存前缀稳定性：

```text
[0] system  ← 角色 C 的身份 + 主条目正文 + 扮演指令 + 故事公共背景（premise/notes）
              + 多角色剧本读法与回复对象协议 + 隔离契约
              （注意：不写入玩家当前姿态！导演 / 玩家角色 / 接管切换 0 次缓存失效）
[1] user    ← 【故事公共知识】+【绑定条目】合并后的常驻内容（prelude，压缩不丢）
[2] user    ← 【记忆】角色 C 的常驻记忆两级清单，经因果过滤（order < order(S) 或 null）
[3] user    ← 【场景】首轮自动命中知识库 + 本场 premise + 当前初始在场人物表（meta.seedContext，可压缩丢弃）
[4..]       ← 经 projectDeltaForActor(transcript, C) 增量投影后的历史对话 + C 自己的 tool 调用轨迹
```

遵循 `currentTime.test.ts` 护栏约束：`history[0]` 不注入现实世界时钟，场景叙事时间完全来自当前 `TimelineNode.label` 与 `scene.premise`。

### 5.2 故事公共知识与角色私有知识池合并规则（D2）

故事支持可选的 `StorySharedKnowledge`（背景介绍 `premise`、公共备忘 `notes`、公共知识池 `pool`），与单角色 `RoleKnowledgeConfig` 按以下确定性规则合并：

1. **System 层注入**：非空的 `sharedKnowledge.premise` 与 `sharedKnowledge.notes` 作为 `## 故事背景与公共信息` 写入每名参演 AI 角色的 `history[0]`（并纳入该角色的 `storyContextSignature` 基线，作者修改公共信息后全员亮起更新提示）。
2. **知识池合并与覆盖优先级**：
   - 将 `sharedKnowledge.pool` 与角色私有的 `knowledge.pool` 合并后传给 `resolveCharacterKnowledge`：公共池条目对故事内所有 AI 角色**自动可见**（即使该角色自身处于 `mode: "restricted"` 限制模式）。
   - 若同一条目既在公共池又在角色私有池中配置，遵循**私有覆写优先于公共配置**：例如公共池某人物主条目可见，但某角色显式将其中一条秘密特征设为 `hidden`，仍对其保持隐藏；若公共池标为 `resident`，则在 `[1]` prelude 中归入 `【故事公共知识】` 分区。
   - **只读不写**：AI 角色对故事公共知识完全只读，只有作者可在故事面板中编辑。

### 5.3 一对多视角投影算法（`projectDeltaForActor`）

当轮到 AI 角色 `C` 发言时，只读取权威 `transcript.md` 中自 `meta.lastSyncedTurnIndex` 之后的新增轮次，投影为发给 `C` 的增量消息：

1. **在场与可见性过滤**：未入场前、离场后、以及 `visibility` 为 `{ only: [...] }` 且不含 `C` 的轮次直接跳过；**未参与的场景永远不会出现在 `C` 的任何历史或回放中**。
2. **连续非己方轮次合并**：连续出现的导演指令、私密提示（仅当对 `C` 可见时）、系统入离场事件、其他角色（含玩家角色）的台词（附带谁对谁说，如 `【沈砚 → 林晚】`），合并打包进**一条** `role: "user"` 增量消息，避免连续多条 `user` 违反 Anthropic / Gemini 交替轮次要求。
3. **玩家接管自身轮次的处理**：若作者曾以 `takeover` 姿态代替 `C` 说了第 `k` 轮（`actorId === C && controlledBy === "author"`），紧接 `user` 后投影为 `role: "assistant"`；若相邻已是 `assistant`，则折叠进下一条 `user` 增量的前缀说明中（`【你刚才已作出如下反应】…`），保证 wire 协议消息极性永不冲突。
4. **私有工具隔离**：`C` 触发的 `remember` / `recall` / `read_lore_entity` / `search_conversation` 及其工具返回只写入 `sessions/<C>.json`，绝不写入场景 `transcript.md`。

### 5.4 复用 1:1 记事本与四重记忆隔离（含玩家查看/修改）

```mermaid
flowchart LR
    M["角色 C 的动态记忆资产"] --> F1{"1. 故事边界<br/>属于当前 storyId?"}
    F1 -- "是" --> F2{"2. 角色边界<br/>属于 castId == C?"}
    F2 -- "是" --> F3{"3. 参与边界<br/>C 参演过该场景?"}
    F3 -- "是" --> F4{"4. 时间线因果<br/>order < 当前节点?"}
    F4 -- "是" --> CTX["进入 C 的上下文<br/>prelude + 记忆区检索"]
    F1 -- "否" --> DROP["结构性屏蔽"]
    F2 -- "否" --> DROP
    F3 -- "否 (未参演)" --> DROP
    F4 -- "否 (未来/平行)" --> DROP
```

1. **直接复用 1:1 记事本（`MemoryPanel` + `AreaBrowser`）**：
   - 在架构上为 [MemoryPanel.tsx](../../../src/components/roleplay/MemoryPanel.tsx) 引入可选的 `MemoryNotebookAdapter`（`scopeKey`、`title`、`records`、`memoryStale`、`compacting`、`areaId`、`areaRootDir`、`areaRevision`、`variant`、`readOnly`、`describeRecord`、`onAdd`、`onRevise`、`onRefresh`、`onJump`、`onAreaMutated`）；未传入时默认连接单人剧场 `useRoleplayStore`（现有功能零改动），故事模式注入面向 `stories/<storyId>/cast/<castId>/memory.md` 与 `stories/<storyId>/areas/<areaId>/` 的适配器。
   - **角色记忆归属与因果过滤**：每条记忆记录携带 `storySceneId`（产生它的场景）及可选 `resolvedInSceneId`（在哪个场景兑现/作废）。角色只会在**自己实际参与过的场景**中写下记忆，未参与的场景天然不会进入其记事本；而在较早时间线节点构建 `C` 的上下文时，`order >= currentOrder` 的未来记录与未来才发生的已兑现状态变更均会被过滤或还原，保证不剧透。
2. **玩家随时查看与编辑任意角色记事本**：
   - 右侧抽屉「角色记事本」页签顶部提供**角色切换胶囊**，玩家可随时切换查看故事内任意一位 AI 角色的常驻记事本（约定 / 待办 / 事件 / 关系 / 前情）及其长期记忆区，并可直接**新增、编辑正文、标记已兑现/作废或重新生效**（落盘前一律先 `backupFile`）。
   - **玩家视角 vs 模型视角分明**：当玩家身处早期时间线节点（如 `T1`）打开某角色记事本时，玩家仍能看见该角色在下游节点（如 `T3`）记下的记录以便统筹全局，但界面上以来源节点/场景标注与克制标签注明**「下游节点 · 本场未生效」**；而本场内可跳转轮次的记录直接支持点击跳回对应的 `transcript.md` 轮次。
   - 玩家修改某角色记事本后，系统允许即时刷新该角色本场会话的 `[2]` 记忆 prelude 块，这既是纠偏入口，也是**「主动告知」**的显式渠道之一（其余两条途径为：场内公开对话、导演私密提示）。

---

## §6 场景编排器、显式点名互动与实时可调轮数控制

### 6.1 场景状态机（含导演加入与实时上限）

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Routing : "作者发言 / 导演要求插话 / 推进"
    Routing --> PausedAwaitingPlayer : "目标为玩家角色或被接管角色"
    Routing --> ActorRunning : "导演点名 / 作者@ / 上轮显式to目标"
    Routing --> PausedNatural : "未指定回复对象且兜底为pause"
    ActorRunning --> LiveBudgetCheck : "角色完成本轮并写入 transcript"
    ActorRunning --> Idle : "作者点停止 / 插话 / 接管抢占"
    LiveBudgetCheck --> Routing : "实时读 autoInteract=true 且 burstCompleted < liveLimit"
    LiveBudgetCheck --> PausedLimit : "burstCompleted >= liveLimit 或开关已关闭"
    PausedLimit --> Routing : "作者调高上限或点「继续」"
    PausedAwaitingPlayer --> Idle : "等待玩家以该角色或接管身份回应"
    PausedNatural --> Idle : "等待作者新指令"
```

### 6.2 显式指定对象与导演面板加入机制（D3）

1. **AI 角色显式指定发言对象（零额外路由调用）**：
   - 在多角色 system 提示中约定轻量尾行协议：AI 在每次回复末尾附一行不可见于正文的指定标签，例如 `[@林晚]`（或 `[@林晚, @魏三]`；若自言自语、面向众人停顿或等待导演安排则写 `[@停顿]` 或省略）。
   - 解析器在写入 `transcript.md` 前剥离该协议行，将其解析为 `StoryTurn.targetActorIds`，并在稿面角色名旁渲染克制的指向标（如 `沈砚 → 林晚`）。
   - 这保留了文学剧本的纯正读感，同时**不新增任何工具 Schema、不消耗额外导演路由调用**，且角色自身仍然不持有任何唤醒他人工具（遵守不变量 10）。
2. **外置编排器裁决优先级**：
   1. **导演面板显式要求加入 / 插话（最高优先）**：
      - 若场景内有**在场但未被 `@` 到**的 AI 角色，导演面板中的在场角色卡片上提供**「要求 TA 发言 / 插话」**按钮（可选附带一句导演侧提示，如「在门外听到这句后推门插话」），点击后直接插队进入下一轮，哪怕前两人正在连续对戏也能随时把第三人拉入对话。
      - 对**故事花名册中尚未在本场出现**的角色，提供**「拉入本场」**操作：先追加 `kind=system event=enter` 轮次使其正式入场，再按需排入发言。
   2. **作者发言中的 `@角色`**：按 `@` 顺序入队。
   3. **上一轮 AI 角色的 `targetActorIds`**：过滤不在场与本人后：
      - 若目标命中**玩家角色**或**当前正处于玩家接管状态的角色** → **立即停止自动接力**，进入 `PausedAwaitingPlayer`，提示「`{发言者}` 正在对 `{目标}`（你）说话，轮到你回应」；
      - 若目标为**其他 AI 角色**，且当前实时开关开启、已执行接力步数 `burstCompleted < liveAutoTurnLimit` → 调度目标角色回复。
   4. **未指定对象时的兜底（`fallbackMode`）**：
      - 日常互动默认 `pause`（把控制权稳妥交还给作者或导演）；
      - 若作者在导演进度区主动触发「让角色自主推进 N 步」，且角色未指定具体对象，则按场景配置的 `heuristic`（最久未发言/提及匹配）或可选轻量 `director`（`lib/agent/structured.ts` 单发判断）接续。

### 6.3 互动中实时可调的轮数开关与防失控护栏（D4）

1. **互动中实时生效**：场景底栏与运行中状态条上的**「自主互动开关」**与**「轮数上限步进器（`1..10`，默认 `3`，不设无限模式）」**在 AI 生成过程中**不锁定、不置灰**，每次单轮结束检查 `burstCompleted < scene.interaction.autoTurnLimit` 时**实时读取最新值**：
   - 互动进行到第 2 轮时，作者觉得聊得精彩，直接将上限从 `3` 点加到 `6` → 本波无缝继续跑到第 6 轮；
   - 互动进行到第 2 轮时，作者觉得偏题或想提前收手，将上限调小到 `2` 或关闭自主开关 → 当前这一轮流式写完即刻优雅停下（点击「停止」则毫秒级立即中止）；
   - 达到上限暂停后（显示「已完成 3/3 轮自主互动」），可直接原地点击 `+1 轮 / 继续` 或调大上限继续推演。
2. **五道防失控护栏**：
   - 有限步数硬预算（硬上限 `MAX_AUTO_TURNS = 10`，无无限循环）；
   - 目标指向玩家/接管角色时无条件暂停交棒；
   - 同角色连续发声上限保护（除非导演点名或场内只剩 1 名 AI，禁止同角色连续超过 2 轮）；
   - 毫秒级抢占中止（停止、发送新消息、切入接管、移出角色立即 `abort()`）；
   - 场内严格串行写 `transcript.md` + 跨场景/跨剧场全局共用 `MAX_CONCURRENT_RUNS = 3` 信号量。

---

## §7 场景生命周期、多角色结算、作废与回退

场景状态流转：`draft（草稿未开演） → active（演进中） → settled（已结算） | discarded（已作废）`。

从故事中删除角色时，只在草稿和演进中场景的初始名单中移除该角色。已结算和已作废场景的 `castIds` 保留历史值，确保从时间线或单场文件恢复时仍可按当时的名单推算在场时间段。

### 7.1 多角色场景结算（「结算本场」，D6）

沿用单人剧场经过验证的「先预览确认、再原子落盘」纪律，并针对多角色优化操作摩擦：

1. **按角色各自视角生成主观前情**：遍历本场中**实际发过言或产生过状态变化**的 AI 角色 `C`（本场未发言的 0 轮角色自动跳过），只截取 `C` 在场且可见的 `transcript.md` 片段，以 `C` 自己的 `systemPrompt` 调用 `runSceneRecap` 第一人称生成 `{ title, body, keys }`。同一场戏，两名角色沉淀下来的前情与立场判断可以不同甚至互相误会。
2. **多角色预览与灵活跳过**：结算抽屉按角色标签页列出各自即将写入的前情、留存常驻层的约定/待办以及场景客观提要（`summary.md`）。作者可直接微调文字，也可对单个角色勾选「跳过前情（仅保留本场已记记录）」。
3. **提交与回滚顺序**：
   - 先预读取并校验全部待结算角色的 `memory.md` 与预览草稿（如发现未完成草稿或状态非法即拒绝落盘）；
   - 按角色沉降旧常驻可沉降记录与本场第一人称前情至 `stories/<storyId>/areas/<areaId>/` 并更新 `memory.md`（带 `backupFile` 备份与内存失败回滚日志，任一角色落盘报错即还原已写条目与 `memory.md`）；
   - 写入场景 `summary.md`（仅供场景归档与故事旁白阅读，不再回灌进单角色重播私有上下文）；
   - 最后更新 `scene.json`、检查同节点全部非作废场景决定是否置节点 `settled`，并按参演关系为受影响下游场景置 `staleUpstream`。

### 7.2 作废与按轮回退

- **作废本场（`discarded`）**：先 `backupFile` 各角色的 `memory.md`，再精准剔除所有 `storySceneId === sceneId` 的常驻记录（绝不误删早期场次或 `storySceneId === null` 的记录），**不往记忆区沉降任何条目**；`transcript.md` 保留在磁盘但标记作废，对所有角色及默认旁白不可见。
- **按轮回退（「回退到第 K 轮之前」）**：
  1. 对 `transcript.md` 及全员受影响 `memory.md` 执行 `backupFile`；
  2. 截断 `transcript.md` 保留 `index < K`；
  3. 对每个角色清除 `storySceneId === sceneId && turn >= K` 的记忆记录（若回退抹掉了该角色本场的入场事件，其状态自动恢复为未入场）；
  4. 丢弃或标记各角色 `sessions/<castId>.json` 失效，下次发言时自动按截断后的 `transcript.md` 重新投影播种。

---

## §8 界面与交互架构（对齐 Manuscript 视觉语言）

严格遵循 [design-system.md](../../reference/design-system.md) 与现有剧场交互约定（所有本地偏好走 `lib/prefs.ts` 的 `PREF_KEYS`，禁用 `localStorage`）：

1. **剧场入口（D1）**：保留 `Cmd+3`「剧场」空间，顶部增加轻量模式切换：**「自由扮演 | 故事」**，零新增顶栏主空间，老用户无感知干扰。
2. **三栏工作区布局**：
   - **左栏（252px）**：顶部为**故事切换器**（含故事公共背景/公共知识入口）与**故事角色花名册**（区分 AI 角色 / 玩家角色，支持新增、编辑人设/模型/知识池、从知识库或单人剧场导入、入离场切换）；下方为**纵向时间线轨道**，按序显示节点、游标（支持「推进时间线游标」）及平行场景，节点间隙提供「在此插入节点」与「添加平行场景」。
   - **中栏（flex: 1，核心剧本稿面 640px 居中）**：
     - 沿用无气泡、发丝线分隔的连续剧本排版（复用 `ScriptText`）；导演场面、私密提示、入离场分隔线、AI 角色台词（带克制的 `→ 对象名` 指向标）与玩家台词通过左规与排版层次区隔；
     - 接管代演的轮次附带克制赭石左规与作者接管记号；
     - **底部撰写区（自上而下纵向栈布局）**：顶部在接管代演时显示清晰条幅：`正在代演：沈砚 [交回 AI]`；其下为**姿态切换胶囊行**（`导演` / `我扮演：<玩家角色>` / `接管：<某在场 AI 角色>`）、多行文本输入框，以及底栏（左侧为 `@点名 / 私密提示对象` 选择器与**互动中实时可调的「自主开关 + 轮数步进器（1–10）」**，右侧为停止/发送按钮）。
   - **右栏（默认可收起的四页签抽屉）**：
     - **导演与进度**：编辑本场前提、推进意图、自主推进与兜底路由；管理在场 AI 角色插话/离场与场外角色拉入；触发「结算本场 / 作废本场」。
     - **角色记事本**：顶部切换故事内任意 AI 角色，直接复用 `MemoryPanel` + `AreaBrowser` 查看并增删改该角色的常驻记忆与记忆区（清楚标注「下游节点 · 本场未生效」条目）。
     - **取材追溯**：选中任意 AI 轮次查看该角色当时的 `TurnTrace`（常驻/故事公共知识/私有知识库/记忆区/引用）。
     - **故事旁白**：复用 `NARRATOR_PRESET` 与只读 `storySceneReader` 总结多角色场景并通过审批卡写入正文。

---

## §9 故事旁白与文稿闭环

贯彻 [01-overview.md](01-overview.md) §1 的判断标准——剧场创作最终应服务于把故事写进项目文稿：

- 在 P5 接入故事旁白，复用 `NARRATOR_PRESET` 与现有 5 个只读 scene 工具（`list_scenes`、`read_scene`、`search_scenes`、`read_scene_summary`、`read_scene_memory`），仅挂载面向故事的 `SceneReader` 实现，**不新增工具定义**：
  - `list_scenes` 按时间线节点依次列出故事内的已结算与活跃场景（`sn-...`），默认过滤作废场景；
  - `read_scene` / `search_scenes` 读场景完整多角色 `transcript.md` 与 `summary.md`；
  - `read_scene_memory` 允许旁白指定故事内某位角色查看其私有记忆与记忆区，并强制附加「这是该角色主观以为的事，未必等于客观事实」声明；
  - 旁白继续通过现有的 `create_chapter` / `append_file` / `propose_edit` 审批卡将多角色互动梳理成正式章节正文。

---

## §10 被否掉的方案与分期路线图

### 10.1 被否掉的方案

| 被否方案 | 否决原因 |
|---|---|
| **给 AI 角色配备 `wake_agent` 工具，让模型在 tool call 里互相唤醒** | 1）直接打破不变量 3 的结构性隔离；2）模型极易陷入互相客套、互相唤醒的死循环；3）角色无法在保持文学回复的同时被导演插话、轮数预算与玩家接管精确抢占；**采用「文本声明 `[@目标]` + 外置编排器校验调度」**才是零工具开销且完全可控的解法 |
| **所有角色共用同一个 wire `session.json`** | 破坏 `user` / `assistant` 角色极性，导致甲角色看见乙角色的内部记忆检索与工具调用，迅速引发人称混乱与信息泄漏 |
| **直接复用单人剧场全局 `agents.json` 与 `areas/`** | 无法满足「故事独立副本、记忆仅在故事模块范围内生效」的边界，不同故事中的同一角色会发生严重的记忆交叉污染 |
| **把玩家当前姿态（导演/接管）写进 `history[0]`** | 每次玩家切角色或接管都会刷新 `history[0]` 并作废整个 Prompt 缓存前缀，在多角色长场景下造成极高的 Token 与延迟浪费 |
| **每个时间线节点深拷贝一份全量 `memory.md` 与 `areas/`** | 存储呈组合爆炸，修改一个历史节点后需要级联同步后续所有副本；用 `storySceneId` + `resolvedInSceneId` 做因果过滤即可 O(1) 隔离且无副本漂移 |

### 10.2 分期实施路线图（P1–P5）

| 分期 | 交付范围 | 核心验证门禁 |
|---|---|---|
| **P1 · 数据底座、公共知识与时间线/角色管理** | `story/model.ts`、`store.ts`、`timeline.ts`、`area.ts` 根路径参数化、故事 CRUD（含 `StorySharedKnowledge`）、角色独立副本与导入、时间线节点任意插删与平行场景 UI | 故事目录读写与崩溃重建单测；单人剧场原有测试全绿 |
| **P2 · 多角色投影、四重隔离、姿态切换与 1:1 记事本复用** | `transcript.ts`、`projection.ts`、`context.ts`、`run.ts`、`memory.ts` 因果字段扩展；公共知识合并规则；`MemoryPanel` 适配器化与玩家跨角色查看/修改；导演/玩家角色/接管切换 | `projection.test.ts` 验证未入场、未参与场景、私密提示、接管极性对齐与时间线因果隔离；切换姿态 `history[0]` 字节不变 |
| **P3 · 显式点名互动、导演加入与实时可调轮数编排** | `router.ts`、`orchestrator.ts`；回复尾行 `[@目标]` 解析与稿面渲染；实时可调自主互动开关与步进器；右侧「导演与进度」面板（含要求在场未发言角色插话、拉入未入场角色） | `orchestrator.test.ts` 验证目标为玩家/接管时立即暂停、互动中动态增减轮数上限实时生效、防垄断与 `MAX_CONCURRENT_RUNS = 3` 并发闸 |
| **P4 · 多角色结算、作废、按轮回退与上游提示** | `settlement.ts`；多角色主观前情生成与预览/跳过提交；作废清空本场记忆；回退重建缓存；中段回插下游 `staleUpstream` 提示 | 结算失败原子回滚单测；回退与作废不误删早期记忆测试 |
| **P5 · 故事旁白与文稿闭环** | 面向故事的 `SceneReader` 实现，将 `NARRATOR_PRESET` 接入故事时间线与角色记忆读路径 | 复用 `agentToolBudget.test.ts` 与 `toolDefinitionsSnapshot.test.ts` 零增量通过 |

---

## §11 已确认的架构决策（D1–D7 + 记事本复用）

| 编号 | 决策项 | 确认结论 |
|---|---|---|
| **D1** | 剧场入口形态 | 在「剧场」（`Cmd+3`）顶部切换「自由扮演 \| 故事」，不新增第 4 个顶栏空间 |
| **D2** | 故事角色与公共知识 | 故事为完全独立副本（支持从知识库/单人剧场导入），故事内提供可选的公共背景介绍与公共知识池，作为全部参演角色共知的只读公共信息 |
| **D3** | 角色间互动与导演干预 | AI 角色可通过轻量声明显式指定回复另一位在场角色（目标为 AI 且在预算内则接力回复，目标为玩家或接管角色则暂停交棒）；用户可在导演面板随时要求未被 `@` 到的角色插话，或将未入场角色拉入本场 |
| **D4** | 自主互动轮数控制 | 自主互动开关与轮数上限（`1..10`，默认 `3`，不设无限模式）在互动进行中**保持可调、实时生效** |
| **D5** | 时间线中段回插处理 | 因果过滤保证回插场不剧透；下游已结算场景标 `staleUpstream` 提示，不静默自动重写 |
| **D6** | 多角色场景结算方式 | 默认采用「按角色主观生成前情 → 多角色预览/微调/可选跳过 → 原子落盘」，兼顾防误记与低摩擦 |
| **D7** | 开关与故事旁白排期 | 复用实验室剧场 Beta 开关（或下挂子开关），故事旁白放 P5 零工具增量接入 |
| **D8** | 记事本与时间线历史记录 | 角色通过参演时间线场景积累记录（未参与场景不知情）；直接复用 1:1 `MemoryPanel` + `AreaBrowser`，支持玩家查看并编辑故事内任意角色的记事本 |
