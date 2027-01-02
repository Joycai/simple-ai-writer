# 059 — 补齐会话权限浮层、开关与确认弹窗的动效

- **Status**: IMPLEMENTED（2027-01-02；代码审查及机械检查通过，真实 Tauri 目检待验）
- **Commit**: 86ffa65e
- **Date**: 2027-01-02
- **Severity**: MEDIUM
- **Category**: Physicality & origin / Cohesion & tokens / Missed opportunities
- **Estimated scope**: 2 个文件（`SessionPermissionsMenu.module.css`、`SessionPermissionsMenu.tsx`）

## Problem

`src/components/ai/SessionPermissionsMenu.tsx` 渲染三个交互元素：挂到 `document.body` 的锚定弹出层 `.menu`（第 58 行，触发器位于 `ChatComposer.tsx:681` 的 `.tunePopover` 底部）、弹出层内的 `.switchTrack` 开关（第 66 行），以及包裹在 `ModalShell` 中的确认弹窗 `.overlay` / `.confirmation`（第 70–72 行）。

`src/components/ai/SessionPermissionsMenu.module.css` 当前**零 `animation`、零 `transition`**：

```css
/* src/components/ai/SessionPermissionsMenu.module.css:1-18 — 现状 */
.trigger { display: inline-flex; align-items: center; gap: 5px; padding: 4px 0; border: 0; background: transparent; color: var(--color-text-secondary); font: 400 12px/1.5 var(--font-sans); cursor: pointer; white-space: nowrap; }
.trigger[data-enabled="true"], .trigger:hover { color: var(--color-accent); }
.trigger:focus-visible, .option:focus-visible, .band button:focus-visible, .actions button:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 3px; }
.menu { position: fixed; z-index: calc(var(--z-modal) - 40); width: 320px; max-width: calc(100vw - 24px); max-height: calc(100dvh - 24px); overflow: auto; box-sizing: border-box; padding: 16px; border: 1px solid var(--color-border-subtle); border-radius: var(--radius-overlay); background: var(--color-bg-surface); color: var(--color-text-primary); box-shadow: var(--shadow-lg); font-family: var(--font-sans); }
.caption { font-size: 11px; color: var(--color-text-muted); margin-bottom: 12px; }
.option { display: flex; align-items: center; gap: 10px; width: 100%; padding: 10px 8px; border: 0; border-radius: var(--radius-control); background: transparent; color: var(--color-text-primary); text-align: left; cursor: pointer; }
.option:hover { background: var(--color-bg-hover); }
.option > svg { flex-shrink: 0; color: var(--color-accent); }
.optionText { flex: 1; min-width: 0; }
.optionText strong { display: block; font-size: 13px; font-weight: 500; }
.optionText small { display: block; margin-top: 5px; font-size: 11px; line-height: 1.6; color: var(--color-text-secondary); }
.switchTrack { flex-shrink: 0; width: 34px; height: 18px; padding: 2px; box-sizing: border-box; border: 1px solid var(--color-border-strong); border-radius: var(--radius-pill); background: var(--color-bg-chrome); }
.switchTrack i { display: block; width: 12px; height: 12px; border-radius: var(--radius-pill); background: var(--color-text-muted); }
.switchTrack[data-enabled="true"] { background: var(--color-accent); border-color: var(--color-accent); }
.switchTrack[data-enabled="true"] i { background: var(--color-on-accent); transform: translateX(16px); }
.note { margin: 12px 0 0; padding-top: 12px; border-top: 1px solid var(--color-border); color: var(--color-text-muted); font-size: 11px; line-height: 1.6; }
.overlay { position: fixed; inset: 0; z-index: var(--z-modal); display: flex; align-items: center; justify-content: center; padding: 20px; background: var(--color-bg-overlay); }
.confirmation { width: 460px; max-width: 100%; max-height: calc(100dvh - 40px); overflow: auto; box-sizing: border-box; padding: 28px; background: var(--color-bg-surface); color: var(--color-text-primary); border: 1px solid var(--color-border-subtle); border-radius: var(--radius-overlay); box-shadow: var(--shadow-xl); font-family: var(--font-sans); }
```

