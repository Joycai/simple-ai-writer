# Gemini 族接入方案（现状盘点）

> **状态：`shipped` `unverified`——四刀全部实现。** 目标 **Gemini 3+**。剩下的是 §5 那几条只能靠真实请求定论的验证。
>
> **2026-09 更新**：Gemini 的思考映射现在是具名类目 `gemini3`（`thinkingLevel`
> 大写枚举 low/medium/high + `includeThoughts`，`off`→`LOW`——2026-09-26 前是 `MINIMAL`，3.8 Flash 对它回 400，见 [`landscape.md`](landscape.md) §7 第十八个样本）。wire 形状不变；
> 类目模型见 [`reasoning-plan.md`](reasoning-plan.md) §0。
>
> 核对分两轮，第二轮（API 参考的 markdown 原文）纠正了第一轮的两个判断 ——
> 指南页只讲 Interactions，但**参考页把经典 surface 的字段定义得很完整**。
> 教训记在 §7。
>
> 前两轮的同类文档：[`reasoning-plan.md`](reasoning-plan.md)（① 族，已实现）、
> [`anthropic-plan.md`](anthropic-plan.md)（④ 族，已实现）。本轮把同样的三件事
> ——强度 / 思维链 / 回传——做到 ③ 族。

> **2026-10-27 Argon 更新**：GenerateContent 续接、20 分钟等待与采样参数屏蔽已落地，见 §9。以下 §1–§8 保留原始接入过程；Argon 差异以 §9 为准。

## 1. 一句话结论

**最难的那件（回传）本来就对；但有一个我们不认识的失败形态。**

`gemini.ts` 从一开始就把整个 `parts` 数组原样累积并回传（`_geminiModelParts`），
与官方对无状态模式的要求一致，**不需要改**。

但 `finishReason` 枚举里有 **`MISSING_THOUGHT_SIGNATURE`**，而
`GEMINI_BLOCKED_FINISH_REASONS` 不含它 —— 签名缺失时请求会**成功返回**、以这个
原因终止，被我们当成一次正常的短回复。这是 ③ 族的第三种失败形态（见 §4）。

缺的是：**强度控制**（完全没有）、**思维链展示**（识别了就丢）、
**`includeThoughts` 未开**（不开就没有思考内容可展示）。

## 2. 现状盘点（代码侧）

| 项 | 状态 | 位置 |
| --- | --- | --- |
| 回传 `thoughtSignature` | ✅ **已合规** | `geminiAllModelParts` → `StreamChunk._geminiModelParts` → `StreamMessage._geminiModelParts` |
| 思考 token 计入输出 | ✅ **已对齐** | `outputTokens = candidatesTokenCount + thoughtsTokenCount` |
| 识别思考 part | ✅ 已识别 | `part.thought === true` |
| 思考文本展示 | ❌ **识别了就丢** | `if (part.text && !part.thought)` —— 非思考才 emit |
| 强度控制 | ❌ **完全没有** | `reasoningBody` 对 gemini 返回 undefined |
| 方言区分 | ❌ 没有 | `defaultDialect` 对非 anthropic 一律 `none` |
| 面板拨盘 | ❌ 不渲染 | `supportsThinkingLevel` 不含 gemini |

### 2.1 `part.thought` 仍然是对的，但缺一个开关

`gemini.ts` 里 `part.thought === true` 的文本被识别后丢弃。第一轮核对时我以为
这个标记在 Gemini 3 上可能不存在（指南页说 `generateContent` 里
*"there are no dedicated thought blocks"*），**API 参考推翻了这个担心** ——
`thinkingConfig.includeThoughts` 的说明是 *"Indicates whether to include
thoughts in the response"*，也就是说思考仍然随响应回来，只是**默认不返回**。

所以 emit 那行仍然成立，但**必须同时发 `includeThoughts: true`**，否则永远没有
内容可 emit。这与 ④ 族 `display: "omitted"` 是同一类陷阱：不显式开就拿不到，
而 token 照计。

### 2.2 已经正确、不要动的

- **`_geminiModelParts` 原样回传。** 与官方对无状态模式的要求一致：
  *"You MUST always resend all `thought` blocks exactly as they were received
  from the model."* 任何"把 part 归一化成自己的结构"的重构都会打破它。
