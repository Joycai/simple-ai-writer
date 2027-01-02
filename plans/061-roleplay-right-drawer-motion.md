# 061 — 为扮演右侧滑入抽屉补齐进退场并迁移 ArchiveViewer 至 ModalShell

- **Status**: IMPLEMENTED（2027-01-02；代码审查及机械检查通过，真实 Tauri 目检待验）
- **Commit**: 86ffa65e
- **Date**: 2027-01-02
- **Severity**: MEDIUM
- **Category**: Spatial consistency / Preventing a jarring change / Cohesion & tokens
- **Estimated scope**: 6 个文件（`global.css`、`ProvidersModels.module.css`、`AreaBrowser.module.css`、`AreaBrowser.tsx`、`ArchiveViewer.module.css`、`ArchiveViewer.tsx`）

## Problem

扮演模块的两个右侧滑入抽屉目前都缺少对称的进退场动效，并且存在一个手写模态壳与一个懒加载关键帧隐患：

1. **`AreaBrowser`（记忆区浏览抽屉）**：
   - `src/components/roleplay/AreaBrowser.module.css:5-25` 中 `.scrim` 与 `.surface` 都没有入场动画；非 `inline` 模式下按 Esc/点遮罩关闭时，`ModalShell` 的 `.modal-closing > *`（`src/styles/global.css:130-132`）会对贴右全高的 `.surface` 误播居中弹窗的 `scaleOut`，而不是向右滑出 `slideOutRight`。
   - `src/components/roleplay/AreaBrowser.tsx:78,235,387` 中右上角关闭按钮直接调用 `onClose()`，未接入 `closeRef`，直接跳过退场动画。

```css
/* src/components/roleplay/AreaBrowser.module.css:5-25 — 现状 */
.scrim {
  position: fixed;
  inset: 0;
  z-index: calc(var(--z-panel) + 20);
  background: var(--color-bg-overlay);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
}

.surface {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  width: 1180px;
  max-width: 96vw;
  border-left: 1px solid var(--color-border-subtle);
  border-top-left-radius: var(--radius-overlay);
  border-bottom-left-radius: var(--radius-overlay);
  overflow: hidden;
  box-shadow: var(--shadow-xl);
}
```

2. **`ArchiveViewer`（已封存场次只读抽屉）**：
   - `src/components/roleplay/ArchiveViewer.tsx:45-54` 仍是手写遮罩 + 侧栏（未接入 `ModalShell`），没有进退场动画、没有 Escape 关闭、也没有焦点范围约束。

```tsx
/* src/components/roleplay/ArchiveViewer.tsx:45-55 — 现状 */
    <>
      <div className={styles.scrim} onClick={onClose} />
      <aside className={styles.drawer} role="dialog" aria-modal>
        <header className={styles.head}>
          <span className={styles.title}>
            {t("roleplay.archive.title", { name: agentName, defaultValue: `${agentName} · 已封存的场次` })}
          </span>
          <div className={styles.spacer} />
          <button type="button" className={styles.iconBtn} onClick={onClose} aria-label="close">
            <X size={15} strokeWidth={1.8} />
          </button>
        </header>
```

3. **懒加载 chunk 隐患**：`@keyframes slideOutRight` 目前**仅**定义在 `src/components/settings/panes/ProvidersModels.module.css:506-508`，该文件位于懒加载的 `SettingsPage` chunk 内（`src/App.tsx:52`，由 `src/lib/__tests__/layering.test.ts:268` 守卫）。如果扮演抽屉直接引用它，冷启动后未打开过设置页时 `slideOutRight` 在运行时会是未定义状态。

```css
/* src/components/settings/panes/ProvidersModels.module.css:503-508 — 现状 */
/* fadeIn/slideInRight/fadeOut 来自 global.css——LightningCSS 关掉了 keyframes
   哈希（vite.config.ts），模块可以直接引用全局 keyframes。模块内声明的
   keyframes 与全局共用一个命名空间，起名要全局唯一。 */
@keyframes slideOutRight {
  to { opacity: 0; transform: translateX(calc(24px * var(--motion-shift))); }
}
```

## Target

