import { canonicalModelId } from "../capability/modelId";
import type { ProtocolFamily } from "../types";
import type {
  CompiledCatalogRow,
  CompiledGeminiProfile,
  CompiledImageRule,
  CompiledMatcher,
  CompiledModelPreset,
  CompiledProtocolProfileRow,
  IntrinsicFacts,
  MatchRule,
  ModelConfigProblem,
  ModelDefaultsSpec,
  ModelImageSpec,
  ModelPackFile,
  ModelPackSummary,
  ModelRegistry,
  ModelSource,
  ModelSpec,
  PrefillOnlyField,
  RawPackInput,
} from "./types";
import { validateModelPackText } from "./validate";

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function compileMatchers(rule: MatchRule): CompiledMatcher[] {
  const out: CompiledMatcher[] = [];
  for (const v of rule.exact ?? []) {
    const val = v.toLowerCase();
    out.push({ kind: "exact", value: val, rank: 0, length: val.length });
  }
  for (const p of rule.boundaryPrefix ?? []) {
    const pref = p.toLowerCase();
    out.push({
      kind: "boundaryPrefix",
      prefix: pref,
      re: new RegExp(`^${escapeRegExp(pref)}(?:$|[:.-])`),
      rank: 1,
      length: pref.length,
    });
  }
  for (const p of rule.prefix ?? []) {
    const pref = p.toLowerCase();
    out.push({ kind: "prefix", prefix: pref, rank: 2, length: pref.length });
  }
  for (const s of rule.contains ?? []) {
    const needle = s.toLowerCase();
    out.push({ kind: "contains", needle, rank: 3, length: needle.length });
  }
  return out;
}

export function matcherMatches(m: CompiledMatcher, key: string): boolean {
  switch (m.kind) {
    case "exact":
      return key === m.value;
    case "boundaryPrefix":
      return m.re.test(key);
    case "prefix":
      return key.startsWith(m.prefix);
    case "contains":
      return key.includes(m.needle);
  }
}

export function mergeSpec(defaults: ModelDefaultsSpec | undefined, entry: ModelSpec): ModelSpec {
  if (!defaults) return entry;
  const byProtocol: ModelSpec["byProtocol"] =
    defaults.byProtocol || entry.byProtocol
      ? { ...defaults.byProtocol }
      : undefined;
  if (byProtocol && entry.byProtocol) {
    for (const [proto, patch] of Object.entries(entry.byProtocol)) {
      if (!patch) continue;
      const p = proto as ProtocolFamily;
      const base = byProtocol[p];
      byProtocol[p] = {
        ...(base?.limits || patch.limits ? { limits: { ...base?.limits, ...patch.limits } } : {}),
        ...(base?.sampling || patch.sampling ? { sampling: { ...base?.sampling, ...patch.sampling } } : {}),
        ...(base?.thinking || patch.thinking ? { thinking: { ...base?.thinking, ...patch.thinking } } : {}),
      };
    }
  }
  return {
    ...entry,
    type: entry.type ?? defaults.type,
    ...(defaults.modalities || entry.modalities
      ? { modalities: { ...defaults.modalities, ...entry.modalities } }
      : {}),
    ...(defaults.limits || entry.limits
      ? { limits: { ...defaults.limits, ...entry.limits } }
      : {}),
    ...(defaults.thinking || entry.thinking
      ? { thinking: { ...defaults.thinking, ...entry.thinking } }
      : {}),
    ...(defaults.tools || entry.tools
      ? { tools: { ...defaults.tools, ...entry.tools } }
      : {}),
    ...(defaults.sampling || entry.sampling
      ? { sampling: { ...defaults.sampling, ...entry.sampling } }
      : {}),
    ...(defaults.image || entry.image
      ? { image: { ...defaults.image, ...entry.image } }
      : {}),
    ...(byProtocol ? { byProtocol } : {}),
  };
}

function isPrefillOnly(spec: ModelSpec, field: PrefillOnlyField): boolean {
  const po = spec.limits?.prefillOnly;
  if (po === true) return true;
  if (Array.isArray(po)) return po.includes(field);
  return false;
}

