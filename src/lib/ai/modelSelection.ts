import { type Model, type Provider, ASR_FORMATS } from "./configTypes";
import { admittedMediaOf } from "./conn";
import { type ProtocolFamily, familyOf } from "./types";
import { channelEndpoints, routeProvider } from "./routes";
import { isRerankFormat } from "./retrievalConfig";
import { distributionAllows } from "../distribution";
import { effectiveImageRoute } from "./imageRoute";

/**
 * 这个模型是不是一个只会翻译的模型。
 *
 * 一个函数而不是散在各处的 `!m.translateFormat`，因为它是一条**不变量**的
 * 判据（见 docs/feature/translate/01-execution-plan.md §1 第 2 条），而不变量
 * 需要一个可以被引用的名字。
 */
export function isTranslateOnly(m: Model): boolean {
  return m.translateFormat !== undefined;
}

/**
 * 这个模型是不是一个只会转写的模型（docs/feature/asr/01-execution-plan.md §1
 * 不变量 1）。同 `isTranslateOnly`：一个有名字的判据，不是散在各处的类型比较。
 *
 * 判据是**类型**，不是 `asrFormat`：00-research.md §4.1 原先只加标记、不加类型，
 * 后来为了列表能按类型筛、徽标能一眼认出而改成了类型即身份（同文 §4.1 补记）。
 * `asrFormat` 仍在，但只回答「走哪种转写接口」。
 */
export function isAsrOnly(m: Pick<Model, "type">): boolean {
  return m.type === "asr";
}

/**
 * 这个模型看不看得见图——判据在 `capability/media.ts`（媒体放行的模型那一半），
 * 从这里再导出，调用方不必知道它搬过家。
 */


/**
 * 这个模型在这条线路上能不能收整份 PDF。
 *
 * `pdfInput` 是模型上的声明（作者买的是这个模型读 PDF 的能力），但只有两族一定有拼法：
 * Chat Completions 的 `file` 片段与 Responses 的 `input_file`（openai.ts / responses.ts）。
 * Anthropic 族的 `document` 块多数兼容端会换成占位符静默吞掉，只有平台画像实测过的
 * （能力表 `capabilities.ts` 的 `pdfInput` 格，如火山方舟 Plan）才算数——所以这里按渠道的平台 × 线路问能力表，
 * 连同模型背后的中转站上游（Kiro、anti 上游的 Claude 在 Chat 线路上会丢 `file` 片段，第十五、十六个样本）。
 * 模型能在渠道的几条线路之间切换以后，声明就不能再在保存时按「当前线路」清掉——
 * 切到 ④ 族再切回来，作者不该重填一遍（channel-model-route-plan.md §3）。所以声明
 * 留着，能不能用在这里按线路回答；PDF 子代理的资格、委派时的拦截都问这一句。
 * 不给渠道（手里没有渠道列表的界面）时只看声明。
 *
 * 给了渠道时就是请求计划的媒体放行（`admittedMediaOf`）：历史里已有的 PDF 每一轮
 * 发不发，问的也是这一句。
 */
export function readsPdf(
  m: Pick<Model, "pdfInput" | "relayUpstream"> & { modelId?: string },
  provider?: Pick<Provider, "apiStandard" | "baseUrl" | "platform" | "upstreamPrefixes">,
): boolean {
  if (!m.pdfInput) return false;
  if (!provider) return true;
  return admittedMediaOf(m, provider).pdf;
}

/**
 * Another route on the model's channel that would carry its PDF, or undefined.
 * `provider` is the channel as the model's route sees it (`providerFor`), so its
 * own family is the one being left. A hint that says "move the model to another
 * route" names this one — on a relay, a route that merely *has* a PDF spelling
 * may still lose the file to the upstream behind it. "Would carry" is
 * `readsPdf`'s answer, so an unmeasured route counts as carrying, the same as
 * the request would treat it.
 */
export function pdfRouteFor(
  m: Pick<Model, "pdfInput" | "relayUpstream"> & { modelId?: string },
  provider: Provider,
): ProtocolFamily | undefined {
  const current = familyOf(provider.apiStandard);
  return channelEndpoints(provider).map((e) => e.family).find((f) => {
    if (f === current) return false;
    const route = routeProvider(provider, f);
    return !!route && readsPdf(m, route);
  });
}