1. 将 `@keyframes slideOutRight` 提升到 `src/styles/global.css`（紧跟 `@keyframes scaleOut` 之后），并从 `ProvidersModels.module.css` 删除原定义（保持全局唯一，不改名，`ModelGroups.module.css:208` 与 `ProvidersModels.module.css:523` 自动继续生效）。
2. **`AreaBrowser`**：`.scrim` 加 `fadeIn 180ms var(--ease-out)`，`.surface`（仅弹窗形态，**绝不加到 `.inline`**）加 `slideInRight 220ms var(--ease-out)`；`.scrim:global(.modal-closing)` 用 `fadeOut 160ms var(--ease-out) forwards`，`.scrim:global(.modal-closing) .surface` 用 `slideOutRight 160ms var(--ease-out) forwards`。`AreaBrowser.tsx` 接入 `closeRef`，`requestClose` 在非 `inline` 模式下调用 `(closeRef.current ?? onClose)()`。
3. **`ArchiveViewer`**：迁移至 `ModalShell`（`focusScopeLabel` + `closeRef`），`.scrim` / `.drawer` 与 `AreaBrowser` 使用完全相同的进退场参数（`fadeIn 180ms` / `slideInRight 220ms` / `fadeOut 160ms` / `slideOutRight 160ms`，全部 `var(--ease-out)` = `cubic-bezier(0.32, 0.72, 0, 1)`）。
4. **减动效**：`slideOutRight` 与 `slideInRight` 均乘以 `var(--motion-shift)`，系统开启 `prefers-reduced-motion: reduce` 时自动退化为纯透明度淡入淡出。

## Repo conventions to follow

- 完全对齐现有范本 `src/components/settings/panes/ModelGroups.module.css:148-209`（`ModalShell` + 右侧抽屉：`fadeIn 180ms`、`slideInRight 220ms`、`.overlay:global(.modal-closing)` `fadeOut 160ms`、`.drawer` `slideOutRight 160ms`）。
- `ModalShell` 传入 `focusScopeLabel` 时会自动在 overlay 上设置 `role="dialog"` 与 `aria-modal={true}`（参见 `src/components/common/ModalShell.tsx:222-227` 与 `AreaBrowser.tsx:387`）。
- 守卫测试：`src/lib/__tests__/cssKeyframeNames.test.ts`（**切勿在 CSS 注释里写 `animation:`**）、`src/lib/__tests__/cssModuleClassRefs.test.ts`、`src/lib/__tests__/layering.test.ts`。

## Steps

1. **提升 `slideOutRight` 至全局**：
   - 在 `src/styles/global.css` 的 `@keyframes scaleOut` 块（第 124–126 行）之后新增：
     ```css
     @keyframes slideOutRight {
       to { opacity: 0; transform: translateX(calc(24px * var(--motion-shift))); }
     }
     ```
   - 在 `src/components/settings/panes/ProvidersModels.module.css` 删除第 506–508 行的 `@keyframes slideOutRight` 定义，并将第 503 行注释里的 `fadeIn/slideInRight/fadeOut` 更新为 `fadeIn/slideInRight/fadeOut/slideOutRight`（注释里不要出现 `animation:`）。
2. **更新 `src/components/roleplay/AreaBrowser.module.css`**：
   - `.scrim` 追加 `animation: fadeIn 180ms var(--ease-out);`。
   - `.surface` 追加 `animation: slideInRight 220ms var(--ease-out);`。
   - 在 `.surface` 块后追加：
     ```css
     .scrim:global(.modal-closing) {
       animation: fadeOut 160ms var(--ease-out) forwards;
     }

     .scrim:global(.modal-closing) .surface {
       animation: slideOutRight 160ms var(--ease-out) forwards;
     }
     ```
3. **更新 `src/components/roleplay/AreaBrowser.tsx`**：
   - 在 `backButton` ref 旁增加 `const closeRef = useRef<(() => void) | null>(null);`。
   - 将第 78 行 `requestClose` 改为：
     ```tsx
     const requestClose = () => {
       if (!busy && canLeave()) {
         if (inline) onClose();
         else (closeRef.current ?? onClose)();
       }
     };
     ```
   - 在第 387 行 `<ModalShell>` 上补充 `closeRef={closeRef}`。
