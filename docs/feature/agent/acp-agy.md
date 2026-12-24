# 外部子代理（agy over ACP）

> 状态：`partial` — 2026-12-19，桌面直销渠道 Beta 落地。

## 目标与产品决策

- **实验室入口**：「外部子代理（agy）」/ "External subagent (agy)"，位于 Settings → AI 配置 → 实验室。仅在直销桌面渠道提供（`terminalAvailable()`，Rust 端 `#[cfg(not(feature = "app-store"))]`）。
- **对话入口**：「交给 agy」/ "Hand to agy"，位于会话调谐面板，仅在空对话（`turns.length === 0`）中可切换。一旦产生 agy 轮次，该会话永久锁定为 agy 会话（标记存于 `meta.externalAgent`），避免与普通模型的 seed/system 历史混用。
- **凭据零接触**：不调用 ACP `authenticate`，不读取也不传输任何 OAuth token 或凭据。认证类错误（`-32000` 或匹配 `/auth|login|credential/i`）直接提示作者在终端运行 `agy login` 后重试。
- **合规边界**（Google Antigravity 补充服务条款第 6 节）：
  - 只启动作者本机安装的、未经修改的官方 `agy` 二进制；
  - 将整件任务委托给 agy，使用其自身工具和上下文；不注入本应用的系统提示词或知识库，不将 agy 用作本应用的裸模型代理；
  - 不共享、不代管任何账号或额度。
- **能力与权限**：握手时声明 `fs.readTextFile=false`、`fs.writeTextFile=false`、`terminal=false`；未知的 agent→client 请求一律返回 JSON-RPC `-32601`。`session/request_permission` 渲染为会话内卡片，选项与 ACP 一致，不做自动批准；停止、关会话或换项目时回复 `cancelled`。
- **进程模型**：每窗口最多一个 `agy acp` 子进程，首次发送时启动，cwd 为项目根目录；在 Beta 关闭、路径或 `--sandbox` 变更、切换/关闭项目、应用退出时终止进程树。
- **计费**：外部额度应用无从得知，不写任何用量行（`run-done` 的 token 记 0）。
- **续接**：持久化 `meta.externalAgent.acpSessionId`（以及 `modelId` / `thoughtLevel`）；恢复后首次发送先尝试 `session/load`，失败则静默退回 `session/new`，并在 `session/prompt` 前按需要重新同步目标模型和思考强度。
- **模型、思考强度、执行模式与用量**：由 `session/new` / `session/load` 的 `configOptions` 与后续 `config_option_update` / `current_mode_update` 驱动（`AgyModelPicker.tsx`）；切换通过 `session/set_config_option` 下发（`model` / `thought_level` / `mode`），运行中禁用，出错回滚。`accept-edits`、`auto` 等提升权限的模式切换前必须经过确认框，且仅驻留内存、不随会话持久化（恢复会话时若 agy 仍处于提升权限模式，会自动降回 `default`）。上下文用量来自 `usage_update`（`used` / `size`）。进入 agy 会话后底栏左侧替换本应用模型选择器与上下文环，锁定后隐藏调谐入口。

- **预热加载**：打开「交给 agy」且无窗口缓存时，后台会立即启动 `agy acp` 并调用 `session/new` 预热 `configOptions`（不锁定对话、不写历史），发送第一条消息前即可查看和切换模型、思考强度与执行模式；首次发送直接复用该预热会话。
- **账号剩余额度**：底栏提供按需查询的额度指示与浮层，通过 Rust 端 `acp_usage` 调用官方 `agy usage --json`（带 15 秒超时保护），展示各模型组的 5 小时 / 每周剩余百分比及重置时间；仅在初次加载或用户点击刷新时查询，不做后台高频轮询。
- **图片收发**：当 `initialize` 返回 `promptCapabilities.image` 时，发送的参考图会经 `imageForModel` 缩放后作为 ACP `image` 内容块附带；回复或工具更新中的内联 `image` 内容块会解码并暂存到 `.ai-writer/tmp/chat/<stashId>/`，已完成且非 `read` 工具更新的 `locations` 中落在工作区内的图片路径也会自动挂入助手轮次的 `images`，统一由 `TurnImages` 渲染缩略图与灯箱预览。

## 实测协议形状（2026-12-19，agy 1.6.0）

- `initialize` 请求：`{protocolVersion:1, clientCapabilities:{fs:{readTextFile:false,writeTextFile:false},terminal:false}, clientInfo:{name,version}}`
- `initialize` 响应包含：
  - `agentInfo`: `{ name: "Antigravity ACP Server", version: "1.6.0" }`
  - `agentCapabilities`: `loadSession: true`, `promptCapabilities: { image, audio, embeddedContext }`, `sessionCapabilities: { resume, close, load, list, ... }`
  - `authMethods`: `oauth-personal`, `gemini-api-key`, `agent-platform`
