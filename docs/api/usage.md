# 用量与上限：token 怎么算，窗口怎么问

> 状态：`living`。
>
> 边界见 [`README.md`](README.md)：只写协议事实。族的编号沿用
> [`landscape.md`](landscape.md)：① Chat Completions ② Responses ③ Google GenAI
> ④ Anthropic Messages。

## 1. usage 字段对照

| | ① Chat Completions | ② Responses | ③ Google GenAI | ④ Anthropic |
| --- | --- | --- | --- | --- |
| **输入** | `usage.prompt_tokens` | `usage.input_tokens` | `usageMetadata.promptTokenCount` | `usage.input_tokens` |
| **输出** | `usage.completion_tokens` | `usage.output_tokens` | `usageMetadata.candidatesTokenCount` | `usage.output_tokens` |
| **缓存命中** | `prompt_tokens_details.cached_tokens` | `input_tokens_details.cached_tokens` | `usageMetadata.cachedContentTokenCount` | `usage.cache_read_input_tokens` |
| **缓存写入** | — | — | — | `usage.cache_creation_input_tokens` |
| **思考 token** | `completion_tokens_details.reasoning_tokens` | `output_tokens_details.reasoning_tokens` | `usageMetadata.thoughtsTokenCount` | `output_tokens_details.thinking_tokens` |
| **服务端工具** | — | `tool_usage`（原样线路可见） | `usageMetadata.toolUsePromptTokenCount`（工具结果回灌的 token，**在 `promptTokenCount` 之外**） | `usage.server_tool_use.{web_search_requests, web_fetch_requests}` |
| **花费（非协议字段，中转加的）** | OrcaRouter：`usage.cost`（流式末块；非流式另有 `cost_usd`）；原样线路只在带头时有 `cost_usd` | OrcaRouter 默认线路：`usage.cost`；原样线路没有 | OrcaRouter：`usageMetadata.costUsd`（要带头） | OrcaRouter：`usage.cost_usd`，在 `message_delta`（要带头） |

实测补充（[`landscape.md`](landscape.md) §7 第十八个样本，2026-09-26）：

- ② 官方回包的 `input_tokens_details` 多了 **`cache_write_tokens`**（一次 `web_search` 记 4,388）——② 也开始单列缓存写入。
- ④ 的 `thinking_tokens` 是 `output_tokens` 的子集（Sonnet 5：22 = 21 + 1），不另加。
- ④ 没发 `cache_control` 也可能出现 `cache_creation_input_tokens`：`web_search` 的结果被服务端自动写缓存（2,834）。
- ③ Vertex 的 `usageMetadata` 另有 `trafficType`（`ON_DEMAND`）；流式时只有最后一块带计数。
- ③ `googleSearch` 按查询条数计费（约 $0.014 一条，一次回答搜几条由模型定），远高于 token 费；按 token 估成本会大幅低估。
- ③ `toolUsePromptTokenCount` 不在 `promptTokenCount` 里：prompt 20 + candidates 65 + toolUse 77 = total 162（「再补测」D）。
  本项目把它计进输入 token，和 `thoughtsTokenCount` 计进输出同理。
- 花费一行：OrcaRouter 的 ④③ 要带 `X-OrcaRouter-Include-Cost: true` 请求头才报；① ② 不管带不带都报；② 原样线路
  （`store: true`，以及 GPT-5.6 luna / sol 的默认线路）不报。与网关账单 `GET /v1/generation` 的 `total_cost` 相等（① ② 差不到一个 1/500,000 美元的计价单位）。
  哪些平台的报价被信任、怎么进账，见 [`01-fee-groups.md`](../feature/billing/01-fee-groups.md)「上游报价」。
- **GPT-5.6 luna / sol 在 OrcaRouter 上默认走 OpenAI 原样线路**（2026-09-27，第十八个样本「GPT 全家补测」）：① 的流式末块
  只在带 `X-OrcaRouter-Include-Cost: true` 时有 `usage.cost_usd`（本项目四个适配器都带这个头，所以收得到）；② 带不带头都
  **没有任何花费字段**。同一个 id 的少数请求会被分流到 OpenRouter 形态层（那时照常有 `usage.cost`），所以一次多轮任务里可能
  有的轮报、有的轮不报。