4. **更新 `src/components/roleplay/ArchiveViewer.module.css`**：
   - `.scrim` 追加 `animation: fadeIn 180ms var(--ease-out);`。
   - `.drawer` 追加 `animation: slideInRight 220ms var(--ease-out);`。
   - 在 `.drawer` 块后追加：
     ```css
     .scrim:global(.modal-closing) {
       animation: fadeOut 160ms var(--ease-out) forwards;
     }

     .scrim:global(.modal-closing) .drawer {
       animation: slideOutRight 160ms var(--ease-out) forwards;
     }
     ```
5. **迁移 `src/components/roleplay/ArchiveViewer.tsx` 至 `ModalShell`**：
   - 从 `"react"` 引入 `useRef`，新增 `import { ModalShell } from "../common/ModalShell";`。
   - 增加 `const closeRef = useRef<(() => void) | null>(null);`。
   - 将第 45–55 行的 Fragment / 手写 scrim 替换为：
     ```tsx
     <ModalShell
       overlayClassName={styles.scrim}
       onClose={onClose}
       closeRef={closeRef}
       focusScopeLabel={t("roleplay.archive.title", { name: agentName, defaultValue: `${agentName} · 已封存的场次` })}
     >
       <aside className={styles.drawer}>
         <header className={styles.head}>
           <span className={styles.title}>
             {t("roleplay.archive.title", { name: agentName, defaultValue: `${agentName} · 已封存的场次` })}
           </span>
           <div className={styles.spacer} />
           <button type="button" className={styles.iconBtn} onClick={() => (closeRef.current ?? onClose)()} aria-label="close">
             <X size={15} strokeWidth={1.8} />
           </button>
         </header>
         {/* ...其余 JSX 保持不变... */}
       </aside>
     </ModalShell>
     ```

## Boundaries

- **不要**给 `AreaBrowser.module.css` 的 `.inline` 添加入场动画（角色编辑器内的嵌入浏览视图必须保持即时切换）。
- 不要改动 `AreaBrowser.tsx` 的 `navigationRef` 契约与 `AgentComposer.tsx`。
- 不要改动 `ProvidersModels.module.css` 中 `.drawerLayerClosing` 的规则，仅移走 `@keyframes slideOutRight` 定义。
- 不要引入 `motion` 或任何新依赖。

## Verification

- **Mechanical**：
  - `pnpm exec tsc --noEmit` 通过。
  - `pnpm exec vitest run src/lib/__tests__/cssKeyframeNames.test.ts src/lib/__tests__/cssModuleClassRefs.test.ts src/lib/__tests__/layering.test.ts` 通过。
  - `pnpm build` 通过；检查 `dist/assets/*.css` 确认 `@keyframes slideOutRight` 仅出现 1 次且位于主包 CSS 中（而非仅在设置页懒加载 chunk 里）。
- **Feel check**：
  - 在可见 Tauri 窗口（`pnpm tauri dev`）冷启动后**先不打开设置页**：
    - 打开扮演 → 记忆面板 → `AreaBrowser` 弹窗抽屉：确认 220ms 右侧滑入；分别用右上 `X`、点击遮罩、按 `Escape` 关闭，确认全部播放 160ms `slideOutRight`（而非缩小 `scaleOut`）。
    - 打开扮演 → 角色编辑 → 内嵌 `AreaBrowser`：确认无滑动入场。
    - 打开扮演 → 已封存场次 `ArchiveViewer`：确认 220ms 右侧滑入，`Escape`、遮罩与 `X` 均可触发 160ms `slideOutRight` 关闭。
  - 开启 `prefers-reduced-motion: reduce` 复测，确认仅透明度淡入淡出，无横向位移。
  - 再打开设置页 → 供应商/模型抽屉与计费组/模型组抽屉，确认迁移 `slideOutRight` 后退场无回归。
- **Done when**：两个抽屉进退场对称且冷启动可用，内嵌 `AreaBrowser` 保持即时，设置页抽屉无回归。
