# Manuscript Design Studio

A local React workspace for designing Simple AI Writer before changing its
production UI. It uses the existing pnpm installation; there is no second
package or dependency lockfile.

```bash
pnpm prototypes:dev     # http://127.0.0.1:1430
pnpm prototypes:check   # strict TypeScript check
pnpm prototypes:build   # standalone site in prototypes/dist/
pnpm prototypes:preview # serve the built site on :1430
```

## 故事剧场

打开 `/#story-theater`。在「雾港暗潮」与「雪原旧约」两个独立故事间切换，可编辑故事公共背景与公共知识、在时间线任意位置插入节点与平行场景、用显式指定对象互动并在进行中实时增减自主轮数上限、从导演面板要求未被 `@` 到的角色插话或拉入未入场角色、随时切换「导演 / 玩家角色 / 接管 AI 角色」、按角色切换查看与编辑 1:1 记事本及记忆区，并体验多角色第一人称结算预览。所有角色、对话与记忆均在内存中模拟，详见[故事模式 LLD](../docs/feature/roleplay/15-story-mode-lld.md)。

## 角色编辑

打开 `/#role-editor`。可用示例角色体验固定模型栏、编辑记事、按集合绑定特征、转场和删除。正式界面与原型的对应关系见[角色编辑功能对照](../docs/feature/roleplay/README.md)。

## 模型组

打开 `/#model-groups`。在「设置」新建、改名或调整成员顺序，再打开对话助手、
续写、重写、扮演或「其他模型入口」查看联动。对话助手、生成和一致性核对
共用一个模型选择。使用「模拟响应」切换首选成功、拒绝、限流、全失败、断流和
请求错误等场景。在运行中可停止，运行后可展开尝试明细。模型及响应均为模拟数据。
见[模型组交互设计](../docs/feature/model-groups-design.md)。

## MCP management review

Open `/#mcp` for the MCP service manager prototype. Add/edit a service, inspect
parameters and JSON Schema, search the catalogue, toggle a service, or delete it.
The review toolbar simulates offline mode, a one-shot 401, and a restart that
retains the in-memory catalogue. Actual page reload and Reset demo state discard
all edits. No network requests, disk caches or real credentials are used.
JSON import supports preview and adding uniquely named services; conflict-update
selection is deferred to the next prototype iteration.

## Entry image generation review

Open `/#lore-image-generation` or `/lore-image-generation.html`. The demo opens
the gallery workflow with sample candidates. Close it to try the avatar entry
and reopen either draft. Add `?mode=avatar`, `?state=empty`, `?state=error`, or
`?theme=dark` to the HTML route for alternate review states. All model calls,
candidate edits, gallery writes, and draft recovery are simulated in memory.

## Entry avatar generation

Open `/#lore-avatar` or `/lore-avatar.html`. The demo starts with a sample
batch. Use `/lore-avatar.html?state=empty` for a new draft or
`/lore-avatar.html?state=error` for a one-shot simulated failure. Closing the
dialog retains its in-memory draft and any pending batch until confirmation.

## Initial review surfaces

- `/#overview`: the library index and the visual principles.
- `/#foundations`: palette, type, spacing, and searchable live token values.
- `/#components`: buttons, inputs, selection, a square switch, the app's actual
  Select and Slider, and a protected-change specimen.
- `/#workspace`: documents, editable text, preview/split modes, knowledge-base
  summaries, a fictional assistant proposal, explicit approval, dismissal,
  undo, and empty/read-error scenarios.

All six built-in appearances can be selected from the toolbar. Reset demo
state resets the current page's controls; reloading resets the whole studio.
Hash routes can be shared as review links. Browser back/forward changes pages.

## One design system

The normative rules remain in
[docs/reference/design-system.md](../docs/reference/design-system.md).
The studio imports the app's `tokens.css` through `global.css`, its bundled
fonts, its generated token contract, and its theme attribute writer. It does
not copy token values or change them. The token inspector reads names from
the contract and values from the active document's computed style.

Prototype-specific CSS is layout for this review environment, not a new
production component library. Select and Slider are reused directly; the
workspace shell, textarea editor, proposal card, and other specimens are
simplified designs. They do not claim implementation parity with the app.

## Safe review data

