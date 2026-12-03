# 出图接口：声明值与有效路线

> 状态：`shipped`（2026-09-28）。起因是 [`dashscope-native-plan.md`](../api/dashscope-native-plan.md) §3 的一条边界；
> 各出图接口的报文见 [`image-generation-plan.md`](image-generation-plan.md)。

## 1. 问题的形状

图片模型的「出图接口」（`ImageCaps.route`，`ImageRoute`）有两个值：

- **声明值**——作者在抽屉里选的那一项，可空（空 =「自动」）。
- **有效路线**——请求真正打到的接口：声明了就是声明值，没声明就按模型**当前线路**的协议族推。

在这次之前，只有出图客户端（`resolveImageRoute`）算有效路线；抽屉的异步开关、保存时是否留下 `asyncTask`、
改图能力与尺寸的预填，都直接读声明值（`form.capsRoute === "dashscope"`）。两边各答一个问题，只要推导规则
不产生 `dashscope`，它们碰巧一致——所以 DashScope 原生线路一出现，就两头都不对：

1. 规则不变：图片模型切到原生线路、出图接口留「自动」，客户端推出 `images-api`，打 `/api/v1/images/generations` → 404。
2. 只改规则（整体 review 第 1 轮）：客户端推出 `dashscope`，但抽屉仍只认声明值——从「DashScope 原生」改回
   「自动」，异步开关消失、保存时 `asyncTask` 被清掉，wan 文生图此后每次失败（第 2 轮发现，已撤回）。

两次都是同一件事：**「有效路线」没有唯一的主人**，每个读者各自推一遍。修规则或修某个读者，都只是把分歧挪个地方。

## 2. 决定

**有效路线只由一个函数给出：`effectiveImageRoute(standard, caps)`（`src/lib/ai/imageRoute.ts`）。**
凡是问「这个模型的图会打到哪个接口」、或问挂在那个答案上的事（异步任务、改图缺省、尺寸写法的预填），
都经过它；没有第二份推导。

```ts
effectiveImageRoute(standard, { route })  // 声明了 → 声明值；没声明 → DERIVED[familyOf(standard)]
effectiveAsyncTask(standard, caps)        // 有效路线是 dashscope 且声明了 asyncTask
routeConventions(route)                   // 某条接口上「所有模型都会」的事：dashscope / ark 改图，dashscope 的 宽*高 尺寸
```

- **推导表是 `Record<ProtocolFamily, DerivedImageRoute>`**：`openai` / `responses` / `anthropic` → `images-api`，
  `gemini` → `gemini`，`dashscope` → `dashscope`。用 `Record` 而不是 `familyOf(...) === "gemini" ? … : …`，
  是为了下一个协议族不写一格就不编译——第五族正是从三元表达式的 else 分支里漏过去的。
- **`DerivedImageRoute` 只含 `images-api` / `gemini` / `dashscope`。** `chat` / `comfyui` / `ark` 永远不会被推出来，
  所以对它们「声明值 ≡ 有效路线」由类型保证；`caps.route === "comfyui"` 这种只认声明的写法因此仍然成立，
  不必为了它把渠道一路传到 `imageStore` / `imageTools` 里去。三个可推导的值则**不许**拿声明值直接比——
  `src/lib/__tests__/imageRouteOwner.test.ts` 扫源码守着这一条（正反两种比较、`switch` 声明值都算）。
- **`standard` 是模型当前线路的标准**（`providerFor(model)` / 抽屉里的 `routeProvider(channel, route)`）。
  抽屉保存时把自己的 `route` 写成 `activeRoute`，所以抽屉问的和客户端问的是同一个 `standard`。

### 谁写、谁读

| 状态 | 谁写 | 存在哪 |
|---|---|---|
| 声明值 `caps.route` | 抽屉的出图接口下拉；选 wan2.7 / Seedream 方言时填空白 | 模型行 `caps` |
| `caps.asyncTask` | 抽屉的异步开关；**有效路线**是 `dashscope` 时才留，否则保存时清掉 | 模型行 `caps` |
| 有效路线 | 不存。每次由 `effectiveImageRoute` 从声明值 + 当前线路算出 | —— |

`asyncTask` 的清除规则没变，只是判断从「声明值是 dashscope」换成「有效路线是 dashscope」：换了线路或换了出图接口，
只要图还打 DashScope 原生，开关就还在、值就还留着；图不再打那里，开关收起、保存时清掉，免得一个看不见的旧值
在别的接口上起作用。客户端那一侧同样只经 `effectiveAsyncTask` 读它，即使库里残留一个旧值也碰不到别的接口。