- `session/new` 响应包含：`sessionId`, `models: { availableModels, currentModelId }`, `modes: { currentModeId: "default", availableModes: [default|accept-edits|auto|plan] }`, `configOptions`。
- 通知流包含大体积 `available_commands_update` 与 `usage_update`（约 20KB）；Rust `stdout` 行上限为 16 MiB。
- `agy acp` 默认即 `default` 模式，由客户端通过 `session/request_permission` 处理审批，因此本实现不主动覆盖 mode。

## 架构

- `src-tauri/src/acp.rs`：受 `#[cfg(not(feature = "app-store"))]` 门控，复用 `cmd.rs` 的 `no_window`、`terminate_tree`、`force_kill_tree`、`find_unix_shell`。参数固定为 `["acp"]` + 可选 `"--sandbox"`；提供 `acp_spawn`、`acp_write`、`acp_kill`、`acp_detect`、`acp_usage`。
- `src/lib/acp/`：`flag.ts`（偏好与渠道门控）、`protocol.ts`（最小类型子集）、`configOptions.ts`（模型分组、选项提取与用量格式化）、`usage.ts`（`agy usage --json` 解析与格式化）、`connection.ts`（可注入传输层的 JSON-RPC 2.0 客户端）、`client.ts`（窗口级单例、预热会话、`configOptions` / 额度缓存、`session/set_config_option` 与 `testAgy`/`detectAgy`）、`updates.ts`（`session/update` 到 `ChatTurn` 的纯映射与图片提取）。
- `src/stores/agent/externalJob.ts`：`executeExternalJob`、`buildExternalPrompt` 与权限取消工具；与 `chatJob.ts` 解耦。
- `src/components/settings/panes/AcpLabControl.tsx`、`src/components/ai/ExternalAgentBand.tsx`、`src/components/ai/ExternalPermissionCard.tsx`、`src/components/ai/AgyModelPicker.tsx`。

## 通用外部子代理重构与 Codex 原生支持（2026-12-19）

- 前端已从 `src/lib/acp/` 重构为驱动可扩展的 `src/lib/extagent/`：
  - 核心：`types.ts`（`ExternalAgentDriver` / `ExternalControlSet` / `ExternalTurnDelta` / `ExternalAccountQuota`）、`rpc.ts`（共用 JSON-RPC 2.0 NDJSON 客户端）、`flag.ts`（共享 Beta 开关与按代理偏好工厂）、`format.ts`（共用用量、配额重置、轮次投影）、`registry.ts`（`listExternalAgents` / `readyExternalAgents` / `getExternalAgent`）。
  - `drivers/agy/`：保留原有 `agy acp` 全部能力（预热会话、图片收发、`agy usage --json`、`session/request_permission`、提升权限模式内存驻留）。
  - `drivers/codex/`：直连官方原生 `codex app-server --stdio`（`initialize` → `initialized` → `model/list`、`thread/start` / `thread/resume`、`turn/start` / `turn/interrupt`、`account/rateLimits/read`、`item/commandExecution/requestApproval`、`item/fileChange/requestApproval`）；`on-request` / `read-only` / `untrusted` / `never`（提升权限，需确认且不持久化）。
- Rust 端 `src-tauri/src/acp.rs` 增加 `AgentKind`（`agy` / `codex`），`build_agent_args` 按种类固定参数（`codex` 为 `["app-server", "--stdio"]`）；`acp_detect` 支持在 Windows 下自动定位 npm `@openai/codex-win32-*` 的原生 `codex.exe`。
- 兼容既有偏好键（`app:acpBeta` / `app:acpAgyPath` / `app:acpSandbox`）及历史会话 `meta.externalAgent.acpSessionId`。新增 `app:extCodexPath` / `app:extCodexSandbox`。
- 设置页（`ExternalAgentLabControl.tsx`）、对话调谐（单代理开关 / 多代理分段选择）、底栏选择器（`ExternalAgentPicker.tsx`）和 `ExternalAgentBand.tsx` 均由注册表元数据驱动。

## 权限审批体验与默认执行模式

- **客户端侧自动批准策略**：权限卡片提供「本会话都允许」，联动底栏「自动批准」徽标（仅当前会话内存态，运行中与空闲时均显示在底栏右侧，点击 `×` 随时恢复逐条审批）；多条并发权限请求以 `1 / N` 排队展开，避免卡片挤压裁切。
- **沙箱兜底的默认执行模式**：设置页支持为 `agy` / `codex` 选择默认执行模式（`app:acpAgyDefaultMode` / `app:extCodexDefaultMode`）；仅当沙箱开启时允许将提升权限的模式设为默认，沙箱关闭时自动回落至 `default` / `on-request`。

## 本期未包含

- 浏览或导入远端 `session/list`。
- 将音频或非图片附件以 ACP 内容块直接发送（当前仅图片支持 ACP `image` 块，其余附件仅附加相对路径）。
- `session/prompt` 期间 `tool_call`、`tool_call_update` 与 `session/request_permission` 的真实返回形状尚未实测（握手与 `session/new` 已实测）。
