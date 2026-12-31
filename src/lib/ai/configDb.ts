/**
 * SQLite-backed AI configuration storage: providers, models, and prompt
 * templates, plus the legacy plaintext-key migration helpers used by keyStore.
 */
import Database from "@tauri-apps/plugin-sql";
import {
  type Provider, type Model, type Prompt, type ModelType, type TranslateFormat, type AsrFormat,
  ASR_FORMATS, type ImageCaps,
} from "./configTypes";
import type { SqlStatement } from "../sqlTx";
import { normalizeChannel, parseRouteFamily, parseRouteProfiles } from "./routes";
import { platformToStore } from "./platforms";
import { attachFees } from "./modelPricing";
import { listFeeGroups } from "./feeGroupDb";
import { normalizeModelIdentity } from "./modelSelection";
import { parseReasoningEffort, parseThinkingCategory } from "./reasoning";
import { parseServerTools } from "./serverTools";
import { clampVideoFps } from "./videoInput";
import { parseTextVerbosity, type ImageRoute } from "./types";
import { parseStructuredOutputMode } from "./jsonMode";
import { parseRetrievalConfig } from "./retrievalConfig";
import { parseRelayUpstreamChoice } from "./relayUpstream";
import { type ImageDialect, parseImageOutputCaps } from "./imageDialects";
import { parseImageOptions } from "./imageOptions";

export {
  type ModelType, type TranslateFormat, type AsrFormat, type ImageCaps, defaultImageCaps,
  type Provider, type Model, MAX_CONTEXT_SIZE, MAX_OUTPUT_SIZE, MAX_TEMPERATURE, type Prompt,
  SNIPPET_SCENE, ASR_FORMATS,
} from "./configTypes";
export {
  isTranslateOnly, isAsrOnly, readsPdf, pdfRouteFor, normalizeAsrIdentity, normalizeModelIdentity,
  isRetrievalOnly, conversationalModels, chatModels, canAutoSelectAsChat,
} from "./modelSelection";
export { canSeeImages } from "./capability/media";
export { feeOf, attachFees, costFor, billedForSpec, imageCostFor, unitRateFor } from "./modelPricing";
export { ensureAiSchema, migrateThinkingDialects } from "./configSchema";
export { listProviders, readChannel } from "./providerRows";

// ─── Legacy plaintext key storage (migration only) ────────────────────────────
// Keys used to be stored in plaintext in the `api_keys` table. They now live in
// the OS keyring (see keyStore.ts). These helpers only exist so keyStore can
// migrate old rows out of the DB; no code path writes new keys here.

export async function loadLegacyKeyFromDb(
  db: Awaited<ReturnType<typeof Database.load>>,
  providerId: string,
): Promise<string | null> {
  const rows = await db.select<{ api_key: string }[]>(
    `SELECT api_key FROM api_keys WHERE provider_id = ?`,
    [providerId],
  );
  return rows[0]?.api_key ?? null;
}

export async function deleteLegacyKeyFromDb(
  db: Awaited<ReturnType<typeof Database.load>>,
  providerId: string,
): Promise<void> {
  await db.execute(`DELETE FROM api_keys WHERE provider_id = ?`, [providerId]);
}

/**
 * Every remaining plaintext key row.
 *
 * The per-provider lookup above only migrates a key when something asks for
 * that provider, so a provider the author stopped using keeps its key in
 * plaintext indefinitely — including after they deleted the provider from the
 * UI, since that path deletes the row it knows about and not one for an id it
 * no longer lists. Reading the whole table is what lets the migration finish
 * instead of trailing off (see `migrateLegacyKeys` in keyStore).
 */
