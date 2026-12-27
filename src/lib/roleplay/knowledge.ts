import { facetKey } from "../context/loreSelect";
import type { LoreScope } from "../lore/collections";
import type { HiddenFacetAccess } from "../lore/hidden";
import type { LoreEntity, LoreIndex } from "../lore/model";
import { lorePinCandidates, resolveLorePins } from "../lore/resolvePins";
import { isSamePath, pathKey, toPosixPath } from "../paths";
import type {
  AuthorPersona,
  CoreVisibility,
  FacetVisibility,
  KnowledgePoolEntry,
  RoleKnowledgeConfig,
  RoleplayAgent,
} from "./model";

export interface ResolvedCharacterKnowledge {
  effectiveIndex: LoreIndex;
  residentPaths: string[];
  hiddenAccess: HiddenFacetAccess | undefined;
  effectiveScope: LoreScope;
  temporaryPersonaDir: string | null;
  poolDirs: ReadonlySet<string>;
}

export function hasPoolOverrides(entry: KnowledgePoolEntry): boolean {
  return entry.core === "resident" || Object.keys(entry.facets ?? {}).length > 0;
}

export function countLiveFacetOverrides(
  facets: readonly { file: string }[],
  overrides?: Record<string, FacetVisibility>,
): { resident: number; hidden: number } {
  let resident = 0;
  let hidden = 0;
  if (!overrides) return { resident, hidden };
  for (const f of facets) {
    const vis = overrides[f.file];
    if (vis === "resident") resident++;
    else if (vis === "hidden") hidden++;
  }
  return { resident, hidden };
}

export function defaultCharacterKnowledge(): RoleKnowledgeConfig {
  return { mode: "restricted", pool: [] };
}

export function cleanFacetOverrides(
  map?: Record<string, FacetVisibility>,
): Record<string, FacetVisibility> | undefined {
  if (!map) return undefined;
  const out: Record<string, FacetVisibility> = {};
  for (const [file, vis] of Object.entries(map)) {
    if (file && (vis === "resident" || vis === "hidden")) out[file] = vis;
  }
  return Object.keys(out).length ? out : undefined;
}

export function sanitizeKnowledge(
  cfg: RoleKnowledgeConfig,
  primaryDirPath: string | null,
): RoleKnowledgeConfig {
  const mode: RoleKnowledgeConfig["mode"] = cfg.mode === "all" ? "all" : "restricted";
  const primaryFacets = cleanFacetOverrides(cfg.primaryFacets);
  const seen = new Set<string>();
  const pool: KnowledgePoolEntry[] = [];
  const normPrimary = primaryDirPath ? toPosixPath(primaryDirPath) : null;

  for (const raw of cfg.pool ?? []) {
    if (!raw || typeof raw.dirPath !== "string") continue;
    const dirPath = toPosixPath(raw.dirPath);
    if (!dirPath) continue;
    if (normPrimary && isSamePath(dirPath, normPrimary)) continue;
    const key = pathKey(dirPath);
    if (seen.has(key)) continue;
    seen.add(key);
    const core: CoreVisibility = raw.core === "resident" ? "resident" : "default";
    const facets = cleanFacetOverrides(raw.facets);
    if (mode === "all" && core === "default" && !facets) continue;
    pool.push(facets ? { dirPath, core, facets } : { dirPath, core });
  }

  return primaryFacets ? { mode, primaryFacets, pool } : { mode, pool };
}

function splitLegacyPinWithoutIndex(raw: string): { dirPath: string; facetFile: string | null } {
  for (const c of lorePinCandidates(raw)) {
    if (c.facetFile !== null && c.facetFile.toLowerCase().endsWith(".md")) return c;
  }
  return { dirPath: toPosixPath(raw), facetFile: null };
}

export function knowledgeFromLegacyBoundPaths(
  primaryDirPath: string | null,
  boundPaths: readonly string[],
  loreIndex?: LoreIndex,
): RoleKnowledgeConfig {
  const primaryFacets: Record<string, FacetVisibility> = {};
  const poolMap = new Map<string, KnowledgePoolEntry>();
  const entries = loreIndex ? Object.values(loreIndex).flat() : [];
  const resolved = loreIndex ? resolveLorePins(boundPaths, entries) : null;

  const ensurePool = (dirPath: string): KnowledgePoolEntry => {
    const key = pathKey(dirPath);
    let item = poolMap.get(key);
    if (!item) {
      item = { dirPath, core: "default" };
      poolMap.set(key, item);
    }
    return item;
  };

  for (const raw of boundPaths) {
    const hit = resolved?.get(raw);
    const dirPath = toPosixPath(hit ? hit.entity.dirPath : splitLegacyPinWithoutIndex(raw).dirPath);
    const facetFile = hit ? hit.facetFile : splitLegacyPinWithoutIndex(raw).facetFile;
    if (!dirPath) continue;

    if (primaryDirPath && isSamePath(dirPath, primaryDirPath)) {
      if (facetFile) primaryFacets[facetFile] = "resident";
      continue;
    }

    const entry = ensurePool(dirPath);
    if (facetFile) {
      entry.facets = { ...(entry.facets ?? {}), [facetFile]: "resident" };
    } else {
      entry.core = "resident";
    }
  }

  return sanitizeKnowledge(
    {
      mode: "all",
      ...(Object.keys(primaryFacets).length ? { primaryFacets } : {}),
      pool: [...poolMap.values()],
    },
    primaryDirPath,
  );
}

