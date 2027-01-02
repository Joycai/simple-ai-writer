# 060 — 为五份居中 ModalShell 样式补齐入场动效（含 6 个弹窗）

- **Status**: IMPLEMENTED（2027-01-02；代码审查及机械检查通过，真实 Tauri 目检待验）
- **Commit**: 86ffa65e
- **Date**: 2027-01-02
- **Severity**: MEDIUM
- **Category**: Preventing a jarring change / Cohesion & tokens
- **Estimated scope**: 5 个 CSS 文件（纯样式，零 TSX 改动，覆盖 6 个弹窗）

## Problem

以下五份 CSS Module 所服务的六个 `ModalShell` 居中弹窗，关闭时均通过 `ModalShell` 播放 `.modal-closing`（`fadeOut` + `scaleOut`，`src/styles/global.css:128-132`），但打开时 `.overlay` 与 `.modal` / `.panel` 均无入场动画，形成「硬切出现、渐变退出」的不对称体验：

1. `src/components/lore/CategorySlotsModal.module.css:1-2`（被 **`CategorySlotsModal.tsx:8` 与 `StateGroupModal.tsx:7` 共用**）：

```css
/* src/components/lore/CategorySlotsModal.module.css:1-2 — 现状 */
.overlay { position: fixed; inset: 0; z-index: var(--z-modal-nested); display: grid; place-items: center; background: var(--color-bg-overlay); backdrop-filter: blur(8px); -webkit-backdrop-filter: blur(8px); }
.modal { width: min(640px, calc(100vw - 32px)); max-height: 88vh; display: flex; flex-direction: column; font-family: var(--font-sans); background: var(--color-bg-surface); color: var(--color-text-primary); border: 1px solid var(--color-border-subtle); border-radius: var(--radius-overlay); overflow: hidden; box-shadow: var(--shadow-xl); }
```

2. `src/components/roleplay/story/StoryCastEditor.module.css:1-24`：

```css
/* src/components/roleplay/story/StoryCastEditor.module.css:1-24 — 现状 */
.overlay {
  position: fixed;
  inset: 0;
  z-index: var(--z-modal);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--space-5);
  background: var(--color-bg-overlay);
  backdrop-filter: blur(6px);
  -webkit-backdrop-filter: blur(6px);
}

.panel {
  width: min(720px, 100%);
  max-height: min(88vh, 800px);
  display: flex;
  flex-direction: column;
  background: var(--color-bg-surface);
  border: 1px solid var(--color-border-panel);
  border-radius: var(--radius-overlay);
  box-shadow: var(--shadow-xl);
  overflow: hidden;
}
```

3. `src/components/roleplay/story/StoryDirectorConfigModal.module.css:1-24`：

```css
/* src/components/roleplay/story/StoryDirectorConfigModal.module.css:1-24 — 现状 */
.overlay {
  position: fixed;
  inset: 0;
  z-index: var(--z-modal);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--space-5);
  background: var(--color-bg-overlay);
  backdrop-filter: blur(6px);
  -webkit-backdrop-filter: blur(6px);
}

.panel {
  width: min(560px, 100%);
  max-height: min(82vh, 640px);
  display: flex;
  flex-direction: column;
  background: var(--color-bg-surface);
  border: 1px solid var(--color-border-panel);
  border-radius: var(--radius-overlay);
  box-shadow: var(--shadow-xl);
  overflow: hidden;
}
```

4. `src/components/roleplay/story/StorySettlementModal.module.css:1-24`：

```css
/* src/components/roleplay/story/StorySettlementModal.module.css:1-24 — 现状 */
.overlay {
  position: fixed;
  inset: 0;
  z-index: var(--z-modal);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--space-5);
  background: var(--color-bg-overlay);
  backdrop-filter: blur(6px);
  -webkit-backdrop-filter: blur(6px);
}

.panel {
  width: min(680px, 100%);
  max-height: min(86vh, 760px);
  display: flex;
  flex-direction: column;
  background: var(--color-bg-surface);
  border: 1px solid var(--color-border-panel);
  border-radius: var(--radius-overlay);
  box-shadow: var(--shadow-xl);
  overflow: hidden;
}
```

5. `src/components/roleplay/story/StorySharedKnowledgeModal.module.css:1-24`：

```css
/* src/components/roleplay/story/StorySharedKnowledgeModal.module.css:1-24 — 现状 */
.overlay {
  position: fixed;
  inset: 0;
  z-index: var(--z-modal);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--space-5);
  background: var(--color-bg-overlay);
  backdrop-filter: blur(6px);
  -webkit-backdrop-filter: blur(6px);
}

.panel {
  width: min(680px, 100%);
  max-height: min(86vh, 760px);
  display: flex;
  flex-direction: column;
  background: var(--color-bg-surface);
  border: 1px solid var(--color-border-panel);
  border-radius: var(--radius-overlay);
  box-shadow: var(--shadow-xl);
  overflow: hidden;
}
```