function extractIntrinsicFacts(spec: ModelSpec): IntrinsicFacts {
  const set: IntrinsicFacts = {};
  if (spec.limits?.maxOutput !== undefined && !isPrefillOnly(spec, "maxOutput")) {
    set.maxOutput = spec.limits.maxOutput;
  }
  if (spec.limits?.contextSize !== undefined && !isPrefillOnly(spec, "contextSize")) {
    set.contextSize = spec.limits.contextSize;
  }
  if (spec.tools?.strictJsonSchema === true) {
    set.strictSchemaModel = true;
  }
  if (spec.tools?.forcedToolChoice === false) {
    set.forcedToolChoice = false;
  }
  if (spec.thinking?.encryptableReasoning === false) {
    set.reasons = false;
  }
  if (spec.thinking?.canDisable === false) {
    set.reasoningOff = false;
  }
  if (spec.thinking?.maxBudget !== undefined) {
    set.maxThinkingBudget = spec.thinking.maxBudget;
  }
  if (spec.thinking?.effortFamily && spec.thinking.levels && spec.thinking.levels.length > 0) {
    const profile: NonNullable<IntrinsicFacts["effortProfile"]> = {
      family: spec.thinking.effortFamily,
      levels: spec.thinking.levels,
      ...(spec.thinking.effortCategory ? { category: spec.thinking.effortCategory } : {}),
      ...(spec.thinking.wireMap ? { wire: spec.thinking.wireMap } : {}),
      ...(spec.thinking.offSpelling ? { offSpelling: spec.thinking.offSpelling } : {}),
    };
    set.effortProfile = profile;
  }
  return set;
}

function matchersForEntry(spec: ModelSpec, isFallback: boolean): CompiledMatcher[] {
  if (spec.match) return compileMatchers(spec.match);
  if (isFallback) return compileMatchers({ prefix: [spec.id] });
  const exact = [spec.id, ...(spec.aliases ?? [])];
  return compileMatchers({ exact });
}

function toPreset(
  pack: ModelPackFile,
  spec: ModelSpec,
  source: ModelSource,
  overridesBuiltin: boolean,
): CompiledModelPreset | null {
  if (spec.preset === false) return null;
  if (!spec.type) return null;
  const thinkingCategoryByProtocol: NonNullable<CompiledModelPreset["thinkingCategoryByProtocol"]> = {
    ...spec.thinking?.categoryByProtocol,
  };
  if (spec.byProtocol) {
    for (const [proto, override] of Object.entries(spec.byProtocol)) {
      const cat = override?.thinking?.category;
      if (cat) thinkingCategoryByProtocol[proto as ProtocolFamily] = cat;
    }
  }
  const hasCategoryByProtocol = Object.keys(thinkingCategoryByProtocol).length > 0;
  const preset: CompiledModelPreset = {
    id: spec.id,
    vendor: pack.pack.vendor,
    type: spec.type,
    ...(spec.name ? { name: spec.name } : {}),
    ...(spec.limits?.contextSize !== undefined ? { contextSize: spec.limits.contextSize } : {}),
    ...(spec.limits?.maxOutput !== undefined ? { maxOutput: spec.limits.maxOutput } : {}),
    ...(spec.aliases?.length ? { aliases: spec.aliases } : {}),
    ...(spec.image?.thinkingLevels !== undefined ? { imageThinking: spec.image.thinkingLevels } : {}),
    ...(hasCategoryByProtocol ? { thinkingCategoryByProtocol } : {}),
    ...(spec.thinking?.nativeProtocols?.length ? { nativeThinkingProtocols: spec.thinking.nativeProtocols } : {}),
    ...(spec.thinking?.categoryPrefix ? { thinkingCategoryPrefix: spec.thinking.categoryPrefix } : {}),
    packId: pack.pack.id,
    source,
    ...(overridesBuiltin ? { overridesBuiltin: true } : {}),
  };
  return preset;
}

function compareBySpecificity<T extends { source: ModelSource; matcher: CompiledMatcher; order: number }>(
  a: T,
  b: T,
): number {
  const srcA = a.source === "user" ? 0 : 1;
  const srcB = b.source === "user" ? 0 : 1;
  if (srcA !== srcB) return srcA - srcB;
  if (a.matcher.rank !== b.matcher.rank) return a.matcher.rank - b.matcher.rank;
  if (a.matcher.length !== b.matcher.length) return b.matcher.length - a.matcher.length;
  return a.order - b.order;
}

interface ValidatedPack {
  input: RawPackInput;
  source: ModelSource;
  pack: ModelPackFile;
  problems: ModelConfigProblem[];
}

