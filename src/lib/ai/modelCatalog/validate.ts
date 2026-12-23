import type { ModelType } from "../configDb";
import type { ImageDialect } from "../imageDialects";
import type { ReasoningEffort, ThinkingCategoryId } from "../reasoning";
import type { ServerToolId } from "../serverTools";
import type { ImageRoute, ProtocolFamily } from "../types";
import type {
  EffortCategory,
  EffortFamily,
  ImageThinkingLevel,
  MatchRule,
  Modality,
  ModelConfigProblem,
  ModelDefaultsSpec,
  ModelImageSpec,
  ModelLimitsSpec,
  ModelModalitiesSpec,
  ModelPackFile,
  ModelPackMeta,
  ModelProtocolOverrideSpec,
  ModelSamplingSpec,
  ModelSpec,
  ModelThinkingSpec,
  ModelToolsSpec,
  PrefillOnlyField,
  ThinkingMode,
} from "./types";

const SAFE_PACK_ID = /^[a-z0-9][a-z0-9._-]*$/;

const MODALITIES = new Set<string>(["text", "image", "video", "audio", "pdf"] satisfies Modality[]);
const MODEL_TYPES = new Set<string>([
  "text", "multimodal", "vision", "image", "video", "asr", "embedding", "rerank",
] satisfies ModelType[]);
const REASONING_EFFORTS = new Set<string>([
  "default", "off", "minimal", "low", "medium", "high", "xhigh", "max",
] satisfies ReasoningEffort[]);
const EFFORT_FAMILIES = new Set<string>(["openai", "anthropic", "gemini"] satisfies EffortFamily[]);
const EFFORT_CATEGORIES = new Set<string>(["deepseek", "qwen-effort", "doubao"] satisfies EffortCategory[]);
const THINKING_MODES = new Set<string>(["none", "optional", "required", "budget", "switch"] satisfies ThinkingMode[]);
const OFF_SPELLINGS = new Set<string>(["disable", "lowest"]);
const PREFILL_ONLY_FIELDS = new Set<string>(["contextSize", "maxOutput"] satisfies PrefillOnlyField[]);
const PROTOCOL_FAMILIES = new Set<string>([
  "openai", "responses", "gemini", "gemini_interactions", "anthropic", "dashscope",
] satisfies ProtocolFamily[]);
const THINKING_CATEGORIES = new Set<string>([
  "off",
  "openai-generic", "deepseek", "qwen-budget", "qwen-effort", "glm", "glm-effort", "glm-switch", "doubao",
  "qwen4-chat", "qwen4-responses", "qwen4-anthropic",
  "responses-effort",
  "gemini3",
  "gemini-interactions",
  "claude-adaptive", "claude-budget", "minimax", "doubao-switch",
] satisfies ThinkingCategoryId[]);
const SERVER_TOOLS = new Set<string>([
  "web_search", "web_extractor", "web_search_image", "image_search", "code_interpreter",
] satisfies ServerToolId[]);
const IMAGE_DIALECTS = new Set<string>([
  "generic", "nanobanana-3", "nanobanana-2", "nanobanana",
  "gpt-image-2", "gpt-image-2.5", "grok-imagine", "wan2.7", "qwen-image",
  "seedream-5-pro", "seedream-5-lite", "seedream-4",
] satisfies ImageDialect[]);
const IMAGE_ROUTES = new Set<string>([
  "images-api", "chat", "gemini", "dashscope", "comfyui", "ark", "responses", "minimax", "midjourney",
] satisfies ImageRoute[]);
const IMAGE_THINKING_LEVELS = new Set<string>(["minimal", "low", "medium", "high"] satisfies ImageThinkingLevel[]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

export function isSafePackId(id: string): boolean {
  return (
    id.length > 0
    && SAFE_PACK_ID.test(id)
    && !id.includes("/")
    && !id.includes("\\")
    && !id.includes("..")
    && !id.startsWith(".")
  );
}

function isPositiveInt(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && Number.isInteger(v) && v > 0;
}

function nonEmptyString(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

interface ValidationCtx {
  fileName: string;
  problems: ModelConfigProblem[];
}

function warn(ctx: ValidationCtx, code: ModelConfigProblem["code"], field: string, detail?: string, entryId?: string): void {
  ctx.problems.push({ code, fileName: ctx.fileName, ...(entryId ? { modelId: entryId } : {}), field, ...(detail ? { detail } : {}), fatal: false });
}

function parseEnum<T extends string>(ctx: ValidationCtx, v: unknown, allowed: Set<string>, field: string, entryId?: string): T | undefined {
  if (typeof v === "string" && allowed.has(v)) return v as T;
  warn(ctx, "invalid-enum", field, String(v), entryId);
  return undefined;
}

function parseEnumArray<T extends string>(ctx: ValidationCtx, v: unknown, allowed: Set<string>, field: string, entryId?: string): T[] | undefined {
  if (!Array.isArray(v)) {
    warn(ctx, "invalid-field", field, "expected array", entryId);
    return undefined;
  }
  const out: T[] = [];
  for (let i = 0; i < v.length; i++) {
    const item = v[i];
    if (typeof item === "string" && allowed.has(item)) {
      if (!out.includes(item as T)) out.push(item as T);
    } else {
      warn(ctx, "invalid-enum", `${field}[${i}]`, String(item), entryId);
    }
  }
  return out;
}

function parseStringArray(ctx: ValidationCtx, v: unknown, field: string, entryId?: string): string[] | undefined {
  if (!Array.isArray(v)) {
    warn(ctx, "invalid-field", field, "expected array", entryId);
    return undefined;
  }
  const out: string[] = [];
  for (let i = 0; i < v.length; i++) {
    const s = nonEmptyString(v[i]);
    if (s) {
      if (!out.includes(s)) out.push(s);
    } else {
      warn(ctx, "invalid-field", `${field}[${i}]`, "expected non-empty string", entryId);
    }
  }
  return out;
}

function parseBool(ctx: ValidationCtx, v: unknown, field: string, entryId?: string): boolean | undefined {
  if (typeof v === "boolean") return v;
  warn(ctx, "invalid-field", field, "expected boolean", entryId);
  return undefined;
}

function parseLimit(ctx: ValidationCtx, v: unknown, field: string, entryId?: string): number | undefined {
  if (isPositiveInt(v)) return v;
  warn(ctx, "invalid-limit", field, String(v), entryId);
  return undefined;
}

function parseModalities(ctx: ValidationCtx, raw: unknown, prefix: string, entryId?: string): ModelModalitiesSpec | undefined {
  if (!isRecord(raw)) {
    warn(ctx, "invalid-field", prefix, "expected object", entryId);
    return undefined;
  }
  const out: ModelModalitiesSpec = {};
  if (raw.input !== undefined) {
    const v = parseEnumArray<Modality>(ctx, raw.input, MODALITIES, `${prefix}.input`, entryId);
    if (v !== undefined) out.input = v;
  }
  if (raw.output !== undefined) {
    const v = parseEnumArray<Modality>(ctx, raw.output, MODALITIES, `${prefix}.output`, entryId);
    if (v !== undefined) out.output = v;
  }
  return Object.keys(out).length ? out : undefined;
}

function parseLimits(ctx: ValidationCtx, raw: unknown, prefix: string, entryId?: string): ModelLimitsSpec | undefined {
  if (!isRecord(raw)) {
    warn(ctx, "invalid-field", prefix, "expected object", entryId);
    return undefined;
  }
  const out: ModelLimitsSpec = {};
  if (raw.contextSize !== undefined) {
    const v = parseLimit(ctx, raw.contextSize, `${prefix}.contextSize`, entryId);
    if (v !== undefined) out.contextSize = v;
  }
  if (raw.maxOutput !== undefined) {
    const v = parseLimit(ctx, raw.maxOutput, `${prefix}.maxOutput`, entryId);
    if (v !== undefined) out.maxOutput = v;
  }
  if (raw.readTimeoutMs !== undefined) {
    const v = parseLimit(ctx, raw.readTimeoutMs, `${prefix}.readTimeoutMs`, entryId);
    if (v !== undefined) out.readTimeoutMs = v;
  }
  if (raw.prefillOnly !== undefined) {
    if (typeof raw.prefillOnly === "boolean") {
      out.prefillOnly = raw.prefillOnly;
    } else if (Array.isArray(raw.prefillOnly)) {
      const fields = parseEnumArray<PrefillOnlyField>(ctx, raw.prefillOnly, PREFILL_ONLY_FIELDS, `${prefix}.prefillOnly`, entryId);
      if (fields !== undefined) out.prefillOnly = fields;
    } else {
      warn(ctx, "invalid-field", `${prefix}.prefillOnly`, "expected boolean or array", entryId);
    }
  }
  return Object.keys(out).length ? out : undefined;
}

function parseThinking(ctx: ValidationCtx, raw: unknown, prefix: string, entryId?: string): ModelThinkingSpec | undefined {
  if (!isRecord(raw)) {
    warn(ctx, "invalid-field", prefix, "expected object", entryId);
    return undefined;
  }
  const out: ModelThinkingSpec = {};
  if (raw.mode !== undefined) {
    const v = parseEnum<ThinkingMode>(ctx, raw.mode, THINKING_MODES, `${prefix}.mode`, entryId);
    if (v !== undefined) out.mode = v;
  }
  if (raw.effortFamily !== undefined) {
    const v = parseEnum<EffortFamily>(ctx, raw.effortFamily, EFFORT_FAMILIES, `${prefix}.effortFamily`, entryId);
    if (v !== undefined) out.effortFamily = v;
  }
  if (raw.effortCategory !== undefined) {
    const v = parseEnum<EffortCategory>(ctx, raw.effortCategory, EFFORT_CATEGORIES, `${prefix}.effortCategory`, entryId);
    if (v !== undefined) out.effortCategory = v;
  }
  if (raw.levels !== undefined) {
    const v = parseEnumArray<ReasoningEffort>(ctx, raw.levels, REASONING_EFFORTS, `${prefix}.levels`, entryId);
    if (v !== undefined) out.levels = v;
  }
  if (raw.canDisable !== undefined) {
    const v = parseBool(ctx, raw.canDisable, `${prefix}.canDisable`, entryId);
    if (v !== undefined) out.canDisable = v;
  }
  if (raw.offSpelling !== undefined) {
    const v = parseEnum<"disable" | "lowest">(ctx, raw.offSpelling, OFF_SPELLINGS, `${prefix}.offSpelling`, entryId);
    if (v !== undefined) out.offSpelling = v;
  }
  if (raw.wireMap !== undefined) {
    if (!isRecord(raw.wireMap)) {
      warn(ctx, "invalid-field", `${prefix}.wireMap`, "expected object", entryId);
    } else {
      const wm: Partial<Record<ReasoningEffort, string>> = {};
      for (const [k, val] of Object.entries(raw.wireMap)) {
        if (!REASONING_EFFORTS.has(k)) {
          warn(ctx, "invalid-enum", `${prefix}.wireMap.${k}`, k, entryId);
          continue;
        }
        if (typeof val !== "string" || !val.trim()) {
          warn(ctx, "invalid-field", `${prefix}.wireMap.${k}`, "expected non-empty string", entryId);
          continue;
        }
        wm[k as ReasoningEffort] = val;
      }
      if (Object.keys(wm).length) out.wireMap = wm;
    }
  }
  if (raw.maxBudget !== undefined) {
    const v = parseLimit(ctx, raw.maxBudget, `${prefix}.maxBudget`, entryId);
    if (v !== undefined) out.maxBudget = v;
  }
  if (raw.encryptableReasoning !== undefined) {
    const v = parseBool(ctx, raw.encryptableReasoning, `${prefix}.encryptableReasoning`, entryId);
    if (v !== undefined) out.encryptableReasoning = v;
  }
  if (raw.nativeProtocols !== undefined) {
    const v = parseEnumArray<ProtocolFamily>(ctx, raw.nativeProtocols, PROTOCOL_FAMILIES, `${prefix}.nativeProtocols`, entryId);
    if (v !== undefined) out.nativeProtocols = v;
  }
  if (raw.categoryByProtocol !== undefined) {
    if (!isRecord(raw.categoryByProtocol)) {
      warn(ctx, "invalid-field", `${prefix}.categoryByProtocol`, "expected object", entryId);
    } else {
      const map: Partial<Record<ProtocolFamily, ThinkingCategoryId>> = {};
      for (const [proto, cat] of Object.entries(raw.categoryByProtocol)) {
        if (!PROTOCOL_FAMILIES.has(proto)) {
          warn(ctx, "invalid-enum", `${prefix}.categoryByProtocol.${proto}`, proto, entryId);
          continue;
        }
        const parsedCat = parseEnum<ThinkingCategoryId>(ctx, cat, THINKING_CATEGORIES, `${prefix}.categoryByProtocol.${proto}`, entryId);
        if (parsedCat !== undefined) map[proto as ProtocolFamily] = parsedCat;
      }
      if (Object.keys(map).length) out.categoryByProtocol = map;
    }
  }
  if (raw.categoryPrefix !== undefined) {
    const v = nonEmptyString(raw.categoryPrefix);
    if (v) out.categoryPrefix = v;
    else warn(ctx, "invalid-field", `${prefix}.categoryPrefix`, "expected non-empty string", entryId);
  }
  return Object.keys(out).length ? out : undefined;
}

function parseTools(ctx: ValidationCtx, raw: unknown, prefix: string, entryId?: string): ModelToolsSpec | undefined {
  if (!isRecord(raw)) {
    warn(ctx, "invalid-field", prefix, "expected object", entryId);
    return undefined;
  }
  const out: ModelToolsSpec = {};
  for (const key of ["functionCalling", "forcedToolChoice", "effortWithTools", "strictJsonSchema"] as const) {
    if (raw[key] !== undefined) {
      const v = parseBool(ctx, raw[key], `${prefix}.${key}`, entryId);
      if (v !== undefined) out[key] = v;
    }
  }
  if (raw.serverTools !== undefined) {
    const v = parseEnumArray<ServerToolId>(ctx, raw.serverTools, SERVER_TOOLS, `${prefix}.serverTools`, entryId);
    if (v !== undefined) out.serverTools = v;
  }
  return Object.keys(out).length ? out : undefined;
}

function parseSampling(ctx: ValidationCtx, raw: unknown, prefix: string, entryId?: string): ModelSamplingSpec | undefined {
  if (!isRecord(raw)) {
    warn(ctx, "invalid-field", prefix, "expected object", entryId);
    return undefined;
  }
  const out: ModelSamplingSpec = {};
  for (const key of ["temperature", "samplingWithReasoning", "textVerbosity"] as const) {
    if (raw[key] !== undefined) {
      const v = parseBool(ctx, raw[key], `${prefix}.${key}`, entryId);
      if (v !== undefined) out[key] = v;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

function parseImage(ctx: ValidationCtx, raw: unknown, prefix: string, entryId?: string): ModelImageSpec | undefined {
  if (!isRecord(raw)) {
    warn(ctx, "invalid-field", prefix, "expected object", entryId);
    return undefined;
  }
  const out: ModelImageSpec = {};
  if (raw.dialect !== undefined) {
    const v = parseEnum<ImageDialect>(ctx, raw.dialect, IMAGE_DIALECTS, `${prefix}.dialect`, entryId);
    if (v !== undefined) out.dialect = v;
  }
  if (raw.route !== undefined) {
    const v = parseEnum<ImageRoute>(ctx, raw.route, IMAGE_ROUTES, `${prefix}.route`, entryId);
    if (v !== undefined) out.route = v;
  }
  if (raw.edit !== undefined) {
    const v = parseBool(ctx, raw.edit, `${prefix}.edit`, entryId);
    if (v !== undefined) out.edit = v;
  }
  if (raw.maxRefs !== undefined) {
    const v = parseLimit(ctx, raw.maxRefs, `${prefix}.maxRefs`, entryId);
    if (v !== undefined) out.maxRefs = v;
  }
  if (raw.thinkingLevels !== undefined) {
    const v = parseEnumArray<ImageThinkingLevel>(ctx, raw.thinkingLevels, IMAGE_THINKING_LEVELS, `${prefix}.thinkingLevels`, entryId);
    if (v !== undefined) out.thinkingLevels = v;
  }
  return Object.keys(out).length ? out : undefined;
}

function parseByProtocol(
  ctx: ValidationCtx,
  raw: unknown,
  prefix: string,
  entryId?: string,
): Partial<Record<ProtocolFamily, ModelProtocolOverrideSpec>> | undefined {
  if (!isRecord(raw)) {
    warn(ctx, "invalid-field", prefix, "expected object", entryId);
    return undefined;
  }
  const out: Partial<Record<ProtocolFamily, ModelProtocolOverrideSpec>> = {};
  for (const [proto, val] of Object.entries(raw)) {
    if (!PROTOCOL_FAMILIES.has(proto)) {
      warn(ctx, "invalid-enum", `${prefix}.${proto}`, proto, entryId);
      continue;
    }
    if (!isRecord(val)) {
      warn(ctx, "invalid-field", `${prefix}.${proto}`, "expected object", entryId);
      continue;
    }
    const entry: ModelProtocolOverrideSpec = {};
    if (val.limits !== undefined) {
      if (!isRecord(val.limits)) {
        warn(ctx, "invalid-field", `${prefix}.${proto}.limits`, "expected object", entryId);
      } else {
        const lim: NonNullable<ModelProtocolOverrideSpec["limits"]> = {};
        if (val.limits.maxOutput !== undefined) {
          const n = parseLimit(ctx, val.limits.maxOutput, `${prefix}.${proto}.limits.maxOutput`, entryId);
          if (n !== undefined) lim.maxOutput = n;
        }
        if (val.limits.readTimeoutMs !== undefined) {
          const n = parseLimit(ctx, val.limits.readTimeoutMs, `${prefix}.${proto}.limits.readTimeoutMs`, entryId);
          if (n !== undefined) lim.readTimeoutMs = n;
        }
        if (Object.keys(lim).length) entry.limits = lim;
      }
    }
    if (val.sampling !== undefined) {
      if (!isRecord(val.sampling)) {
        warn(ctx, "invalid-field", `${prefix}.${proto}.sampling`, "expected object", entryId);
      } else if (val.sampling.temperature !== undefined) {
        const b = parseBool(ctx, val.sampling.temperature, `${prefix}.${proto}.sampling.temperature`, entryId);
        if (b !== undefined) entry.sampling = { temperature: b };
      }
    }
    if (val.thinking !== undefined) {
      if (!isRecord(val.thinking)) {
        warn(ctx, "invalid-field", `${prefix}.${proto}.thinking`, "expected object", entryId);
      } else if (val.thinking.category !== undefined) {
        const cat = parseEnum<ThinkingCategoryId>(ctx, val.thinking.category, THINKING_CATEGORIES, `${prefix}.${proto}.thinking.category`, entryId);
        if (cat !== undefined) entry.thinking = { category: cat };
      }
    }
    if (Object.keys(entry).length) out[proto as ProtocolFamily] = entry;
  }
  return Object.keys(out).length ? out : undefined;
}

function parseMatchRule(ctx: ValidationCtx, raw: unknown, prefix: string, entryId?: string): MatchRule | undefined {
  if (!isRecord(raw)) {
    warn(ctx, "invalid-field", prefix, "expected object", entryId);
    return undefined;
  }
  const out: MatchRule = {};
  for (const key of ["exact", "boundaryPrefix", "prefix", "contains"] as const) {
    if (raw[key] !== undefined) {
      const arr = parseStringArray(ctx, raw[key], `${prefix}.${key}`, entryId);
      if (arr && arr.length > 0) out[key] = arr.map((s) => s.toLowerCase());
    }
  }
  const hasAny =
    (out.exact?.length ?? 0) > 0
    || (out.boundaryPrefix?.length ?? 0) > 0
    || (out.prefix?.length ?? 0) > 0
    || (out.contains?.length ?? 0) > 0;
  if (!hasAny) {
    warn(ctx, "empty-match", prefix, "no valid matcher values", entryId);
    return undefined;
  }
  return out;
}

function parseDefaults(ctx: ValidationCtx, raw: unknown, prefix: string, entryId?: string): ModelDefaultsSpec {
  const out: ModelDefaultsSpec = {};
  if (!isRecord(raw)) return out;
  if (raw.type !== undefined) {
    const v = parseEnum<ModelType>(ctx, raw.type, MODEL_TYPES, `${prefix}.type`, entryId);
    if (v !== undefined) out.type = v;
  }
  if (raw.modalities !== undefined) {
    const v = parseModalities(ctx, raw.modalities, `${prefix}.modalities`, entryId);
    if (v) out.modalities = v;
  }
  if (raw.limits !== undefined) {
    const v = parseLimits(ctx, raw.limits, `${prefix}.limits`, entryId);
    if (v) out.limits = v;
  }
  if (raw.thinking !== undefined) {
    const v = parseThinking(ctx, raw.thinking, `${prefix}.thinking`, entryId);
    if (v) out.thinking = v;
  }
  if (raw.tools !== undefined) {
    const v = parseTools(ctx, raw.tools, `${prefix}.tools`, entryId);
    if (v) out.tools = v;
  }
  if (raw.sampling !== undefined) {
    const v = parseSampling(ctx, raw.sampling, `${prefix}.sampling`, entryId);
    if (v) out.sampling = v;
  }
  if (raw.image !== undefined) {
    const v = parseImage(ctx, raw.image, `${prefix}.image`, entryId);
    if (v) out.image = v;
  }
  if (raw.byProtocol !== undefined) {
    const v = parseByProtocol(ctx, raw.byProtocol, `${prefix}.byProtocol`, entryId);
    if (v) out.byProtocol = v;
  }
  return out;
}

function parseModelSpec(ctx: ValidationCtx, raw: unknown, fieldPath: string, isFallback: boolean): ModelSpec | null {
  if (!isRecord(raw)) {
    warn(ctx, "invalid-model-entry", fieldPath, "expected object");
    return null;
  }
  const rawId = nonEmptyString(raw.id);
  if (!rawId) {
    warn(ctx, "invalid-model-entry", `${fieldPath}.id`, "missing or empty id");
    return null;
  }
  const id = rawId.toLowerCase();
  const base = parseDefaults(ctx, raw, fieldPath, id);
  const spec: ModelSpec = { id, ...base };
  if (raw.name !== undefined) {
    if (typeof raw.name === "string") {
      const trimmed = raw.name.trim();
      if (trimmed) spec.name = trimmed;
    } else {
      warn(ctx, "invalid-field", `${fieldPath}.name`, "expected string", id);
    }
  }
  if (raw.aliases !== undefined) {
    const aliases = parseStringArray(ctx, raw.aliases, `${fieldPath}.aliases`, id);
    if (aliases) spec.aliases = aliases.map((s) => s.toLowerCase());
  }
  if (raw.preset !== undefined) {
    const b = parseBool(ctx, raw.preset, `${fieldPath}.preset`, id);
    if (b !== undefined) spec.preset = b;
  } else if (isFallback) {
    spec.preset = false;
  }
  if (raw.match !== undefined) {
    const match = parseMatchRule(ctx, raw.match, `${fieldPath}.match`, id);
    if (match) spec.match = match;
  }
  return spec;
}

function parsePackMeta(ctx: ValidationCtx, raw: unknown): ModelPackMeta | null {
  if (!isRecord(raw)) {
    ctx.problems.push({ code: "missing-pack-meta", fileName: ctx.fileName, field: "pack", fatal: true });
    return null;
  }
  const id = nonEmptyString(raw.id);
  if (!id || !isSafePackId(id)) {
    ctx.problems.push({
      code: "invalid-pack-id",
      fileName: ctx.fileName,
      field: "pack.id",
      detail: id ?? "",
      fatal: true,
    });
    return null;
  }
  const vendor = nonEmptyString(raw.vendor);
  const name = nonEmptyString(raw.name);
  const version = nonEmptyString(raw.version);
  if (!vendor || !name || !version) {
    ctx.problems.push({
      code: "missing-pack-meta",
      fileName: ctx.fileName,
      field: !vendor ? "pack.vendor" : !name ? "pack.name" : "pack.version",
      fatal: true,
    });
    return null;
  }
  const meta: ModelPackMeta = { id, vendor, name, version };
  const family = nonEmptyString(raw.family);
  if (family) meta.family = family;
  if (raw.desc !== undefined) {
    if (isRecord(raw.desc) && typeof raw.desc.zh === "string" && typeof raw.desc.en === "string") {
      meta.desc = { zh: raw.desc.zh, en: raw.desc.en };
    } else {
      warn(ctx, "invalid-field", "pack.desc", "expected { zh, en }");
    }
  }
  const author = nonEmptyString(raw.author);
  if (author) meta.author = author;
  const checkedAt = nonEmptyString(raw.checkedAt);
  if (checkedAt) meta.checkedAt = checkedAt;
  const docsUrl = nonEmptyString(raw.docsUrl);
  if (docsUrl) meta.docsUrl = docsUrl;
  return meta;
}

export function validateModelPackText(
  raw: string,
  fileName: string,
): { pack: ModelPackFile | null; problems: ModelConfigProblem[] } {
  const ctx: ValidationCtx = { fileName, problems: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    ctx.problems.push({
      code: "invalid-json",
      fileName,
      detail: e instanceof Error ? e.message : String(e),
      fatal: true,
    });
    return { pack: null, problems: ctx.problems };
  }
  if (!isRecord(parsed) || parsed.schemaVersion !== 1) {
    ctx.problems.push({
      code: "unsupported-schema",
      fileName,
      field: "schemaVersion",
      detail: isRecord(parsed) ? String(parsed.schemaVersion) : typeof parsed,
      fatal: true,
    });
    return { pack: null, problems: ctx.problems };
  }
  const pack = parsePackMeta(ctx, parsed.pack);
  if (!pack) return { pack: null, problems: ctx.problems };

  if (!Array.isArray(parsed.models)) {
    ctx.problems.push({ code: "missing-models", fileName, field: "models", fatal: true });
    return { pack: null, problems: ctx.problems };
  }

  let defaults: ModelDefaultsSpec | undefined;
  if (parsed.defaults !== undefined) {
    if (isRecord(parsed.defaults)) {
      defaults = parseDefaults(ctx, parsed.defaults, "defaults");
    } else {
      warn(ctx, "invalid-field", "defaults", "expected object");
    }
  }

  const models: ModelSpec[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < parsed.models.length; i++) {
    const spec = parseModelSpec(ctx, parsed.models[i], `models[${i}]`, false);
    if (!spec) continue;
    if (seenIds.has(spec.id)) {
      warn(ctx, "duplicate-model-id", `models[${i}].id`, spec.id, spec.id);
      continue;
    }
    seenIds.add(spec.id);
    models.push(spec);
  }

  const familyFallback: ModelSpec[] = [];
  if (parsed.familyFallback !== undefined) {
    if (!Array.isArray(parsed.familyFallback)) {
      warn(ctx, "invalid-field", "familyFallback", "expected array");
    } else {
      for (let i = 0; i < parsed.familyFallback.length; i++) {
        const spec = parseModelSpec(ctx, parsed.familyFallback[i], `familyFallback[${i}]`, true);
        if (spec) familyFallback.push(spec);
      }
    }
  }

  return {
    pack: {
      schemaVersion: 1,
      pack,
      ...(defaults && Object.keys(defaults).length ? { defaults } : {}),
      models,
      ...(familyFallback.length ? { familyFallback } : {}),
    },
    problems: ctx.problems,
  };
}