### 旧读者 → 新读者

| 读者 | 以前 | 现在 |
|---|---|---|
| 出图客户端 `generateImage` | `resolveImageRoute(standard, conn.route)`，派发时读 `conn.asyncTask` | `effectiveImageRoute` + `effectiveAsyncTask`；`resolveImageRoute` 删除 |
| 组 conn 的两处调用方（`imageStore`、`illustrate.ts`） | 各抄一遍九个字段 | `imageConnOf(model, providerFor(model), key)`：声明值原样带上，解析留给客户端 |
| 生图弹窗「chat 线路没有张数 / 尺寸」 | `resolveImageRoute(...) === "chat"` | `effectiveImageRoute(...) === "chat"` |
| 抽屉：异步开关是否出现 | `form.capsRoute === "dashscope"` | `showsAsyncToggle(standard, draft)` → 有效路线 |
| 抽屉：保存时留不留 `asyncTask` | `form.capsRoute === "dashscope" && capsAsync` | `imageCapsToSave`：开关在屏上（`showsAsyncToggle`）且开着——存下的就是作者看到的 |
| 抽屉：保存时留不留 `maxRefs` | 声明值相同 | 有效路线相同（保存前的线路 vs 现在的线路） |
| 抽屉：改图 / 尺寸预填 | 选中 dashscope / ark 时 | 有效路线**变成** dashscope / ark 时——下拉改了、模型的线路切了，或新模型刚变成图片模型 |

尺寸预填多一条**收回**：作者没动过的 DashScope 预填（`1024*1024, 1328*1328`），在有效路线离开 DashScope 时清掉。
以前只有作者亲手选「DashScope 原生」才会预填，现在「自动」在原生线路上也会；如果预填留在原处、模型又被切回 Chat 线路，
`宽*高` 会原样发到 `/images/generations`，换来一个 400。作者自己写的尺寸永远不动。
| 新图片模型的改图缺省 `defaultImageCaps` | 只看 `standard` | 先看有效路线的 `routeConventions`，再看 `standard` |
| 「将发送」里的 `route` | 只在声明时列出 | 恒列有效路线——「自动」到底是哪个接口，在这一行看得到 |

抽屉的出图字段收进 `src/components/settings/panes/imageCapsDraft.ts`（`ImageCapsDraft` / `draftFromCaps` /
`imageCapsToSave` / `draftRoute` / `showsAsyncToggle` / `routeSeed`）：组件只管状态，判断是纯函数。这样「抽屉和客户端是否一致」能直接拿两边的
真函数去测，而不是在测试里再抄一遍抽屉的逻辑。

## 3. 为什么不是别的形状

- **只改推导规则**（第 1 轮）：见 §1，抽屉仍然只认声明值。
- **把有效路线写进库里**（保存时把「自动」解析成具体值存下）：模型的线路可以在抽屉之外变（渠道删掉一条线路，
  `activeFamily` 回落到主线路），存下来的值就会过期；而且「自动」这个选择本身会消失，作者再也回不到「跟着线路走」。
- **让读者各自调 `effectiveImageRoute`，但不抽出抽屉的纯函数**：推导是唯一的了，可「开关出现」「保存留值」
  「预填」三个判断还是散在一个 2000 行的组件里，测试只能照抄。抽出来之后，属性测试喂的是组件真正调用的函数。

## 4. 测试

- `src/lib/ai/__tests__/imageRoute.test.ts`：推导表逐族；`effectiveAsyncTask` 只在 dashscope 上为真；`defaultImageCaps`
  与「将发送」读的是有效路线。
- `src/lib/__tests__/imageRouteOwner.test.ts`：全库扫描的闸门（登记在 `testPlacement.test.ts`）——除 `imageRoute.ts` 外，
  `caps.route` / `capsRoute` / `conn.route` / `draft.route` 不许直接和 `images-api` / `gemini` / `dashscope` 比。