- ② 原样线路的 `usage` 与官方一致：`input_tokens_details.cached_tokens`、`output_tokens_details.reasoning_tokens`；
  ① 原样线路的 `completion_tokens_details.reasoning_tokens` 有数，但**没有任何思维链文本**（官方 ① 本来就不给）。

## 2. 两个口径陷阱

### 2.1 缓存计数：子集 vs 不重叠

**①②③ 的"缓存命中"是输入的子集**——`cached_tokens ≤ prompt_tokens`，计费时
只有未命中的余量按全价算：

```
成本 = (input − cached) × 全价 + cached × 缓存价
```

**④ 的三个桶互不重叠**：`input_tokens` **只是未命中缓存的余量**，缓存读与
缓存写各自单列。要得到可比的"总输入"必须**相加**：

```
总输入 = input_tokens + cache_read_input_tokens + cache_creation_input_tokens
```

直接读 ④ 的 `input_tokens` 当作总输入，会在长提示词 + 缓存命中时把输入量少报
一个数量级。另外**缓存写入的价格高于基础输入价**，若数据模型里没有这一档费率，
把它算进全价桶会高估成本——那是这个方向上安全的一侧。

### 2.2 思考 token：已含 vs 未含

**①②④ 的"输出"已经包含思考 token**，`*_details.reasoning_tokens` 只是其中的
明细。

**③ 的 `candidatesTokenCount` 不含思考**，思考单列在 `thoughtsTokenCount`。
只读前者会把"思考 5k、回答 500"的一次请求记成 500 —— 少算的正是最贵的部分。
可比的输出是二者之和。

## 3. 输出上限

| 协议 | 字段 | 必填 | 备注 |
| --- | --- | --- | --- |
| **①** | `max_tokens` → **`max_completion_tokens`**（新名） | 否 | 旧名多数端点仍接受，部分已标记弃用 |
| **②** | `max_output_tokens` | 否 | |
| **③** | `generationConfig.maxOutputTokens` | 否 | |
| **④** | `max_tokens` | **是** | **没有服务端默认值**，不传就是错误 |

④ 的必填是跨族移植时最容易漏的一条：其余三族省略即用服务端默认，只有它必须
自带一个兜底常量。

**上限与思考的相互作用**：④ 的手动思考模式下 `budget_tokens` 必须 <
`max_tokens`（思考 token 计入同一个上限）；而在高 effort 下若 `max_tokens` 给
得太小，模型会把额度全用在思考上、正文被截断。JSON 输出场景尤其危险——截断的
JSON 解析失败，看起来像"模型不听话"。

## 4. 上下文窗口：协议不告诉你

**四族的请求响应里都没有"这个模型的上下文窗口有多大"。** 这不是遗漏，是分层
——窗口是模型属性，而协议只描述一次调用。

后果是：**超出窗口的表现各不相同，且最坏的一种是静默的。** 托管端点通常返回
一个明确的错误；本地栈（ollama 等）则可能**从头部丢弃**并返回 200 —— 丢掉的
一般正是 system 指令，而没有任何字段会说明这件事发生过。

可用的信息来源，可靠性递减：

1. **`/v1/models` 的扩展字段** —— 非标准，各家自定：OpenRouter 的
   `context_length` / `top_provider.max_completion_tokens`、LM Studio 的
   `max_context_length` 等。
2. **ollama 的 `/api/show`** —— `model_info` 里有 `<arch>.context_length`，
   `parameters` 里可能有实际生效的 `num_ctx`（**后者才算数**，且默认常常远小于
   模型本身的能力，2048/4096 是常见值）。
3. **llama.cpp 的 `/props`**。
4. **实测**：发一个已知长度的填充请求，看是被拒绝还是被截断。成本高但唯一
   可靠。