export function effectiveKnowledge(
  agent: Pick<RoleplayAgent, "kind" | "primaryDirPath" | "boundPaths" | "knowledge">,
  loreIndex?: LoreIndex,
): RoleKnowledgeConfig | null {
  if (agent.kind === "narrator") return null;
  if (agent.knowledge) return sanitizeKnowledge(agent.knowledge, agent.primaryDirPath);
  return knowledgeFromLegacyBoundPaths(agent.primaryDirPath, agent.boundPaths, loreIndex);
}

export function residentPathsForAgent(
  agent: Pick<RoleplayAgent, "kind" | "primaryDirPath" | "boundPaths" | "knowledge">,
  loreIndex?: LoreIndex,
): string[] {
  if (agent.kind === "narrator") return [...agent.boundPaths];
  const cfg = effectiveKnowledge(agent, loreIndex)!;
  const byKey = new Map<string, LoreEntity>();
  if (loreIndex) {
    for (const entities of Object.values(loreIndex)) {
      for (const e of entities ?? []) byKey.set(pathKey(e.dirPath), e);
    }
  }

  const out: string[] = [];
  const primaryDir = agent.primaryDirPath
    ? (byKey.get(pathKey(agent.primaryDirPath))?.dirPath ?? toPosixPath(agent.primaryDirPath))
    : null;

  if (primaryDir && cfg.primaryFacets) {
    for (const [file, vis] of Object.entries(cfg.primaryFacets)) {
      if (vis === "resident") out.push(facetKey(primaryDir, file));
    }
  }

  for (const entry of cfg.pool) {
    const dir = byKey.get(pathKey(entry.dirPath))?.dirPath ?? entry.dirPath;
    if (primaryDir && isSamePath(dir, primaryDir)) continue;
    if (entry.core === "resident") out.push(dir);
    if (entry.facets) {
      for (const [file, vis] of Object.entries(entry.facets)) {
        if (vis === "resident") out.push(facetKey(dir, file));
      }
    }
  }

  return out;
}

export function switchPrimaryKnowledge(
  cfg: RoleKnowledgeConfig,
  prevPrimary: string | null,
  nextPrimary: string | null,
): RoleKnowledgeConfig {
  if (nextPrimary && prevPrimary && isSamePath(nextPrimary, prevPrimary)) {
    return sanitizeKnowledge(cfg, nextPrimary);
  }
  const existing = nextPrimary
    ? cfg.pool.find((e) => isSamePath(e.dirPath, nextPrimary))
    : undefined;
  const nextPrimaryFacets = existing?.facets ? { ...existing.facets } : undefined;
  return sanitizeKnowledge(
    {
      mode: cfg.mode,
      ...(nextPrimaryFacets ? { primaryFacets: nextPrimaryFacets } : {}),
      pool: cfg.pool,
    },
    nextPrimary,
  );
}