- `src/components/settings/panes/__tests__/imageRouteAgreement.test.ts`：属性测试。随机的
  （协议族，声明值，asyncTask）以及随机的编辑序列（改下拉、拨开关、切线路、保存再打开），每次保存后用真的
  `generateImage`（`fetch` 打桩）看请求打到哪个 URL、带不带 `X-DashScope-Async`，断言与抽屉此刻显示的有效路线
  和异步开关一致，且保存前后抽屉显示的一样；并单独钉住两件事：第 2 轮的回归（原生线路上「DashScope 原生 + 异步 → 改回自动 →
  保存」之后仍走异步任务），与 §3 原来的边界（原生线路上的「自动」打 DashScope 原生，不再 404）。
- 随机游走**按权重偏向**原生线路、「自动」与异步开关：均匀抽样时 359 次保存里一次也没走到「原生 · 自动 · 异步开着」，
  把第 2 轮的写法放回去测试照样全绿。加权后 885 次保存里有 44 次落在那里，放回去就挂。
- 两边共用同一个主人，所以把推导规则改回旧的，「一致性」那两条仍然绿——它们证明的是一致，不是对错；对错由上面两条钉住的
  用例和 `imageRoute.test.ts` 的逐族推导表负责。
- 同一文件里还有两条单测：`maxRefs` 只在有效路线与方言都没变时留下（「自动」在原生线路上与声明 DashScope 是同一个
  端点），以及上面那条尺寸预填的收回。
- 模拟抽屉的几个处理函数只抄了 React 的「把结果写回状态」那一层；每个判断——有效路线、开关、预填、存什么——
  调的都是 `imageCapsDraft.ts` 里抽屉自己调的那一个函数，传的也是抽屉传的那一对（标准，声明值）。


## 2026-10-30：图片模型族与中转别名

模型抽屉将「参数方言」改为「模型族」，沿用 `caps.dialect` 存储，避免两份声明冲突。
优先级为 **手动模型族 > 模型 ID 保底识别 > 通用**；显式 `generic` 关闭识别。
旧的已声明方言不变，未声明的已知 ID 开始使用对应模型族；推导结果不写回数据库。
自动识别只匹配有明确参数实现的 ID，不把所有 Qwen / Gemini 新版本笼统归到一个族。

接口仍是独立覆盖：**显式 `caps.route` > 模型族默认接口 > 渠道协议默认接口**。
`effectiveImageRoute` 是唯一解析者，设置页的当前接口提示、异步开关、保存和请求共用它。
Nano Banana 原生 Gemini 渠道默认 `gemini`，兼容渠道默认 `chat`；GPT Image / Grok 默认
`images-api`，Wan / Qwen 默认 `dashscope`，Seedream 默认 `ark`。这些是起步默认值，
不宣称所有中转实现一致；作者可以明确选择中转真正提供的接口。
因此前文「chat / ark 永不推导」只描述旧实现；现在只有 ComfyUI 始终需要显式声明。

选择不同模型族清空旧的输出选项覆盖与默认值，保留显式接口覆盖。两项控件均复用共享
主题化 Select，并直接显示生效族和接口。运行时在副本上补全模型族和参考图上限，
交互出图、agent 审批、实际执行与计费规格选择均使用解析后的能力，原模型 ID 原样发送。