export async function listLegacyKeyRows(
  db: Awaited<ReturnType<typeof Database.load>>,
): Promise<{ providerId: string; apiKey: string }[]> {
  const rows = await db.select<{ provider_id: string; api_key: string }[]>(
    `SELECT provider_id, api_key FROM api_keys`,
  );
  return rows
    .filter((r) => typeof r.provider_id === "string" && typeof r.api_key === "string" && r.api_key)
    .map((r) => ({ providerId: r.provider_id, apiKey: r.api_key }));
}

/**
 * Remove the legacy table itself.
 *
 * Emptying it is not enough: a deleted SQLite row leaves its bytes in the page
 * until something overwrites them, so the keys stay recoverable from the file
 * with a hex editor. Dropping the table and vacuuming rewrites the database
 * without them. VACUUM cannot run inside a transaction and may fail on a
 * database another window holds open — that is a cleanup shortfall, not a
 * migration failure, so it is tolerated separately.
 */
export async function dropLegacyKeyTable(
  db: Awaited<ReturnType<typeof Database.load>>,
): Promise<void> {
  await db.execute(`DROP TABLE IF EXISTS api_keys`);
  try {
    await db.execute("VACUUM");
  } catch (e) {
    console.warn("[configDb] dropped api_keys but could not VACUUM:", e);
  }
}

/**
 * The write for one provider, as a statement rather than an execution.
 *
 * Split out so the config restore can hand the whole batch to `sqlTransaction`
 * (which runs it on one connection, atomically) without restating the columns
 * — the schema stays described in exactly one place. Same for the model and
 * prompt builders below.
 */
export function providerUpsert(p: Provider): SqlStatement {
  const c = normalizeChannel(p);
  // A real upsert, NOT `INSERT OR REPLACE`: that is a DELETE followed by an
  // INSERT, and `models.provider_id` declares `ON DELETE CASCADE`. sqlx (which
  // backs tauri-plugin-sql) connects with `foreign_keys = ON` by default, so
  // renaming a provider — or importing a config over an existing one — would
  // take every model configured under it with it. `created_at` is deliberately
  // left out of the update: editing a provider must not re-date it.
  return {
    sql: `INSERT INTO providers (id, name, base_url, api_standard, safety_settings, auth_mode, sort_order, platform, host, endpoints, default_fee_group_id, upstream_prefixes, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       base_url = excluded.base_url,
       api_standard = excluded.api_standard,
       safety_settings = excluded.safety_settings,
       auth_mode = excluded.auth_mode,
       sort_order = excluded.sort_order,
       platform = excluded.platform,
       host = excluded.host,
       endpoints = excluded.endpoints,
       default_fee_group_id = excluded.default_fee_group_id,
       upstream_prefixes = excluded.upstream_prefixes`,
    values: [
      c.id,
      c.name,
      // The legacy columns hold the primary route, always — an older build
      // reading this row talks to exactly what this one's primary route does.
      c.baseUrl,
      c.apiStandard,
      c.safetySettings ? JSON.stringify(c.safetySettings) : null,
      c.authMode ?? null,
      c.sortOrder ?? null,
      // Only a platform the address doesn't already name (platformToStore):
      // an inferred one is left NULL so it keeps following the table.
      platformToStore(c) ?? null,
      c.host ?? null,
      // The primary route carries the base_url written beside it, so a read can
      // tell an older build's edit to the columns (they no longer match) from a
      // platform convention that moved since (they still do) — routes.ts
      // `writtenBaseOf`.
      JSON.stringify(c.endpoints!.map((e, i) => (i === 0 ? { ...e, writtenBase: c.baseUrl } : e))),
      c.defaultFeeGroupId ?? null,
      c.upstreamPrefixes?.length ? JSON.stringify(c.upstreamPrefixes) : null,
      c.createdAt,
    ],
  };
}

/**
 * One provider's new list position. The reorder actions batch these — one per
 * provider, whole list at once — through `sqlTransaction`, so a crash mid-way
 * can't leave two providers claiming one slot.
 */
