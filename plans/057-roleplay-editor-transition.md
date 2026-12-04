# 057 — 为对话与角色编辑的切换增加短入场动效

- **Status** — IMPLEMENTED（签名版已启动，切页手感待真机目检）
- **Commit** — `efb2809a`
- **Date** — 2026-12-04
- **Severity** — LOW
- **Category** — 避免突兀变化
- **Estimated scope** — 4 个角色界面文件，加一段设计说明

## Problem

本方案依赖 `efb2809a` 之后本工作区里的角色编辑内嵌改动。执行前确认下列代码形态已随任务提供。单独检出基准提交会得到旧的抽屉实现。

`src/components/roleplay/RoleplayPanel.tsx:191` 保留对话节点，并在同一个网格位置挂载编辑器。

```tsx
<div className={styles.conversation} inert={composerOpen}>
  <RoleplayChat
    key={active.id}
    agent={active}
    onEdit={(jump, page) => {
      rememberEditorTrigger();
      jumpFromNotebook.current = jump;
      setInitialPage(page);
      setEditing(active);
      setComposerOpen(true);
    }}
  />
</div>
```

`src/components/roleplay/RoleplayPanel.module.css:18` 通过 `.conversation[inert] { visibility: hidden; }` 立即藏起对话，编辑器随即出现。返回时编辑器卸载，对话立即恢复。两次切换目前都缺少帮助辨认方向的视觉反馈。

## Target

| 操作 | 入场内容 | 起点 → 终点 | 时长 |
| --- | --- | --- | --- |
| 用指针点对话顶栏「编辑」 | 角色编辑页 | X 从 +12px 到 0，透明度从 0.8 到 1 | 160ms |
| 用指针点编辑页左上返回箭头 | 原对话 | X 从 −12px 到 0，透明度从 0.8 到 1 | 160ms |
| 系统启用减弱动态效果 | 上述入场内容 | 透明度从 0.9 到 1 | 100ms |

三种动效都使用 `var(--ease-out)`，精确曲线为 `cubic-bezier(0.32, 0.72, 0, 1)`。延迟 0ms，播放一次，`animation-fill-mode: none`。切页、布局和焦点按原时序完成。动画期间再次操作时结束当前动效，立即响应新操作。左右方向仅表达当前抽屉内的页面前进或返回。

## Repo conventions to follow

实施目录是当前 `simple-ai-writer` worktree。React 19、TypeScript、CSS Modules 以及 Tauri v2 的 macOS WebView 是本方案的环境。使用 CSS 局部关键帧及现有节奏令牌。参考 `src/styles/global.css` 的 `fadeIn` 和 `scaleOut`，其中后者通过 `--motion-shift` 尊重减动效。模块关键帧名在项目内全局唯一。参考方案 [017](017-onboarding-step-enter-only.md) 用点击事件的 `detail > 0` 区分指针与键盘或程序触发。

## Steps

1. 在 `src/components/roleplay/RoleplayChat.tsx` 给现有 `onEdit` 回调增加第三个可选参数 `animateEntry?: boolean`。顶栏「编辑」改为 `onClick={event => onEdit(jumpToTurn, undefined, event.detail > 0)}`。取材栏的 `onEdit(jumpToTurn, "bindings")` 沿用默认即时切页。
2. 在 `src/components/roleplay/AgentComposer.tsx` 给现有根 `section` 接收可选 `className`，合并进 `styles.editor`。给 `onClose` 加可选参数 `animateReturn?: boolean`。让 `requestClose(animateReturn = false)` 在通过原 `canLeave()` 检查后调用 `onClose(animateReturn)`。只有左上返回箭头传 `event.detail > 0`。页脚取消用 `() => requestClose()`，避免把事件对象当布尔值传入。保存、删除、Esc 和记忆区子页返回沿用各自原有流程。
3. 在 `src/components/roleplay/RoleplayPanel.tsx` 添加 `pageMotion: "enter-editor" | "return-to-chat" | null`，初始为 `null`。接到 `onEdit` 时按第三个参数设置 `enter-editor` 或 `null`。把 `closeEditor` 扩成 `closeEditor(restoreFocus = true, animateReturn = false)`，仅在 `animateReturn && editing && activeAgentId === editing.id` 时设 `return-to-chat`，其余设 `null`。保留原收起、滚动和焦点恢复逻辑。给新建路径显式清空动效。只在 `enter-editor` 时向编辑器传 `styles.editorEnter`，只在 `return-to-chat` 且对话可见时给对话合并 `styles.conversationEnter`。通过 `onClose={animateReturn => closeEditor(true, animateReturn)}` 连接返回参数。两棵组件树继续使用原来的 key。活跃动效期间给 `workspace` 加 `styles.workspaceAnimating`，防止位移超出右栏。
4. 在同文件的 `styles.workspace` 容器上用 `onPointerDownCapture`、`onKeyDownCapture` 清掉当前 `pageMotion`，业务点击和按键仍走原事件处理。指针或按键操作会先结束正在播放的视觉效果，随后符合条件的切页可播放另一方向。在 `workspace` 上监听冒泡的 `onAnimationEnd`，仅在 `event.target` 为该网格的直接子节点且 `event.animationName` 为下方三个命名关键帧之一时清除 `pageMotion`，避免子控件的动画提前清理。播放结束处理只移除动效和裁切样式，数据提交、改页和归还焦点走原流程。
5. 在 `src/components/roleplay/RoleplayPanel.module.css` 增加如下样式。动效只绑到入场页，右侧网格仅在播放期间裁切。固定定位菜单需要立即可用，真机验证时重点检查捕获阶段取消后菜单仍对齐按钮。