GPT Image 2、2.5 和 2.6 走 Images API 时默认最多传入 16 张参考图。
显式声明的 `caps.maxRefs` 优先，中转是否接受该数量取决于实际接口，其他出图接口也各有约束。
头像和配图读取同一份解析结果，因此已有模型未声明上限时也能使用该默认值。
[OpenAI Images API 参考](https://developers.openai.com/api/reference/resources/images/methods/edit)

Nano Banana 2 独立于通用 Nano Banana，支持 512 / 1K / 2K / 4K 与其额外画幅；依据
[Google 官方文档](https://ai.google.dev/gemini-api/docs/generate-content/image-generation?hl=en)
（2026-10-30 核对，未付费实测）。兼容 Chat 接口发送
`extra_body.google.image_config.aspect_ratio/image_size`，同时保留提示词画幅说明；
不支持此扩展的中转仍可能忽略参数，手动选择模型族不能替中转增加能力。

本次不扩展 Grok 编辑协议、Responses 图像工具或异步恢复。Grok 仍默认仅生成。

## 2026-10-30 审查缺口补齐（1.99.38）

本节接续手动模型族功能。旧文里的「仅同步」「chat/ark 永不推导」是历史约束，
以模型族解析规则和下列实现为准。新增功能不发起自动付费探测。

### 交付、用量与恢复

- Grok 族的编辑请求走 JSON `/images/edits`，单图为 `image`、多图为 `images`，
  最多三张；原模型 ID 保持不变。族默认现在允许编辑，作者显式的关闭仍然优先。
- `generateImage` 持有一次调用的 evidence，在解析图片前收集上游用量、实际规格、
  原始 usage 与报告张数。结算回调在候选图片／配图写盘前运行，失败也保留已知用量；
  两本账仍只通过 `recordUsage` 和既有持久收据投递。同一结果沿用同一 request ID。
- 下载取消不再抛弃前面的图片。最终交付经过 base64、头部尺寸和 WebView 实际解码；
  无效的单张被排除，全部无效则报错。预览帧不作为最终图片、不计张数。
- 规格按实际发送参数记录；OpenAI 编辑尺寸回退同步更新，DashScope 的回显尺寸、
  OpenAI 顶层规格与同尺寸的 `data[].size` 优先。万相编辑的 4K→2K 调整不会再按
  UI 的 4K 选项记账。Ark 的 `generated_images` 优先于下载成功数，pixel-proxy
  `output_tokens` 只保留在原始证据里，绝不作为语言 token 收费。
- `image_tasks` 在 config.db 保存任务 ID、结算 ID 与时间；请求指纹覆盖端点、
  模型、凭据和参数，但只持久化摘要，不存密钥或提示词。提交前用唯一键抢占，
  同一请求不能并发重复 POST；收到任务 ID 后落库，再轮询。停止只是停止等待。
  同一参数重试／重启后重新运行会继续 GET 原任务；最终交付后移除恢复引用。
- 如果网络在提交阶段断开，无法知道是否创建任务，保留「提交结果未知」占位，
  禁止自动重发。模型抽屉可查看任务 ID／时间，并在核对上游后通过主题确认框
  清除引用。清除不取消上游任务、不退款；再次运行会提交新请求。无任务 ID 时
  客户端无法从供应商恢复未知提交，这个限制不能用自动重试掩盖。

### 新增的可选接口与任务

- **Responses 图片工具**：显式选 `responses` 出图端点，并填写主模型 ID。
  模型条目 ID 是 `image_generation` 工具的模型，不能拿它当主模型。请求不保存
  服务端对话状态，输入图以 `input_image` 发送。一次一张；掩码编辑使用 Images API。
- **流式**：Images 生成／编辑、Responses、Seedream 支持型号可显式开启。
  独立 SSE 解帧支持跨块数据、终止事件与中断；已完成图片在断流时保留。
  OpenAI 的 partial 帧显示为临时预览，完成帧才进入候选与用量。
- **Seedream**：独立图片仍为 N 次请求；组图为一次请求，`max_images` 是上限，
  与参考图总数限制一起校验。Pro/Flash 的拆层要求恰好一张输入图，不与透明编辑
  合用；Lite 可显式允许联网搜索（可能另行收费）。不支持的组合在请求前拒绝。
  组图／图层完整保存到 `.ai-writer/image-results/<requestId>/`，manifest 保留文件、
  层名、描述、z-index 和 bounding box。此处交付的是图片与图层清单，不新增画布编辑器。
- **MiniMax**：显式原生 `/image_generation` 路由，校验状态信封、字符串形式的
  success_count、尺寸与张数。人物参考与通用编辑分开；不把人物参考协议宣称为任意改图。
- **midjourney-proxy**：显式 `/mj` 路由，仅对应该开源代理协议，不宣称为 Midjourney
  官方 API。提交／查询沿用任务防重与恢复；交付一张结果网格，作者提示词中的比例优先。
- **Imagen**：没有接入已关闭的 Gemini API Imagen surface。Google 官方页目前明确
  标注关闭，推荐迁往 Gemini 图片模型；这不是可通过客户端修复的缺口。

所有新增选择与开关使用现有 Select、Combobox、ToggleField、ConfirmDialog，沿用主题
令牌，没有原生 select、系统 confirm 或硬编码颜色。新 options 与图片模态单价都走
现有配置备份／还原路径，离线往返测试覆盖。

### 验证与已知边界

验证使用离线 HTTP/SSE 夹具、真实 SQLite 任务抢占、取消后恢复、双账收据与配置往返。
没有调用付费服务，因此这些是协议文档与模拟回包验证，不能作为中转站实测结论。
Responses 缓存细项缺失保持 unknown；搜索等额外账项原样保留在 usage 中，未有可信
报价或对应单价时不得声称精确结算。原始协议来源见 `docs/api/usage.md` 和 `streaming.md`。
