# 058 — 修复 Toast 失效入场简写并补齐同边退场

- **Status**: IMPLEMENTED（2027-01-02；代码审查及机械检查通过，真实 Tauri 目检待验）
- **Commit**: 86ffa65e
- **Date**: 2027-01-02
- **Severity**: MEDIUM
- **Category**: Easing & duration / Spatial consistency & Missed opportunities
- **Estimated scope**: 2 个文件（`Toast.module.css`、`Toast.tsx`）

## Problem

`Toast` 是全应用共用的轻提示原语（挂载于 `src/App.tsx:403`，由 `ExportMenu`、`GroupToolsModal`、`ProjectCapsule`、`ProjectLauncher`、`FacetEditModal`、`LoreDetail` 等调用），当前同时存在两个问题：

1. **入场简写语法非法，动画被静默丢弃。** `src/components/common/Toast.module.css:15-32` 当前代码：

```css
/* src/components/common/Toast.module.css:15-32 — 现状 */
.toast {
  pointer-events: auto;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 8px 14px;
  border-radius: var(--radius-pill);
  background: var(--color-bg-surface);
  border: 1px solid var(--color-border-strong);
  box-shadow: var(--shadow-lg);
  font-family: var(--font-sans);
  font-size: var(--font-size-sm);
  font-weight: var(--weight-medium);
  line-height: var(--leading-snug);
  color: var(--color-text-primary);
  animation: toastIn var(--transition-base) var(--ease-out);
}
```

`src/styles/tokens.css:103` 中 `--transition-base` 已经展开为 `200ms var(--ease-out)`。写成 `var(--transition-base) var(--ease-out)` 会产生两个时间函数（`200ms cubic-bezier(0.32, 0.72, 0, 1) cubic-bezier(0.32, 0.72, 0, 1)`），CSS 解析器会直接丢弃整条声明。

2. **到点瞬间消失，没有退场过渡。** `src/components/common/Toast.tsx:22-33` 当前代码：

```tsx
/* src/components/common/Toast.tsx:22-33 — 现状 */
export function showToast(message: string, tone: ToastTone = "info", durationMs = DEFAULT_TOAST_MS): void {
  if (!message) return;
  const id = nextToastId++;
  useToastStore.setState((s) => ({
    items: [...s.items.slice(-2), { id, message, tone }],
  }));
  window.setTimeout(() => {
    useToastStore.setState((s) => ({
      items: s.items.filter((item) => item.id !== id),
    }));
  }, durationMs);
}
```

计时器到期后直接 `filter` 移除元素，提示在底部原位硬切消失，缺少同边进出的空间连贯性。

## Target

- **入场**：修复为合法简写 `200ms var(--ease-out)`，精确曲线为 `cubic-bezier(0.32, 0.72, 0, 1)`。现有 `toastIn`（`Toast.module.css:63-72`）已乘以 `var(--motion-shift)`，无需改动。
- **退场**：不对称收快至 `160ms var(--ease-out) forwards`（与 `ModalShell.tsx:46` 的 `EXIT_MS = 160` 及方案 046 一致），沿底边原路退回，期间禁用指针事件：

```css
/* target — Toast.module.css */
  animation: toastIn 200ms var(--ease-out);
```

```css
/* target — Toast.module.css 追加 */
.toastClosing {
  animation: toastOut 160ms var(--ease-out) forwards;
  pointer-events: none;
}

@keyframes toastOut {
  from {
    opacity: 1;
    transform: none;
  }
  to {
    opacity: 0;
    transform: translateY(calc(6px * var(--motion-shift))) scale(calc(1 - 0.02 * var(--motion-shift)));
  }
}
```

- **状态流转**：`Toast.tsx` 为 `ToastItem` 增加 `closing?: boolean`，定义 `const EXIT_MS = 160;`。`durationMs` 到期时先将该条标记为 `closing: true`，再延时 `EXIT_MS` 将其从列表中移除；渲染时拼接 `${item.closing ? styles.toastClosing : ""}`。
- **减动效**：`prefers-reduced-motion: reduce` 下全局将 `--motion-shift` 置 `0`（`src/styles/global.css:157`），`toastIn` 与 `toastOut` 自动去掉位移和缩放、保留 `200ms` / `160ms` 纯透明度淡入淡出，无需新增媒体查询。

## Repo conventions to follow