export function resolveCharacterKnowledge(
  agent: Pick<RoleplayAgent, "kind" | "primaryDirPath" | "boundPaths" | "knowledge">,
  loreIndex: LoreIndex,
  persona?: AuthorPersona | null,
  callerScope?: LoreScope,
): ResolvedCharacterKnowledge {
  if (agent.kind === "narrator") {
    return {
      effectiveIndex: loreIndex,
      residentPaths: [...agent.boundPaths],
      hiddenAccess: undefined,
      effectiveScope: callerScope ?? null,
      temporaryPersonaDir: null,
      poolDirs: new Set(),
    };
  }

  const cfg = effectiveKnowledge(agent, loreIndex)!;
  const byKey = new Map<string, LoreEntity>();
  for (const entities of Object.values(loreIndex)) {
    for (const e of entities ?? []) byKey.set(pathKey(e.dirPath), e);
  }

  const primaryEntity = agent.primaryDirPath ? byKey.get(pathKey(agent.primaryDirPath)) : undefined;
  const primaryDir = primaryEntity?.dirPath ?? (agent.primaryDirPath ? toPosixPath(agent.primaryDirPath) : null);

  const poolDirs = new Set<string>();
  const allowedFacets = new Set<string>();
  const deniedFacets = new Set<string>();

  if (primaryDir && cfg.primaryFacets) {
    for (const [file, vis] of Object.entries(cfg.primaryFacets)) {
      if (vis === "hidden") deniedFacets.add(pathKey(facetKey(primaryDir, file)));
    }
  }

  for (const entry of cfg.pool) {
    const entity = byKey.get(pathKey(entry.dirPath));
    const dir = entity?.dirPath ?? entry.dirPath;
    if (primaryDir && isSamePath(dir, primaryDir)) continue;
    poolDirs.add(dir);
    if (entry.facets) {
      for (const [file, vis] of Object.entries(entry.facets)) {
        const key = pathKey(facetKey(dir, file));
        if (vis === "resident") allowedFacets.add(key);
        else if (vis === "hidden") deniedFacets.add(key);
      }
    }
  }

  let temporaryPersonaDir: string | null = null;
  if (cfg.mode === "restricted" && persona?.mode === "lore" && persona.dirPath) {
    const personaEntity = byKey.get(pathKey(persona.dirPath));
    if (
      personaEntity
      && (!primaryDir || !isSamePath(personaEntity.dirPath, primaryDir))
      && !poolDirs.has(personaEntity.dirPath)
    ) {
      temporaryPersonaDir = personaEntity.dirPath;
    }
  }

  let effectiveIndex: LoreIndex = loreIndex;
  let effectiveScope: LoreScope = callerScope ?? null;
  if (cfg.mode === "restricted") {
    const allowedDirs = new Set<string>(poolDirs);
    if (primaryDir) allowedDirs.add(primaryDir);
    if (temporaryPersonaDir) allowedDirs.add(temporaryPersonaDir);
    const filtered: LoreIndex = {};
    for (const [category, entities] of Object.entries(loreIndex)) {
      filtered[category] = (entities ?? []).filter((e) => allowedDirs.has(e.dirPath));
    }
    effectiveIndex = filtered;
    effectiveScope = null;
  }

  const hiddenAccess: HiddenFacetAccess = {
    primaryDirPath: primaryDir,
    allowedFacets,
    ...(deniedFacets.size ? { deniedFacets } : {}),
  };

  return {
    effectiveIndex,
    residentPaths: residentPathsForAgent(agent, loreIndex),
    hiddenAccess,
    effectiveScope,
    temporaryPersonaDir,
    poolDirs,
  };
}

export function setPoolEntry(
  cfg: RoleKnowledgeConfig,
  dirPath: string,
  present: boolean,
  primaryDirPath: string | null,
): RoleKnowledgeConfig {
  const norm = toPosixPath(dirPath);
  if (primaryDirPath && isSamePath(norm, primaryDirPath)) return sanitizeKnowledge(cfg, primaryDirPath);
  const exists = cfg.pool.some((e) => isSamePath(e.dirPath, norm));
  if (present && !exists) {
    return sanitizeKnowledge({ ...cfg, pool: [...cfg.pool, { dirPath: norm, core: "default" }] }, primaryDirPath);
  }
  if (!present && exists) {
    return sanitizeKnowledge({ ...cfg, pool: cfg.pool.filter((e) => !isSamePath(e.dirPath, norm)) }, primaryDirPath);
  }
  return cfg;
}

export function addPoolEntriesBatch(
  cfg: RoleKnowledgeConfig,
  dirPaths: readonly string[],
  primaryDirPath: string | null,
): RoleKnowledgeConfig {
  const existingKeys = new Set(cfg.pool.map((e) => pathKey(e.dirPath)));
  const additions: KnowledgePoolEntry[] = [];
  for (const raw of dirPaths) {
    const dirPath = toPosixPath(raw);
    if (!dirPath) continue;
    if (primaryDirPath && isSamePath(dirPath, primaryDirPath)) continue;
    const key = pathKey(dirPath);
    if (existingKeys.has(key)) continue;
    existingKeys.add(key);
    additions.push({ dirPath, core: "default" });
  }
  return additions.length
    ? sanitizeKnowledge({ ...cfg, pool: [...cfg.pool, ...additions] }, primaryDirPath)
    : cfg;
}

export function setPoolCore(
  cfg: RoleKnowledgeConfig,
  dirPath: string,
  core: CoreVisibility,
  primaryDirPath: string | null,
): RoleKnowledgeConfig {
  const norm = toPosixPath(dirPath);
  if (primaryDirPath && isSamePath(norm, primaryDirPath)) return sanitizeKnowledge(cfg, primaryDirPath);
  const idx = cfg.pool.findIndex((e) => isSamePath(e.dirPath, norm));
  const pool = idx >= 0
    ? cfg.pool.map((e, i) => (i === idx ? { ...e, core } : e))
    : [...cfg.pool, { dirPath: norm, core }];
  return sanitizeKnowledge({ ...cfg, pool }, primaryDirPath);
}

