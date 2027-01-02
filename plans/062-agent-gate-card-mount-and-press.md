# 062 — 补齐两处漏网审批卡挂载点入场与五张闸门卡按压反馈

- **Status**: IMPLEMENTED（2027-01-02；代码审查及机械检查通过，真实 Tauri 目检待验）
- **Commit**: 86ffa65e
- **Date**: 2027-01-02
- **Severity**: MEDIUM
- **Category**: Preventing a jarring change / Feedback / Cohesion & tokens
- **Estimated scope**: 8 个文件（`StoryNarratorPane.module.css`、`reviewResults.tsx`、`ConsistencyCheck.module.css`、`ApprovalCard.module.css`、`PlanCard.module.css`、`QuestionCard.module.css`、`RoundLimitCard.module.css`、`ExternalPermissionCard.module.css`）

## Problem

1. **两处新增的闸门卡挂载点漏掉了方案 016 / 026 的入场规则。** 现有的三个挂载点（`AgentChat.module.css:303-307`、`AiPanel.module.css:681-684`、`RoleplayChat.module.css:726-729`）都已经写了 `.approvals > * { animation: dropIn 200ms var(--ease-out); transform-origin: top left; }`，因此**不能**直接把 `animation:` 写到卡片本身的 `.card` 上（会与那三处叠加冲突）。漏掉的两处是：
   - `src/components/roleplay/story/StoryNarratorPane.tsx:175-179` + `StoryNarratorPane.module.css:93-102`：

```css
/* src/components/roleplay/story/StoryNarratorPane.module.css:93-102 — 现状 */
.approvals {
  flex: none;
  max-height: 40%;
  overflow-y: auto;
  padding: var(--space-2) var(--space-3);
  border-top: 1px solid var(--color-hairline);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
```

   - `src/components/ai/reviewResults.tsx:75-82` + `ConsistencyCheck.module.css:22-26`：`<RoundLimitCard>` 直接挂在 `.section` 里与 `<TaskPanel>` 并列，没有 `.approvals` 包裹层，也没有入场动画：

```tsx
/* src/components/ai/reviewResults.tsx:75-82 — 现状 */
        {cards.map((item) => <RoundLimitCard key={item.id} item={item}
          description={t("ai.consistency.roundBudget", {
            defaultValue: "本段已使用 {{n}} 轮取证。继续将追加 {{extra}} 轮；提交现有结果将停止取证，保留最多 3 轮用于记录结果和更新计划。",
            n: item.roundsUsed, extra: item.extension,
          })}
          finishLabel={t("ai.consistency.submitResults", { defaultValue: "提交现有结果" })}
          onStop={() => useConsistencyStore.getState().abort()} />)}
```

2. **五张闸门卡的决策按钮全部缺少 `:active` 按压反馈**（对比 `src/components/common/Button.module.css:13,42-98` 统一使用 `transform var(--transition-fast)` 与 `:active:not(:disabled) { transform: scale(0.98); }`）：
   - `src/components/ai/ApprovalCard.module.css:387-506`：`.btnLocate`、`.btnReject`、`.btnApproveAlways`、`.btnApprove`、`.btnSkip`
   - `src/components/ai/PlanCard.module.css:140-179`：`.btnReject`、`.btnApproveAlways`、`.btnApprove`
   - `src/components/ai/QuestionCard.module.css:54-103`：`.option`、`.btnSend`
   - `src/components/ai/RoundLimitCard.module.css:58-85`：`.btnFinish, .btnPause`、`.btnContinue`（`TruncationCard.tsx:15` 共用此样式）
   - `src/components/ai/ExternalPermissionCard.module.css:113-157`：`.btnAllow, .btnAllowAll, .btnReject, .btnCancel`

## Target

1. **挂载点入场**（沿用方案 016 / 026 既有配方：`dropIn 200ms var(--ease-out)`，精确曲线 `cubic-bezier(0.32, 0.72, 0, 1)`，`transform-origin: top left`）：
   - `StoryNarratorPane.module.css` 追加 `.approvals > *`。
   - `reviewResults.tsx` 仅在 `cards.length > 0` 时用 `<div className={styles.approvals}>` 包裹 `cards.map(...)`（避免给兄弟 `<TaskPanel>` 误播动画）；`ConsistencyCheck.module.css` 追加 `.approvals` 与 `.approvals > *`。
2. **按钮按压反馈**（`var(--transition-fast)` = `120ms cubic-bezier(0.32, 0.72, 0, 1)`，绝不使用 `transition: all`）：
   - 在上述五张卡的决策按钮 `transition:` 列表中追加 `transform var(--transition-fast)`，并添加 `:active:not(:disabled) { transform: scale(0.98); }`。
   - `QuestionCard.module.css` 的 `.option` 为宽幅多行文案按钮，使用更克制的 `:active:not(:disabled) { transform: scale(0.99); }`。
3. **减动效**：`prefers-reduced-motion: reduce` 下全局 `--motion-shift: 0` 将 `dropIn` 转为纯透明度淡入，`transition-duration: 0.001ms !important` 自动收掉按压缩放过渡。

## Repo conventions to follow

- 挂载点入场范本：`src/components/ai/AgentChat.module.css:303-307`、`src/components/ai/AiPanel.module.css:673-684`、`src/components/roleplay/RoleplayChat.module.css:726-729`。
- 按压反馈范本：`src/components/common/Button.module.css:13-16,42-98`。
- 守卫测试：`src/lib/__tests__/cssKeyframeNames.test.ts`（切勿在 CSS 注释里写 `animation:`）与 `src/lib/__tests__/cssModuleClassRefs.test.ts`。
- 零新增 `@keyframes`，零新依赖，不加 `@media (hover: hover)` 门。