```css
/* src/components/ai/SessionPermissionsMenu.module.css:24-27 — 现状 */
.actions button { padding: 8px 14px; border-radius: var(--radius-control); font: 400 12px/1.5 var(--font-sans); cursor: pointer; }
.cancel { background: var(--color-bg-elevated); color: var(--color-text-secondary); border: 1px solid var(--color-border); }
.cancel:hover { background: var(--color-bg-hover); }
.accept { background: var(--color-accent); color: var(--color-on-accent); border: 1px solid var(--color-accent); }
```

- `.menu` 无入场也无 `transform-origin`；且因为触发器靠近 `.tunePopover` 底部，`place()`（`SessionPermissionsMenu.tsx:28-33`）可能将浮层向上钳制到触发器上方，入场方向必须随实际位置切换（下方用 `dropIn` / `top right`，上方用 `riseIn` / `bottom right`）。
- `.switchTrack i` 瞬移 `translateX(16px)`，与 `settingsUi.module.css:204,216` 不一致。
- `.overlay` / `.confirmation` 退场走 `ModalShell` 的 `.modal-closing`，入场却一帧硬切。
- `.actions button` 缺少悬停过渡和 `:active` 按压反馈（对比 `Button.module.css:42-98`）。

## Target

- **`SessionPermissionsMenu.tsx`**：
  - 在 `position` 之后（**第 4 个 `useState` 调用，索引 3**）新增 `const [above, setAbove] = useState(false);`。
  - 在 `place()` 中计算 `top` 并调用 `setAbove(top + height / 2 < anchor.top + anchor.height / 2);`。
  - 将 `.menu` 的 `className` 改为 `` `${styles.menu} ${above ? styles.menuUp : ""}` ``。

  > **测试陷阱（必读）**：`src/components/ai/__tests__/SessionPermissionsMenu.test.ts:6` 按调用顺序 mock `useState`（`hooks.stateIndex++ === 1 ? true : initial`，要求 `confirm` 永远是索引 1）；并且第 28 行读取 `tree.props.children[2]`（要求 `<ModalShell>` 永远是 Fragment 第 3 个子节点）。因此 `above` 必须声明在 `position` 之后，Fragment 子节点顺序不得变动。

- **`SessionPermissionsMenu.module.css`**（复用全局 `fadeIn`、`scaleIn`、`dropIn`、`riseIn`，零新增 `@keyframes`；`--ease-out` = `cubic-bezier(0.32, 0.72, 0, 1)`，`--transition-fast` = `120ms var(--ease-out)`）：

```css
/* target — 各规则追加的声明 */
.trigger { /* ...保留原声明 */ transition: color var(--transition-fast); }
.menu { /* ...保留原声明 */ animation: dropIn 160ms var(--ease-out); transform-origin: top right; }
.menuUp { animation-name: riseIn; transform-origin: bottom right; }
.option { /* ...保留原声明 */ transition: background var(--transition-fast); }
.switchTrack { /* ...保留原声明 */ transition: background var(--transition-fast), border-color var(--transition-fast); }
.switchTrack i { /* ...保留原声明 */ transition: transform var(--transition-fast), background var(--transition-fast); }
.overlay { /* ...保留原声明 */ animation: fadeIn 180ms var(--ease-out); }
.confirmation { /* ...保留原声明 */ animation: scaleIn 200ms var(--ease-out); }
.actions button { /* ...保留原声明 */ transition: background var(--transition-fast), color var(--transition-fast), border-color var(--transition-fast), transform var(--transition-fast); }
.actions button:active:not(:disabled) { transform: scale(0.98); }
```

- **减动效**：`prefers-reduced-motion: reduce` 下全局 `--motion-shift: 0`（`global.css:157`）去除 `dropIn`/`riseIn`/`scaleIn` 位移与缩放、保留透明度淡入；`transition-duration: 0.001ms !important` 自动收掉按压与开关过渡。

## Repo conventions to follow