export function providerOrderUpdate(id: string, sortOrder: number): SqlStatement {
  return {
    sql: `UPDATE providers SET sort_order = ? WHERE id = ?`,
    values: [sortOrder, id],
  };
}

export async function saveProvider(
  db: Awaited<ReturnType<typeof Database.load>>,
  p: Provider
): Promise<void> {
  const { sql, values } = providerUpsert(p);
  await db.execute(sql, values);
}

export async function deleteProvider(
  db: Awaited<ReturnType<typeof Database.load>>,
  id: string
): Promise<void> {
  // Delete the dependent model rows explicitly rather than relying on the
  // declared `ON DELETE CASCADE`: whether SQLite enforces it depends on a
  // per-connection `PRAGMA foreign_keys`, which nothing in this app sets — it
  // is whatever the driver happens to default to. Doing it here makes the
  // outcome the same either way, instead of leaving orphan rows that reappear
  // on the next launch if the default ever changes.
  await db.execute("DELETE FROM models WHERE provider_id = ?", [id]);
  await db.execute("DELETE FROM providers WHERE id = ?", [id]);
}

export async function listModels(
  db: Awaited<ReturnType<typeof Database.load>>,
  providerId?: string
): Promise<Model[]> {
  const sql = providerId
    ? "SELECT * FROM models WHERE provider_id = ? ORDER BY name ASC"
    : "SELECT * FROM models ORDER BY name ASC";
  const args = providerId ? [providerId] : [];
  const rows = await db.select<Record<string, unknown>[]>(sql, args);
  // 价在这里就解析好挂上：往后每个算钱的调用点只读 `Model.fee`，没有第二条
  // 「模型 → 价」的路径可以走岔。
  return attachFees(rows.map(rowToModel), await listFeeGroups(db));
}

/**
 * 这一行的价从哪里来，决定 `fee_migrated` 写什么：
 * - `local`：本机新代码手里的模型（抽屉、探测回写、渠道合并）。绑了组就盖章；
 *   **没绑组时沿用这一行原来的标记**——启动时的迁移万一没跑完（它失败只 warn），
 *   库里还有没搬的行，这时一次保存不能替它盖章，否则旧价再也归不了组、从此按
 *   0 计。新行没有原来的标记，读作 NULL：新建模型的旧价列全是 0，迁移只盖章。
 * - `restored`：v3 备份包里的模型。绑没绑组都是源机器上决定过的，盖章——
 *   新机器上没有这一行，「沿用」会读成 NULL，一个在源机器上主动不绑的模型
 *   就会被迁移按旧价绑回去。
 * - `legacy`：只有旧的 `price_*` 列可信（v2 及更早的备份包），强制 NULL，
 *   让迁移按旧价归组——和老机器升上来是同一条路。
 */
type ModelPricing = "local" | "restored" | "legacy";

/**
 * `INSERT OR REPLACE` 是先删旧行再插新行，列清单里没有的列一律回到默认值。
 * `fee_migrated` 没有默认值，所以它**必须在列清单里**：漏掉它，每写一次模型
 * 行（抽屉保存、渠道合并、配置还原）标记就被清回 NULL，下次启动迁移把这行
 * 当成老版本留下的，按从不清零的旧价列重新归组——改过价的组长出重复组，
 * 主动解绑的模型被绑回去。
 *
 * `pricing` 是必填的：`.map(modelUpsert)` 会把下标塞进第二个参数，必填加
 * 字面量联合让编译器当场点名，每个调用方都得想清楚这一行算哪一种。
 */
