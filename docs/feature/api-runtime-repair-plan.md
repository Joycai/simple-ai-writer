# API 接入、模型配置与任务调度修复计划

> 状态：`shipped` —— 以 main 的 `4064478a` 为基线，已完成 4/4 阶段实施与主模型复审。

## 实施与复审记录

本次使用 `gpt-6.2-sol` 实施，每阶段由主模型检查差异并独立运行测试和类型检查。以下为本地离线验收结果，后文保留原始计划与复现样例。

- A 的两个漏切换样例均先复现再通过。复审追加了非 HTTP 业务码 1001 的反例，防止将凭据错误当作服务故障。相关测试 351 项通过、60 项跳过。见 [模型组设计](model-groups-design.md)。
- B 用可控 Promise 复现四项失败。停止、重发和切换项目后，旧任务仍读取密钥，目录说明读取异常还会占住名额。修复后四项及中途停止保留正文的用例均通过，相关测试共 382 项通过。见 [聊天调度](../reference/codemap.md#srcstores)。
- C 在调整前后对照 11 个标准、5 个旧标准迁移和 4 类未知值。AI 层与调度回归共 2239 项通过、496 项跳过。请求快照无差异。见 [协议标准](../api/provider-standards.md)。
- D 将校准、预设和线路切换计算移至纯函数，手改值即便等于旧预设也受保护。通过模拟数据库和 fetch 对比保存前后 Gemini 两条线路的请求体。设置与 AI 层等回归 1954 项通过、496 项跳过。见 [模型抽屉](../reference/codemap.md#模型抽屉)。

以上阶段的测试集有交集，计数不可相加。复核使用本机已安装的依赖，未重新安装。此次没有修改 Rust、同步服务或 CI 工作流，按 [CI 条件](../reference/ci.md) 未运行两套 Rust 门禁。未调用付费接口或进行桌面端手工联测。

### 最终验收

类型检查、生产构建、文档状态与源码引用检查、`git diff --check` 通过。构建仍提示部分压缩后的包超过 500 kB。首次全测发现新增的类型引用触发动态导入限制，改用已有 `LoreOrganizer` 类型，保留原检查上限。

`pnpm exec vitest run` 复跑结果为 7668 通过、501 跳过、7 失败。将 `4064478a` 的原始源码单独解出，使用相同环境复跑三个失败文件，复现相同的 7 项失败（另 147 项通过）。其中 `agentReadTools.test.ts` 有 3 项依赖文件名排序，`avatarGeneration.test.ts` 和 `galleryGeneration.test.ts` 各有 2 项 Windows 路径分隔符差异。保留原断言，全量门禁仍未通过。

## 原始交接与验收要求

用户执行 compact 并发出执行指令后，由主模型调度 `gpt-6.2-sol` 子代理修复，主模型独立复审。先核对当前 HEAD、工作区和已合入的修复，保留本计划及用户改动。子代理使用独立上下文时，明确传入仓库路径、AGENTS.md、本计划路径、负责阶段和验收要求。

按 A → B → C → D 串行执行。A、B 优先消除运行错误，C 为 D 稳定协议边界。每阶段由子代理先加测试、再改实现，交回变更范围、复现证据、测试命令及结果、剩余风险。主模型核对后再进入下一阶段。主模型统一维护进度和索引。四项可独立回退，无需叠 PR。此次交接不含推送、开 PR 或调用付费 API。

开始前读 [代码地图](../reference/codemap.md) 对应章节和 [模型组设计](model-groups-design.md)。涉及 AI 层先读 [API 索引](../api/README.md) 与 [供应商分层](../api/provider-layering.md)。保留现有 ConnOptions、planRequest、carryScope、用量结算入口及队列并发上限。无需新增依赖、迁移数据库或重写调度框架。

## A · P1 模型组故障切换

- [x] 子代理实施　[x] 主模型复审

在 `src/lib/ai/__tests__/modelGroupStream.test.ts` 复用模拟 fetch 和双候选组，备用模型返回成功文本及结束帧。先固定以下离线结果。样例验证客户端处理逻辑，未验证真实厂商返回频率或格式。

| 首选响应 | 基线请求数 | 验收 |
|---|---|---|
| Gemini 兼容线路 HTTP 200，SSE 返回下方错误对象 | 2 | 保持切换 |
| Gemini Interactions 兼容线路，同一错误对象 | 1 | 切换，保留数字错误码和上游状态 |
| DashScope 兼容线路，HTTP 200 空流结束，无 finish_reason | 1 | 切换，识别为断流 |

```json
{"error":{"code":503,"status":"UNAVAILABLE","message":"Service unavailable"}}
```

从 `geminiInteractions.ts`、`dashscope.ts`、`types.ts`、`modelGroupRun.ts` 和 `index.ts` 的 streamGroup 开始。优先复用已有错误类型，让适配器保留 HTTP 状态、上游错误码和断流语义，调度层按结构化信息决定是否切换。避免继续添加匹配英文报错的正则。外部网络库只给文本时保留必要兼容。检查共用 retryableModelFailure 的图片、转写、检索调用方，防止改变异步任务已受理后的重试边界。

验收时同时断言请求顺序、只交付一次、真实成员凭据及用量归属。取消、无效密钥、普通 400、已交付正文或工具调用后断流均不得请求下一成员。保留结构化拒绝切换、成员内参数降级及多轮游标行为。

## B · P1 聊天启动与取消竞态

- [x] 子代理实施　[x] 主模型复审

静态审查发现 `src/stores/agent/chatJob.ts` 的 pump 先登记 runningChats，runChatJob 在动态导入及 nearestFolderNote 之后才登记 chatAborts。此时 `agentStore.ts` 的 stopChat 能释放名额却找不到控制器。尚无 UI 实测，先用可控 Promise 暂停初始化，避免用固定延时测试。

1. 出队时同步登记名额与控制器，用控制器身份标识本次运行。首次异步操作开始前即进入受保护的生命周期。
2. 初始化恢复后检查取消和所有权。旧任务不得覆盖新控制器、发起模型请求或回写已切换的项目。初始化异常也要释放自己的名额，继续处理队列。
3. 在 `src/stores/__tests__/` 覆盖初始化中停止、同会话立即重发、切项目、初始化抛错、排队任务接续。断言旧任务不发请求、不清理新任务的审批及控制器。回归 scheduler、手动压缩互斥和其他会话并发。

## C · P2 协议校验收口

- [x] 子代理实施　[x] 主模型复审

以 `src/lib/ai/types.ts` 的 PROTOCOL_FAMILY 和 isApiStandard 为依据，移除 `configDb.ts`、`configTransfer.ts` 重复的 API_STANDARDS。保留数据库未知值回退 openai_compat 和备份跳过未知渠道两种既有策略，以及历史标准迁移。让 `index.ts` 的 sendOnce 显式覆盖全部协议族，新协议漏接时类型检查应报错。

验收覆盖全部已知标准的读库及备份往返、未知值、旧配置、官方与兼容线路、Interactions 和 Vertex。对比现有请求快照，逐项解释差异，禁止批量刷新掩盖回归。

## D · P2 模型配置校准拆分

- [x] 子代理实施　[x] 主模型复审

先看 `src/components/settings/panes/ModelDrawer.tsx` 的 presetCategory、applyCalibration、routeEdits 和 parked，再查已有 routes、modelPresets 和 capability 逻辑。将预设判断、校准和线路切换中的纯计算移出组件，显式传入上一次校准值和手动修改标记。保留组件内交互和表单绑定，避免复制能力表。以行为等价为验收标准，不引入新的厂商规则或调整视觉布局。

扩展 modelDrawerCalibration 及相关纯函数测试。覆盖新建与编辑、已知型号改为未知、手改字段保护、A → B → A 恢复、停用线路的参数保留、中继前缀、Gemini 与 Interactions、图片预设。检查保存再读取后实际请求参数保持一致。

## 主模型放行清单

1. 每阶段查看完整 diff 和未跟踪新文件，独立核对失败路径与测试断言。A、B 必须看到修复前复现和修复后通过。发现问题退回子代理修复并重复复审。
2. 检查凭据隔离、错误日志脱敏、重复请求和计费、取消后的状态写入、配置兼容性。对照 [CI 指南](../reference/ci.md) 执行门禁，记录实际执行与未执行项。
3. 每阶段运行相关 Vitest 和 `pnpm exec tsc --noEmit`。最终运行 `pnpm exec vitest run`、`pnpm build`、`git diff --check`，检查文档状态及源码引用。更新对应设计文档的决策和理由，按实际进度同步本页与索引。
4. 审查基线为 `pnpm exec vitest run src/lib/ai src/lib/agent src/stores`，3762 通过、496 跳过、3 失败。失败集中在 agentReadTools.test.ts 的 list_files 文件名排序，当前环境 zh-CN。先在同环境复核，单列存量失败，不修改无关断言或把整个门禁标绿。类型检查基线通过。