- **`thoughtsTokenCount` 手动折进 output。** ③ 是四族里唯一一个
  `candidatesTokenCount` **不含**思考的，见 [`api/usage.md`](usage.md) §2.2。
  （Interactions 那边字段名换成了 `total_thought_tokens`。）
- **`safetySettings` 请求级配置**。③ 族独有，与思考正交。

### 2.3 采样参数：③ 族没有 ④ 族那条禁令

Gemini 3.x 的 `generationConfig.temperature` / `topP` / `topK` 可用，
不因思考而禁用。这与 ①④ 相反（见 [`api/reasoning.md`](reasoning.md) §1.8）。
本 app 现在会发送作者声明的温度；Argon 忽略采样参数，是型号例外，见 §9。

### 2.4 目标范围：Gemini 3+（作者决定）

与 ④ 族收窄到 4.6+ 同理。范围内的事实：

- **档位 `minimal/low/medium/high`**，但 **3.1 Pro 没有 `minimal`**。
- **默认值分三种**：`high`（3.1 Pro、3 Flash）/ `medium`（3.6 Flash）/
  `minimal`（3.1 Flash-Lite）。
- **思考不可关闭**，`minimal` 也只是「最少」而非关闭。

对 UI 的直接后果：**③ 族的「关闭」档只能映射到最低档**（原定 `minimal`；2026-09-26 起改为 `low`，因为 `minimal` 不是每个型号都收），与 ④ 族「关闭
映射到最低 effort」的处理完全同构 —— `ANTHROPIC_EFFORT` 那套注释可以照搬。

### 2.5 ③ 族有两套 surface —— 本轮只做经典那套

协议事实见 [`api/landscape.md`](landscape.md) §4.1。要点：

- Interactions API（`POST /v1beta/interactions`，`input` + `steps`）是官方
  推荐给新开发的 surface，**结构与经典 `generateContent` 不兼容**。
- **经典 surface 不弃用**：*"While `generateContent` remains fully supported,
  we recommend the Interactions API for all new development."*

**本轮只做经典那套。** 理由：接 Interactions 等于加第五个协议族（新 adapter、
新消息形状、新的 `ApiStandard` 值），而它带来的两大好处对本 app 都不适用 ——
服务端会话状态与我们自己的历史/压缩机制冲突，后台长任务不是写作软件的场景。
留待将来单独评估，记在 §6。

## 3. 待办与顺序

按"打坏东西的风险"排序。**与前两轮不同：不需要先实测** —— API 参考把字段定义
得很完整（§2 各节）。

1. ✅ **认识 `MISSING_THOUGHT_SIGNATURE`**（§1）。把它加进
   `GEMINI_BLOCKED_FINISH_REASONS`，或更准确地单独报错——它不是安全拦截，
   措辞该说清是签名缺失。独立、小、且修的是一个当前会被误读成"正常短回复"的
   失败。
2. ✅ **发 `thinkingConfig`**：`thinkingLevel`（六档映射）+
   `includeThoughts: true`。两件同刀 —— 只发档位不开 includeThoughts，等于
   花钱思考却看不到；只开 includeThoughts 不发档位，则用模型自己的默认。
3. ✅ **emit `part.thought` 的文本** → `{reasoning}` chunk。#128 的展示界面
   在等它，前提是第 2 刀开了 `includeThoughts`。
4. ✅ **面板拨盘解禁**（`supportsThinkingLevel` 加 gemini）。

### 3.1 六档怎么映射

`ThinkingLevel` 枚举是 `MINIMAL` / `LOW` / `MEDIUM` / `HIGH`（**全大写**），
没有 `MAX`。所以：

| 本项目档位 | Gemini |
| --- | --- |
| 跟随默认 | 不发 `thinkingLevel` |
| 关闭 | `LOW`（③ 族关不掉；2026-09-26 前是 `MINIMAL`，3.8 Flash 拒收） |
| 低 / 中 / 高 | `LOW` / `MEDIUM` / `HIGH` |
| 最高 | `HIGH`（没有更高的） |

「关闭 → 最低档」与 ④ 族的处理完全同构，`ANTHROPIC_EFFORT` 那段注释的理由可
照搬。**3.1 Pro 没有 `MINIMAL`**，3.8 Flash 实测拒收——所以「关闭」改发所有型号都收
的 `LOW`，这条不再需要探测。