## Steps

1. 编辑 `src/components/roleplay/story/StoryNarratorPane.module.css`，在 `.approvals` 块（第 102 行）后追加：
   ```css
   .approvals > * {
     animation: dropIn 200ms var(--ease-out);
     transform-origin: top left;
   }
   ```
2. 编辑 `src/components/ai/reviewResults.tsx`，将第 75–82 行改为：
   ```tsx
        {cards.length > 0 && (
          <div className={styles.approvals}>
            {cards.map((item) => <RoundLimitCard key={item.id} item={item}
              description={t("ai.consistency.roundBudget", {
                defaultValue: "本段已使用 {{n}} 轮取证。继续将追加 {{extra}} 轮；提交现有结果将停止取证，保留最多 3 轮用于记录结果和更新计划。",
                n: item.roundsUsed, extra: item.extension,
              })}
              finishLabel={t("ai.consistency.submitResults", { defaultValue: "提交现有结果" })}
              onStop={() => useConsistencyStore.getState().abort()} />)}
          </div>
        )}
   ```
3. 编辑 `src/components/ai/ConsistencyCheck.module.css`，在 `.section` 块（第 26 行）后追加：
   ```css
   .approvals {
     display: flex;
     flex-direction: column;
     gap: var(--space-2);
   }
   .approvals > * {
     animation: dropIn 200ms var(--ease-out);
     transform-origin: top left;
   }
   ```
4. 编辑 `src/components/ai/ApprovalCard.module.css`：在 `.btnLocate`、`.btnReject`、`.btnApproveAlways`、`.btnApprove`、`.btnSkip` 的 `transition:` 中追加 `, transform var(--transition-fast)`，并增加：
   ```css
   .btnLocate:active:not(:disabled),
   .btnReject:active:not(:disabled),
   .btnApproveAlways:active:not(:disabled),
   .btnApprove:active:not(:disabled),
   .btnSkip:active:not(:disabled) {
     transform: scale(0.98);
   }
   ```
5. 编辑 `src/components/ai/PlanCard.module.css`：在 `.btnReject`、`.btnApproveAlways`、`.btnApprove` 的 `transition:` 中追加 `, transform var(--transition-fast)`，并增加：
   ```css
   .btnReject:active:not(:disabled),
   .btnApproveAlways:active:not(:disabled),
   .btnApprove:active:not(:disabled) {
     transform: scale(0.98);
   }
   ```
6. 编辑 `src/components/ai/QuestionCard.module.css`：在 `.option` 与 `.btnSend` 的 `transition:` 中追加 `, transform var(--transition-fast)`，并增加：
   ```css
   .option:active:not(:disabled) { transform: scale(0.99); }
   .btnSend:active:not(:disabled) { transform: scale(0.98); }
   ```
7. 编辑 `src/components/ai/RoundLimitCard.module.css`：在 `.btnFinish, .btnPause` 与 `.btnContinue` 的 `transition:` 中追加 `, transform var(--transition-fast)`，并增加：
   ```css
   .btnFinish:active:not(:disabled),
   .btnPause:active:not(:disabled),
   .btnContinue:active:not(:disabled) {
     transform: scale(0.98);
   }
   ```
8. 编辑 `src/components/ai/ExternalPermissionCard.module.css`：在 `.btnAllow, .btnAllowAll, .btnReject, .btnCancel` 的 `transition:` 中追加 `, transform var(--transition-fast)`，并增加：
   ```css
   .btnAllow:active:not(:disabled),
   .btnAllowAll:active:not(:disabled),
   .btnReject:active:not(:disabled),
   .btnCancel:active:not(:disabled) {
     transform: scale(0.98);
   }
   ```

## Boundaries

- **切勿**在五张卡片的 `.card` 选择器上添加 `animation:`（会与 `AgentChat`、`AiPanel`、`RoleplayChat` 中既有的 `.approvals > *` 冲突）。
- 不要改动 `AgentChat.module.css`、`AiPanel.module.css` 或 `RoleplayChat.module.css`。
- 不要改动任何卡片的 `@container (max-width: 479px)` 窄栏布局、按钮事件或审批 store 逻辑。
- 不要引入新依赖或新 `@keyframes`。

## Verification

- **Mechanical**：
  - `pnpm exec tsc --noEmit` 通过。
  - `pnpm exec vitest run src/lib/__tests__/cssKeyframeNames.test.ts src/lib/__tests__/cssModuleClassRefs.test.ts` 通过。
  - `pnpm build` 通过。
- **Feel check**：
  - 在可见 Tauri 窗口（`pnpm tauri dev`）中于故事旁白面板和一致性检查中触发审批/轮次上限卡：确认新卡从 `top left` 播放 `dropIn 200ms`，且同级 `<TaskPanel>` 或已在场的第一张卡不会重播。
  - 依次按住五张闸门卡（含共用 `RoundLimitCard.module.css` 的 `TruncationCard`）的可点击与禁用按钮：确认可点击按钮有干脆的 120ms 轻压反馈（`.option` 为 0.99），禁用按钮无缩放。
  - 开启 `prefers-reduced-motion: reduce` 复测：卡片入场仅保留透明度淡入。
- **Done when**：全应用 5 个审批卡挂载点一致播放 `dropIn 200ms`，五张闸门卡按钮按压反馈与 `Button` 一致。