export function modelUpsert(m: Model, pricing: ModelPricing): SqlStatement {
  // 沿用原来的标记要在 SQL 里读：REPLACE 删旧行之前，VALUES 里的子查询已经
  // 求值（sqlite3 实测），而调用方手里的 `Model` 不带这个库内标记。
  const keep = pricing === "local" && !m.feeGroupId;
  return {
    sql: `INSERT OR REPLACE INTO models
      (id, provider_id, model_id, name, type, price_in, price_cached_in, price_out, enabled, prefix, context_size, max_output, probed_at, price_per_image, caps, reasoning_effort, thinking_category, thinking_budget, server_tools, pdf_input, temperature, translate_format, structured_output, probed_context_size, probed_max_output, asr_format, price_per_second, text_verbosity, vl_high_resolution, video_input, video_fps, active_route, routes, fee_group_id, relay_upstream, retrieval, fee_migrated)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${keep ? "(SELECT fee_migrated FROM models WHERE id = ?)" : "?"})`,
    // The flat columns are the current route's (lib/ai/routes.ts), which is
    // also all an older build reads; the other routes ride in `routes`.
    values: [m.id, m.providerId, m.modelId, m.name, m.type, m.priceIn, m.priceCachedIn, m.priceOut, m.enabled ? 1 : 0, m.prefix ?? null, m.contextSize ?? null, m.maxOutput ?? null, m.probedAt ?? null, m.pricePerImage ?? null, m.caps ? JSON.stringify(m.caps) : null, m.reasoningEffort ?? null, m.thinkingCategory ?? null, m.thinkingBudget ?? null, m.serverTools?.length ? JSON.stringify(m.serverTools) : null, m.pdfInput ? 1 : null, m.temperature ?? null, m.translateFormat ?? null, m.structuredOutput ?? null, m.probedContextSize ?? null, m.probedMaxOutput ?? null, m.asrFormat ?? null, m.pricePerSecond ?? null, m.textVerbosity ?? null, m.vlHighResolution ? 1 : null, m.videoInput ? 1 : null, m.videoFps ?? null, m.activeRoute ?? null, m.routes && Object.keys(m.routes).length ? JSON.stringify(m.routes) : null, m.feeGroupId ?? null, m.relayUpstream ?? null, m.retrieval ? JSON.stringify(m.retrieval) : null, keep ? m.id : pricing === "legacy" ? null : 1],
  };
}

export async function saveModel(
  db: Awaited<ReturnType<typeof Database.load>>,
  m: Model
): Promise<void> {
  // 抽屉、探测回写、新增：本机新代码手里的 `Model`。
  const { sql, values } = modelUpsert(m, "local");
  await db.execute(sql, values);
}

export async function deleteModel(
  db: Awaited<ReturnType<typeof Database.load>>,
  id: string
): Promise<void> {
  await db.execute("DELETE FROM models WHERE id = ?", [id]);
}

export async function listPrompts(
  db: Awaited<ReturnType<typeof Database.load>>
): Promise<Prompt[]> {
  const rows = await db.select<Record<string, unknown>[]>(
    "SELECT id, name, content, scene, grp, use_count, last_used_at FROM prompts ORDER BY name ASC"
  );
  return rows.map((r) => ({
    id: r.id as string,
    name: r.name as string,
    content: r.content as string,
    scene: r.scene as string,
    group: (r.grp as string | null) ?? "",
    useCount: (r.use_count as number | null) ?? 0,
    lastUsedAt: (r.last_used_at as number | null) ?? 0,
  }));
}