### 3.2 `thinkingBudget` 不实现

它与 `thinkingLevel` 并存于同一个 `thinkingConfig` 对象，靠"用错模型会报错"
区分，而不是靠对象形状。而我们只支持 Gemini 3+，参考页原文：`thinkingLevel`
*"Recommended for Gemini 3 or later models. Use with earlier models results in
an error."* —— 反过来说，3+ 上发 `thinkingLevel` 就够了。

这也意味着 **③ 族用不上 `thinkingDialect`**：范围内只有一种形状。那个字段仍然
只服务 ④ 族。

## 4. 与前两轮的差异

| | ① DeepSeek 系 | ④ Anthropic | ③ Gemini |
| --- | --- | --- | --- |
| 回传做错了 | **400** | **静默关掉思考** | **`finishReason` 报 `MISSING_THOUGHT_SIGNATURE`** |
| 回传现状 | 已修 | 已修 | **本来就对** |
| 能否关闭思考 | 可以（`none`） | 部分模型可以 | **不能** |
| 采样参数与思考冲突 | 是 | 是 | **否** |
| 拿到思考文本要 | 什么都不用做 | 发 `display:"summarized"` | 发 `includeThoughts:true` |

**三族各有一种失败形态**，且三种互不相同：响亮的 400、完全静默、以及"成功返回
但 finishReason 告诉你出事了"。第三种最容易被当成正常结果。

## 5. 需要实测才能定论的

汇总在 [`thinking-verification.md`](../issues/thinking-verification.md) §1.2 与 §3。
**最要紧的一条**是 §1.2：`includeThoughts` 打开之后 `part.thought` 的实际形态
—— 参考页没定义它，而第 3 刀的写法建立在对它的假设上。

## 6. 未决：要不要接 Interactions API

不是本轮的事，但记下判断依据，免得下次从头想：

**接的理由**：官方推荐给新开发；服务端管理 thought 与签名，回传义务整个消失；
类型化的 `steps` 比 `parts` 更好调试。

**不接的理由**（目前占优）：
- 它是**第五个协议族**，要新 adapter、新消息形状、新 `ApiStandard` 值。
- 服务端会话状态（`previousInteractionId`）与本 app 自己的历史管理、压缩
  （`compactChatHistory`）、裁剪（`trimHistory`）**直接冲突** —— 我们要控制
  上下文里有什么，那正是它替我们代劳的部分。
- 经典 surface 明确不弃用。

**触发重新评估的条件**：官方宣布 `generateContent` 弃用；或某个我们需要的能力
只在 Interactions 上有。

## 7. 一个方法教训：指南页与参考页要分开读

第一轮我只读了 `gemini-api/docs/*` 的指南页，得出两个错误判断：「Gemini 3 的
思考配置在经典 surface 上文档已不给」「emit 思考文本的前提待实测」。

**参考页 `ai.google.dev/api/generate-content` 把 `ThinkingConfig` 定义得完整
无缺** —— 只是它 295KB，网页摘要工具扫不到，`curl` 下来自己 grep 才看见。

沉淀成两条：

- **指南页反映"官方希望你怎么用"，参考页反映"接口实际接受什么"。** 前者会为了
  推新 surface 而不提旧的，后者不会。**判断能力边界要看后者。**
- **大文档要抓原文自己搜。** 摘要工具在 300KB 量级会漏掉整节，而漏掉的恰好
  可能是唯一的权威定义。

## 8. 落地记录

- **`MISSING_THOUGHT_SIGNATURE` 单独成一类，不并入安全拦截集合。** 它报的是
  请求有问题，不是内容被拒；混进 `GEMINI_BLOCKED_FINISH_REASONS` 会让作者
  去检查自己的稿子里有什么敏感内容——而问题在我们这边。同组还收了
  `UNEXPECTED_TOOL_CALL` / `TOO_MANY_TOOL_CALLS` / `MALFORMED_RESPONSE`，
  各带一句说明实际出了什么事。
- **`generationConfig` 必须深合并一层。** JSON 模式经由 `extraBody` 往那里放
  `responseMimeType`，任一方向的直接赋值都会吃掉对方的字段。有测试盯着。
- **思考 part 仍然先进 `geminiAllModelParts` 再分支。** 原代码就是这个顺序，
  改动只是在分支里多认一种 part——签名因此不受影响。