/**
 * 读进来的一行（数据库或备份）在「转写身份」上的规范形。
 *
 * 类型是身份、`asrFormat` 是接口，两者必须同时成立：
 * - 带 `asrFormat` 的行一律是 `asr` 类型 —— 这是「转写模型 = 类型」之前的数据
 *   （当时身份在 `asrFormat` 上，类型存的是 `text`），不升级它就会回到对话列表里；
 * - `asr` 类型缺格式时补上默认格式（filetrans，`ASR_FORMATS[0]`）—— 否则转写连接无从选接口；
 *   同步格式是后来加的，缺格式的行只可能来自那之前。
 * 反方向（`asrFormat` 留在非 `asr` 行上）由保存路径清掉，这里不必管。
 */
export function normalizeAsrIdentity(m: Model): Model {
  if (m.asrFormat !== undefined && m.type !== "asr") return { ...m, type: "asr" };
  if (m.type === "asr" && m.asrFormat === undefined) return { ...m, asrFormat: ASR_FORMATS[0] };
  return m;
}

/** Shared DB/backup normalization, preserving stable model ids and bindings. */
export function normalizeModelIdentity(m: Model): Model {
  // Legacy retrieval registrations used type=text. Keep ids and project bindings.
  if (m.retrieval) return { ...m, type: isRerankFormat(m.retrieval.format) ? "rerank" : "embedding" };
  if (m.type === "embedding" || m.type === "rerank") {
    const format = m.type === "rerank" ? "cohere-rerank" : "openai-embedding";
    return { ...m, retrieval: { format, path: format === "cohere-rerank" ? "/v2/rerank" : "/v1/embeddings" } };
  }
  return normalizeAsrIdentity(m);
}

/** Dedicated retrieval endpoints cannot accept conversational messages. */
export function isRetrievalOnly(m: Pick<Model, "type" | "retrieval">): boolean {
  return m.type === "embedding" || m.type === "rerank" || !!m.retrieval;
}

/**
 * 能拿来对话的模型 —— 任何"选一个模型来干活"的列表都该走这里。
 *
 * 翻译模型被排除掉，而且**排除是无条件的**：Sakura 问它「你是什么模型」会把
 * 问题改写一遍还回来（实测 E1），给它中译日会输出中文（E2）——都不报错，
 * 都看起来像结果。绑错它的代价不是一次失败，是一批看不出问题的坏输出。
 *
 * 不含 `enabled` 过滤：调用方对"停用的模型要不要出现"各有各的答案（设置里
 * 要，选择器里不要），而这个函数只回答"它能不能对话"这一个问题。
 */
export function conversationalModels(models: readonly Model[]): Model[] {
  // 转写模型同样无条件排除：它的端点收的是一个音频 URL，不是 messages，作为
  // 主模型会让对话在第一轮就死掉（asr 执行方案 §1 不变量 1）。
  return models.filter((m) => !isTranslateOnly(m) && !isAsrOnly(m) && !isRetrievalOnly(m)
    && (distributionAllows("comfyui") || effectiveImageRoute("openai", m.caps) !== "comfyui"));
}

/**
 * 能当**对话模型**的模型 —— 对话类选择器（助手头部、角色扮演、各知识库模态、
 * 摘要模型、子代理的对话档位）列的就是它。比 `conversationalModels` 多排除出图 / 视频行：它们
 * 走的是生成接口，拿来对话第一轮就报错。
 *
 * 两者分开是因为 `conversationalModels` 还有别的读者要出图模型留在里面：
 * 子代理设置页从它里面分出 `imagegen` 档位的候选，出图面板的选择器也只列出图
 * 模型。那两处要的是「不是翻译 / 转写」，这里要的是「能对话」。
 */
export function chatModels(models: readonly Model[]): Model[] {
  return conversationalModels(models).filter((m) => m.type !== "image" && m.type !== "video");
}

/**
 * Whether a model may be picked *automatically* as the chat model — the first
 * model ever added, or the fallback when the stored selection went stale. A
 * new channel's starter list can open with an image model (火山方舟
 * pay-as-you-go brings only Seedream), which used to leave a fresh install
 * chatting with it. Same answer as `chatModels`, which the pickers use.
 */
export function canAutoSelectAsChat(m: Model): boolean {
  return chatModels([m]).length > 0;
}
