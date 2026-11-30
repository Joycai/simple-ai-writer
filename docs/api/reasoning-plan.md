# 思考强度与思维链方案（reasoning effort / reasoning content）

> **状态：`shipped` `unverified`——四族（OpenAI / Gemini / Anthropic / Responses）写侧、
> 读侧、回传、面板控件均已实现。** 2026-09 起写侧从"一套抽象六值词表 + 一个 dialect"
> 升级为**按厂商的思考参数类目（thinking category）**，见 §0；Responses 族的
> `responses-effort` 类目随 [`qianwen-compat-plan.md`](qianwen-compat-plan.md) §6 的 F 片落地（#474）。
> **未做**：对真实端点的逐一验证（见
> [`../issues/thinking-verification.md`](../issues/thinking-verification.md)）。
>
> 本文是动手前的协议对比与取舍记录 —— 四家 API 在这件事上的分歧比表面看起来
> 大得多，且大部分分歧无法在代码里"事后发现"，只能提前决定怎么取舍。
> 实现推进时请回来更新每节的状态。

---

## 0.1 模型自适应力度滑块（2026-10-19）

聊天底部、任务面板和紧凑控件改用同一个离散滑块。每个停点是一个实际可发送的 effort，
不是连续数值；「跟随默认」是独立按钮，因为它表示省略字段，不能排在低与高之间。
切换模型或线路时重新解析档位，不把旧模型的拖动草稿带过去；拖动结束或键盘调节才保存
模型行，拖动过程中只更新本地读数。复用应用唯一的 Slider，保留键盘和屏幕阅读器语义，
按容器实际宽度绘制。开关类和 token 预算类仍使用原控件。

档位事实放在全局模型目录的 effortProfile（协议族 + 档位），仍用统一 ModelPattern 匹配、
规范化模型 id。只细化匹配协议的标准力度类目，不替换作者声明的开关、预算或禁用类目。
未知模型继续使用类目菜单。力度目录的型号匹配要求代次边界，避免把 5.60 或 Opus 50 当成已有的 5.6 / Opus 5；输出上限目录的宽泛家族前缀不变。设置抽屉和运行时读取同一解析结果，线路实测的档位限制继续生效。

本次官方文档核对（2026-10-19，未做付费端点实测）：
- GPT-5.6 Sol / Terra / Luna、GPT-6 Sol / Luna：none / low / medium / high / xhigh / max。
- GPT-6 Astra、GPT-6.1 Sol：low / medium / high / xhigh / max。目录缺省参与 reasoningOff
  能力裁决；没有线路实测覆盖时，旧的 off 保存值在请求中降为 low。
- Opus 4.6：low / medium / high / max；Opus 4.7、4.8、5、5.5 增加 xhigh。
  不再为已识别的 Claude adaptive 模型展示原来实际发送 low 的「关闭」重复项；
  旧 off 值仍保持既有线上行为，聊天读数显示低。默认力度仍由端点决定，
  不把 Opus 5.5 的 medium 或其他代次的 high 硬存进模型行。
- Claude 经 Chat Completions 兼容线路时不推断原生 Messages 的开关语义。

