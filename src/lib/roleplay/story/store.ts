/**
 * Disk persistence for `.ai-writer/roleplay/stories/`.
 *
 * Keeps story state strictly isolated per `<storyId>` folder and supports
 * lossless index recovery (`rebuildStoriesIndex`) if `stories.json` is corrupt.
 */

import {
  fileExists, makeDir, readDir, readFile, removeFile, renamePath, replaceFile, writeFile,
} from "../../fs/fileio";
import { toPosixPath } from "../../paths";
import { isValidAreaId, listAreas } from "../area";
import { cleanFacetOverrides, defaultCharacterKnowledge, sanitizeKnowledge } from "../knowledge";
import type { FacetVisibility, KnowledgePoolEntry, RoleKnowledgeConfig } from "../model";
import {
  MAX_DIRECTOR_BEATS,
  clampAutoTurnLimit,
  defaultDirectorConfig,
  defaultSceneInteraction,
  emptySharedKnowledge,
  generatePlanId,
  isValidCastId,
  isValidNodeId,
  isValidPlanId,
  isValidSceneId,
  isValidStoryId,
  type DirectorBeat,
  type DirectorBeatKind,
  type DirectorBeatStatus,
  type DirectorPlanStatus,
  type SceneInteractionConfig,
  type StoriesIndex,
  type StoryCastMember,
  type StoryDirectorConfig,
  type StoryDirectorPlan,
  type StoryFile,
  type StoryMeta,
  type StoryScene,
  type StorySharedKnowledge,
  type StorySummary,
  type TimelineFile,
  type TimelineNode,
  type TransitionSuggestion,
} from "./model";

function storiesRoot(projectPath: string): string {
  return `${projectPath}/.ai-writer/roleplay/stories`;
}

export function storiesIndexPath(projectPath: string): string {
  return `${storiesRoot(projectPath)}/stories.json`;
}

export function storyDir(projectPath: string, storyId: string): string {
  if (!isValidStoryId(storyId)) throw new Error(`invalid story id: ${storyId}`);
  return `${storiesRoot(projectPath)}/${storyId}`;
}

export function storyAreasRoot(projectPath: string, storyId: string): string {
  return `${storyDir(projectPath, storyId)}/areas`;
}

export function storyFilePath(projectPath: string, storyId: string): string {
  return `${storyDir(projectPath, storyId)}/story.json`;
}

export function timelineFilePath(projectPath: string, storyId: string): string {
  return `${storyDir(projectPath, storyId)}/timeline.json`;
}

function castDir(projectPath: string, storyId: string, castId: string): string {
  if (!isValidCastId(castId)) throw new Error(`invalid cast id: ${castId}`);
  return `${storyDir(projectPath, storyId)}/cast/${castId}`;
}

function castPersonaPath(projectPath: string, storyId: string, castId: string): string {
  return `${castDir(projectPath, storyId, castId)}/agent.md`;
}

export function castMemoryPath(projectPath: string, storyId: string, castId: string): string {
  return `${castDir(projectPath, storyId, castId)}/memory.md`;
}

export function storyNarratorMemoryPath(projectPath: string, storyId: string): string {
  return `${storyDir(projectPath, storyId)}/narrator/memory.md`;
}

function sceneDir(projectPath: string, storyId: string, sceneId: string): string {
  if (!isValidSceneId(sceneId)) throw new Error(`invalid scene id: ${sceneId}`);
  return `${storyDir(projectPath, storyId)}/scenes/${sceneId}`;
}

function sceneFilePath(projectPath: string, storyId: string, sceneId: string): string {
  return `${sceneDir(projectPath, storyId, sceneId)}/scene.json`;
}

export function sceneTranscriptPath(projectPath: string, storyId: string, sceneId: string): string {
  return `${sceneDir(projectPath, storyId, sceneId)}/transcript.md`;
}

export function sceneSummaryPath(projectPath: string, storyId: string, sceneId: string): string {
  return `${sceneDir(projectPath, storyId, sceneId)}/summary.md`;
}

export function sceneDirectorPlanPath(projectPath: string, storyId: string, sceneId: string): string {
  return `${sceneDir(projectPath, storyId, sceneId)}/director-plan.json`;
}

export function actorSessionPath(projectPath: string, storyId: string, sceneId: string, castId: string): string {
  if (!isValidCastId(castId)) throw new Error(`invalid cast id: ${castId}`);
  return `${sceneDir(projectPath, storyId, sceneId)}/sessions/${castId}.json`;
}

