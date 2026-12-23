import type { ModelType } from "../configDb";
import type { ImageDialect } from "../imageDialects";
import type { ReasoningEffort, ThinkingCategory, ThinkingCategoryId } from "../reasoning";
import type { ServerToolId } from "../serverTools";
import type { ImageRoute, ProtocolFamily } from "../types";

export type ModelSource = "builtin" | "user";

export type Modality = "text" | "image" | "video" | "audio" | "pdf";

export type ImageThinkingLevel = "minimal" | "low" | "medium" | "high";

export type EffortFamily = "openai" | "anthropic" | "gemini";
export type EffortCategory = "deepseek" | "qwen-effort" | "doubao";
export type ThinkingMode = "none" | "optional" | "required" | "budget" | "switch";
export type PrefillOnlyField = "contextSize" | "maxOutput";

export interface MatchRule {
  exact?: readonly string[];
  boundaryPrefix?: readonly string[];
  prefix?: readonly string[];
  contains?: readonly string[];
}

export interface ModelModalitiesSpec {
  input?: readonly Modality[];
  output?: readonly Modality[];
}

export interface ModelLimitsSpec {
  contextSize?: number;
  maxOutput?: number;
  readTimeoutMs?: number;
  /** Keep specified limits (or both when true) as ModelDrawer prefill only, never emitting catalog facts. */
  prefillOnly?: boolean | readonly PrefillOnlyField[];
}

export interface ModelThinkingSpec {
  mode?: ThinkingMode;
  effortFamily?: EffortFamily;
  effortCategory?: EffortCategory;
  levels?: readonly ReasoningEffort[];
  canDisable?: boolean;
  offSpelling?: ThinkingCategory["offSpelling"];
  wireMap?: ThinkingCategory["effortWire"];
  maxBudget?: number;
  encryptableReasoning?: boolean;
  nativeProtocols?: readonly ProtocolFamily[];
  categoryByProtocol?: Partial<Record<ProtocolFamily, ThinkingCategoryId>>;
  categoryPrefix?: string;
}

export interface ModelToolsSpec {
  functionCalling?: boolean;
  forcedToolChoice?: boolean;
  effortWithTools?: boolean;
  strictJsonSchema?: boolean;
  serverTools?: readonly ServerToolId[];
}

export interface ModelSamplingSpec {
  temperature?: boolean;
  samplingWithReasoning?: boolean;
  textVerbosity?: boolean;
}

export interface ModelImageSpec {
  dialect?: ImageDialect;
  route?: ImageRoute;
  edit?: boolean;
  maxRefs?: number;
  thinkingLevels?: readonly ImageThinkingLevel[];
}

export interface ModelProtocolOverrideSpec {
  limits?: {
    maxOutput?: number;
    readTimeoutMs?: number;
  };
  sampling?: {
    temperature?: boolean;
  };
  thinking?: {
    category?: ThinkingCategoryId;
  };
}

export interface ModelDefaultsSpec {
  type?: ModelType;
  modalities?: ModelModalitiesSpec;
  limits?: ModelLimitsSpec;
  thinking?: ModelThinkingSpec;
  tools?: ModelToolsSpec;
  sampling?: ModelSamplingSpec;
  image?: ModelImageSpec;
  byProtocol?: Partial<Record<ProtocolFamily, ModelProtocolOverrideSpec>>;
}

export interface ModelSpec extends ModelDefaultsSpec {
  id: string;
  name?: string;
  aliases?: readonly string[];
  /** Defaults to true for entries in `models[]` and false for entries in `familyFallback[]`. */
  preset?: boolean;
  match?: MatchRule;
}

export interface ModelPackMeta {
  id: string;
  vendor: string;
  family?: string;
  name: string;
  desc?: { zh: string; en: string };
  version: string;
  author?: string;
  checkedAt?: string;
  docsUrl?: string;
}

export interface ModelPackFile {
  schemaVersion: 1;
  pack: ModelPackMeta;
  defaults?: ModelDefaultsSpec;
  models: ModelSpec[];
  familyFallback?: ModelSpec[];
}

export interface RawPackInput {
  fileName: string;
  text: string;
  readError?: string;
}

export type ModelConfigReasonCode =
  | "file-read-error"
  | "invalid-json"
  | "unsupported-schema"
  | "missing-pack-meta"
  | "invalid-pack-id"
  | "missing-models"
  | "invalid-model-entry"
  | "duplicate-model-id"
  | "invalid-field"
  | "invalid-enum"
  | "invalid-limit"
  | "empty-match";

