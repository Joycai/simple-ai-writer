import type { Model } from "./configTypes";
import {
  type FeeConfig, ZERO_FEE, type FeeGroup, feeConfigOf, totalOf, costOf, type Billed, ZERO_BILLED,
  type PricedSpec, priceSpec,
} from "./feeGroup";

/**
 * 模型绑定的组解析出来的价。没绑组 / 组已删 ⇒ `ZERO_FEE`（一分不收，量照记）。
 *
 * 解析发生在读模型的时候（`listModels`、`attachFees`），之后算钱的每一处都
 * 只读这个扁平结构，不再回头查组——回头查当前价，改一次价历史全变。
 */
export function feeOf(model: Pick<Model, "fee">): FeeConfig {
  return model.fee ?? ZERO_FEE;
}

/**
 * 把计费组解析进模型行。`listModels` 与每个从备份 / store 里拿到模型的地方
 * 都走它，所以「模型 → 价」只有这一条路径。
 */
export function attachFees(models: Model[], groups: FeeGroup[]): Model[] {
  const byId = new Map(groups.map((g) => [g.id, feeConfigOf(g)]));
  return models.map((m) => {
    const fee = m.feeGroupId ? byId.get(m.feeGroupId) : undefined;
    return fee ? { ...m, fee } : m.fee ? { ...m, fee: undefined } : m;
  });
}

/**
 * 一次对话请求的成本。
 *
 * `cachedTokens` 是 `inputTokens` 的**子集**（OpenAI、Gemini 的 usage 都这么
 * 报），而行上存的是**不重叠**的两个数，所以这里先把未命中的余量分出来再
 * 交给唯一的那份算式。
 *
 * 组不是 token 模式时（一个按次计价的中转挂了对话模型）照它自己的模式算：
 * 模式在组上，不在调用点上。
 *
 * `reportedCost`：上游报的金额（空 = 没报）。报了就是它——和用量行
 * （`recordUsage`）同一个口径，草稿上显示的数与账上记的数不会是两个。
 * 必填、没有默认值，理由同 `RecordedUsage`：漏传不会报错，只会显示 $0。
 */
export function costFor(
  model: Pick<Model, "fee">,
  inputTokens: number,
  outputTokens: number,
  cachedTokens: number,
  reportedCost: number | null | undefined,
): number {
  return totalOf(costOf({ ...billedForTokens(feeOf(model), inputTokens, outputTokens, cachedTokens), reportedCost: reportedCost ?? null }));
}

/** 一次对话请求的全部计费依据——记账把它原样快照进用量行。 */
function billedForTokens(
  fee: FeeConfig,
  inputTokens: number,
  outputTokens: number,
  cachedTokens = 0,
): Billed {
  const cache = Math.max(0, Math.min(cachedTokens, inputTokens));
  return {
    ...ZERO_BILLED,
    billingMode: fee.billingMode,
    inputTokens: Math.max(0, inputTokens - cache),
    cacheTokens: cache,
    outputTokens: Math.max(0, outputTokens),
    inputPrice: fee.inputPrice,
    cachePrice: fee.cachePrice,
    outputPrice: fee.outputPrice,
    requests: 1,
    requestPrice: fee.requestPrice,
  };
}

/**
 * 一次出图 / 转写请求的全部计费依据。
 *
 * 按规格的组数出的是「响应真的带回来几张 / 请求了多少秒」并去档位表里
 * 匹配单价；按 token 的组（gpt-image 那一类把出图计进 token 的）读回包的
 * usage。**不再是两种价相加**——旧的 `imageCostFor` 把 `pricePerImage` 与
 * token 价一并加上去，于是一个两边都填了的模型会被收两次；模式在组上，
 * 一次请求只按一种方式算。
 */
export function billedForSpec(
  fee: FeeConfig,
  counted: { outputUnits: number; inputImages?: number },
  raw: { size?: unknown; quality?: unknown; seconds?: unknown } = {},
  usage?: { inputTokens?: number; outputTokens?: number; cachedTokens?: number },
  reportedCost: number | null = null,
): { billed: Billed; priced: PricedSpec } {
  const priced = priceSpec(fee, raw, {
    outputUnits: counted.outputUnits,
    inputImages: counted.inputImages ?? 0,
  });
  const base = billedForTokens(fee, usage?.inputTokens ?? 0, usage?.outputTokens ?? 0, usage?.cachedTokens ?? 0);
  return {
    billed: {
      ...base,
      outputUnits: priced.outputUnits,
      outputUnitPrice: priced.outputUnitPrice,
      inputUnits: priced.inputUnits,
      inputUnitPrice: priced.inputUnitPrice,
      reportedCost,
    },
    priced,
  };
}

/**
 * 一次出图运行的成本估算（确认卡、生成对话框的「≈ $…」用它）。
 *
 * 估算时还没有响应，所以规格取请求参数、张数取要生成的张数；真正记账走
 * `billedForSpec` + `recordUsage`，两边共用 `priceSpec`，所以估的和记的不会
 * 是两套口径。
 */
export function imageCostFor(
  model: Pick<Model, "fee">,
  images: number,
  usage?: { inputTokens?: number; outputTokens?: number },
  raw: { size?: unknown; quality?: unknown; seconds?: unknown } = {},
  inputImages = 0,
): number {
  const fee = feeOf(model);
  const { billed } = billedForSpec(fee, { outputUnits: Math.max(0, images), inputImages }, raw, usage);
  return totalOf(costOf(billed));
}

/**
 * 按规格计费的组在某个规格下的**单价**（每张 / 每秒 / 每条）。
 *
 * 确认卡上要写「¥0.00022 / 秒」这类费率，而费率现在是档位表里被这次规格
 * 命中的那一行。组不是按规格计价、没绑组、或者这个规格没命中任何档位时
 * 返回 undefined——卡上那一格随即写成虚线，而不是印一个 0 让人以为免费。
 */
export function unitRateFor(
  model: Pick<Model, "fee">,
  raw: { size?: unknown; quality?: unknown; seconds?: unknown } = {},
): number | undefined {
  const fee = feeOf(model);
  if (fee.billingMode !== "spec") return undefined;
  // 数量取 1 只是为了让 `priceSpec` 认为「交付了」，它返回的单价与数量无关。
  const priced = priceSpec(fee, raw, { outputUnits: 1, inputImages: 0 });
  return priced.matched ? priced.outputUnitPrice : undefined;
}