- 锚定浮层上下翻转范本：`src/components/common/Select.module.css:64-69`（`.menu` 用 `dropIn 160ms var(--ease-out)` + `transform-origin: top center`，`.menuUp` 用 `animation-name: riseIn; transform-origin: bottom center;`）。
- 开关过渡范本：`src/components/settings/settingsUi.module.css:204,216`（`transition: background var(--transition-fast), border-color var(--transition-fast)` 与 `transition: transform var(--transition-fast), background var(--transition-fast)`）。
- 按钮按压范本：`src/components/common/Button.module.css:42-98`（`:active:not(:disabled) { transform: scale(0.98); }`）。
- 守卫测试：`src/lib/__tests__/cssKeyframeNames.test.ts`（切勿在 CSS 注释里写 `animation:`）与 `src/lib/__tests__/cssModuleClassRefs.test.ts`。
- 不要添加 `@media (hover: hover)` 门（桌面端已定案）。

## Steps

1. 编辑 `src/components/ai/SessionPermissionsMenu.tsx`：
   - 第 17 行 `const [position, setPosition] = useState({ top: 0, left: 0 });` 之后新增：
     ```tsx
     const [above, setAbove] = useState(false);
     ```
   - 将 `place()`（第 24–33 行）改为：
     ```tsx
     const place = () => {
       const anchor = trigger.current?.getBoundingClientRect();
       if (!anchor) return;
       const width = panel.current?.offsetWidth ?? 320;
       const height = panel.current?.offsetHeight ?? 200;
       const top = Math.max(12, Math.min(anchor.bottom + 8, window.innerHeight - height - 12));
       setPosition({
         left: Math.max(12, Math.min(anchor.right - width, window.innerWidth - width - 12)),
         top,
       });
       setAbove(top + height / 2 < anchor.top + anchor.height / 2);
     };
     ```
   - 第 58 行 `.menu` 容器改为：
     ```tsx
     {open && createPortal(<div ref={panel} id={id} className={`${styles.menu} ${above ? styles.menuUp : ""}`} style={position} role="dialog" aria-label={t("sessionPermissions.title")}>
     ```
2. 编辑 `src/components/ai/SessionPermissionsMenu.module.css`，按 Target 更新 `.trigger`、`.menu`、新增 `.menuUp`、更新 `.option`、`.switchTrack`、`.switchTrack i`、`.overlay`、`.confirmation`、`.actions button` 及 `.actions button:active:not(:disabled)`。

## Boundaries

- 不要改动 `SessionPermissionsMenu.module.css` 中 `.band` 相关样式（它同时被 `src/components/ai/ExternalAgentBand.tsx:5` 复用）。
- 不要重排 `SessionPermissionsMenu.tsx` 中前三个 `useState`（`open`、`confirm`、`position`）或 Fragment 三个子节点的顺序。
- 不要改动 `PermissionConfirmation` 的 Escape / IME 隔离与焦点管理逻辑。
- 不要新增 `@keyframes` 或新依赖。

## Verification

- **Mechanical**：
  - `pnpm exec tsc --noEmit` 通过。
  - `pnpm exec vitest run src/components/ai/__tests__/SessionPermissionsMenu.test.ts src/lib/__tests__/cssKeyframeNames.test.ts src/lib/__tests__/cssModuleClassRefs.test.ts` 通过。
  - `pnpm build` 通过。
- **Feel check**：
  - 在可见 Tauri 窗口（`pnpm tauri dev`，开启命令行 Beta 开关）打开聊天调谐浮层 → 点击「会话权限」触发器：
    - 高窗口（浮层落在触发器下方）：10% 慢放确认从 `top right` 执行 `dropIn 160ms`。
    - 矮窗口（浮层被钳制到触发器上方）：确认从 `bottom right` 执行 `riseIn 160ms`。
  - 打开开关触发确认弹窗：确认背景 `fadeIn 180ms`、卡片 `scaleIn 200ms`，与关闭时的 `.modal-closing` 对称；按住取消/启用键确认 `scale(0.98)`。
  - 开关由开切关再开：确认圆点 120ms 平滑滑动而非瞬移。
  - 开启 `prefers-reduced-motion: reduce` 复测：浮层和弹窗仅做透明度淡入，无位移缩放。
- **Done when**：测试全绿、浮层方向与锚点一致、开关与确认弹窗进退场对称且无回归。