export interface ModelConfigProblem {
  code: ModelConfigReasonCode;
  fileName: string;
  modelId?: string;
  field?: string;
  detail?: string;
  fatal: boolean;
}

/** Intrinsic catalog facts served by `catalogFact()`. */
export interface IntrinsicFacts {
  maxOutput?: number;
  /** Unified model window; route-specific measurements may override it. */
  contextSize?: number;
  strictSchemaModel?: true;
  reasons?: false;
  /** Native reasoning cannot be disabled; route measurements may override this default. */
  reasoningOff?: false;
  /** Model rejects forced tool_choice (any / tool) and accepts auto or none only. */
  forcedToolChoice?: false;
  /** Documented maximum thinking budget; only refines an existing budget control. */
  maxThinkingBudget?: number;
  /** Official effort ladder; parameter spelling remains the category's job. */
  effortProfile?: {
    family: EffortFamily;
    levels: readonly ReasoningEffort[];
    category?: EffortCategory;
    wire?: ThinkingCategory["effortWire"];
    offSpelling?: ThinkingCategory["offSpelling"];
  };
}

export interface CompiledGeminiProfile {
  /** Total generation budget across continuation hops; the default stays one hop. */
  defaultMaxOutput: number;
  readTimeoutMs: number;
  temperature: false;
}

export type CompiledMatcher =
  | { kind: "exact"; value: string; rank: 0; length: number }
  | { kind: "boundaryPrefix"; prefix: string; re: RegExp; rank: 1; length: number }
  | { kind: "prefix"; prefix: string; rank: 2; length: number }
  | { kind: "contains"; needle: string; rank: 3; length: number };

export interface CompiledCatalogRow {
  source: ModelSource;
  packId: string;
  entryId: string;
  matcher: CompiledMatcher;
  set: IntrinsicFacts;
}

export interface CompiledProtocolProfileRow {
  source: ModelSource;
  packId: string;
  entryId: string;
  protocol: ProtocolFamily;
  matcher: CompiledMatcher;
  profile: CompiledGeminiProfile;
}

export interface CompiledImageRule {
  source: ModelSource;
  packId: string;
  entryId: string;
  matcher: CompiledMatcher;
  spec: ModelImageSpec;
}

export interface CompiledModelPreset {
  id: string;
  vendor: string;
  name?: string;
  type: ModelType;
  contextSize?: number;
  maxOutput?: number;
  aliases?: readonly string[];
  imageThinking?: readonly ImageThinkingLevel[];
  thinkingCategoryByProtocol?: Partial<Record<ProtocolFamily, ThinkingCategoryId>>;
  nativeThinkingProtocols?: readonly ProtocolFamily[];
  thinkingCategoryPrefix?: string;
  packId?: string;
  source?: ModelSource;
  overridesBuiltin?: boolean;
}

export interface ModelPackSummary {
  id: string;
  fileName: string;
  vendor: string;
  family?: string;
  name: string;
  desc?: { zh: string; en: string };
  version: string;
  author?: string;
  checkedAt?: string;
  docsUrl?: string;
  source: ModelSource;
  /** True when this user pack supersedes a built-in pack or overrides one or more built-in model ids. */
  overridesBuiltin: boolean;
  /** True when this built-in pack is currently superseded by a user pack with the same pack.id. */
  supersededByUser: boolean;
  modelCount: number;
  fallbackCount: number;
  modelIds: readonly string[];
  problems: readonly ModelConfigProblem[];
  failed: boolean;
}

export interface ModelRegistry {
  readonly builtinPresets: readonly CompiledModelPreset[];
  readonly presets: readonly CompiledModelPreset[];
  readonly catalogRows: readonly CompiledCatalogRow[];
  readonly protocolProfiles: readonly CompiledProtocolProfileRow[];
  readonly imageRules: readonly CompiledImageRule[];
  readonly packs: readonly ModelPackSummary[];
  readonly problems: readonly ModelConfigProblem[];
  readonly builtinPackIds: ReadonlySet<string>;
  catalogFact<K extends keyof IntrinsicFacts>(fact: K, rawId: string): IntrinsicFacts[K] | undefined;
  findPreset(rawId: string, relay?: { prefixes?: readonly { prefix: string }[] }): CompiledModelPreset | undefined;
  findGeminiProfile(proto: ProtocolFamily, rawId: string | undefined): CompiledGeminiProfile | undefined;
  findImageSpec(rawId: string | undefined): ModelImageSpec | undefined;
}