```css
.workspaceAnimating { overflow: clip; }
.editorEnter { animation: roleplayEditorEnter 160ms var(--ease-out); }
.conversationEnter { animation: roleplayConversationEnter 160ms var(--ease-out); }

@keyframes roleplayEditorEnter {
  from { opacity: .8; transform: translateX(calc(12px * var(--motion-shift))); }
  to { opacity: 1; transform: none; }
}

@keyframes roleplayConversationEnter {
  from { opacity: .8; transform: translateX(calc(-12px * var(--motion-shift))); }
  to { opacity: 1; transform: none; }
}

@keyframes roleplayPageReducedEnter {
  from { opacity: .9; }
  to { opacity: 1; }
}

@media (prefers-reduced-motion: reduce) {
  .editorEnter, .conversationEnter {
    animation: roleplayPageReducedEnter 100ms var(--ease-out);
  }
}
```

6. 在 `docs/reference/design-system.md` 的转场与浮层一节记录采用右栏入场、指针触发和键盘即时的理由。沿用当前 `AiDrawer` 动效。

## Boundaries

范围限于对话顶栏「编辑」与编辑页返回箭头。角色创建、切换花名册、编辑页签、长期记忆区、转场和外层抽屉属于现有路径。实现使用 CSS Module、两个已有的页面节点和现有令牌，避免引入新依赖、额外遮罩、退出动画、布局属性动画、全局关键帧或新的延时。发现基线仍为旧抽屉时，先接入本方案所依赖的内嵌改动。

## Verification

- 机械检查运行 `pnpm exec tsc --noEmit`、`pnpm exec vitest run src/lib/__tests__/cssKeyframeNames.test.ts src/lib/__tests__/cssModuleClassRefs.test.ts`、`pnpm build`。预期无新增类型、样式守卫或构建错误。
- 在可见的 Tauri 窗口运行 `pnpm tauri dev`，选一个有足够长对话的角色，先滚到对话中段。鼠标点「编辑」再点返回。确认新页分别从右、左轻推入场，遮罩和宽窗口花名册静止，回到原滚动位置且焦点回到编辑按钮。
- 在 WebView 检查器用 `getAnimations()` 找到命名入场动画，临时降低 `playbackRate` 至 `0.1`，核对首帧和方向。立即点击编辑器模型按钮或连续点编辑与返回，确认前一段收住、菜单与按钮对齐、页面状态和焦点仍正确。按实际速度复查手感。
- 分别用 Tab 后 Enter/Space 激活编辑和返回按钮，用 Esc 退出，用记事本跳转回合。确认切换没有新增入场效果，未保存确认及跳轮位置按原流程工作。宽、窄窗口各验证一遍。
- 打开 macOS「减弱动态效果」后用鼠标复测，确认只有 100ms 透明度变化。验收以真实 WebView 下能立即操作、切换方向清楚、无二次遮罩为准。

## 实施记录

2026-12-04 已通过 TypeScript 检查、生产构建及 7,512 项离线测试，包含两项 CSS 源码守卫。Developer ID 签名的 Apple Silicon App 和 DMG 均通过签名校验，新实例已启动，未提交 Apple 公证。真实项目中的切页、快速操作与系统减动效目检待验。