function loadPackList(files: readonly RawPackInput[], source: ModelSource): {
  valid: ValidatedPack[];
  failedSummaries: ModelPackSummary[];
  allProblems: ModelConfigProblem[];
} {
  const valid: ValidatedPack[] = [];
  const failedSummaries: ModelPackSummary[] = [];
  const allProblems: ModelConfigProblem[] = [];

  for (const input of files) {
    if (input.readError) {
      const problem: ModelConfigProblem = {
        code: "file-read-error",
        fileName: input.fileName,
        detail: input.readError,
        fatal: true,
      };
      allProblems.push(problem);
      failedSummaries.push({
        id: input.fileName.replace(/\.json$/i, ""),
        fileName: input.fileName,
        vendor: "",
        name: input.fileName,
        version: "",
        source,
        overridesBuiltin: false,
        supersededByUser: false,
        modelCount: 0,
        fallbackCount: 0,
        modelIds: [],
        problems: [problem],
        failed: true,
      });
      continue;
    }
    const { pack, problems } = validateModelPackText(input.text, input.fileName);
    allProblems.push(...problems);
    if (!pack) {
      failedSummaries.push({
        id: input.fileName.replace(/\.json$/i, ""),
        fileName: input.fileName,
        vendor: "",
        name: input.fileName,
        version: "",
        source,
        overridesBuiltin: false,
        supersededByUser: false,
        modelCount: 0,
        fallbackCount: 0,
        modelIds: [],
        problems,
        failed: true,
      });
      continue;
    }
    valid.push({ input, source, pack, problems });
  }
  return { valid, failedSummaries, allProblems };
}

function normalizePresetLookupKey(rawId: string, relay?: { prefixes?: readonly { prefix: string }[] }): string {
  return canonicalModelId(rawId, relay)
    .replace(/^(claude-(?:opus|sonnet|haiku)-\d)\.(\d)$/, "$1-$2");
}

function extractGeminiProfile(spec: ModelSpec, proto: ProtocolFamily): CompiledGeminiProfile | null {
  const override = spec.byProtocol?.[proto];
  if (!override || override.limits?.readTimeoutMs === undefined || override.sampling?.temperature !== false) return null;
  const defaultMaxOutput = override.limits.maxOutput ?? spec.limits?.maxOutput ?? 65_536;
  return {
    defaultMaxOutput,
    readTimeoutMs: override.limits.readTimeoutMs,
    temperature: false,
  };
}

function hasAnyIntrinsicFact(set: IntrinsicFacts): boolean {
  return Object.keys(set).length > 0;
}