**测量会过期。** 中继随时可能把同一个模型名路由到另一个上游，所以任何探测结果
都应带时间戳，呈现为"某日实测"而非永久事实。

## 5. 计费维度不止 token

- **中途断开不一定省钱**（实测 2026-09-28，New API 中继的 `[Azure]gpt-4o`）：流式请求 2 秒后断开，只扣断开前已生成的部分
  （完整一次 21,050 配额，断开的两次 1,947 与 105）；**非流式**请求在响应头到达前断开，扣费与读完的一次分毫不差——中继没察觉
  客户端走了，上游照样生成到底。要能中止省钱，请求就得是流式；非流式请求超时后重发，等于付两次。见 [`landscape.md`](landscape.md)
  §7 第二十三个样本。

- **按张计价的图像端点**（Imagen、xAI 等）用"每张图"计费，而 OpenAI 的图像模型
  把生成计为 token。同一个模型可能两种都有，所以**两者相加**比二选一更安全。
- **③ 的多模态**在 `prompt_tokens_details` 下还有 `image_tokens` / `audio_tokens`
  等明细（部分兼容层也提供），且图片 token 用量随分辨率档位变化很大——同一张图
  在 low / default / high 三档下可能相差一个数量级。


## Gemini 4 系列的续接用量（官方文档，2026-10-27 / 2026-12-09 核对；多跳续接未实测）

[long decode 指南](https://ai.google.dev/gemini-api/docs/generate-content/long-decode) 规定：
REST 每跳 usage 只覆盖该跳，流内累计，取最后一份；跨跳分别相加。后续跳的输入包含此前
生成内容，所以总 `promptTokenCount` 是计费用量，不能用作当前上下文大小。SDK 自动续接时
已完成累加，不能再加一次；SDK 的 initialPromptTokenCount 是客户端计算，REST 不提供该字段。

`CONTINUATION` 携带 candidate.continuationToken，可用原请求及该 token 在同一总输出预算内续接；
`MAX_TOKENS` 是总预算耗尽，提高 maxOutputTokens 才能从 checkpoint 继续，原值重发会 400。
单次流式 65,536、非流式 32,768；思考与正文共同使用输出预算，整个模型的统一窗口为 1,048,576。

## 图片接口用量（文档核对 2026-10-30，未付费实测）

Images `input_tokens_details` 分 text_tokens / image_tokens，input_tokens 是合计。
output_tokens_details 有细项时按细项；直接 Images API 的 output_tokens 按其契约为
图片输出 token。不能把此结论外推到含主模型文本输出的 Responses。
Responses 的部分图片缓存命中不会出现在响应 token 明细中，缺失不是 0。
来源：[OpenAI 图片指南与缓存说明](https://developers.openai.com/api/docs/guides/image-generation)、
[Images 生成事件](https://developers.openai.com/api/reference/resources/images/generation-streaming-events)。

Seedream usage.generated_images 是生成张数，output_tokens 是像素折算的参考量。
Lite 的搜索次数在 tool_usage 中，不能当普通输出 token。组图是一个关联集合；
Pro/Flash 拆层的 data 带 z_index、bounding_box、name、description。
来源：[BytePlus 图片 API](https://docs.byteplus.com/zh-CN/docs/modelark/image-generation-api?redirect=1)。

MiniMax 独立 `/v1/image_generation` 使用 base_resp 检查错误，metadata.success_count
可为字符串。人物参考的 subject_reference 与任意图片编辑不同。
来源：[文生图](https://platform.minimax.io/docs/api-reference/image-generation-t2i)、
[人物参考](https://platform.minimax.io/docs/api-reference/image-generation-i2i)。

Imagen 的 Gemini API surface 已关闭，官方建议迁移 Gemini 图片模型；不要把旧
`:predict` 例子视为当前可用接口。
来源：[Google Imagen](https://ai.google.dev/gemini-api/docs/imagen.md)。