export function setPoolFacetVisibility(
  cfg: RoleKnowledgeConfig,
  dirPath: string,
  facetFile: string,
  visibility: FacetVisibility,
  primaryDirPath: string | null,
): RoleKnowledgeConfig {
  const norm = toPosixPath(dirPath);
  if (primaryDirPath && isSamePath(norm, primaryDirPath)) return sanitizeKnowledge(cfg, primaryDirPath);
  const idx = cfg.pool.findIndex((e) => isSamePath(e.dirPath, norm));
  const current = idx >= 0 ? cfg.pool[idx] : { dirPath: norm, core: "default" as const };
  const nextFacets: Record<string, FacetVisibility> = { ...(current.facets ?? {}) };
  if (visibility === "default") delete nextFacets[facetFile];
  else nextFacets[facetFile] = visibility;
  const updated: KnowledgePoolEntry = { ...current, facets: nextFacets };
  const pool = idx >= 0
    ? cfg.pool.map((e, i) => (i === idx ? updated : e))
    : [...cfg.pool, updated];
  return sanitizeKnowledge({ ...cfg, pool }, primaryDirPath);
}

export function setPrimaryFacetVisibility(
  cfg: RoleKnowledgeConfig,
  facetFile: string,
  visibility: FacetVisibility,
  primaryDirPath: string | null,
): RoleKnowledgeConfig {
  const nextFacets: Record<string, FacetVisibility> = { ...(cfg.primaryFacets ?? {}) };
  if (visibility === "default") delete nextFacets[facetFile];
  else nextFacets[facetFile] = visibility;
  return sanitizeKnowledge({ ...cfg, primaryFacets: nextFacets }, primaryDirPath);
}

export function resetPoolEntryOverrides(
  cfg: RoleKnowledgeConfig,
  dirPath: string,
  primaryDirPath: string | null,
): RoleKnowledgeConfig {
  const norm = toPosixPath(dirPath);
  const pool = cfg.pool.map((e) => (isSamePath(e.dirPath, norm) ? { dirPath: e.dirPath, core: "default" as const } : e));
  return sanitizeKnowledge({ ...cfg, pool }, primaryDirPath);
}

export function grantConfidantInKnowledge(
  agent: Pick<RoleplayAgent, "kind" | "primaryDirPath" | "boundPaths" | "knowledge">,
  loreIndex: LoreIndex,
  dirPath: string,
  facetFile: string,
): RoleKnowledgeConfig {
  const cfg = effectiveKnowledge(agent, loreIndex) ?? defaultCharacterKnowledge();
  if (agent.primaryDirPath && isSamePath(dirPath, agent.primaryDirPath)) {
    return setPrimaryFacetVisibility(cfg, facetFile, "resident", agent.primaryDirPath);
  }
  return setPoolFacetVisibility(cfg, dirPath, facetFile, "resident", agent.primaryDirPath);
}

export function removeStalePathFromKnowledge(
  agent: Pick<RoleplayAgent, "kind" | "primaryDirPath" | "boundPaths" | "knowledge">,
  loreIndex: LoreIndex,
  rawPath: string,
): RoleKnowledgeConfig {
  const cfg = effectiveKnowledge(agent, loreIndex) ?? defaultCharacterKnowledge();
  const entries = Object.values(loreIndex).flat();
  const resolved = resolveLorePins([rawPath], entries).get(rawPath);
  const parsed = resolved
    ? { dirPath: resolved.entity.dirPath, facetFile: resolved.facetFile }
    : splitLegacyPinWithoutIndex(rawPath);

  if (agent.primaryDirPath && isSamePath(parsed.dirPath, agent.primaryDirPath)) {
    if (parsed.facetFile) {
      return setPrimaryFacetVisibility(cfg, parsed.facetFile, "default", agent.primaryDirPath);
    }
    return cfg;
  }

  if (!parsed.facetFile) {
    return setPoolEntry(cfg, parsed.dirPath, false, agent.primaryDirPath);
  }

  const nextPool = cfg.pool.map((e) => {
    if (!isSamePath(e.dirPath, parsed.dirPath) || !e.facets) return e;
    const nextFacets = { ...e.facets };
    delete nextFacets[parsed.facetFile!];
    return { ...e, facets: nextFacets };
  });
  return sanitizeKnowledge({ ...cfg, pool: nextPool }, agent.primaryDirPath);
}