## Target

五份文件各加两行，统一复用全局 `fadeIn` 与 `scaleIn`（`src/styles/global.css:77-84`）以及项目令牌 `--ease-out`（`cubic-bezier(0.32, 0.72, 0, 1)`，`src/styles/tokens.css:93`）：

- 所有 `.overlay` 追加：`animation: fadeIn 180ms var(--ease-out);`
- `.modal`（`CategorySlotsModal.module.css`）及四份 `Story*.module.css` 的 `.panel` 追加：`animation: scaleIn 200ms var(--ease-out);`
- 居中弹窗保持默认 `transform-origin: center`（按 `AUDIT.md` §3 属于正确行为）。
- `prefers-reduced-motion: reduce` 下全局 `--motion-shift: 0`（`global.css:157`）自动去掉 `scaleIn` 的 4% 缩放，仅保留纯透明度淡入，无需额外媒体查询。

## Repo conventions to follow

- 范本：`src/components/sync/sync.module.css:21,62`、`src/components/onboarding/Onboarding.module.css:9,24`、`src/components/roleplay/AgentComposer.module.css:11,29`（均为 `fadeIn 180ms var(--ease-out)` + `scaleIn 200ms var(--ease-out)`）。
- 守卫测试：`src/lib/__tests__/cssKeyframeNames.test.ts`（切勿在 CSS 注释里写 `animation:`）与 `src/lib/__tests__/cssModuleClassRefs.test.ts`。
- 零新增 `@keyframes`，零新依赖，不加 `@media (hover: hover)` 门。

## Steps

1. 编辑 `src/components/lore/CategorySlotsModal.module.css`：在 `.overlay` 末尾添加 `animation: fadeIn 180ms var(--ease-out);`，在 `.modal` 末尾添加 `animation: scaleIn 200ms var(--ease-out);`。
2. 编辑 `src/components/roleplay/story/StoryCastEditor.module.css`：在 `.overlay` 添加 `animation: fadeIn 180ms var(--ease-out);`，在 `.panel` 添加 `animation: scaleIn 200ms var(--ease-out);`。
3. 编辑 `src/components/roleplay/story/StoryDirectorConfigModal.module.css`：在 `.overlay` 添加 `animation: fadeIn 180ms var(--ease-out);`，在 `.panel` 添加 `animation: scaleIn 200ms var(--ease-out);`。
4. 编辑 `src/components/roleplay/story/StorySettlementModal.module.css`：在 `.overlay` 添加 `animation: fadeIn 180ms var(--ease-out);`，在 `.panel` 添加 `animation: scaleIn 200ms var(--ease-out);`。
5. 编辑 `src/components/roleplay/story/StorySharedKnowledgeModal.module.css`：在 `.overlay` 添加 `animation: fadeIn 180ms var(--ease-out);`，在 `.panel` 添加 `animation: scaleIn 200ms var(--ease-out);`。

## Boundaries

- 本方案为纯 CSS 改动，不修改任何 `.tsx` 文件（四个 `Story*.tsx` 内部取消/保存按钮接入 `closeRef` 留待后续独立处理，不混入本方案）。
- 不修改 `backdrop-filter`、`z-index`、宽高、边距或布局属性。
- 不新增 `@keyframes` 或修改 `global.css`。

## Verification

- **Mechanical**：
  - `pnpm exec tsc --noEmit` 通过。
  - `pnpm exec vitest run src/lib/__tests__/cssKeyframeNames.test.ts src/lib/__tests__/cssModuleClassRefs.test.ts` 通过。
  - `pnpm build` 通过，确认 `dist/assets/*.css` 中 `fadeIn`/`scaleIn` 引用均无作用域哈希后缀。
- **Feel check**：
  - 在可见 Tauri 窗口（`pnpm tauri dev`）依次打开：知识库的「分类特征槽位」与「状态组管理」弹窗，以及故事剧场的四个弹窗（角色编辑、导演配置、结算、公共知识）。
  - DevTools Animations 面板 10% 慢放确认：遮罩 `fadeIn 180ms`、面板居中 `scaleIn 200ms`（0.96 → 1），与按 Esc / 点遮罩关闭的 `modal-closing` 退场对称。
  - 开启 `prefers-reduced-motion: reduce` 复测：仅透明度淡入，无缩放变化。
- **Done when**：6 个弹窗入场均为居中轻缩放 + 遮罩淡入，无布局偏移且减动效表现符合契约。