Fixtures are fictional and edits live in React state. There is no app boot,
Tauri IPC, database, preference persistence, provider request, filesystem
mutation, or credentials. The proposal replaces the opening with a fixed demo
suggestion; the prompt is not sent to a model. An edited document invalidates
a pending proposal, and undo is offered only while the applied text is still
current. No project files are touched.

The responsive studio can be viewed in a browser at small widths. Its stacked
mobile demo is a review convenience, not a proposed change to the desktop app's
minimum window size. At desktop widths the workspace follows the four-region
Manuscript layout.

## Extending it

Read [AGENTS.md](AGENTS.md), then the relevant design-system and subsystem
documents. Add a fixture-driven screen under `src/`, register a hash route in
`Studio.tsx`, and record the brief, states, and decisions in the corresponding
`docs/feature/` dossier. Compare it visually in light/dark appearances and at
900px and 1440px browser widths; exercise keyboard focus and reduced motion.

Approve a design before porting it into production components. Document the
intentional differences when it lands. Existing Claude Design briefs remain
historical references; starting this studio does not rewrite them.

`pnpm build` builds both the app and this studio, so the existing frontend CI
gate also type-checks and bundles prototypes. Its output stays separate in
`prototypes/dist/`; Tauri still packages only the app's root `dist/`.

## Session permissions verification

Open `/#session-permissions-live` to exercise the production permission menu,
confirmation dialog and status band with fictional chats. Select any built-in
appearance or the validated Morandi Garden dark custom theme; switch Chinese /
English, enable/cancel/revoke and switch/create chats. This replaces the three
exploration variants. No command runs and no author data or stores are loaded.
See [coding-session-permissions.md](../docs/feature/agent/coding-session-permissions.md).

## Context ring review

Open `/#context-ring` for the composer context ring and Compact popover.
The scenario selector covers normal/high usage, empty history, a running reply,
unknown capacity and compaction failure. Compaction is a local timed simulation.

`/#context-ring-live` reuses the production ring and portal with an isolated i18n
instance and fixture state. It exercises the real presentation with simulated
compaction; it does not load app stores or call a provider.

### Generate workspace redesign

`/#generate-workspace` — compact task selector, task-specific configuration,
reference manager, collapsed runtime settings and input-budget details. Supports
narrow layout, overflow simulation and a static output preview. All state is local;
no project data, model requests or writes. Design: `docs/feature/agent/generate-workspace-design.md`.

`/generate-live.html` is a separate development-only production-component review entry.
It seeds in-memory stores, has no project, and replaces task execution and model updates
with fixture actions. It exercises task selection, per-task drafts, entry/facet pins,
forecast details, narrow layout and themes without model calls or author data.
Select multiple writing models there to exercise the production result picker
and apply an example draft to the in-memory document shown above the panel.
`/generate-live.html?parallel` starts with a long completed draft, a failed draft,
and a model waiting to stream. Use the review controls to reset the sample,
start its simulated stream, or switch to the narrow layout.

`/#parallel-writing` reuses the generate workspace for a multi-model writing
experiment. Select models, run continuation/rewrite/polish, switch between
streaming drafts, and apply one completed draft to an in-memory sample document.
The review controls can simulate one failed model and preview a narrow sidebar.

### Consistency workspace redesign

`/#consistency-workspace` — generation-aligned split workspace, reference scope
picker, focus input, context ring details, plan/coverage/round budget, continue or
submit flow, partial/empty outcomes, and selectable review findings. Scenario
selector and narrow preview are review controls. All model progress, usage and
apply actions are simulated in memory; no project files or providers are accessed.

`/consistency-live.html` mounts the production review component with isolated
fixture stores. Scope persistence, model updates and scan/resume are replaced
with memory-only actions; selection/apply/undo exercise the real text pipeline

## 执行过程卡片

打开 `/#execution-trace` 或 `/execution-trace.html`。可切换对话助手、生成（单模型 / 多模型并行）、一致性检查与扮演四个入口，重播流式 `tok/s`、阻塞进度条、顶部渐隐思考流与自动平滑折叠动画，并对比标准/极简收起行、文件回执位置、出错/截断态及 760px/360px 栏宽自适应。所有数据与执行流均为内存模拟。
against fictional text. No author files or provider requests are involved.