依据：[GPT-5.6 Sol](https://developers.openai.com/api/docs/models/gpt-5.6-sol)、
[Terra](https://developers.openai.com/api/docs/models/gpt-5.6-terra)、
[Luna](https://developers.openai.com/api/docs/models/gpt-5.6-luna)、
[GPT-6 / 6.1](https://developers.openai.com/api/docs/guides/latest-model)、
[Anthropic effort](https://platform.claude.com/docs/en/build-with-claude/effort)、
[Anthropic thinking](https://platform.claude.com/docs/en/build-with-claude/thinking)。

本次不增加 pro mode，也不改已有 Chat Completions 工具轮的降级策略。滑块表达模型行的
力度意图；实际线路的工具限制继续由请求计划裁决。

### OpenAI 直连 GPT-5.6 至 GPT-6.2（更新于 2026-11-30）

这些型号的目录默认值是 1,050,000 token 上下文和 128,000 token 输出。作者声明的值和线路校准优先。
两种协议都支持流式响应和严格 JSON Schema。Responses 的 `text.verbosity` 与 `text.format` 并存。
这些型号的直连 Chat 用顶层 `verbosity`，可与 `response_format` 一起发送。
直连新建模型时可预填多模态和 PDF 输入，已有声明保留。

| 模型 | 思考可关闭 | Responses 函数调用 | Chat Completions 函数调用 |
| --- | --- | --- | --- |
| GPT-5.6（含 Sol、Terra、Luna） | 可 | 可 | 发送 `reasoning_effort: "none"` |
| GPT-6 Sol、Luna、GPT-6.1 Terra | 可 | 可 | 发送 `reasoning_effort: "none"` |
| GPT-6 Astra、GPT-6.1 Sol | 不可 | 可 | 需改用 Responses |
| GPT-6.2 Sol、Astra | 不可 | 可 | 需改用 Responses |

设置里保留的 `minimal` 在这些直连型号上改发 `low`，不可关闭的型号也将旧的 `off` 改发 `low`。
GPT-5.6 至 6.2 的直连请求仅在实际关闭思考时发送 `temperature` 和 `top_p`，包括 GPT-5.6 Sol
的 Responses。GPT-6.1 Terra 的 Chat 函数调用会发送 `none`，直连样本接受显式关闭思考后的函数调用，
即使部署清单仍建议使用 Responses。Chat Completions 的这些型号以 `xhigh` 为最高档，旧 `max`
值在该端点发为 `xhigh`。Responses 仍提供官方模型页列出的档位。GPT-6.2 文档也要求省略对数概率字段，
应用的常规请求没有这类字段。

函数工具不可用时，结构化任务直接使用 JSON 路径。需要实际执行工具的任务在发请求前提示切换线路，
避免丢掉工具后把普通文本当成任务结果。直连限制通过平台格生效，中转的协议行为仍由自己的测量记录决定。
应用继续使用已接入的 Responses 内置联网搜索，目录中列出的其他 OpenAI 托管工具有各自的请求格式。

2026-11-30 的官方直连结果见 [第二十七个样本](landscape.md#第二十七个样本openai-直连-gpt-56-至-62-2026-11-30)。文档参见
[OpenAI 部署清单](https://developers.openai.com/api/docs/guides/deployment-checklist)、
[GPT-6.1 Terra](https://developers.openai.com/api/docs/models/gpt-6.1-terra)、
[GPT-6.2 迁移指南](https://developers.openai.com/api/docs/guides/latest-model#migration-quickstart)、
[GPT-6.2 Sol](https://developers.openai.com/api/docs/models/gpt-6.2-sol)、
[GPT-6.2 Astra](https://developers.openai.com/api/docs/models/gpt-6.2-astra)和
[文件输入](https://developers.openai.com/api/docs/guides/file-inputs)。

## 0.2 Seed、DeepSeek Flash 与 Qwen 控件（2026-10-19）

在 §0.1 的统一目录中追加模型档位：

| 模型（含日期后缀、vendor 命名空间） | 独立停点 |
| --- | --- |
| Doubao Seed 2.0 Pro / Lite（点号与连字符 id） | 关闭 / low / medium / high |
| deepseek-flash、deepseek-v4-flash | 关闭 / low / high / max |
| qwen3.8-max、qwen3.8-flash、qwen3.8-27b | 关闭 / low / medium / xhigh |
| qwen3.7-plus | Chat / DashScope 原生使用开关 + token 预算，上限 262144；不是离散力度档位 |

理由：只显示有独立语义的停点，避免 Qwen 的 high / max 实际都映射为 xhigh、
DeepSeek 的 medium 实际映射为 high。Seed 的 minimal 本身就是关闭，沿用现有
「关闭」停点和原生 disable switch，不增加重复停点。Seedance 是视频模型，不匹配此表。

自动类目在**平台表**补齐，目录只持有档位和数值：百炼国内/国际 Chat 与原生路由的
Qwen 3.8 选 qwen-effort，3.7 Plus 选 qwen-budget；DeepSeek 官方 Chat 的 V4 Flash
选 deepseek；火山按量及套餐 Chat 的 Seed 2.0 Pro/Lite 选 doubao。这样 Qwen 3.8
自动显示力度滑块，也不会同时发送 thinking_budget 与 reasoning_effort。
作者显式的预算、开关、关闭等声明继续优先。Responses 仍用自身的 reasoning.effort
序列化，只裁剪已知模型的档位，不借用 Chat 的私有开关。Qwen 3.7 Plus 的 Responses
保留线路既有菜单；当前参考文档没有为它单列可去重的档位表，不从 3.8 类推。
兼容中继的类目拼写仍由作者/线路声明，不从模型名猜中继是否透传原生私有字段。

目录的档位现在也细化匹配的原生 levels 类目（deepseek / qwen-effort / doubao），
不细化其他模型借用的类目。Qwen 3.7 Plus 的文档预算上限只细化既有 qwen-budget
类目，不改变手填 token 值或默认预算。新增平台行仅声明参数类目，不宣称实测能力。

依据（2026-10-19 官方文档，未付费实测）：
[火山深度思考](https://docs.volcengine.com/docs/ark/deep-thinking?lang=zh)、
[DeepSeek thinking](https://api-docs.deepseek.com/guides/thinking_mode/)、
[V4 正式版新增 low 档](https://api-docs.deepseek.com/news/news260813/)、
[百炼 Chat 参数](https://www.alibabacloud.com/help/en/model-studio/qwen-api-via-openai-chat-completions)、
[百炼 Responses 参数](https://www.alibabacloud.com/help/en/model-studio/qwen-api-via-openai-responses)、
[Qwen3.8-27B 模型卡](https://huggingface.co/Qwen/Qwen3.8-27B)、
[Qwen3.7 Plus 预算上限](https://www.alibabacloud.com/help/en/model-studio/coding-plan-faq)。

## 0.3 最低档别名的显示去重（1.99.17）

未知模型仍按声明的类目解析；当 levels 类目的 `offSpelling` 为 `lowest` 时，
「关闭」与「低」是同一个请求语义，控件只展示「低」。聊天的三种力度盘和模型抽屉
共用 `effortForDisplay` / `effortMenuForDisplay`，在线路过滤之后去重；旧 off 值
显示为选中的低档，打开或保存其他设置不主动改写该值。默认仍表示不发送参数。

这是显示修复，不是新的端点能力判断：保留类目原菜单和适配器拼写，避免影响
运行时 thinking-cut 对旧 off 别名的使用；真实 disable 开关和预算控件不去重。
离线回归覆盖未知原生/兼容 Gemini、Claude 类目、已识别 Opus 档位、旧值拼写和
真实开关。协议预算上限、线路实际效果仍需各自的端点证据，本次不作推断。

## 0.4 Kimi K3.1 Pro：火山套餐（2026-10-26）

依据 [landscape.md 第二十五个样本](landscape.md#第二十五个样本火山套餐-kimi-k31-pro①-②2026-10-26)，
优先使用 Responses，保留 Chat Completions 支持。火山套餐起步模型直接填 `kimi-k3.1-pro`，
`activeRoute: responses`，不依赖远端模型列表。既有渠道可手动添加相同 id。

- 全局模型目录只追加原生 `low/high/max` 和严格 schema 事实，支持点号 id 与火山日期 id 的
  连字符写法；不改旧 `kimi-k3` 的行为。默认表示省略参数，火山文档默认为 max。
- 套餐平台的**准确 id × 两条已测线路**记录图片/PDF 预填、JSON Schema、各路线工具能力以及
  文档给出的 1,048,576 上下文与 131,072 输出上限；不扩散到按量平台或 Anthropic 路线。
  未验证的极限数值仍受原有来源信任规则约束，不冒充压力测试结果。
- 温度能力记为不可调：0.2 在两路都被拒绝，统一请求计划省略温度，避免默认温度使请求失败。
  不为该模型新增协议适配器或按名字分支。
- 不提供「关闭」停点，旧 off / minimal 值在统一请求计划中转为 low（分别由 reasoningOff / effortMinimal 裁决）。理由不只是原厂 always-on 文档：
  火山套餐的 none/minimal/disabled 虽然返回 200，但复核出现推理混入正文和错误答案，
  无法兑现关闭思考的正常语义。`reasoningOff: false` 表示没有可靠关闭模式，**不表示上游必然 400**。
  medium/xhigh 保留上游兼容别名事实，不占独立滑块停点。
- 不改应用全局超时；本次探测每请求外层允许 15 分钟，真实适配器沿用已有的首片段/静默保护。
  已测请求没有触及保护，不能以“可能较慢”为由取消所有端点的挂起检测。

版本随功能由 bump-version 同步至 1.99.19。能力矩阵由测试生成；回归覆盖请求中的温度省略、
旧 off / minimal 的归一化、schema 自动档、媒体准入以及工具载体回传。

PR 审查补齐手动添加入口：媒体预填合并平台通用行与当前协议族行，后者优先；新模型切换
线路时也重新取值，已有模型不自动覆盖，只替换未设置值或上次预填值；作者手动选择过的
类型和 PDF 开关保持原值，包括主动选回文本或关闭 PDF。
原因是本模型证据按线路存储，仅读通用行会把手动添加的模型保存成文本模型、丢失 PDF 声明。
原始接口回归把 schema 约束仅放在请求字段，并用禁止工具的提示验证 required，防止提示词
本身满足要求而掩盖服务端忽略字段；连续工具轮还必须先取得非空原生载体。
后者发现 Responses 接受 required 却不强制调用（3 次均只答 OK），因此该线路记为
forcedToolChoice: false，统一计划降为 auto；Chat Completions 保留实测支持。

## 0.5 Doubao Seed 2.1 Pro：火山套餐（2026-10-26）

依据 [landscape.md 第二十六个样本](landscape.md#第二十六个样本火山套餐-doubao-seed-21-pro①-②2026-10-26)，
套餐起步模型增加 `doubao-seed-2.1-pro`，默认走 Responses；手动添加在 Chat/Responses
均预填多模态与 PDF。复用两个协议适配器，不添加模型名运行时分支。

- 全局目录记录点号/连字符型号的原生 `off/low/medium/high` 菜单；兼容别名不占滑块停点。
  Chat 选择既有 `doubao` 类目，off 仅发 `thinking.type:disabled`；Responses off 发
  `reasoning.effort:none`。默认仍省略字段，沿用服务端 high，不写死用户配置。
- 套餐精确别名 × 两条实测路线记录媒体与 schema 能力、温度可发送和关闭模式。
  关闭时零推理用量符合官方语义；复杂数学题准确率降低，不因此隐藏真实的关闭选项。
- 两路 `required` 都可能不产生工具调用，记 `forcedToolChoice:false`，请求计划降为 auto。
  普通工具调用、结果配对和原生推理载体回传仍可用。不能把旧 Turbo 的结论外推至 Pro。
- 响应回报 260915，按该版本官方规格记录 1,048,576 上下文与 262,144 最大输出。
  未做长上下文/输出极限测试，继续遵守已有来源信任规则。不把这条套餐的实测能力扩散至
  按量线路、Anthropic 或其他后缀型号。
- 探测单请求外层 30 分钟；应用全局首片段与静默超时不变。样本成功返回不构成长任务时延保证。

原始 schema 断言没有提示词注入或降级重试；强制工具使用禁止调用的相反提示，避免把模型
自愿调用当成协议约束。工具轮检查非空原生载体及回传值；图片与 PDF 内容只存在于合成附件。
未测试载体删除消融、视频、内置搜索、按量线路或 Anthropic。

## 0. 更新（2026-09）：思考参数按类目

**变更**：写侧的作者选择从「一个抽象六值 `reasoningEffort`（默认/关/低/中/高/最高，
刻意删掉了 `minimal`/`xhigh`）＋一个 `thinkingDialect`（adaptive/extended/switch/none）」
升级为**每个模型选一个「思考参数类目」**（`THINKING_CATEGORIES`，`lib/ai/reasoning.ts`）。

**为什么**：一套抽象词表 + 一个 dialect 回答不了「**这个**模型接受哪些档位」。
DeepSeek 与 Qwen-Max 同属 OpenAI 族，前者档位 `low/high/max`、后者却讲 `xhigh`；
GLM-5.3 根本无法关闭思考。旧设计用「作者声明 + 端点 400 纠错」把差异抹平，代价是
强度盘对每个模型长一样、且表达不了 `xhigh`、token 预算、开关等厂商专属能力。

**做法**：`ReasoningEffort` 重新加回 `minimal`/`xhigh`（**本节推翻了旧 §2 里
「刻意删掉这两档」的结论**——它们不再对每个模型都出现，而是**只在真支持的类目里
出现**）。每个类目声明：所属协议族、底层 wire dialect（复用 `thinkingBody`）、
形态（`levels`/`onoff`/`budget`/`none`）、精确的可选档位 `menu`、以及档位→wire 串。
类目清单：`openai-generic` / `deepseek` / `qwen-budget` / `qwen-effort` / `glm` / `glm-effort` / `glm-switch` / `doubao` /
`gemini3` / `claude-adaptive` / `claude-budget` / `minimax` / `doubao-switch`（后两个豆包类目 2026-09-18 加，
理由见 [`landscape.md`](landscape.md) §7 第十二个样本；`glm-switch`（① 族第一个 `onoff` 类目）与 `glm-effort` 2026-09-19 加，
理由见 [`zhipu-plan.md`](zhipu-plan.md) §6），外加 `auto`（＝按族默认）
与 `off`（＝什么都不发）。UI：模型抽屉里选类目（按族过滤）+ 预算类目多一个 token
输入框；对话面的「思考强度」盘载入该类目的 `menu`（`ReasoningControls`）。

**存储与迁移**：`Model` 新增 `thinkingCategory` + `thinkingBudget` 两列，保留
`thinkingDialect` 仅供迁移读取。旧行在 `resolveThinkingCategory(model, standard)`
里就地迁移（adaptive→claude-adaptive，extended→claude-budget，switch+anthropic→
minimax，**switch+openai→qwen-budget 且预算留空**——只发 `enable_thinking`，与旧
switch 逐字节一致，这条不变量由 `aiClient.test.ts` 钉住），作者下次保存该模型时
才把类目落盘、`thinking_dialect` 清空。
（2026-09-27 起改为一次性迁移：打开配置库与解析备份时就把旧方言改写成类目，请求路径不再读方言，
见 `capability-resolution-lld.md` §9.10。）

**新出现在 wire 上、此前从未发送**（列为待验证）：DeepSeek 的 `off`→
`extra_body.thinking:disabled`、`qwen-effort` 的 `enable_thinking`+`reasoning_effort`
同发、`glm` 的 `thinking.clear_thinking:false`、Qwen/Claude 的显式 token 预算。

> **2026-09-03 千问实测**（[`qianwen-compat-plan.md`](qianwen-compat-plan.md)）：第一条是**错的**——
> `extra_body` 是 Python SDK 的透传机制，落到 wire 上必须是顶层 `thinking`（§2 表格写对了，代码写错了），
> 当时发出去的字面量 `extra_body` 键被端点忽略，思考照常。**已修**（该方案第 1 片）：现在发顶层 `thinking:{type:"disabled"}`。第二条与第四条在千问上
> 成立（kimi-k3 拒预算除外）；第三条只在 GLM 模型上成立，其它模型 400。
>
> 目标：让作者能为**单个模型**配置思考强度，并（可选）看到模型的思维链；
> 同时不破坏现有的 agent 工具循环与结构化输出路径。
>
> 前置阅读：[`provider-standards.md`](provider-standards.md)（6 个 `ApiStandard`
> 值、official/compat 契约）—— 本文的每一条"默认不发"都源自那里的 compat 契约。
>
> 协议事实已迁至 [`api/reasoning.md`](reasoning.md)、
> [`api/tools.md`](tools.md) 与 [`api/structured.md`](structured.md)；
> §2 / §3 的对比表保留为速查，以那三份为准。本文其余部分是**本项目的取舍**。

---

## 1. 两件不同的事

这个需求习惯被当成一件事说，实际上是两件，兼容性代价差一个数量级：

| | 写侧：思考强度 | 读侧：思维链 |
| --- | --- | --- |
| 做什么 | 请求体里多一个字段 | 解析新的流式事件 + 决定要不要回灌历史 |
| 四家分歧 | 档位名接近，语义不同 | 字段名、载体、回传义务**全不一样** |
| 风险 | 发错 → 400 | 不回传 → 多轮/工具调用直接失败 |
| 可回退 | 不发即回到今天 | 回传逻辑写错会打坏 agent 循环 |

**结论：写侧先做，读侧后做，回传合规单独一刀。** 见 §7 的 PR 切片。

---

## 2. 写侧：四家的强度控制

| 协议 | 参数位置 | 档位 | 默认 | 关闭 |
| --- | --- | --- | --- | --- |
| **OpenAI** Chat Completions | 顶层 `reasoning_effort` | `none / minimal / low / medium / high / xhigh / max`，**每个模型只支持子集** | 模型自定（gpt-5.x = `medium`） | `reasoning_effort: "none"` |
| **OpenAI** Responses | `reasoning: { effort, summary }` | 同上 | 同上 | 同上 |
| **DeepSeek** | 顶层 `reasoning_effort` + 顶层 `thinking: { type }` | 声明 `low/high/max`，**实际只有三档**：`medium`/`xhigh` 被吞成 `high` | **默认开**，effort = `high` | `thinking: {"type":"disabled"}` |
| **Anthropic** 新代（4.6+ / 5） | `output_config: { effort }`，配 `thinking: {"type":"adaptive"}` | `low/medium/high/xhigh/max`（`xhigh`、`max` 各自只有部分模型有） | `high`（= 不传） | `thinking: {"type":"disabled"}` |
| **Anthropic** 旧代（4.5 及更早） | `thinking: {"type":"enabled", "budget_tokens": N}` | **数值预算**，≥ 1024 且 < `max_tokens` | 关闭 | 省略该字段 |
| **Gemini** 新代 | `generationConfig.thinkingConfig.thinkingLevel` | `minimal/low/medium/high` | 动态 | 不可关（仅 flash-lite 默认关） |
| **Gemini** 2.5 代 | `generationConfig.thinkingConfig.thinkingBudget` | `-1` 动态 / `0` 关 / 具体 token 数 | 动态（`-1`） | `0`，但 2.5 Pro 拒绝 |

DeepSeek 另有 Anthropic 风格（`reasoning: {effort: none|low|high|max}`）与
Responses 风格（`output_config: {effort}`）两套等价写法。本项目只走
`/chat/completions`，用 OpenAI 风格那套即可。

### 2.1 四个真正的坑

1. **档位词一样，语义不一样。** `low/medium/high` 是最大公约数，但 DeepSeek 的
   `medium` 等于 `high`，OpenAI 的 `minimal`/`none` 只有部分模型有，Anthropic 的
   `xhigh`/`max` 也是。**不能把 UI 选中的字符串直接透传** —— 同一个"中"在不同
   模型上行为不一致，还可能 400。必须存"作者意图的抽象档位"，由各 adapter 映射。

2. **"关闭"不是通用能力。** Gemini 2.5 Pro 关不掉；Claude Opus 5 在 `xhigh`/`max`
   effort 下收到 `thinking:{type:"disabled"}` 会 400。关闭只能是 best-effort 语义，
   UI 必须写明，不能承诺。

3. **Anthropic 新旧代互斥，且代次不可从模型名可靠判断。** 4.7+ 收到
   `thinking:{type:"enabled"}` 直接 400；4.5 及更早不认 `output_config`。在
   `anthropic_compat` 中继上模型名是作者手填的字符串（见
   `lib/ai/modelLabel.ts` 解析的那些 `特价kiro | claude-opus-4-6-thinking` 形态），
   猜代次不可靠。**只能默认不发 + 失败降级。**

4. **采样参数冲突 —— 本项目天然躲过了，别把它捡回来。** DeepSeek 思考模式不支持
   `temperature`/`top_p`/`presence_penalty`/`frequency_penalty`，OpenAI 推理模型
   同样不支持 `temperature`。而 `openai.ts` 与 `gemini.ts` 的 body 里
   本来就没有这些字段。**加思考强度的这一版，不要顺手加"温度"设置**，否则两个
   功能会在同一批模型上互相打架。

---

## 3. 读侧：四家的思维链

| 协议 | 流式字段 | 多轮/工具调用是否必须回传 |
| --- | --- | --- |
| **OpenAI 官方** | **没有内容**。只有 `usage.completion_tokens_details.reasoning_tokens` 计数 | — |
| **OpenAI** Responses | `reasoning.summary`（需 opt-in `summary: auto/concise/detailed`）+ `encrypted_content` | 无状态（`store:false`）时要回传 `encrypted_content` |
| **DeepSeek** / 多数兼容中继 | `delta.reasoning_content`（DeepSeek 官方）；OpenRouter 等用 `delta.reasoning`；部分中继内联 `<think>…</think>` | 无工具：**不必**（回传会被忽略）；**有工具调用：必须原样回传，否则 API 直接 400**，且「后续所有 user 交互轮次」都要带 |
| **Anthropic** | `content_block_delta` → `thinking_delta.thinking` + `signature_delta.signature` | 工具轮**必须**带 thinking block 及其 signature |
| **Gemini** | `part.thought === true` 的文本 part + `thoughtSignature` | **必须**回传 `thoughtSignature` |

### 3.1 本项目现状

- `gemini.ts` 用 `part.text && !part.thought` 过滤掉思考文本；`thoughtSignature`
  已经通过 `geminiAllModelParts` → `StreamChunk._geminiModelParts` →
  `StreamMessage._geminiModelParts` 原样回传。**Gemini 的回传合规性已经做完了**，
  缺的只是"把思考文本显示出来"。
- `anthropic.ts` 明确丢弃 `thinking_delta` / `signature_delta`，注释理由是
  "本 app 没有展示推理文本的界面，且 token 已计入 usage"。**回传合规性没做** ——
  今天不出问题，是因为 `thinkingFor`（`anthropic.ts`）在 forced tool 时禁用了
  思考，而普通 agent 轮次里 Claude 的 thinking block 缺失暂时被服务端容忍。
  这是新代模型的行为，不是可以依赖的契约。
- ~~`openai.ts` 只读 `delta.content`，`reasoning_content` 被静默丢弃。~~ **已修**，
  且这不只是"少了个展示"：DeepSeek 的推理模型在本 app 的工具循环里此前**必然
  失败** —— 第 1 轮发出工具调用，第 2 轮把 assistant 消息拼回去时缺
  `reasoning_content`，API 400。思考默认是开的，所以这是默认路径。
  单次流式任务（润色/改写/摘要）不受影响：它们不回传 assistant 消息。
- token 计数三家都已经对齐：Gemini 手动把 `thoughtsTokenCount` 折进 output
  （`gemini.ts`），Anthropic 的 `output_tokens` 本就含 thinking，OpenAI 的
  `completion_tokens` 也含 reasoning。**成本核算不需要改。**

---

## 4. 目标模型

### 4.1 数据

配置粒度是 **per-model**，落在 `configDb.ts` 的 `Model` 上 ——
`contextSize` / `maxOutput` / `probedAt` 已经是这个粒度，且同一 provider 下
reasoner 与普通模型混在一起，per-provider 粒度表达不了。

```ts
// lib/ai/configDb.ts → interface Model
/**
 * 作者为这个模型选的思考强度。"default" 或 undefined = 什么都不发，
 * 用服务端自己的默认值 —— 这是唯一对所有 compat 中继都安全的取值。
 */
reasoningEffort?: "default" | "off" | "low" | "medium" | "high" | "max";
/**
 * 思考 token 预算。仅 Anthropic 旧代与 Gemini 2.5 代用得上；两者都是
 * 数值语义而非档位语义，无法从 reasoningEffort 无损推导，所以单列。
 */
thinkingBudget?: number;
```

"要不要展示思维链"是**全局 UI 偏好**（"我想不想看"），生命周期与"这个模型怎么跑"
不同，因此加进 `lib/prefs.ts` 的 `PREF_KEYS`，不进 `Model`。

### 4.2 映射表放一处

新增 `lib/ai/reasoning.ts`，与 `lib/ai/jsonMode.ts`（per-protocol 请求整形）同构：
adapter 只调用它拿一段 body 片段合并进去，永远不自己写档位字符串。

| 项目档位 | OpenAI / DeepSeek | Anthropic 新代 | Anthropic 旧代 | Gemini 新代 / 2.5 |
| --- | --- | --- | --- | --- |
| 跟随默认 | 不发 | 不发 | 不发 | 不发 |
| 关闭 | `reasoning_effort:"none"` + `thinking:{type:"disabled"}` | `thinking:{type:"disabled"}` | `thinking:{type:"disabled"}` | `thinkingLevel:"minimal"` / `thinkingBudget:0`（2026-09-26 起实际发 `LOW`，见 `gemini-plan.md`） |
| 低 | `"low"` | `effort:"low"` | budget 2048 | `"low"` / 2048 |
| 中 | `"medium"` | `effort:"medium"` | budget 8192 | `"medium"` / 8192 |
| 高 | `"high"` | `effort:"high"` | budget 16384 | `"high"` / 16384 |
| 最高 | `"max"` | `effort:"max"` | budget 32768 | `"high"` / `-1` |

`thinkingBudget` 有显式值时覆盖档位推导出的数值（仅对那两条数值语义的路径生效）。

### 4.3 读侧的形状

`StreamChunk`（`types.ts`）新增一个变体：

```ts
| { reasoning: string }
```

**纯加法。** 现有 8 处 `"text" in chunk` 的消费者（`aiTaskStore.ts`、
`agent/runtime.ts`、`agent/structured.ts`、`agent/compactRun.ts`、
`lore/vision.ts`、`memoryStore.ts`、`ai/apiLog.ts`）全部不受影响，
只有需要展示的地方去接新变体。

附带好处：`lib/ai/json.ts` 与 `agent/structured.ts` 今天靠"从推理散文里抠 JSON"
兜底（`json.ts` 的注释就是为此写的），思维链从正文里分离出来之后，那条
兜底路径会干净很多。

### 4.4 回传（已实现，形状与原计划不同）

原计划是把 `_geminiModelParts` 泛化成一个不透明的 `_native?: unknown`。
实际做成了一个**有类型的** `_reasoning?: NativeReasoning`：

```ts
interface NativeReasoning { field: string; text: string }
```

改主意的理由：不透明 blob 把"谁写的谁读"变成一条只能靠注释维持的约定，
而这里真正需要记住的东西只有两样 —— 文本，和**它是从哪个字段名来的**。
把字段名和文本绑在一起，回传规则就变成一句与厂商无关的话：**模型给了什么，
就用它给的那个名字还回去**。`reasoning_content` 还是 `reasoning`，代码不需要
知道，也就不会因为下一家用了第三个名字而失效。

`_geminiModelParts` 保持原样：它承载的是 thought signature，与这条正交。

策略仍是**默认不回灌**、**只在有工具调用的那一轮**带上 —— 无工具时那些端点
本就忽略它，回传只是白花 token。

---

## 5. 取舍记录（为什么是这样）

1. **默认必须是"跟随服务端默认"（什么都不发）。** 本 app 的主力场景是
   `*_compat` 中继，任何主动发送都可能撞上某个中继不认的字段。四家的默认行为
   本来就是"开且 high"，不发已经是好行为。这条与 `provider-standards.md` §2.2
   的 compat 契约（默认值保守）一致。

2. **Anthropic 只发 `output_config.effort`，`budget_tokens` 留作高级项。**
   理由见 §2.1 坑 3。配一次 400 降级重试：识别错误信息里的
   `output_config` / `thinking.type.enabled` 关键字后改用另一套写法。
   `lib/ai/modelHealth.ts` 与 `lib/ai/probeAnalysis.ts` 已有"读错误信息做判断"
   的先例可复用。

3. **`anthropic.ts` `thinkingFor` 的优先级保持最高。** forced tool 时依然
   无条件 disable 思考 —— 否则 `agent/structured.ts` 那批结构化任务（一致性
   检查、lore improve、条目拆分）全部退化到 JSON fallback，静默丢掉 schema 约束。
   该函数的注释里已经预警过这件事，实现时不要绕开它。

4. **不迁移 Responses API。** OpenAI 文档建议推理模型走 Responses，但本项目的
   compat 中继绝大多数只实现 `/chat/completions`；迁过去等于砍掉大半 provider。
   代价是拿不到 OpenAI 官方模型的 reasoning summary —— 接受，因为官方
   Chat Completions 本来也不返回推理内容，损失的只是"本来就没有的东西"。

5. **不做 per-task 的强度覆盖。** 概念上"一致性检查用低强度、续写用高强度"很诱人，
   但它会与 profile 的任务列表（每个 profile 可定义任意多个任务）正交相乘，
   配置面爆炸。如果以后要做，应该做在 preset 层（`agent/presets.ts`）而不是
   任务层，且只表达"降级"不表达"升级"。

---

## 6. 改动清单

| 文件 | 改动 |
| --- | --- |
| `lib/ai/reasoning.ts` | **新增**：抽象档位类型 + 四条映射 + `effortBody(family, model)` |
| `lib/ai/configDb.ts` | `Model` 加 `reasoningEffort` / `thinkingBudget`，含 schema 迁移与读写 |
| `lib/ai/types.ts` | `StreamOptions` 透传两个新字段；`StreamChunk` 加 `{reasoning}`；`_geminiModelParts` → `_native` |
| `lib/ai/openai.ts` | 请求：合并 `effortBody`；响应：解析 `delta.reasoning_content` / `delta.reasoning` |
| `lib/ai/anthropic.ts` | 请求：`output_config` + 降级重试，保留 `thinkingFor` 优先级；响应：`thinking_delta` |
| `lib/ai/gemini.ts` | 请求：`generationConfig.thinkingConfig`；响应：`part.thought` 的文本改为 emit `{reasoning}` 而非丢弃 |
| `components/settings/panes/` | 模型抽屉加"思考强度"下拉 + 说明文案 |
| `lib/prefs.ts` | `PREF_KEYS` 加"显示思维链" |
| `components/ai/` | AiPanel / AgentLog 的思维链折叠区 |
| `i18n/locales/` | 档位名、说明、"部分模型不支持关闭或不支持全部档位"提示 |

---

## 7. PR 切片

按"打坏东西的风险"从低到高：

1. ✅ **映射表 + 数据字段**（`reasoning.ts` + `Model.reasoningEffort` + 列迁移）。
2. ✅ **写侧接线 —— OpenAI 族**。`ConnOptions` 加一个字段就贯穿了全部 18 个调用点，
   这正是 [`provider-layering.md`](provider-layering.md) §6 那一刀要买的东西。
   ⬜ Gemini / Anthropic 族的映射与 Anthropic 的降级重试。
3. ✅ **模型抽屉 UI + i18n**（仅对 OpenAI 族渲染 —— 不给一个按了没反应的控件）。
4. ✅ **读侧 chunk 变体 + 展示**。展示做成 `AgentEvent`（`kind: "reasoning"`），
   因为 `AgentLog` 本就是三处共享的执行日志组件 —— 一次实现覆盖生成、对话助手、
   lore 模态。一致性检查走 `structured.ts` 不经过 runtime，单接一条 `onReasoning`
   回调。**没有做 prefs 开关**：折叠态只占一行，且那一行本身就是有用的信息
   （见下），没到需要全局关掉的程度；真需要时再加。
5. ✅ **回传合规 —— OpenAI 族**（`_reasoning` + 工具轮回传 + 请求前剥离内部字段），
   含 `agentRuntime.test.ts` 的多轮工具用例。⬜ Anthropic 的 thinking block 回传。

### 第 1–3 步的落地记录

- `thinkingBudget` **没有实现**。它只对 Anthropic 旧代与 Gemini 2.5 有意义，
  两者的写侧都还没接，先加一个没有读者的字段只会变成噪音。
- DeepSeek 的 `thinking: {type}` 开关**故意不发**。`reasoning_effort: "none"`
  已经能表达"关闭"，而 OpenAI 官方端点会拒绝不认识的顶层参数 —— 为一个方言
  字段冒险打断官方路径不划算。这是 §5 分类里的"长尾"处理。
- 六档中省略了 OpenAI 的 `minimal` 与 `xhigh`。它们夹在已有档位之间，而
  "并非每个模型支持每个值"这条规则总是先在边缘档位上应验。
- 存储上 `"default"` 归一化为 `undefined`，所以 DB 行不区分"从未设置"与
  "设成了默认" —— 两者要发送的东西完全一样。

### 展示的三个决定

1. **一轮一条，原地更新。** 思考是流式的，每片一行会把日志冲垮。复用
   `appendAgentEventTo` 已有的"发两次、后一次替换前一次"模式（原本只服务
   `tool-step`），按 `round` 去重。
2. **折叠态也要说话。** 没有做成通用的 `ExpandableRow`，因为"思考过程 · 2.1s"
   只告诉作者发生了一件事、没告诉发生了什么 —— 而surface 思维链的全部理由
   恰恰是它的**第一行**通常就是关键（模型有没有理解选区？有没有找到那条条目？）。
   所以折叠态带一行截断的正文。
3. **结束时机是「正文开始」，不是「本轮结束」。** 无工具的一轮里，思考结束后
   正文还要流很久；按轮结束标记会让日志在正文明明已经出现时还显示转圈。
   工具轮与出错轮在 `finally` 里兜底关闭，避免把一个转圈的行留在日志里。

排版上用斜体衬线 + 左侧竖线，与正文明确区分：**这是模型在自言自语，不能被
误读成它产出的稿子。** 展开区有高度上限并自动跟随尾部 —— 日志是在运行过程中
读的，一条长思维链不该把答案挤出屏幕。

### 第 4–5 步（OpenAI 族）的落地记录

- **这一刀修的是 bug，不是加功能。** 见 §3.1：DeepSeek 推理模型在工具循环里
  此前必然 400。
- **没有出现任何 provider 名字。** 读取端是一张字段名候选表
  （`REASONING_CONTENT_FIELDS`），回传端用"收到时是什么名字就用什么名字"。
  支持下一家的成本是往那张表里加一个字符串，而不是加一个分支。
- **请求前剥离 `_` 前缀字段**（`toWireMessages`）。此前 `_geminiModelParts`
  会原样出现在 OpenAI 请求体里 —— 实践中没炸，但那是运气：严格校验入参的端点
  有权拒绝未知键，宽松的端点则是白付 token。
### 面板控件（AI 面板三处）的落地记录

设计依据是 claude.ai/design 上「Simple AI Writer UI redesign」的
「02 AI 面板」一稿：一个「思考」拨盘 + 一个「力度 / effort」拨盘，不支持的那
一组按停用样式渲染并写明原因。三处入口：生成（AiPanel，紧接「窗口占用」行
下方）、对话助手（输入区附件行尾）、一致性检查（筛选行 + 空状态）。

三个决定，都不是显而易见的那一个：

1. **控件改的是模型设置，不是单次覆盖。** 思考深度是模型的属性（见
   [`provider-layering.md`](provider-layering.md) L3），所以三处面板与设置里的
   模型抽屉共享同一个值，切模型时跟着变。单次覆盖要在 aiTaskStore /
   agentStore / consistencyStore 各加一份临时状态，还要回答「对话助手这种长
   会话里『单次』指一轮还是整个会话」——为一个作者一年调不了几次的旋钮，
   不值得。

2. **两个拨盘对应协议层真实存在的两个轴**，不是把一个字段画成两个：思考多深
   （`thinking` / `thinkingLevel` / `reasoning_effort`）vs 整个回复花多少力气
   （Anthropic 的 `output_config.effort`，管到 prose、工具调用与思考三者）。
   OpenAI 族里两者塌缩成同一个字段，所以那里只有一个拨盘是活的。第二个拨盘
   会在 Anthropic 的映射接进来时点亮，届时删掉 `supportsSeparateEffort` 的
   常量 `false` 即可。

3. **两个拨盘都不可用时整行不渲染**，而不是渲染两组停用控件。停用控件要靠
   旁边的可用控件解释自己——设计稿里「力度」停用是成立的，因为「思考」在旁边
   亮着；孤零零两组停用只是在拥挤的面板里占三行说「这两件事你都做不了」。

一处偏离设计稿：一致性检查除了设计稿画的筛选行，**空状态里也放了一个**。
那一行只在已有报告后才出现，而最值得调档位的恰恰是第一次检查——否则作者得
先付一次运行的钱才能发现这个旋钮。

### openai 族的 `switch` 方言 —— 千问 / DashScope（2026-08-16）

千问的 DashScope 兼容端点把思考开关拼成顶层 `enable_thinking: bool`
（SDK 文档写在 `extra_body`，落到 wire 就是顶层字段），且文档写明与
`reasoning_effort` **互斥**；默认值按模型代分裂（Qwen3.5+ 默认开，
Qwen3-Max/Plus 等商业款默认关——后者不发开关就永远不思考）。协议事实见
[`api/landscape.md`](landscape.md) §7 第六个样本。三个决定：

1. **复用 `switch` 方言值，不新增。** `ThinkingDialect` 的值是跨族的
   "参数形状"词汇（`extended` 同时描述 Claude 4.5 与 Gemini 2.5），而
   `reasoningBody` 先按族分派再看方言——同一个 `switch` 在 anthropic 族拼成
   `thinking:{type}`（MiniMax-M3），在 openai 族拼成 `enable_thinking`。
   不新增值意味着 parse 白名单、configTransfer、DB 列零改动。
2. **声明了方言就不发 `reasoning_effort`。** 不只因为互斥：声明 `switch`
   本身就是"这个端点没有深度档"的陈述，「力度」在那里只区分「关闭」与其余
   ——与 anthropic 族同一方言的处理完全一致。§5 里"厂商开关字段故意不发"
   的立场随之精确为"**未声明方言时**不发"：默认路径一个字节不变。
3. **`thinking_budget` 不做。** 全 app 没有 budget 的 UI 载体（anthropic 侧
   同理跳过了 `thinkingBudget`——没有读者的字段只会变成噪音），且它与
   `reasoning_effort` 的互斥让"两个都发"成为新的踩坑面。需要时再加。
4. **强制 `tool_choice` 在「思考实际开着」时降级为 auto（2026-08-17 补）。**
   千问文档明载：thinking 开启时 `tool_choice` 只接受 `auto`|`none`，forced 是
   发出即 400。openai 适配器的 `toolChoiceFor` 与 anthropic 族 `toolChoiceBody`
   共享同一安全论证——唯一 forced 的调用方（`agent/structured.ts`）本就把
   "模型没调工具"当回退信号，降级最坏是回退早触发一轮，不降级是必败请求 +
   同一个回退。差别在触发条件：MiniMax 的 `switch` 端点**从来没有**强制档，
   所以那边无条件降级；千问端点思考关着时强制档合法，所以这边精确到
   "本次请求真的发出 `enable_thinking: true`"（方言已声明 + 力度非
   「默认」非「关闭」——`默认` 不发字段，而声明 `switch` 的模型思考默认关，
   两者都留 forced 合法）。

UI 侧选项按族给：anthropic 族四个形状照旧，openai 族只有「自动」与「开关式」
——给 openai 族显示 `adaptive`/`extended` 就是"按了没反应的控件"。
新款 Qwen3.7+ 直接接受标准 `reasoning_effort`（未实测，见
[`thinking-verification.md`](../issues/thinking-verification.md) §4），保持「自动」即可。

---

## 8. 结构化输出：兜底路径的原生约束

放在本文而不是单开一份，是因为触发它的正是思考模式：`agent/structured.ts` 的
降级判据里就写着 `"thinking mode"` —— **推理模型是走上那条兜底路径的主力**。

协议事实见 [`api/structured.md`](structured.md)。本项目的取舍：

1. **兜底路径此前是零约束。** 强制工具调用被拒后退回的那条 JSON 路径完全不发
   `response_format`，纯 prompt + 从散文里抠 JSON。也就是说，**恰恰在最不容易
   吐干净 JSON 的模型上，约束最弱**。现在退下来仍带原生参数。

2. **`json_object` 的 "json" 前置条件必须由代码保证，不能靠 prompt 恰好提到。**
   OpenAI 与 DeepSeek 都要求上下文里出现该字面量，否则直接报错。今天成立只是
   因为内置提示词碰巧写了 JSON 字样——而 lore 生成的系统提示词是**作者可覆盖
   的**，改写掉那个词就是一次无从定位的硬报错。

3. **`jsonModeExtraBody` + `needsJsonTextCue` 合并成
   `jsonModeShaping(standard, promptText)`。** 一次调用同时给出参数与提示语，
   前置条件检查无法被忘记。OpenAI 族的提示语改为**条件附加**：原生约束已经
   生效，只在作者的 prompt 没提到 json 时才补，不在每次请求上重复一遍。

4. **不采用 OpenAI 的 `json_schema` 严格模式。** 三条理由：DeepSeek 不支持它
   （同族内官方支持、兼容端点不支持，且无法从协议族推断）；严格模式要求
   `additionalProperties:false` 且**所有字段必须 required**，而 lore 条目天然
   有可选字段；最重要的是**我们已有更可移植的等价手段**——强制工具调用，四族
   都支持，schema 就是工具的 `parameters`。`json_schema` 在这里是平级替代品，
   不是升级。

由此定下的分层：**能强制工具调用就用它（真 schema 强制）→ 不能就用原生 JSON
模式 + 散文描述形状（保证合法 JSON）→ prompt 只负责形状描述这一层。** 最后
这层无论如何省不掉，因为 `json_object` 本来就不保证形状。

---

### 与 DeepSeek 官方文档的逐条核对（2026-08-13）

对照 [create-chat-completion](https://api-docs.deepseek.com/zh-cn/api/create-chat-completion/)
与 [tool_calls 指南](https://api-docs.deepseek.com/zh-cn/guides/tool_calls)：

**已确认一致**：assistant 的 `content` 是 `nullable **required**`（本实现显式发
`content: null`，字段存在）；`tool_calls` 结构；tool 消息的
`role`/`content`/`tool_call_id` 三个必填字段；`tool_choice` 的四种取值；
`tools` 上限 128；`stream_options.include_usage`；以及思考模式不支持
`temperature`/`top_p` —— 本 app 从不发送这两个。

**两处官方文档自相矛盾，实现按更贴题的那一份走：**

1. **`reasoning_effort` 在顶层还是 `thinking` 内部。** API 参考的顶层参数清单里
   没有 `reasoning_effort`，它被列为 `thinking: {type, reasoning_effort}` 的子
   字段，枚举只有 `low`/`high`/`max`；但思考模式指南的可运行示例把
   `reasoning_effort="high"` 作为 OpenAI SDK 的具名参数传入 —— 那会序列化到
   **顶层**。推断是两种都收（顶层为 OpenAI 兼容别名）。**本实现发顶层**，
   因为那是整个协议族通用的写法。**未实测。**

2. **`reasoning_content` 的用途。** API 参考说它是"(Beta) 用于思考模式下在对话
   前缀续写功能下"的入参；思考模式指南则要求工具调用轮必须回传否则 400。
   按指南实现 —— 讲工具调用的是那一页。

**已知缺口：「关闭」档在 DeepSeek 上可能无效。** `thinking.reasoning_effort`
的枚举里没有 `none`，DeepSeek 的关闭开关是 `thinking: {type:"disabled"}`，
而那个字段发给 api.openai.com 会被拒。仍然不为此加 provider 分支：若实测证明
无效，正确的修法是 §8 的探测/降级机制。

**这三条都只需要一次真实 DeepSeek 请求就能定论**，是本方案里最值得实测的部分。

---

## 9. 未决问题

- **兼容中继的思维链字段名**到底有几种？已实现三种（`reasoning_content` /
  `reasoning` / 内联 `<think>`），但**穷尽性未验证** —— 多一种没覆盖的写法等于
  那家的思维链全部丢失，且不报错。见
  [`thinking-verification.md`](../issues/thinking-verification.md) §1.3。
  内联标签的剥离已实现，只在响应最开头识别，避免误伤正文里合法的 `<think>`。
- **是否给 `endpointProbe` 加一次"支持哪些档位"的探测**？现在的探测测的是
  上下文窗口与输出上限（见 `architecture.md` → Endpoint probing）。档位探测需要
  实际发一次请求看 400，成本比较高，倾向于不做，改为"发错了就降级并记住"。
- ~~旧代 Anthropic 的 `budget_tokens` 与 `max_tokens` 冲突时以哪个为准~~
  **已解决**：`thinkingFor` 把 budget 夹在 `[1024, min(常量, maxTokens/2)]`
  之间，两者共用一个上限，谁也不能饿死对方。

其余实测项见 [`thinking-verification.md`](../issues/thinking-verification.md) §4。

## 百炼 Qwen4-Max

按 2026-11-17 的[模型规格](https://docs.bailian.console.aliyun.com/zh/model-studio/qwen4-max)
接入正式模型 ID `qwen4-max`。在百炼渠道填入控制台给出的业务空间域名，再选所需协议线路。
模型目录以 1,000,000 token 作为规划窗口，输出规划取思考开关两种模式的共同上限 131,072。
百炼文档列出的思考模式输出上限为 262,144，包含思考和回答。

思考控件提供低、高、超高及关闭。Chat Completions 与 DashScope 原生使用
`enable_thinking` 和 `reasoning_effort`，Responses 使用 `reasoning.effort`，
Messages 使用 `thinking.type` 和 `output_config.effort`。自动档保留原厂默认力度，
同时请求[思考摘要与密文](https://docs.bailian.console.aliyun.com/zh/model-studio/cot-summary)。
普通回答和工具轮都保存密文，沿用既有跨轮来源校验，仅回传给原端点、协议、模型与凭据。
Responses 若只在终止事件中补发密文，只更新历史项，界面不会重复显示摘要。

[百炼 Responses](https://docs.bailian.console.aliyun.com/zh/model-studio/qwen-api-via-openai-responses)
的严格 Schema 写入 `text.format.json_schema`，多个工具的强制选择写入
`allowed_tools`。Chat 的 `required` 在千问上无法保证生效，开启思考时也无法强制指定
某个函数，因此走已有的自动调用与结构化回退。见[百炼 Chat API](https://docs.bailian.console.aliyun.com/en/model-studio/qwen-api-via-openai-chat-completions)。

实现依据为官方接口文档与本地流式夹具，尚未实测远端端点。模型预设标为多模态，
视频沿用应用主聊天线路的 `video_url` 支持。