async function writeJsonAtomic(dir: string, path: string, payload: unknown): Promise<void> {
  await makeDir(dir);
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(payload, null, 2)}\n`);
    await replaceFile(temporary, path);
  } finally {
    await removeFile(temporary).catch(() => {});
  }
}

// ─── Coercion helpers (resilient to missing/partial fields) ─────────────────

function coerceFacetOverrides(raw: unknown): Record<string, FacetVisibility> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: Record<string, FacetVisibility> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k && (v === "resident" || v === "hidden")) out[k] = v;
  }
  return cleanFacetOverrides(out);
}

function coercePool(raw: unknown): KnowledgePoolEntry[] {
  if (!Array.isArray(raw)) return [];
  const pool: KnowledgePoolEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    if (typeof entry.dirPath !== "string" || !entry.dirPath.trim()) continue;
    const facets = coerceFacetOverrides(entry.facets);
    pool.push({
      dirPath: toPosixPath(entry.dirPath),
      core: entry.core === "resident" ? "resident" : "default",
      ...(facets ? { facets } : {}),
    });
  }
  return pool;
}

function coerceSharedKnowledge(raw: unknown): StorySharedKnowledge {
  if (!raw || typeof raw !== "object") return emptySharedKnowledge();
  const r = raw as Record<string, unknown>;
  return {
    premise: typeof r.premise === "string" ? r.premise : "",
    notes: typeof r.notes === "string" ? r.notes : "",
    pool: coercePool(r.pool),
  };
}

function coerceRoleKnowledge(raw: unknown, primaryDirPath: string | null): RoleKnowledgeConfig {
  if (!raw || typeof raw !== "object") return defaultCharacterKnowledge();
  const r = raw as Record<string, unknown>;
  const mode: RoleKnowledgeConfig["mode"] = r.mode === "all" ? "all" : "restricted";
  const primaryFacets = coerceFacetOverrides(r.primaryFacets);
  const pool = coercePool(r.pool);
  return sanitizeKnowledge(
    { mode, ...(primaryFacets ? { primaryFacets } : {}), pool },
    primaryDirPath,
  );
}

function coerceCastMember(raw: unknown): StoryCastMember | null {
  if (!raw || typeof raw !== "object") return null;
  const c = raw as Record<string, unknown>;
  if (typeof c.id !== "string" || !isValidCastId(c.id)) return null;
  const control = c.control === "player" ? "player" : "agent";
  const primaryDirPath = typeof c.primaryDirPath === "string" && c.primaryDirPath.trim()
    ? toPosixPath(c.primaryDirPath)
    : null;
  return {
    id: c.id,
    control,
    name: typeof c.name === "string" && c.name.trim() ? c.name.trim() : c.id,
    primaryDirPath,
    ...(control === "agent" ? { knowledge: coerceRoleKnowledge(c.knowledge, primaryDirPath) } : {}),
    modelId: control === "agent" && typeof c.modelId === "string" && c.modelId.trim() ? c.modelId : null,
    areaId: control === "agent" && typeof c.areaId === "string" && isValidAreaId(c.areaId.trim()) ? c.areaId.trim() : null,
    ...(typeof c.sourceAgentId === "string" && c.sourceAgentId.trim() ? { sourceAgentId: c.sourceAgentId } : {}),
    personaInstruction: typeof c.personaInstruction === "string" ? c.personaInstruction : "",
    createdAt: typeof c.createdAt === "number" ? c.createdAt : 0,
    updatedAt: typeof c.updatedAt === "number" ? c.updatedAt : 0,
  };
}

function coerceDirectorConfig(raw: unknown): StoryDirectorConfig {
  if (!raw || typeof raw !== "object") return defaultDirectorConfig();
  const r = raw as Record<string, unknown>;
  return {
    modelId: typeof r.modelId === "string" && r.modelId.trim() ? r.modelId.trim() : null,
    instruction: typeof r.instruction === "string" ? r.instruction : "",
  };
}

function coerceStoryMeta(storyId: string, raw: unknown): StoryMeta {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    id: storyId,
    title: typeof r.title === "string" && r.title.trim() ? r.title.trim() : storyId,
    sharedKnowledge: coerceSharedKnowledge(r.sharedKnowledge),
    director: coerceDirectorConfig(r.director),
    cursorNodeId: typeof r.cursorNodeId === "string" && isValidNodeId(r.cursorNodeId) ? r.cursorNodeId : null,
    activeSceneId: typeof r.activeSceneId === "string" && isValidSceneId(r.activeSceneId) ? r.activeSceneId : null,
    createdAt: typeof r.createdAt === "number" ? r.createdAt : 0,
    updatedAt: typeof r.updatedAt === "number" ? r.updatedAt : 0,
  };
}

function coerceTimelineNode(raw: unknown): TimelineNode | null {
  if (!raw || typeof raw !== "object") return null;
  const n = raw as Record<string, unknown>;
  if (typeof n.id !== "string" || !isValidNodeId(n.id)) return null;
  const status = n.status === "active" || n.status === "settled" ? n.status : "planned";
  return {
    id: n.id,
    label: typeof n.label === "string" && n.label.trim() ? n.label.trim() : n.id,
    summary: typeof n.summary === "string" ? n.summary : "",
    status,
  };
}

function coerceInteraction(raw: unknown): SceneInteractionConfig {
  const defaults = defaultSceneInteraction();
  if (!raw || typeof raw !== "object") return defaults;
  const r = raw as Record<string, unknown>;
  const fallbackMode =
    r.fallbackMode === "heuristic" || r.fallbackMode === "director" ? r.fallbackMode : "pause";
  return {
    autoInteract: typeof r.autoInteract === "boolean" ? r.autoInteract : defaults.autoInteract,
    autoTurnLimit: typeof r.autoTurnLimit === "number" ? clampAutoTurnLimit(r.autoTurnLimit) : defaults.autoTurnLimit,
    fallbackMode,
    routerModelId: typeof r.routerModelId === "string" && r.routerModelId.trim() ? r.routerModelId : null,
  };
}

function coerceScene(raw: unknown): StoryScene | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Record<string, unknown>;
  if (typeof s.id !== "string" || !isValidSceneId(s.id)) return null;
  if (typeof s.timelineNodeId !== "string" || !isValidNodeId(s.timelineNodeId)) return null;
  const status =
    s.status === "active" || s.status === "settled" || s.status === "discarded" ? s.status : "draft";
  const castIds = Array.isArray(s.castIds)
    ? s.castIds.filter((id): id is string => typeof id === "string" && isValidCastId(id))
    : [];
  return {
    id: s.id,
    title: typeof s.title === "string" && s.title.trim() ? s.title.trim() : s.id,
    timelineNodeId: s.timelineNodeId,
    premise: typeof s.premise === "string" ? s.premise : "",
    goal: typeof s.goal === "string" ? s.goal : "",
    status,
    castIds: [...new Set(castIds)],
    interaction: coerceInteraction(s.interaction),
    ...(s.staleUpstream === true ? { staleUpstream: true } : {}),
    createdAt: typeof s.createdAt === "number" ? s.createdAt : 0,
    updatedAt: typeof s.updatedAt === "number" ? s.updatedAt : 0,
  };
}

// ─── Index & Story CRUD ──────────────────────────────────────────────────────

export async function rebuildStoriesIndex(projectPath: string): Promise<{
  index: StoriesIndex;
  summaries: StorySummary[];
}> {
  const root = storiesRoot(projectPath);
  let entries: Awaited<ReturnType<typeof readDir>>;
  try {
    entries = await readDir(root);
  } catch {
    return { index: { activeStoryId: null, order: [] }, summaries: [] };
  }
  const found: StorySummary[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory || !isValidStoryId(entry.name)) continue;
    const summary = await loadStorySummary(projectPath, entry.name);
    if (summary) found.push(summary);
  }
  found.sort((a, b) => b.updatedAt - a.updatedAt);
  const order = found.map((s) => s.id);
  return {
    index: { activeStoryId: order[0] ?? null, order },
    summaries: found,
  };
}

export async function loadStoriesIndex(projectPath: string): Promise<{
  index: StoriesIndex;
  rebuilt: boolean;
}> {
  const path = storiesIndexPath(projectPath);
  try {
    if (await fileExists(path)) {
      const raw = JSON.parse(await readFile(path)) as Record<string, unknown>;
      if (raw && typeof raw === "object" && Array.isArray(raw.order)) {
        const order = [...new Set(raw.order.filter((id): id is string => typeof id === "string" && isValidStoryId(id)))];
        if (order.length > 0 || raw.order.length === 0) {
          const activeStoryId =
            typeof raw.activeStoryId === "string" && order.includes(raw.activeStoryId)
              ? raw.activeStoryId
              : (order[0] ?? null);
          return { index: { activeStoryId, order }, rebuilt: false };
        }
      }
    }
  } catch (e) {
    console.warn("[roleplay/story] stories.json unreadable, rebuilding:", e);
  }
  const rebuilt = await rebuildStoriesIndex(projectPath);
  return { index: rebuilt.index, rebuilt: rebuilt.index.order.length > 0 };
}

export async function saveStoriesIndex(projectPath: string, index: StoriesIndex): Promise<void> {
  await writeJsonAtomic(storiesRoot(projectPath), storiesIndexPath(projectPath), { v: 1, ...index });
}

export async function loadStorySummary(projectPath: string, storyId: string): Promise<StorySummary | null> {
  try {
    const file = await loadStoryFile(projectPath, storyId);
    if (!file) return null;
    const timeline = await loadTimelineFile(projectPath, storyId);
    return {
      id: file.meta.id,
      title: file.meta.title,
      updatedAt: file.meta.updatedAt,
      castCount: file.cast.length,
      sceneCount: timeline.scenes.filter((s) => s.status !== "discarded").length,
    };
  } catch {
    return null;
  }
}

function dedupeById<T extends { id: string }>(items: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

async function recoverCastFromDisk(projectPath: string, storyId: string): Promise<StoryCastMember[]> {
  const root = `${storyDir(projectPath, storyId)}/cast`;
  try {
    const areas = await listAreas(projectPath, storyAreasRoot(projectPath, storyId)).catch(() => []);
    const areaByCast = new Map<string, string>();
    for (const a of areas) {
      if (a.boundTo && !areaByCast.has(a.boundTo)) areaByCast.set(a.boundTo, a.id);
    }
    const entries = await readDir(root);
    const out: StoryCastMember[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory || !isValidCastId(entry.name)) continue;
      const pPath = castPersonaPath(projectPath, storyId, entry.name);
      if (!(await fileExists(pPath))) continue;
      try {
        const md = await readFile(pPath);
        const front = md.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
        const header = front?.[1] ?? "";
        const body = (front ? md.slice(front[0].length) : md).trim();
        const nameMatch = header.match(/^name:\s*(.+)$/m);
        const controlMatch = header.match(/^control:\s*(player|agent)$/m);
        const control = controlMatch?.[1] === "player" ? "player" : "agent";
        out.push({
          id: entry.name,
          control,
          name: nameMatch?.[1]?.trim() || entry.name,
          primaryDirPath: null,
          ...(control === "agent" ? { knowledge: defaultCharacterKnowledge() } : {}),
          modelId: null,
          areaId: control === "agent" ? (areaByCast.get(entry.name) ?? null) : null,
          personaInstruction: body,
          createdAt: 0,
          updatedAt: 0,
        });
      } catch { /* skip unreadable member */ }
    }
    return out;
  } catch {
    return [];
  }
}

export async function loadStoryFile(projectPath: string, storyId: string): Promise<StoryFile | null> {
  const path = storyFilePath(projectPath, storyId);
  let raw: Record<string, unknown> | null = null;
  if (await fileExists(path)) {
    try {
      const parsed = JSON.parse(await readFile(path)) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        raw = parsed as Record<string, unknown>;
      }
    } catch (e) {
      console.warn(`[roleplay/story] story.json unreadable for ${storyId}, attempting cast recovery:`, e);
    }
  }

  if (!raw) {
    const recoveredCast = await recoverCastFromDisk(projectPath, storyId);
    if (!recoveredCast.length) {
      const tl = await loadTimelineFile(projectPath, storyId);
      if (!tl.nodes.length && !tl.scenes.length) return null;
    }
    return { meta: coerceStoryMeta(storyId, {}), cast: recoveredCast };
  }

  const meta = coerceStoryMeta(storyId, raw.meta);
  const rawCast = Array.isArray(raw.cast) ? raw.cast : null;
  let cast = rawCast
    ? dedupeById(
        rawCast
          .map(coerceCastMember)
          .filter((m): m is StoryCastMember => m !== null),
      )
    : [];
  if (!rawCast || (rawCast.length > 0 && cast.length === 0)) {
    cast = await recoverCastFromDisk(projectPath, storyId);
    if (raw.meta === undefined && !cast.length) {
      const tl = await loadTimelineFile(projectPath, storyId);
      if (!tl.nodes.length && !tl.scenes.length) return null;
    }
  }

  // Fill personaInstruction from `cast/<castId>/agent.md` when readable on disk.
  const hydratedCast = await Promise.all(cast.map(async (member) => {
    const diskCard = await loadCastPersonaCard(projectPath, storyId, member.id);
    return diskCard !== null ? { ...member, personaInstruction: diskCard } : member;
  }));
  return { meta, cast: hydratedCast };
}

export async function saveStoryFile(projectPath: string, file: StoryFile): Promise<void> {
  const dir = storyDir(projectPath, file.meta.id);
  await writeJsonAtomic(dir, storyFilePath(projectPath, file.meta.id), { v: 1, ...file });
}

async function recoverTimelineFromScenes(projectPath: string, storyId: string): Promise<TimelineFile> {
  const root = `${storyDir(projectPath, storyId)}/scenes`;
  try {
    const entries = await readDir(root);
    const recovered: StoryScene[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory || !isValidSceneId(entry.name)) continue;
      try {
        const sPath = sceneFilePath(projectPath, storyId, entry.name);
        if (!(await fileExists(sPath))) continue;
        const scene = coerceScene(JSON.parse(await readFile(sPath)));
        if (scene) recovered.push(scene);
      } catch { /* skip unreadable scene */ }
    }
    recovered.sort((a, b) => a.createdAt - b.createdAt);
    const scenes = dedupeById(recovered);
    const nodes: TimelineNode[] = [];
    const seenNodes = new Set<string>();
    for (const s of scenes) {
      if (seenNodes.has(s.timelineNodeId)) continue;
      seenNodes.add(s.timelineNodeId);
      nodes.push({
        id: s.timelineNodeId,
        label: s.title || s.timelineNodeId,
        summary: "",
        status: s.status === "settled" ? "settled" : "active",
      });
    }
    return { nodes, scenes };
  } catch {
    return { nodes: [], scenes: [] };
  }
}

export async function loadTimelineFile(projectPath: string, storyId: string): Promise<TimelineFile> {
  const path = timelineFilePath(projectPath, storyId);
  if (!(await fileExists(path))) return recoverTimelineFromScenes(projectPath, storyId);
  try {
    const parsed = JSON.parse(await readFile(path)) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return recoverTimelineFromScenes(projectPath, storyId);
    }
    const raw = parsed as Record<string, unknown>;
    if (!Array.isArray(raw.nodes) || !Array.isArray(raw.scenes)) {
      return recoverTimelineFromScenes(projectPath, storyId);
    }
    const nodes = dedupeById(
      raw.nodes
        .map(coerceTimelineNode)
        .filter((n): n is TimelineNode => n !== null),
    );
    const nodeSet = new Set(nodes.map((n) => n.id));
    const scenes = dedupeById(
      raw.scenes
        .map(coerceScene)
        .filter((s): s is StoryScene => s !== null && nodeSet.has(s.timelineNodeId)),
    );
    if (!nodes.length && raw.nodes.length > 0) {
      return recoverTimelineFromScenes(projectPath, storyId);
    }
    if (!scenes.length && raw.scenes.length > 0) {
      const recovered = await recoverTimelineFromScenes(projectPath, storyId);
      if (!recovered.scenes.length) return { nodes, scenes: [] };
      const mergedNodes = [...nodes];
      const mergedNodeIds = new Set(nodes.map((n) => n.id));
      for (const n of recovered.nodes) {
        if (!mergedNodeIds.has(n.id)) {
          mergedNodeIds.add(n.id);
          mergedNodes.push(n);
        }
      }
      return { nodes: mergedNodes, scenes: recovered.scenes };
    }
    return { nodes, scenes };
  } catch (e) {
    console.warn(`[roleplay/story] timeline.json unreadable for ${storyId}:`, e);
    return recoverTimelineFromScenes(projectPath, storyId);
  }
}

export async function saveTimelineFile(
  projectPath: string,
  storyId: string,
  timeline: TimelineFile,
): Promise<void> {
  await writeJsonAtomic(storyDir(projectPath, storyId), timelineFilePath(projectPath, storyId), {
    v: 1,
    ...timeline,
  });
}

export async function saveSceneMeta(projectPath: string, storyId: string, scene: StoryScene): Promise<void> {
  const dir = sceneDir(projectPath, storyId, scene.id);
  await writeJsonAtomic(dir, sceneFilePath(projectPath, storyId, scene.id), { v: 1, ...scene });
}

// ─── Director Progression Plan ───────────────────────────────────────────────

const BEAT_KINDS = new Set<DirectorBeatKind>(["narration", "cast-change", "interact", "transition"]);
const BEAT_STATUSES = new Set<DirectorBeatStatus>(["pending", "active", "done", "skipped", "blocked-player"]);
const PLAN_STATUSES = new Set<DirectorPlanStatus>(["draft", "running", "paused", "completed"]);

function filterCastIdArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const ids = [...new Set(raw.filter((id): id is string => typeof id === "string" && isValidCastId(id)))];
  return ids.length ? ids : undefined;
}

function coerceDirectorBeat(raw: unknown, idx: number): DirectorBeat | null {
  if (!raw || typeof raw !== "object") return null;
  const b = raw as Record<string, unknown>;
  const kind = BEAT_KINDS.has(b.kind as DirectorBeatKind) ? (b.kind as DirectorBeatKind) : "narration";
  const status = BEAT_STATUSES.has(b.status as DirectorBeatStatus) ? (b.status as DirectorBeatStatus) : "pending";
  const id = typeof b.id === "string" && b.id.trim() ? b.id.trim() : `b${idx + 1}`;
  const title = typeof b.title === "string" ? b.title.trim() : "";
  const detail = typeof b.detail === "string" ? b.detail.trim() : "";
  if (!title && !detail) return null;
  const targetCastIds = filterCastIdArray(b.targetCastIds);
  const enterCastIds = filterCastIdArray(b.enterCastIds);
  const leaveCastIds = filterCastIdArray(b.leaveCastIds);
  const producedTurnIndices = Array.isArray(b.producedTurnIndices)
    ? [...new Set(b.producedTurnIndices.filter((n): n is number => typeof n === "number" && Number.isInteger(n) && n > 0))]
    : undefined;
  return {
    id,
    kind,
    title: title || detail.slice(0, 24),
    detail,
    status,
    ...(targetCastIds ? { targetCastIds } : {}),
    ...(enterCastIds ? { enterCastIds } : {}),
    ...(leaveCastIds ? { leaveCastIds } : {}),
    ...(kind === "interact" ? { maxTurns: clampAutoTurnLimit(typeof b.maxTurns === "number" ? b.maxTurns : 2) } : {}),
    ...(kind === "interact" && typeof b.directorCue === "string" && b.directorCue.trim() ? { directorCue: b.directorCue.trim() } : {}),
    ...(typeof b.turnsExecuted === "number" && Number.isFinite(b.turnsExecuted) && b.turnsExecuted >= 0
      ? { turnsExecuted: Math.round(b.turnsExecuted) }
      : {}),
    ...(producedTurnIndices?.length ? { producedTurnIndices } : {}),
  };
}

function coerceTransitionSuggestion(raw: unknown): TransitionSuggestion | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const nextSceneTitle = typeof r.nextSceneTitle === "string" ? r.nextSceneTitle.trim() : "";
  const nextScenePremise = typeof r.nextScenePremise === "string" ? r.nextScenePremise.trim() : "";
  if (!nextSceneTitle && !nextScenePremise) return null;
  return {
    nextSceneTitle: nextSceneTitle || "下一场",
    nextScenePremise,
    suggestedCastIds: filterCastIdArray(r.suggestedCastIds) ?? [],
    suggestSettleCurrent: typeof r.suggestSettleCurrent === "boolean" ? r.suggestSettleCurrent : true,
  };
}

/** Older versions saved this exact v1 shape after consuming a suggestion-only plan.
 * Check the raw fields before coercion can drop malformed beats or suggestions. */
export function isConsumedDirectorPlan(sceneId: string, raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  return r.v === 1 && r.sceneId === sceneId && typeof r.id === "string" && isValidPlanId(r.id)
    && typeof r.authorIdea === "string" && typeof r.approach === "string"
    && PLAN_STATUSES.has(r.status as DirectorPlanStatus)
    && Number.isFinite(r.createdAt) && Number.isFinite(r.updatedAt)
    && Array.isArray(r.beats) && !r.beats.length && r.transitionSuggestion === null;
}

export function coerceDirectorPlan(sceneId: string, raw: unknown): StoryDirectorPlan | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "string" && isValidPlanId(r.id)
    ? r.id
    : generatePlanId(typeof r.createdAt === "number" ? r.createdAt : Date.now(), 0.5);
  const status = PLAN_STATUSES.has(r.status as DirectorPlanStatus) ? (r.status as DirectorPlanStatus) : "draft";
  const rawBeats = Array.isArray(r.beats) ? r.beats : [];
  const rawCoerced: DirectorBeat[] = [];
  for (let i = 0; i < rawBeats.length && rawCoerced.length < MAX_DIRECTOR_BEATS; i++) {
    const coerced = coerceDirectorBeat(rawBeats[i], i);
    if (coerced) rawCoerced.push(coerced);
  }
  const beats = dedupeById(rawCoerced);
  const transitionSuggestion = coerceTransitionSuggestion(r.transitionSuggestion);
  if (!beats.length && !transitionSuggestion) return null;
  return {
    id,
    sceneId,
    authorIdea: typeof r.authorIdea === "string" ? r.authorIdea : "",
    approach: typeof r.approach === "string" ? r.approach : "",
    status,
    beats,
    ...(transitionSuggestion ? { transitionSuggestion } : {}),
    createdAt: typeof r.createdAt === "number" ? r.createdAt : 0,
    updatedAt: typeof r.updatedAt === "number" ? r.updatedAt : 0,
  };
}

export async function loadDirectorPlan(
  projectPath: string,
  storyId: string,
  sceneId: string,
): Promise<StoryDirectorPlan | null> {
  const path = sceneDirectorPlanPath(projectPath, storyId, sceneId);
  try {
    if (!(await fileExists(path))) return null;
    const parsed = JSON.parse(await readFile(path)) as unknown;
    return coerceDirectorPlan(sceneId, parsed);
  } catch (e) {
    console.warn(`[roleplay/story] director-plan.json unreadable for ${sceneId}:`, e);
    return null;
  }
}

export async function saveDirectorPlan(
  projectPath: string,
  storyId: string,
  sceneId: string,
  plan: StoryDirectorPlan,
): Promise<void> {
  const dir = sceneDir(projectPath, storyId, sceneId);
  await writeJsonAtomic(dir, sceneDirectorPlanPath(projectPath, storyId, sceneId), { v: 1, ...plan });
}

export async function clearDirectorPlan(
  projectPath: string,
  storyId: string,
  sceneId: string,
): Promise<void> {
  await removeFile(sceneDirectorPlanPath(projectPath, storyId, sceneId)).catch(() => {});
}

// ─── Cast Persona Card ───────────────────────────────────────────────────────

export async function loadCastPersonaCard(
  projectPath: string,
  storyId: string,
  castId: string,
): Promise<string | null> {
  try {
    const path = castPersonaPath(projectPath, storyId, castId);
    if (!(await fileExists(path))) return null;
    const md = await readFile(path);
    const m = md.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
    return (m ? md.slice(m[0].length) : md).trim();
  } catch {
    return null;
  }
}

export async function saveCastPersonaCard(
  projectPath: string,
  storyId: string,
  member: StoryCastMember,
  instruction: string,
): Promise<void> {
  const dir = castDir(projectPath, storyId, member.id);
  await makeDir(dir);
  const front = [
    "---",
    `id: ${member.id}`,
    `control: ${member.control}`,
    `name: ${member.name}`,
    ...(member.primaryDirPath ? [`primary: ${member.primaryDirPath.split(/[/\\]/).slice(-2).join("/")}`] : []),
    "---",
    "",
  ].join("\n");
  await writeFile(castPersonaPath(projectPath, storyId, member.id), `${front}\n${instruction.trim()}\n`);
}

// ─── Backup-first Story Deletion ─────────────────────────────────────────────

export async function deleteStoryDir(
  projectPath: string,
  storyId: string,
  now: number,
): Promise<string | null> {
  const src = storyDir(projectPath, storyId);
  if (!(await fileExists(src))) return null;
  const backups = `${projectPath}/.ai-writer/backups`;
  await makeDir(backups);
  const dest = `${backups}/roleplay-story-${now}-${storyId}`;
  await renamePath(src, dest);
  return dest;
}