- 项目 easing 令牌 `--ease-out`（`src/styles/tokens.css:93`）的精确值是 `cubic-bezier(0.32, 0.72, 0, 1)`，不要套用 `AUDIT.md` 里同名令牌的另一组数字。
- 退场时长沿用 `src/components/common/ModalShell.tsx:46` 的 `EXIT_MS = 160` 与 `src/styles/global.css:128-132` 的 `.modal-closing` 写法（`forwards` + `pointer-events: none`）。
- 仓库守卫 `src/lib/__tests__/cssKeyframeNames.test.ts` 强制三条不变量：（1）全库 `@keyframes` 名字唯一；（2）每条动画引用都能找到定义（**它会连 CSS 注释一起扫描，切勿在 CSS 注释里写 `animation:`**）；（3）含 `translate` 或 `scale(` 的关键帧必须乘以 `var(--motion-shift)`。
- `src/lib/__tests__/cssModuleClassRefs.test.ts` 强制每个 `styles.<name>` 都在对应 `.module.css` 中定义。
- 不要添加 `@media (hover: hover)` 门（`plans/README.md` 第八/十批已定案：本应用为 Tauri 桌面端）。

## Steps

1. 编辑 `src/components/common/Toast.module.css`：
   - 将第 31 行的 `animation: toastIn var(--transition-base) var(--ease-out);` 改为 `animation: toastIn 200ms var(--ease-out);`。
   - 在文件末尾追加 `.toastClosing` 与 `@keyframes toastOut`（如 Target 所示；`toastOut` 在 `src/` 中不存在重名）。
2. 编辑 `src/components/common/Toast.tsx`：
   - 在 `ToastItem` 接口增加 `closing?: boolean;`。
   - 在 `DEFAULT_TOAST_MS` 下方增加 `const EXIT_MS = 160;`。
   - 将 `showToast` 中的 `window.setTimeout` 改为先标记 `closing: true`，再延时 `EXIT_MS` 移除：

```tsx
  window.setTimeout(() => {
    useToastStore.setState((s) => ({
      items: s.items.map((item) => (item.id === id ? { ...item, closing: true } : item)),
    }));
    window.setTimeout(() => {
      useToastStore.setState((s) => ({
        items: s.items.filter((item) => item.id !== id),
      }));
    }, EXIT_MS);
  }, durationMs);
```

   - 将第 42 行 `className={`${styles.toast} ${styles[item.tone]}`}` 改为：

```tsx
        <div key={item.id} className={`${styles.toast} ${styles[item.tone]} ${item.closing ? styles.toastClosing : ""}`}>
```

   （若第 4 条提示到来触发 `slice(-2)` 提前挤掉旧条目，后续 `map` / `filter` 都是安全的空操作。）

## Boundaries

- 不要修改 `showToast` 的函数签名、默认时长 `DEFAULT_TOAST_MS`（2400ms）、最多 3 条上限（`slice(-2)`）、颜色或 `role="status"` / `aria-live="polite"`。
- 不要引入 `motion` 或任何新依赖。
- 不要修改 `toastIn` 关键帧本身。
- 若发现文件与摘录存在意外漂移，停止并报告，不要即兴改动。

## Verification

- **Mechanical**：
  - `pnpm exec tsc --noEmit` 通过，无新增诊断。
  - `pnpm exec vitest run src/lib/__tests__/cssKeyframeNames.test.ts src/lib/__tests__/cssModuleClassRefs.test.ts` 通过。
  - `pnpm build` 通过，并在 `dist/assets/*.css` 中检索确认 `toastIn` 与 `toastOut` 均未带作用域哈希后缀，且不含重复时间函数。
- **Feel check**：
  - 在可见的 Tauri 窗口（`pnpm tauri dev`，确认 `document.visibilityState === "visible"`）中点击项目路径复制（`ProjectCapsule`）触发提示，再快速连点 3–4 次验证并发挤出。
  - 在 DevTools Animations 面板将播放速率调至 10%，确认：`toastIn` 从下方 6px 伴随透明度升入（200ms），`toastOut` 沿底边向下 6px 淡出（160ms），无闪跳或残留不可见节点。
  - 开启 `prefers-reduced-motion: reduce` 复测，确认位移和缩放归零，仍保留纯透明度淡入淡出。
- **Done when**：入场简写恢复有效，提示进退场均沿底边平滑过渡，且减动效与并发场景均正常。