- **UI 文案补了一句**：Gemini 关不掉思考，「关闭」等于最低档。此前只有 ④ 族的
  文案说了这件事，而 ③ 族走的是另一条 hint。


## 9. Gemini 4 Argon（2026-10-27）

**状态：已实现，单元测试覆盖；未发起真实 API 请求。** 官方文档事实与网关实测分开：
本节依据 [GenerateContent 迁移指南](https://ai.google.dev/gemini-api/docs/generate-content/latest-model)、
[long decode 指南](https://ai.google.dev/gemini-api/docs/generate-content/long-decode) 与
[型号页](https://ai.google.dev/gemini-api/docs/models/gemini-4-argon)，核对日期 2026-10-27。
3.8 Flash 的 OrcaRouter 实测不作为 Argon 已验证的证据。

### 9.1 协议与预算

继续使用无状态 GenerateContent，而不新增 Interactions 适配器：现有工具历史、签名与本地压缩
可以复用；long decode 在这一协议面已提供。`capability/cells/gemini.ts` 单独保存原生协议的型号
画像，通过规范化 id 匹配 `gemini-4-argon` 及其后缀；不把它推广到 OpenAI 兼容面或其他 Gemini。
能力与参数决策在 `planRequest`，适配器与「将发送」摘要共读该计划。

- 全局目录记录统一窗口 1,048,576、保守的单跳输出 65,536 与结构化输出能力。窗口包含输入、
  思考和正文，不能按两个独立的 1M 相加；目录值仍只用于规划，不自动放宽发送前拦截。Google 官方渠道另依据型号页预填多模态与 PDF
  声明，不给未测中继复制这份预填，也不把原生视频或音频输入标成已接入。
- Argon 原生请求明确发 `generationConfig.maxOutputTokens`。默认 65,536，保持单跳成本边界；
  作者显式填写的模型输出上限作为**全部续接的总预算**。目录、平台、应用缺省不会自动扩大付费预算。
  需要长输出时，作者可显式填 131,072 / 262,144 等值；实际预算仍须落在剩余统一窗口内。
- `CONTINUATION` 才自动续接：读取 candidate 上最新 `continuationToken`，下一跳保留原始
  contents、system、tools、generationConfig，只在顶层增加 token。不把半成品追加到 contents。
  空正文、仅思考是正常进度。跨跳 parts 保持顺序，工具调用只在最后一跳结束后交付执行层。
- `MAX_TOKENS` 表示总预算耗尽，保留截断标志，**不自动提高预算**。现有运行时仍可走普通文本
  截断恢复（新一轮请求），不是从 checkpoint 自动增加预算。续接累计输出已达声明预算、缺 token、重复 token 或超过 128 跳
  明确失败，防止网关异常造成无限付费循环。不同的 token 本身不能证明网关真的推进。

### 9.2 等待、取消与中断

Argon 的首块与后续空闲等待至少 20 分钟；已有大输入预填充估算更长时保留更长值。
这是等待数据的时限，不是整次多跳生成的总时限。每跳末 usage/输出刷新等待；作者取消仍立即
沿 AbortSignal 传递，跳间也检查取消，避免取消后再启动一次请求。其他型号保留原等待策略。

本轮**不自动恢复断流**：已显示的文本无法原地回滚到 checkpoint，盲目重放会重复正文和工具。
缺终止原因或网络异常明确报失败，保留部分输出与已观察用量。支持 checkpoint 回滚、持久化和
跨会话恢复需要单独设计；不能把正常 `CONTINUATION` 支持写成网络中断恢复。

### 9.3 温度与思考

Argon 原生协议的温度能力返回 `no/model`，因此模型抽屉、计划和摘要一致不承诺温度生效。
适配器同时清除 extraBody 中的 temperature/topP/topK/candidateCount，防止旧扩展绕过。
保留 low/medium/high 的现有 `gemini3` 类目与签名回传；默认不发 level，让服务端用 medium；
不发送旧 thinkingBudget。未改变 3.8 Flash 的采样行为，也未宣称 Argon 可关闭思考。

### 9.4 用量与上下文不能混为一谈

每跳 `_onRequestBody` 开一个网络尝试，最后一份累计 usage 更新该跳；完成一跳后先标记完成，
再开始下一跳，沿 `streamUsage` / `recordUsage` 分别持久化。后跳失败或取消不改变前跳已完成状态。
最终 done 的输入、缓存、输出是各跳末快照之和，仅供汇总显示，不作为另一笔用量再写入。
上游报价也必须每跳都有才给总价；0 与未报告保持区别。

`initialInputTokens` 单独保留首跳输入，随 API 日志保存，供执行日志的输入估算对照与截断原因判断；
`inputTokens` 继续保留所有跳的计费用量。否则重复输入会被误判为上下文已满。
测试覆盖正常多跳、空正文、累计快照、逐跳失败记账、零/缺失报价、签名、取消、断流、
异常 token、时间边界与其他型号不受影响。实际渠道的工具组合、耗时和续接仍待实测。

## 10. Interactions API 协议族（`gemini_interactions`）

Interactions API（`POST {base}/interactions`）在应用中作为独立的协议族 `gemini_interactions` 实现（官方标准 `gemini_interactions`、兼容标准 `gemini_interactions_compat`），默认地址为 `https://generativelanguage.googleapis.com/v1beta/interactions`，与 GenerateContent 共用 `x-goog-api-key` / `authMode` 鉴权头与 `/models` 模型列表端点。

### 10.1 默认关闭服务端会话管理

- 每次请求强制发送 `store: false`，并且**绝不发送** `previous_interaction_id` 或 `background: true`。
- 对话历史、上下文裁剪、压缩与重绕完全由应用本地维护；单轮产生的原始输出步骤（含 `thought` 签名、内置工具步骤、函数调用与文本）随 `_interactionSteps` 保存在助手消息上，并经 `carryScope.ts` 绑定端点/协议/模型/凭据来源。同源时原样回传到 `input`；切换端点或模型后由适配器重新投影为裸步骤。

### 10.2 协议拼法与 GenerateContent 的差异

- **提示与历史**：系统提示合进顶层 `system_instruction`；对话轮转为扁平 `input` 步骤数组（`user_input`、`thought`、`model_output`、`function_call`、`function_result`）。
- **工具定义与选择**：函数工具扁平声明为 `{ type: "function", name, description, parameters }`；内置服务端工具为 `{ type: "google_search" }`、`{ type: "url_context" }`、`{ type: "code_execution" }`。`tool_choice` 放在 `generation_config.tool_choice`（`"none"` / `"any"` / `{ allowed_tools: { mode: "any", tools: [name] } }`）。
- **思考与采样**：`generation_config.thinking_level` 使用小写枚举（`minimal` / `low` / `medium` / `high` / `xhigh`），开启时附带 `thinking_summaries: "auto"`；该协议不提供 `temperature` 与 `top_p`，不在能力表 `temperature` 规则中启用。
- **结构化输出与安全**：顶层 `response_format` 为 `{ type: "text", mime_type: "application/json", schema? }`；`safety_settings` 使用小写蛇形分类与阈值数组（`harassment` / `hate_speech` 等，`toInteractionsSafetySettingsArray`）。
- **流式事件与续接**：解析 `step.start`（含初始 `summary` / `content`）、`step.delta`（`text`、`thought_summary`、`thought_signature`、`arguments_delta`）、`step.stop`、`interaction.status_update`、`interaction.completed` 与 `error` 事件；遇到 `status === "requires_continuation"` 且带新 `continuation_token` 时继续以 `store: false` 发起无状态续接跳。
- **用量归一化**：`streamUsage.ts` 将 `total_input_tokens + total_tool_use_tokens` 计入输入，将 `total_output_tokens + total_thought_tokens` 计入输出，`total_cached_tokens` 记入缓存输入。
- **Vertex AI 服务账号**：`vertex-service-account` 平台同时提供 `gemini` 与 `gemini_interactions` 两条官方线路。Vertex Interactions 使用不带 `/publishers/google` 的路径（`global` 对应 `aiplatform.googleapis.com`，多区域 `us` / `eu` 对应 `aiplatform.{loc}.rep.googleapis.com`），通过服务账号 OAuth Bearer 鉴权并强制 `redirect: "manual"`；单区域（如 `us-central1`）会在发请求与取令牌前直接拒绝。
- **实测边界**：Vertex 服务账号线路已于 2026-12-11 实测（§11）；Google AI Studio 与第三方中转的实际线路行为仍待实测。

## 11. Vertex AI v1beta1 实测（2026-12-11）

**状态：已实测。** 渠道：服务账号 OAuth，`global` 区域，`v1beta1`；Express Key 单独列在 11.5。
模型：`gemini-4-hydrogen` / `neon` / `carbon`（文本）、`gemini-nano-banana-3`（图像）。
测试项目在高并发下频繁 429，批量结果按串行 + 退避重跑；`neon` 的个别格取自第一轮。
**「200」只说明请求被接受，不说明参数生效**——温度、topP 等是否被模型实际使用没有测。

### 11.1 GenerateContent（`:generateContent`，三个模型一致处）

| 项 | 结果 |
|---|---|
| 思考档（`thinkingConfig.thinkingLevel`） | `minimal` 三个都 400；`low` / `medium` / `high` 都可；`xhigh`：**hydrogen、neon 可，carbon 400** |
| `thinkingBudget`（含 0） | 三个都 400，「Use thinking level instead」 |
| `temperature` / `topP` / `topK` / `seed` / `candidateCount=2` / `stopSequences` / `mediaResolution` / `labels` | 200（接受，生效与否未测） |
| `presencePenalty` / `frequencyPenalty` | 400「Penalty is not enabled」 |
| `responseLogprobs` / `logprobs` | 400 |
| `maxOutputTokens` 20 / 131072 / 300000 | 均 200；20 时 `MAX_TOKENS` 且正文为空（预算被思考吃光） |
| 函数调用 `AUTO` / `ANY` / `NONE` / `VALIDATED`，`parametersJsonSchema` | 均可 |
| 内置工具 `googleSearch` / `urlContext` / `codeExecution` | 均可；`urlContext` 额外计 `toolUsePromptTokenCount` |
| `googleSearch` + 函数声明同请求 | 200，返回 `functionCall`；加 `includeServerSideToolInvocations` 也 200 |
| 结构化输出 `responseMimeType` / `responseJsonSchema` / `responseSchema` / `text/x.enum` | 均可；与 `googleSearch`、函数声明同用也可 |
| 输入：inline PNG、inline PDF | 均可（PDF 里的文字被读出） |
| `safetySettings` | 200 |
| `responseModalities: ["TEXT","IMAGE"]` | 400（文本模型不出图） |
| `streamGenerateContent?alt=sse`、`countTokens` | 200 |

### 11.2 Interactions（`POST /v1beta1/projects/{p}/locations/global/interactions`）

三个模型一致，除特别注明。

| 项 | 结果 |
|---|---|
| 基础、`system_instruction`、`input` 为 steps 数组历史 | 可 |
| `store:false`（应用现用）/ 不传 `store` / `store:true` + `previous_interaction_id` | 均可；服务端会话续接可用 |
| `background:true` | 400「store=true is required」 |
| `generation_config.thinking_level` | `minimal` 400；`low`/`medium`/`high` 可；`xhigh`：**hydrogen、neon 可，carbon 400**（与 11.1 一致） |
| `thinking_summaries` `auto` / `none` | 均可 |
| `temperature` / `top_p` / `seed` / `stop_sequences` / `max_output_tokens`（含 300000） | 200（接受；应用仍不发 `temperature` / `top_p`） |
| `tool_choice` `any` / `none` / `allowed_tools` | 均可；有函数调用时 `status` 为 `requires_action` |
| 内置工具 `google_search` / `url_context` / `code_execution` | 均可，输出步骤含 `*_call` / `*_result` |
| `google_search` + 函数同请求 | 200，`requires_action` |
| `response_format`：对象 + schema、仅 mime、数组形式 | 均可；与 `google_search`、函数同用也可 |
| 输入 `image`（base64）、`document`（PDF） | 均可 |
| `service_tier: "flex"` | 200 |
| `max_output_tokens: 20` | 200，`status: incomplete`，无正文 |
| `stream: true` | SSE：`interaction.created` → `status_update` → `step.start` … `step.stop` → `interaction.completed` → `done` |
| 未知字段 | 400「Unknown parameter」（**严格校验**，多发一个字段就整单失败） |
| `safety_settings: [{category, threshold}]` | 400「Unknown parameter 'category'」；2026-12-16 实测应用实际发送的 `[{type, threshold}]` 形状（`toInteractionsSafetySettingsArray`）返回 **200 OK** |
| `response_modalities` 含 image | 400（文本模型） |

用量字段与 §10.2 一致：`total_input_tokens`、`total_output_tokens`、`total_thought_tokens`、`total_tool_use_tokens`。

### 11.3 三个模型的差异

只有一处：`xhigh` 档，carbon 不支持。其余各项一致。思考 token 的用量风格略有差异：
carbon 在 `low` 档与部分请求里 `thoughtsTokenCount` 为空 / 0（思考很少或未计）。
与 `catalog.ts` 现状（carbon 无 `xhigh`，neon / hydrogen 有）一致，无需改动。

### 11.4 `gemini-nano-banana-3`（`generateContent`）

| 项 | 结果 |
|---|---|
| 不传 `responseModalities` / `["TEXT","IMAGE"]` / `["IMAGE"]` | 均直接出图（JPEG） |
| `aspectRatio` | 14 种：`1:1` `1:4` `1:8` `2:3` `3:2` `3:4` `4:1` `4:3` `4:5` `5:4` `8:1` `9:16` `16:9` `21:9`；其他值 400 并列出这份清单 |
| `imageSize` 档 | `1K` `2K` `4K` `8K` 可；**`512`、`0.5K` 400**（与 Nano Banana 2 不同） |
| 实测像素 | 16:9：1K→1344×756，2K→2720×1530；4:3 默认约 1152×864；4K 实测 4672×3504；**8K 实测 9344×7008（12 MB，约 11340 输出 token）**；1:8→352×2816，8:1→2816×352 |
| `imageSize` 写成 `宽x高`（如 `1024x1024`、`1600x900`） | **可，且按精确像素出图**；与 `aspectRatio` 同发则 400「aspect_ratio cannot be specified when image_size is set to custom pixel dimensions」 |
| 输出 token | 1K 约 1120；2K 约 1680；4K 约 3780；8K 约 11340 |
| `imageOutputOptions`（jpeg/质量）、`personGeneration` | 200，输出始终是 `image/jpeg`，**未见效果** |
| `thinkingLevel` | `minimal` / `medium` / `high` 可；**`low` 400**「Thinking level is not supported」；`thinkingBudget` 200 |
| `includeThoughts` | `medium` / `high` 返回 thought part |
| `systemInstruction`、`googleSearch`、`googleSearch` + `imageSearch` | 均可；`googleSearch` 返回 `groundingMetadata` |
| 图生图：1 张参考图 | 可（输出 512×512，跟参考图 64×64 无关） |
| 3 张参考图 | 可；响应里出现 `toolCall` / `toolResponse` part（模型自己用了内部工具） |
| 一次要两张图 | 单个 candidate 内返回 2 个图片 part |
| 只问文字问题 | 返回纯文本，不强制出图 |
| 函数声明、`codeExecution`、`responseMimeType: json`、`candidateCount: 2` | 400 |
| `temperature`、`seed` | 400「not supported for this model」 |
| `safetySettings` | 200 |

**对应用的含义**：现有 `nanobanana` / `nanobanana-2` 两个方言都把 `exact` 模式关掉，也都不含 `8K`；
Nano Banana 3 要的是第三种：档位 `1K/2K/4K/8K`（无 `512`），比例 14 种，且支持精确像素与比例互斥。
**已落地（2026-12-11）**：新增 `nanobanana-3` 方言（`imageDialects.ts`）：`ratio` + `exact` 两种模式，档位 `1K/2K/4K/8K`，
14 种比例；`exact` 走 `imageConfig.imageSize = "WxH"` 且不带 `aspectRatio`。像素上限没有探测，不在客户端声明，交给服务端 400。
`imageRoute.ts` 把 `nano-banana-3` 推断为该方言。`MODEL_PRESETS` 增加 `gemini-nano-banana-3`，价格按作者确认与 2.1 相同
（文本 1.5 / 7.5，图像 1.5 / 30，每百万 token），思考档 `minimal` / `medium` / `high`；窗口沿用 2.1 的 131072，**未实测**。

### 11.5 Express API Key（`AQ.` 开头）

| 项 | 结果 |
|---|---|
| `POST https://aiplatform.googleapis.com/v1/publishers/google/models/{m}:generateContent`，头 `x-goog-api-key` 或 `?key=` | 200；`v1beta1` 同样 200 |
| `:streamGenerateContent?alt=sse`、`:countTokens` | 200 |
| `gemini-4-hydrogen`、`gemini-4-carbon` | 200（`neon` 当时被 429） |
| Interactions（带项目路径） | 401「API keys are not supported by this API」；不带项目路径 404 |
| 列模型 `GET …/publishers/google/models` | 401，同上 |
| 把 Key 当 `Authorization: Bearer` | 401 |
| `gemini-nano-banana-3`；显式区域主机（`us-central1-aiplatform`） | 404「Publisher model … not found or your project does not have access」，项目是 Key 绑定的另一个项目，区域被路由到 `asia-southeast1` |

结论：Express 只有 GenerateContent 族；「测试连接」不能沿用服务账号的模型目录，可改用 `countTokens`。

## 12. Gemma 4（2026-12-23）

**状态：已按官方文档与社区资料核对并接入，单元测试覆盖；未发起真实 API 请求。**

### 12.1 型号与规格

| 型号 ID | 架构 / 定位 | 上下文窗口 | 最大输出 | 模态 |
| --- | --- | --- | --- | --- |
| `gemma-4-31b-it` | 31B Dense（云端 / 工作站） | 262,144 (256K) | 32,768 (32K) | 文本、图像、视频 |
| `gemma-4-26b-a4b-it` | 26B MoE, 4B active（云端 / 本地） | 262,144 (256K) | 32,768 (32K) | 文本、图像、视频 |
| `gemma-4-12b-it` | 12B（本地 / 工作站） | 262,144 (256K) | 32,768 (32K) | 文本、图像、视频、音频 |
| `gemma-4-e4b-it` | E4B（边缘 / 本地） | 131,072 (128K) | 32,768 (32K) | 文本、图像、视频、音频 |
| `gemma-4-e2b-it` | E2B（边缘 / 移动端） | 131,072 (128K) | 32,768 (32K) | 文本、图像、视频、音频 |

- Gemini API / Vertex AI 托管 `gemma-4-31b-it` 与 `gemma-4-26b-a4b-it`；仅预填 `multimodal`，**不预填** `pdfInput`。
- 支持原生 `systemInstruction`、`responseMimeType: "application/json"` + `responseJsonSchema`（严格 Schema），以及 `temperature` / `topP` / `topK`（不列入 Gemini 4 的禁温度画像）。
- 开源协议 Apache 2.0；Google AI Studio 免费层级按 `$0 / $0 / $0` 预置计费组草稿（第三方托管按实际报价自行调整）。

### 12.2 思考档位与序列化

- Gemini API（`gemini` / `gemini_interactions`）上，Gemma 4 **仅接受** `minimal`（关闭思考）与 `high`（开启思考）两档；传 `low` / `medium` 会返回 `400 INVALID_ARGUMENT`。
- 省略 `thinkingConfig` 时默认开启思考；传 `MINIMAL` / `minimal` 可真正关闭思考，因此 `effortProfile` 覆盖 `offSpelling: "disable"`，菜单收敛为 `["off", "high"]`：
  - `off` / `minimal` / `low` → `MINIMAL`（Interactions 为 `minimal`），且省略 `includeThoughts` / `thinking_summaries`。
  - `medium` / `high` / `xhigh` / `max` → `HIGH`（Interactions 为 `high`），并附带 `includeThoughts: true` / `thinking_summaries: "auto"`。
- OpenAI 兼容线路（Ollama / vLLM / OpenRouter）保持标准 `openai-generic`（`reasoning_effort` 与 `reasoning` / `reasoning_content` 读取），不注入 Gemini 私有字段。

### 12.3 工具调用

- 原生支持 `functionDeclarations` 与 `toolConfig.functionCallingConfig`（`AUTO` / `ANY` / `NONE` + `allowedFunctionNames`）。
- 多轮工具调用需原样回传 `thoughtSignature`，复用现有 `_geminiModelParts`（GenerateContent）与 `_interactionSteps`（Interactions）原样回传机制。
- OpenAI 兼容端点沿用标准 `tools` / `tool_choice` 与 `message.tool_calls`。