export function promptUpsert(p: Prompt): SqlStatement {
  return {
    sql: `INSERT OR REPLACE INTO prompts (id, name, content, scene, grp, use_count, last_used_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
    values: [p.id, p.name, p.content, p.scene, p.group ?? "", p.useCount ?? 0, p.lastUsedAt ?? 0],
  };
}

export async function savePrompt(
  db: Awaited<ReturnType<typeof Database.load>>,
  p: Prompt
): Promise<void> {
  const { sql, values } = promptUpsert(p);
  await db.execute(sql, values);
}

export async function deletePrompt(
  db: Awaited<ReturnType<typeof Database.load>>,
  id: string
): Promise<void> {
  await db.execute("DELETE FROM prompts WHERE id = ?", [id]);
}

function rowToModel(r: Record<string, unknown>): Model {
  return normalizeModelIdentity({
    id: r.id as string,
    providerId: r.provider_id as string,
    modelId: r.model_id as string,
    name: r.name as string,
    type: parseModelType(r.type),
    priceIn: r.price_in as number,
    priceCachedIn: r.price_cached_in as number,
    priceOut: r.price_out as number,
    enabled: (r.enabled as number) === 1,
    prefix: (r.prefix as string | null) ?? undefined,
    contextSize: (r.context_size as number | null) ?? undefined,
    maxOutput: (r.max_output as number | null) ?? undefined,
    // Absent unless a real number is stored — see Model.temperature on why 0
    // must survive as a value rather than collapsing into "unset".
    temperature: typeof r.temperature === "number" ? r.temperature : undefined,
    probedAt: (r.probed_at as number | null) ?? undefined,
    probedContextSize: typeof r.probed_context_size === "number" ? r.probed_context_size : undefined,
    probedMaxOutput: typeof r.probed_max_output === "number" ? r.probed_max_output : undefined,
    pricePerImage: (r.price_per_image as number | null) ?? undefined,
    caps: parseImageCaps(r.caps),
    reasoningEffort: parseReasoningEffort(r.reasoning_effort),
    thinkingCategory: parseThinkingCategory(r.thinking_category),
    thinkingBudget: typeof r.thinking_budget === "number" ? r.thinking_budget : undefined,
    serverTools: parseServerTools(r.server_tools),
    // Absent for anything but an explicit 1 — the column is free-typed like
    // the rest, and "no declaration" must stay one representation.
    pdfInput: r.pdf_input === 1 ? true : undefined,
    vlHighResolution: r.vl_high_resolution === 1 ? true : undefined,
    videoInput: r.video_input === 1 ? true : undefined,
    videoFps: clampVideoFps(r.video_fps),
    textVerbosity: parseTextVerbosity(r.text_verbosity),
    translateFormat: parseTranslateFormat(r.translate_format),
    structuredOutput: parseStructuredOutputMode(r.structured_output),
    asrFormat: parseAsrFormat(r.asr_format),
    retrieval: parseRetrievalConfig(r.retrieval),
    pricePerSecond: typeof r.price_per_second === "number" ? r.price_per_second : undefined,
    feeGroupId: typeof r.fee_group_id === "string" && r.fee_group_id ? r.fee_group_id : undefined,
    activeRoute: parseRouteFamily(r.active_route),
    routes: parseRouteProfiles(r.routes),
    relayUpstream: parseRelayUpstreamChoice(r.relay_upstream),
  });
}

/**
 * Every type, in the order the drawer's chips and the list filter show them.
 * One list: the drawer, the filter and both readers (this file, configTransfer)
 * used to keep their own copies, and a type added to one of four is a row that
 * saves fine and reads back as "text".
 */
export const MODEL_TYPES: readonly ModelType[] = ["text", "multimodal", "vision", "image", "video", "asr", "embedding", "rerank"];

/**
 * Narrow a stored `type` to the union instead of asserting it, for the same
 * reason `parseApiStandard` exists next door: the column is free text, and an
 * unrecognised value made the model vanish from *both* the text and the image
 * pickers with nothing on screen to say why. "text" is where a model with no
 * declared type belonged before the column existed.
 *
 * An older build reading a newer row therefore sees `vision` as `text` (it
 * loses image input until retyped) and `asr` as `text` — which stays out of the
 * chat pickers there anyway, because that build still keys on `asrFormat`.
 */
export function parseModelType(raw: unknown): ModelType {
  return MODEL_TYPES.includes(raw as ModelType) ? (raw as ModelType) : "text";
}

/** Every declared format, for the settings drawer to render. */
export const TRANSLATE_FORMATS: readonly TranslateFormat[] = ["sakura"];

/**
 * Narrow a stored `translate_format`, same as `parseModelType` next door — but
 * the fallback is the opposite direction. An unrecognised value must read as
 * "not a translation model", never as a guess: getting it wrong the other way
 * would silently exclude an ordinary model from every picker in the app.
 */
export function parseTranslateFormat(raw: unknown): TranslateFormat | undefined {
  return TRANSLATE_FORMATS.includes(raw as TranslateFormat) ? (raw as TranslateFormat) : undefined;
}

/**
 * Same direction as `parseTranslateFormat`: an unrecognised value must read as
 * "not a transcription model" — wrong that way it becomes a usable ordinary
 * model, wrong the other way it vanishes from every picker.
 */
export function parseAsrFormat(raw: unknown): AsrFormat | undefined {
  return ASR_FORMATS.includes(raw as AsrFormat) ? (raw as AsrFormat) : undefined;
}

/**
 * The values this build can honour. Records rather than arrays so that adding a
 * member to either union fails `tsc` here until it is listed — an unlisted value
 * would otherwise be dropped from every stored model the day it ships.
 */
const IMAGE_ROUTES: Record<ImageRoute, true> = {
  "images-api": true, chat: true, gemini: true, dashscope: true, comfyui: true, ark: true, responses: true, minimax: true, midjourney: true,
};
const IMAGE_DIALECT_IDS: Record<ImageDialect, true> = {
  generic: true, "nanobanana-3": true, "nanobanana-2": true, nanobanana: true, "gpt-image-2": true, "gpt-image-2.5": true, "grok-imagine": true, "wan2.7": true, "qwen-image": true,
  "seedream-5-pro": true, "seedream-5-lite": true, "seedream-4": true,
};

const listed = (table: object, v: unknown): boolean =>
  typeof v === "string" && Object.prototype.hasOwnProperty.call(table, v);

/**
 * Narrow an image model's `caps` — the stored JSON text, or the object a backup
 * carries — field by field. Shared by the DB read and `parseConfigBundle`.
 *
 * Every consumer reads these fields without a second check (`caps.sizes.join`
 * in the model drawer, `.map` in the image modal, `comfy.workflow` parsed as
 * text), so a cast here turned a hand-edited backup into a crash on a page far
 * from the restore. A field this build cannot read degrades to absent on its
 * own; nothing readable at all → no caps. See config-backup-plan.md §5.5.
 */
export function parseImageCaps(raw: unknown): ImageCaps | undefined {
  let value = raw;
  if (typeof raw === "string") {
    if (!raw) return undefined;
    try {
      value = JSON.parse(raw) as unknown;
    } catch {
      return undefined;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const r = value as Record<string, unknown>;

  const caps: ImageCaps = { ...parseImageOutputCaps(r), ...(parseImageOptions(r.options) ? { options: parseImageOptions(r.options) } : {}) };
  if (typeof r.edit === "boolean") caps.edit = r.edit;
  if (listed(IMAGE_DIALECT_IDS, r.dialect)) caps.dialect = r.dialect as ImageDialect;
  // An empty list is kept: it means "send no size", which absent does not.
  if (Array.isArray(r.sizes)) {
    caps.sizes = r.sizes.filter((s): s is string => typeof s === "string" && s.length > 0);
  }
  if (typeof r.maxRefs === "number" && Number.isInteger(r.maxRefs) && r.maxRefs > 0) {
    caps.maxRefs = r.maxRefs;
  }
  if (listed(IMAGE_ROUTES, r.route)) caps.route = r.route as ImageRoute;
  if (typeof r.asyncTask === "boolean") caps.asyncTask = r.asyncTask;
  const comfy = r.comfy as Record<string, unknown> | null | undefined;
  if (comfy && typeof comfy === "object" && typeof comfy.workflow === "string") {
    caps.comfy = { workflow: comfy.workflow };
  }
  return Object.keys(caps).length ? caps : undefined;
}