export function compileModelRegistry(
  builtinFiles: readonly RawPackInput[],
  userFiles: readonly RawPackInput[] = [],
): ModelRegistry {
  const builtinLoaded = loadPackList(builtinFiles, "builtin");
  const userLoaded = loadPackList(userFiles, "user");

  const builtinPackIds = new Set(builtinLoaded.valid.map((p) => p.pack.pack.id));
  const builtinModelIds = new Set<string>();
  for (const bp of builtinLoaded.valid) {
    for (const m of bp.pack.models) builtinModelIds.add(m.id);
  }

  // Deduplicate user packs by pack.id (first valid wins, warn on duplicate).
  const userPackById = new Map<string, ValidatedPack>();
  const activeUserPacks: ValidatedPack[] = [];
  const skippedDuplicateFiles = new Set<string>();
  const extraProblems: ModelConfigProblem[] = [];

  for (const up of userLoaded.valid) {
    const pid = up.pack.pack.id;
    if (userPackById.has(pid)) {
      const dup: ModelConfigProblem = {
        code: "duplicate-model-id",
        fileName: up.input.fileName,
        field: "pack.id",
        detail: pid,
        fatal: false,
      };
      up.problems.push(dup);
      extraProblems.push(dup);
      skippedDuplicateFiles.add(up.input.fileName);
      continue;
    }
    userPackById.set(pid, up);
    activeUserPacks.push(up);
  }

  const supersededPackIds = new Set<string>();
  const overriddenModelIds = new Set<string>();
  const userPackOverrides = new Set<string>();

  for (const up of activeUserPacks) {
    const pid = up.pack.pack.id;
    if (builtinPackIds.has(pid)) {
      supersededPackIds.add(pid);
      userPackOverrides.add(pid);
      continue;
    }
    for (const m of up.pack.models) {
      if (builtinModelIds.has(m.id)) {
        overriddenModelIds.add(m.id);
        userPackOverrides.add(pid);
      }
    }
  }

  // Untouched built-in presets (always from built-in packs only, for MODEL_PRESETS / FEE_GROUP_PRESETS invariant).
  const builtinPresets: CompiledModelPreset[] = [];
  const builtinPresetOrder = new Map<string, number>();
  for (const bp of builtinLoaded.valid) {
    for (const raw of bp.pack.models) {
      const merged = mergeSpec(bp.pack.defaults, raw);
      const preset = toPreset(bp.pack, merged, "builtin", false);
      if (preset) {
        if (!builtinPresetOrder.has(preset.id)) builtinPresetOrder.set(preset.id, builtinPresets.length);
        builtinPresets.push(preset);
      }
    }
  }

  const mergedPresets: CompiledModelPreset[] = [];
  const presetIndexById = new Map<string, number>();

  const catalogSortable: (CompiledCatalogRow & { order: number })[] = [];
  const protocolSortable: (CompiledProtocolProfileRow & { order: number })[] = [];
  const imageSortable: (CompiledImageRule & { order: number })[] = [];
  let order = 0;

  const ingestSpec = (
    vp: ValidatedPack,
    raw: ModelSpec,
    isFallback: boolean,
    overridesBuiltin: boolean,
  ) => {
    const merged = mergeSpec(vp.pack.defaults, raw);
    const matchers = matchersForEntry(merged, isFallback);

    const facts = extractIntrinsicFacts(merged);
    if (hasAnyIntrinsicFact(facts)) {
      for (const matcher of matchers) {
        catalogSortable.push({
          source: vp.source,
          packId: vp.pack.pack.id,
          entryId: merged.id,
          matcher,
          set: facts,
          order: order++,
        });
      }
    }

    if (merged.byProtocol) {
      for (const proto of Object.keys(merged.byProtocol) as ProtocolFamily[]) {
        const profile = extractGeminiProfile(merged, proto);
        if (!profile) continue;
        for (const matcher of matchers) {
          protocolSortable.push({
            source: vp.source,
            packId: vp.pack.pack.id,
            entryId: merged.id,
            protocol: proto,
            matcher,
            profile,
            order: order++,
          });
        }
      }
    }

    if (merged.image) {
      for (const matcher of matchers) {
        imageSortable.push({
          source: vp.source,
          packId: vp.pack.pack.id,
          entryId: merged.id,
          matcher,
          spec: merged.image,
          order: order++,
        });
      }
    }

    if (!isFallback) {
      const preset = toPreset(vp.pack, merged, vp.source, overridesBuiltin);
      if (preset) {
        const existingIdx = presetIndexById.get(preset.id);
        if (existingIdx !== undefined) {
          mergedPresets[existingIdx] = preset;
        } else {
          presetIndexById.set(preset.id, mergedPresets.length);
          mergedPresets.push(preset);
        }
      }
    }
  };

  // First ingest built-in packs that are not superseded (and skip individually overridden model IDs).
  for (const bp of builtinLoaded.valid) {
    const pid = bp.pack.pack.id;
    if (supersededPackIds.has(pid)) continue;
    for (const m of bp.pack.models) {
      if (overriddenModelIds.has(m.id)) continue;
      ingestSpec(bp, m, false, false);
    }
    for (const fb of bp.pack.familyFallback ?? []) {
      ingestSpec(bp, fb, true, false);
    }
  }

  // Then ingest user packs (superseding pack-level or model-level built-ins).
  for (const up of activeUserPacks) {
    const pid = up.pack.pack.id;
    const isPackOverride = supersededPackIds.has(pid);
    for (const m of up.pack.models) {
      const isOverride = isPackOverride || overriddenModelIds.has(m.id);
      ingestSpec(up, m, false, isOverride);
    }
    for (const fb of up.pack.familyFallback ?? []) {
      ingestSpec(up, fb, true, isPackOverride);
    }
  }

  catalogSortable.sort(compareBySpecificity);
  protocolSortable.sort(compareBySpecificity);
  imageSortable.sort(compareBySpecificity);

  // Preserve built-in preset slot order when a user model overrides a built-in entry.
  mergedPresets.sort(
    (a, b) => (builtinPresetOrder.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (builtinPresetOrder.get(b.id) ?? Number.MAX_SAFE_INTEGER),
  );

  const catalogRows: CompiledCatalogRow[] = catalogSortable.map(({ order: _o, ...row }) => row);
  const protocolProfiles: CompiledProtocolProfileRow[] = protocolSortable.map(({ order: _o, ...row }) => row);
  const imageRules: CompiledImageRule[] = imageSortable.map(({ order: _o, ...row }) => row);

  // Build preset lookup map: exact IDs beat aliases, and user entries beat built-in ones.
  const presetLookup = new Map<string, CompiledModelPreset>();
  const userExactIds = new Set<string>();
  for (const preset of mergedPresets) {
    if (preset.source !== "user" && !presetLookup.has(preset.id)) presetLookup.set(preset.id, preset);
  }
  for (const preset of mergedPresets) {
    if (preset.source === "user") {
      presetLookup.set(preset.id, preset);
      userExactIds.add(preset.id);
    }
  }
  for (const preset of mergedPresets) {
    if (preset.source === "user") continue;
    for (const alias of preset.aliases ?? []) {
      if (!presetLookup.has(alias)) presetLookup.set(alias, preset);
    }
  }
  for (const preset of mergedPresets) {
    if (preset.source !== "user") continue;
    for (const alias of preset.aliases ?? []) {
      if (!userExactIds.has(alias)) presetLookup.set(alias, preset);
    }
  }

  // Build pack summaries.
  const summarize = (vp: ValidatedPack): ModelPackSummary => {
    const isDuplicate = vp.source === "user" && skippedDuplicateFiles.has(vp.input.fileName);
    return {
      id: vp.pack.pack.id,
      fileName: vp.input.fileName,
      vendor: vp.pack.pack.vendor,
      ...(vp.pack.pack.family ? { family: vp.pack.pack.family } : {}),
      name: vp.pack.pack.name,
      ...(vp.pack.pack.desc ? { desc: vp.pack.pack.desc } : {}),
      version: vp.pack.pack.version,
      ...(vp.pack.pack.author ? { author: vp.pack.pack.author } : {}),
      ...(vp.pack.pack.checkedAt ? { checkedAt: vp.pack.pack.checkedAt } : {}),
      ...(vp.pack.pack.docsUrl ? { docsUrl: vp.pack.pack.docsUrl } : {}),
      source: vp.source,
      overridesBuiltin: vp.source === "user" && !isDuplicate && userPackOverrides.has(vp.pack.pack.id),
      supersededByUser: vp.source === "builtin" && supersededPackIds.has(vp.pack.pack.id),
      modelCount: vp.pack.models.length,
      fallbackCount: vp.pack.familyFallback?.length ?? 0,
      modelIds: vp.pack.models.map((m) => m.id),
      problems: vp.problems,
      failed: isDuplicate,
    };
  };

  const packs: ModelPackSummary[] = [
    ...builtinLoaded.valid.map(summarize),
    ...builtinLoaded.failedSummaries,
    ...userLoaded.valid.map(summarize),
    ...userLoaded.failedSummaries,
  ];

  const problems: ModelConfigProblem[] = [
    ...builtinLoaded.allProblems,
    ...userLoaded.allProblems,
    ...extraProblems,
  ];

  return {
    builtinPresets,
    presets: mergedPresets,
    catalogRows,
    protocolProfiles,
    imageRules,
    packs,
    problems,
    builtinPackIds,
    catalogFact<K extends keyof IntrinsicFacts>(fact: K, rawId: string): IntrinsicFacts[K] | undefined {
      const key = canonicalModelId(rawId);
      if (!key) return undefined;
      for (const row of catalogRows) {
        if (row.set[fact] !== undefined && matcherMatches(row.matcher, key)) {
          return row.set[fact];
        }
      }
      return undefined;
    },
    findPreset(rawId: string, relay?: { prefixes?: readonly { prefix: string }[] }): CompiledModelPreset | undefined {
      const key = normalizePresetLookupKey(rawId, relay);
      return key ? presetLookup.get(key) : undefined;
    },
    findGeminiProfile(proto: ProtocolFamily, rawId: string | undefined): CompiledGeminiProfile | undefined {
      const key = canonicalModelId(rawId);
      if (!key) return undefined;
      for (const row of protocolProfiles) {
        if (row.protocol === proto && matcherMatches(row.matcher, key)) {
          return row.profile;
        }
      }
      return undefined;
    },
    findImageSpec(rawId: string | undefined): ModelImageSpec | undefined {
      const key = canonicalModelId(rawId);
      if (!key) return undefined;
      for (const rule of imageRules) {
        if (matcherMatches(rule.matcher, key)) {
          return rule.spec;
        }
      }
      return undefined;
    },
  };
}
