/**
 * Built-in Director agent for Theater Story Mode:
 * - Assembles strictly causal timeline context with a full global view of the
 *   current scene: shared lore, upstream scene summaries, current premise/goal,
 *   complete dossiers for every present cast member (full persona card, primary
 *   lore index & all facets, private bound lore, causal memories), compact
 *   offstage roster, and full current-scene transcript including private cues —
 *   NEVER future timeline nodes, parallel branches, or discarded scenes.
 * - Plans editable scene progression beat sheets via `runStructuredTask`.
 * - Streams observable literary stage/bridge/transition narration via `streamCompletion`.
 * - Drafts author-confirmed scene transition suggestions via `runStructuredTask`.
 */

import { runStructuredTask } from "../../agent/structured";
import { streamCompletion } from "../../ai";
import { pickConnOptions, type ConnOptions } from "../../ai/conn";
import type { StreamAccounting } from "../../ai/streamUsage";
import type { ToolDefinition } from "../../ai/types";
import { facetKey } from "../../context/loreSelect";
import { fileExists, readFile } from "../../fs/fileio";
import { parseFrontmatter } from "../../fs/markdown";
import type { LoreScope } from "../../lore/collections";
import { readEntityFile } from "../../lore/entity";
import type { LoreEntity, LoreFacet, LoreIndex } from "../../lore/model";
import { resolveLorePins } from "../../lore/resolvePins";
import { isSamePath, pathKey } from "../../paths";
import { kindLabel, loadMemoryDoc } from "../memory";
import type { MemoryRecord } from "../model";
import { mergeStoryKnowledge } from "./knowledge";
import {
  clampAutoTurnLimit,
  generatePlanId,
  MAX_DIRECTOR_BEATS,
  type DirectorBeat,
  type DirectorBeatKind,
  type StoryCastMember,
  type StoryDirectorPlan,
  type StoryFile,
  type StoryScene,
  type StoryTurn,
  type TimelineFile,
  type TransitionSuggestion,
} from "./model";
import { castMemoryPath, loadCastPersonaCard, sceneSummaryPath } from "./store";
import { causalUpstreamSceneIds, filterCausalRecords, sceneOrderMap } from "./timeline";
import { currentPresentCastIds } from "./transcript";

interface DirectorContextInput {
  projectPath: string;
  story: StoryFile;
  timeline: TimelineFile;
  scene: StoryScene;
  turns: readonly StoryTurn[];
  loreIndex?: LoreIndex;
  loreScope?: LoreScope;
}

interface DirectorContextBundle {
  sceneId: string;
  sceneTitle: string;
  scenePremise: string;
  sceneGoal: string;
  summaryText: string;
  presentCast: StoryCastMember[];
  offstageCast: StoryCastMember[];
  allCast: StoryCastMember[];
}

const UPSTREAM_CAP_CHARS = 4000;
const TRANSCRIPT_CAP_CHARS = 8000;
const SHARED_BOUND_CAP_CHARS = 4000;
const PRESENT_CAST_PER_CHAR_CAP = 6000;
const PRESENT_CAST_TOTAL_CAP = 24000;

function singleLineGist(text: string, maxChars = 90): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return "";
  return flat.length <= maxChars ? flat : `${flat.slice(0, maxChars - 1)}…`;
}

function clipText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (!trimmed || maxChars <= 0) return "";
  if (trimmed.length <= maxChars) return trimmed;
  return maxChars === 1 ? "…" : `${trimmed.slice(0, maxChars - 1)}…`;
}

const EMPTY_FRONTMATTER_RE = /^---\r?\n---(?:\r?\n|$)/;

function extractMarkdownBody(raw: string): string {
  const normalized = EMPTY_FRONTMATTER_RE.test(raw) ? raw.replace(EMPTY_FRONTMATTER_RE, "") : raw;
  return parseFrontmatter(normalized).content.trim();
}

function findLoreEntityByDir(
  loreIndex: LoreIndex | undefined,
  dirPath: string | null,
): LoreEntity | undefined {
  if (!loreIndex || !dirPath) return undefined;
  for (const entities of Object.values(loreIndex)) {
    const hit = entities.find((e) => isSamePath(e.dirPath, dirPath));
    if (hit) return hit;
  }
  return undefined;
}

function collectSharedResidentPaths(shared: StoryFile["meta"]["sharedKnowledge"]): string[] {
  const paths: string[] = [];
  for (const entry of shared.pool) {
    if (!entry.dirPath) continue;
    if (entry.core === "resident") {
      paths.push(entry.dirPath);
    }
    if (entry.facets) {
      for (const [file, vis] of Object.entries(entry.facets)) {
        if (vis === "resident") {
          paths.push(facetKey(entry.dirPath, file));
        }
      }
    }
  }
  return paths;
}

function directorPinKey(entityDirPath: string, facetFile: string | null): string {
  return `${pathKey(entityDirPath)}\0${facetFile ?? ""}`;
}

async function renderDirectorBoundPins(opts: {
  loreIndex: LoreIndex;
  paths: readonly string[];
  capChars: number;
  excludeDirPath?: string | null;
  excludePinKeys?: ReadonlySet<string>;
  hiddenNoticeByPinKey?: ReadonlyMap<string, readonly string[]>;
}): Promise<{ text: string; includedPinKeys: Set<string> }> {
  const includedPinKeys = new Set<string>();
  if (!opts.paths.length || opts.capChars <= 0) {
    return { text: "", includedPinKeys };
  }

  const pins = resolveLorePins(opts.paths, Object.values(opts.loreIndex).flat());
  const candidates: { pinKey: string; block: string }[] = [];
  const seenKeys = new Set<string>();

  for (const rawPath of opts.paths) {
    const pin = pins.get(rawPath);
    if (!pin) continue;
    if (opts.excludeDirPath && isSamePath(pin.entity.dirPath, opts.excludeDirPath)) continue;

    const pKey = directorPinKey(pin.entity.dirPath, pin.facetFile);
    if (opts.excludePinKeys?.has(pKey) || seenKeys.has(pKey)) continue;

    let raw = "";
    try {
      raw = await readEntityFile(pin.entity.dirPath, pin.facetFile ?? "index.md");
    } catch {
      continue;
    }
    const body = extractMarkdownBody(raw);
    if (!body) continue;
    seenKeys.add(pKey);

    let heading = `## ${pin.entity.name}`;
    if (pin.facetFile) {
      const facet = pin.entity.facets?.find((f) => f.file === pin.facetFile);
      const title = facet?.title || pin.facetFile;
      if (facet?.hidden) {
        const note = facet.hiddenNote?.trim() ? `；披露提示：${facet.hiddenNote.trim()}` : "";
        heading = `## ${pin.entity.name} · ${title}｜隐藏信息（公开场面勿直接泄露${note}）`;
      } else {
        heading = `## ${pin.entity.name} · ${title}`;
      }
    }
    const hiddenFor = opts.hiddenNoticeByPinKey?.get(pKey);
    if (hiddenFor?.length) {
      heading += `（对 ${hiddenFor.join("、")} 隐藏，勿向其泄露）`;
    }

    candidates.push({ pinKey: pKey, block: `${heading}\n${body}` });
  }

  if (!candidates.length) return { text: "", includedPinKeys };
  const full = candidates.map((c) => c.block).join("\n\n");
  if (full.length <= opts.capChars) {
    for (const c of candidates) includedPinKeys.add(c.pinKey);
    return { text: full, includedPinKeys };
  }

  const footerReserve = 30;
  const blocks: string[] = [];
  let used = 0;
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    const hasMore = i < candidates.length - 1;
    const sep = blocks.length ? 2 : 0;
    const limit = hasMore && opts.capChars > footerReserve ? opts.capChars - footerReserve : opts.capChars;
    if (used + sep + c.block.length <= limit) {
      blocks.push(c.block);
      includedPinKeys.add(c.pinKey);
      used += sep + c.block.length;
    } else {
      if (!blocks.length) {
        const singleCap = hasMore && opts.capChars > footerReserve
          ? opts.capChars - footerReserve
          : opts.capChars;
        const clipped = clipText(c.block, singleCap);
        if (clipped) {
          blocks.push(clipped);
          includedPinKeys.add(c.pinKey);
        }
      }
      break;
    }
  }

  if (!blocks.length) return { text: "", includedPinKeys };
  const omitted = candidates.length - blocks.length;
  if (omitted > 0 && opts.capChars > footerReserve) {
    blocks.push(`（其余 ${omitted} 条关联资料已略去）`);
  }
  return { text: blocks.join("\n\n"), includedPinKeys };
}

function recordOrderNum(id: string): number {
  const n = Number(id.slice(1));
  return Number.isFinite(n) ? n : 0;
}

function formatDirectorMemory(records: readonly MemoryRecord[], maxChars = 2000): string {
  const active = records.filter((r) => r.status !== "void");
  if (!active.length || maxChars <= 0) return "";

  const ordered = [...active].sort((a, b) => {
    const rankDiff = (a.status === "open" ? 0 : 1) - (b.status === "open" ? 0 : 1);
    if (rankDiff !== 0) return rankDiff;
    const idDiff = recordOrderNum(b.id) - recordOrderNum(a.id);
    if (idDiff !== 0) return idDiff;
    return b.turn - a.turn;
  });

  const formatted = ordered.map((r) => {
    const tag = `${kindLabel(r.kind)}/${r.status}`;
    const head = [r.subject, r.title].filter(Boolean).join(" · ");
    const body = r.body.trim();
    return body ? `- [${tag}] ${head}：${body}` : `- [${tag}] ${head}`;
  });

  const full = formatted.join("\n");
  if (full.length <= maxChars) return full;

  const reserveFooter = 28;
  const kept: string[] = [];
  let used = 0;
  for (let i = 0; i < formatted.length; i++) {
    const line = formatted[i];
    const hasMore = i < formatted.length - 1;
    const sep = kept.length ? 1 : 0;
    const limit = hasMore && maxChars > reserveFooter ? maxChars - reserveFooter : maxChars;
    if (used + sep + line.length <= limit) {
      kept.push(line);
      used += sep + line.length;
    } else {
      if (!kept.length) {
        const singleCap = hasMore && maxChars > reserveFooter ? maxChars - reserveFooter : maxChars;
        const clipped = clipText(line, singleCap);
        if (clipped) kept.push(clipped);
      }
      break;
    }
  }

  const omitted = formatted.length - kept.length;
  if (omitted > 0 && maxChars > reserveFooter) {
    kept.push(`（另有 ${omitted} 条较早记忆未展开）`);
  }
  return kept.join("\n");
}

function formatPrimaryFacetLabel(facet: LoreFacet, selfHidden: boolean): string {
  const title = facet.title || facet.file;
  const note = facet.hiddenNote?.trim() ? `；披露提示：${facet.hiddenNote.trim()}` : "";
  if (selfHidden) {
    return `人物分面（${title}｜隐藏信息：该角色本人亦不知情，切勿在公开场面或发给该角色的私密提示中泄露${note}）`;
  }
  if (facet.hidden) {
    return `人物分面（${title}｜隐藏信息：仅导演与知情者掌握，公开场面勿直接泄露${note}）`;
  }
  return `人物分面（${title}）`;
}

const MIN_SECTION_SLICE = 24;

function allocateSubset(
  subset: readonly { index: number; text: string; weight: number }[],
  budgetChars: number,
): { index: number; text: string; alloc: number }[] | null {
  if (!subset.length || budgetChars <= 0) return [];
  const totalSep = (subset.length - 1) * 2;
  const avail = budgetChars - totalSep;
  if (avail <= 0) return null;

  const allocs = subset.map(() => 0);
  const wants = subset.map((s) => s.text.length);
  let remaining = avail;
  const active = subset.map((_, i) => i);

  while (remaining > 0 && active.length > 0) {
    const weightSum = active.reduce((sum, idx) => sum + subset[idx].weight, 0);
    if (weightSum <= 0) break;
    let allocatedThisRound = 0;
    const stillHungry: number[] = [];
    for (const idx of active) {
      const share = Math.max(1, Math.floor((remaining * subset[idx].weight) / weightSum));
      const need = wants[idx] - allocs[idx];
      const add = Math.min(need, share, remaining - allocatedThisRound);
      if (add > 0) {
        allocs[idx] += add;
        allocatedThisRound += add;
      }
      if (allocs[idx] < wants[idx]) {
        stillHungry.push(idx);
      }
    }
    if (allocatedThisRound === 0) break;
    remaining -= allocatedThisRound;
    active.splice(0, active.length, ...stillHungry);
  }

  if (subset.length > 1 && allocs.some((a, i) => a < wants[i] && a < MIN_SECTION_SLICE)) {
    return null;
  }

  return subset
    .map((s, i) => {
      const text = allocs[i] >= wants[i] ? s.text : clipText(s.text, allocs[i]);
      return text ? { index: s.index, text, alloc: allocs[i] } : null;
    })
    .filter((x): x is { index: number; text: string; alloc: number } => x !== null);
}

function packSectionsWithinBudget(
  sections: readonly { text: string; weight: number }[],
  budgetChars: number,
): { index: number; text: string; alloc: number }[] {
  if (!sections.length || budgetChars <= 0) return [];
  const totalSep = (sections.length - 1) * 2;
  const totalChars = sections.reduce((sum, s) => sum + s.text.length, 0) + totalSep;
  if (totalChars <= budgetChars) {
    return sections.map((s, index) => ({ index, text: s.text, alloc: s.text.length }));
  }

  const subset = sections.map((s, index) => ({ index, ...s }));
  while (subset.length > 0) {
    const packed = allocateSubset(subset, budgetChars);
    if (packed !== null) return packed;
    // Drop lowest-weight (on tie, latest) section so remaining sections stay readable.
    let dropIdx = subset.length - 1;
    for (let i = subset.length - 2; i >= 0; i--) {
      if (subset[i].weight < subset[dropIdx].weight) {
        dropIdx = i;
      }
    }
    subset.splice(dropIdx, 1);
  }
  return [];
}

async function buildPresentCastDossier(opts: {
  projectPath: string;
  story: StoryFile;
  timeline: TimelineFile;
  scene: StoryScene;
  member: StoryCastMember;
  maxChars: number;
  sharedPinKeys?: ReadonlySet<string>;
  loreIndex?: LoreIndex;
  loreScope?: LoreScope;
}): Promise<string> {
  const { projectPath, story, timeline, scene, member, maxChars, sharedPinKeys, loreIndex, loreScope } = opts;
  const roleTag = member.control === "player" ? "玩家角色" : "AI角色";
  const header = `### ${member.id} | ${member.name} (${roleTag})`;
  const sections: { text: string; weight: number }[] = [];

  const diskCard = await loadCastPersonaCard(projectPath, story.meta.id, member.id);
  const personaCard = (diskCard ?? member.personaInstruction).trim();
  if (personaCard) {
    sections.push({ text: `扮演指令：\n${personaCard}`, weight: 3 });
  }

  const primaryEntity = findLoreEntityByDir(loreIndex, member.primaryDirPath);
  const primaryDir = primaryEntity?.dirPath ?? member.primaryDirPath;
  if (primaryDir) {
    try {
      const rawIndex = await readEntityFile(primaryDir, "index.md");
      const primaryBody = extractMarkdownBody(rawIndex);
      if (primaryBody) {
        sections.push({ text: `人物主档案：\n${primaryBody}`, weight: 3 });
      }
    } catch {
      // Missing primary lore index keeps character active.
    }

    if (primaryEntity?.facets?.length) {
      const facetItems = await Promise.all(
        primaryEntity.facets.map(async (facet) => {
          try {
            const rawFacet = await readEntityFile(primaryEntity.dirPath, facet.file);
            const body = extractMarkdownBody(rawFacet);
            if (!body) return null;
            const selfHidden = member.knowledge?.primaryFacets?.[facet.file] === "hidden";
            const isHidden = selfHidden || Boolean(facet.hidden);
            return {
              text: `${formatPrimaryFacetLabel(facet, selfHidden)}：\n${body}`,
              weight: isHidden ? 3 : 2,
            };
          } catch {
            return null;
          }
        }),
      );
      for (const item of facetItems) {
        if (item) sections.push(item);
      }
    }
  }

  if (loreIndex) {
    const merged = mergeStoryKnowledge(member, story.meta.sharedKnowledge, loreIndex, loreScope);
    if (merged.privateResidentPaths.length) {
      const privBound = await renderDirectorBoundPins({
        loreIndex,
        paths: merged.privateResidentPaths,
        capChars: Math.min(3000, Math.max(400, Math.floor(maxChars * 0.35))),
        excludeDirPath: primaryDir,
        excludePinKeys: sharedPinKeys,
      });
      if (privBound.text) {
        sections.push({ text: `关联私有资料：\n${privBound.text}`, weight: 2 });
      }
    }
  }

  const memDoc = await loadMemoryDoc(castMemoryPath(projectPath, story.meta.id, member.id));
  const causalMem = filterCausalRecords(memDoc.records, scene.id, timeline);
  const memPrefix = "截至本场的人物记忆：\n";
  const memText = formatDirectorMemory(causalMem, 2000);
  let memSectionIdx = -1;
  if (memText) {
    memSectionIdx = sections.length;
    sections.push({ text: `${memPrefix}${memText}`, weight: 3 });
  }

  const bodyBudget = Math.max(0, maxChars - header.length - 2);
  const packed = packSectionsWithinBudget(sections, bodyBudget);
  const finalBlocks = packed.map((item) => {
    if (item.index === memSectionIdx && item.alloc < sections[item.index].text.length) {
      const memBudget = item.alloc - memPrefix.length;
      if (memBudget > 0) {
        const refined = formatDirectorMemory(causalMem, memBudget);
        if (refined && memPrefix.length + refined.length <= item.alloc) {
          return `${memPrefix}${refined}`;
        }
      }
    }
    return item.text;
  });
  return finalBlocks.length ? `${header}\n\n${finalBlocks.join("\n\n")}` : header;
}

async function formatOffstageCastLine(opts: {
  projectPath: string;
  storyId: string;
  member: StoryCastMember;
  loreIndex?: LoreIndex;
}): Promise<string> {
  const { projectPath, storyId, member, loreIndex } = opts;
  const roleTag = member.control === "player" ? "玩家角色" : "AI角色";
  const diskCard = await loadCastPersonaCard(projectPath, storyId, member.id);
  const personaGist = singleLineGist(diskCard ?? member.personaInstruction, 240);

  let loreGist = "";
  const entity = findLoreEntityByDir(loreIndex, member.primaryDirPath);
  if (entity?.summary?.trim()) {
    loreGist = singleLineGist(entity.summary, 200);
  } else if (member.primaryDirPath) {
    try {
      const raw = await readEntityFile(member.primaryDirPath, "index.md");
      loreGist = singleLineGist(extractMarkdownBody(raw), 200);
    } catch {
      // Missing primary lore index keeps offstage cast intact.
    }
  }

  const summaryParts = [personaGist, loreGist ? `设定：${loreGist}` : ""].filter(Boolean);
  return summaryParts.length
    ? `- ${member.id} | ${member.name} (${roleTag}) — ${summaryParts.join("；")}`
    : `- ${member.id} | ${member.name} (${roleTag})`;
}

/**
 * Build a global current-scene context snapshot for the Director with strict
 * timeline causality. Excludes future nodes, parallel branches, and discarded scenes.
 */
export async function buildDirectorContext(
  input: DirectorContextInput,
): Promise<DirectorContextBundle> {
  const { projectPath, story, timeline, scene, turns, loreIndex, loreScope } = input;
  const sections: string[] = [];

  sections.push(`【故事】${story.meta.title}`);

  const sharedPremise = story.meta.sharedKnowledge.premise.trim();
  const sharedNotes = story.meta.sharedKnowledge.notes.trim();
  if (sharedPremise || sharedNotes) {
    const sharedParts: string[] = [];
    if (sharedPremise) sharedParts.push(`背景前提：${sharedPremise}`);
    if (sharedNotes) sharedParts.push(`公开准则：${sharedNotes}`);
    sections.push(`【公共背景（全员可见）】\n${sharedParts.join("\n")}`);
  }

  const presentIds = new Set(currentPresentCastIds(scene.castIds, turns));
  const presentCast = story.cast.filter((c) => presentIds.has(c.id));
  const offstageCast = story.cast.filter((c) => !presentIds.has(c.id));

  const sharedHiddenByPinKey = new Map<string, string[]>();
  const addHidden = (dirPath: string, facetFile: string, name: string) => {
    const key = directorPinKey(dirPath, facetFile);
    const list = sharedHiddenByPinKey.get(key) ?? [];
    if (!list.includes(name)) list.push(name);
    sharedHiddenByPinKey.set(key, list);
  };
  for (const member of presentCast) {
    if (member.primaryDirPath && member.knowledge?.primaryFacets) {
      for (const [facetFile, vis] of Object.entries(member.knowledge.primaryFacets)) {
        if (vis === "hidden") addHidden(member.primaryDirPath, facetFile, member.name);
      }
    }
    for (const entry of member.knowledge?.pool ?? []) {
      if (!entry.dirPath || !entry.facets) continue;
      if (member.primaryDirPath && isSamePath(entry.dirPath, member.primaryDirPath)) continue;
      for (const [facetFile, vis] of Object.entries(entry.facets)) {
        if (vis === "hidden") addHidden(entry.dirPath, facetFile, member.name);
      }
    }
  }

  let sharedPinKeys: Set<string> | undefined;
  if (loreIndex && story.meta.sharedKnowledge.pool.length) {
    const sharedPaths = collectSharedResidentPaths(story.meta.sharedKnowledge);
    if (sharedPaths.length) {
      const sharedBound = await renderDirectorBoundPins({
        loreIndex,
        paths: sharedPaths,
        capChars: SHARED_BOUND_CAP_CHARS,
        hiddenNoticeByPinKey: sharedHiddenByPinKey,
      });
      if (sharedBound.text) {
        sections.push(`【故事公共知识条目】\n${sharedBound.text}`);
        sharedPinKeys = sharedBound.includedPinKeys;
      }
    }
  }

  // Strictly upstream non-discarded scene summaries, most recent prioritized within cap.
  const upstreamIds = causalUpstreamSceneIds(scene.id, timeline);
  if (upstreamIds.length) {
    const { sceneOrder } = sceneOrderMap(timeline);
    const sceneById = new Map(timeline.scenes.map((s) => [s.id, s] as const));
    const orderedUpstream = [...upstreamIds].sort(
      (a, b) => (sceneOrder.get(a) ?? 0) - (sceneOrder.get(b) ?? 0),
    );
    const upstreamChunks: string[] = [];
    let used = 0;
    for (let i = orderedUpstream.length - 1; i >= 0; i--) {
      const sid = orderedUpstream[i];
      const sObj = sceneById.get(sid);
      const sPath = sceneSummaryPath(projectPath, story.meta.id, sid);
      if (!(await fileExists(sPath))) continue;
      let text = "";
      try {
        text = (await readFile(sPath)).trim();
      } catch {
        continue;
      }
      if (!text) continue;
      const entry = `[${sObj?.title ?? sid}]\n${text}`;
      if (used + entry.length > UPSTREAM_CAP_CHARS && upstreamChunks.length > 0) break;
      const clipped = entry.length > UPSTREAM_CAP_CHARS ? entry.slice(0, UPSTREAM_CAP_CHARS) : entry;
      upstreamChunks.unshift(clipped);
      used += clipped.length;
    }
    if (upstreamChunks.length) {
      sections.push(`【前置已发生场景摘要】\n${upstreamChunks.join("\n\n")}`);
    }
  }

  const node = timeline.nodes.find((n) => n.id === scene.timelineNodeId);
  const currentHeader = [
    node ? `时间节点：${node.label}` : "",
    `当前场景：${scene.title}`,
    scene.premise.trim() ? `本场前提：${scene.premise.trim()}` : "",
    scene.goal.trim() ? `当前目标/推进意图：${scene.goal.trim()}` : "",
  ].filter(Boolean);
  sections.push(`【当前场景状态】\n${currentHeader.join("\n")}`);

  if (presentCast.length) {
    const perCharCap = Math.min(
      PRESENT_CAST_PER_CHAR_CAP,
      Math.max(400, Math.floor((PRESENT_CAST_TOTAL_CAP - Math.max(0, presentCast.length - 1) * 2) / presentCast.length)),
    );
    const dossiers = await Promise.all(
      presentCast.map((member) =>
        buildPresentCastDossier({
          projectPath,
          story,
          timeline,
          scene,
          member,
          maxChars: perCharCap,
          sharedPinKeys,
          loreIndex,
          loreScope,
        }),
      ),
    );
    sections.push(`【当前在场角色完整档案】\n${dossiers.join("\n\n")}`);
  } else {
    sections.push("【当前在场角色完整档案】\n（暂无角色在场）");
  }

  if (offstageCast.length) {
    const offstageLines = await Promise.all(
      offstageCast.map((member) =>
        formatOffstageCastLine({
          projectPath,
          storyId: story.meta.id,
          member,
          loreIndex,
        }),
      ),
    );
    sections.push(`【场外待命角色】\n${offstageLines.join("\n")}`);
  }

  const castNameById = new Map(story.cast.map((c) => [c.id, c.name] as const));
  if (turns.length) {
    const formattedTurns: string[] = [];
    let used = 0;
    for (let i = turns.length - 1; i >= 0; i--) {
      const t = turns[i];
      const speaker =
        t.kind === "director"
          ? "导演"
          : t.kind === "system"
            ? "系统"
            : t.actorName || "角色";
      let prefix = "";
      if (t.visibility !== "public") {
        const targets = t.visibility.only.map((id) => castNameById.get(id) ?? id).join("、");
        prefix = `[私密·仅 ${targets || "指定角色"} 可见] `;
      }
      const line = `[#${t.index}] ${prefix}${speaker}：${t.text}`;
      if (used + line.length > TRANSCRIPT_CAP_CHARS && formattedTurns.length > 0) break;
      formattedTurns.unshift(line);
      used += line.length + 1;
    }
    sections.push(`【当前场景场记】\n${formattedTurns.join("\n")}`);
  } else {
    sections.push("【当前场景场记】\n（尚未开演，暂无台词）");
  }

  return {
    sceneId: scene.id,
    sceneTitle: scene.title,
    scenePremise: scene.premise,
    sceneGoal: scene.goal,
    summaryText: sections.join("\n\n"),
    presentCast,
    offstageCast,
    allCast: [...story.cast],
  };
}

const PROPOSE_PROGRESSION_PLAN_TOOL: ToolDefinition = {
  type: "function",
  function: {
    name: "propose_progression_plan",
    description: "Propose a structured step-by-step beat schedule to advance the current story scene.",
    parameters: {
      type: "object",
      properties: {
        approach: {
          type: "string",
          description: "Brief 1-3 sentence progression rationale summarizing how this plan advances the scene.",
        },
        beats: {
          type: "array",
          description: "Ordered list of 2 to 6 executable scene beats.",
          items: {
            type: "object",
            properties: {
              kind: {
                type: "string",
                enum: ["narration", "cast-change", "interact", "transition"],
                description:
                  "narration: stage/environment/bridge prose; cast-change: bring actors in or out; interact: multi-turn character exchange; transition: wrap up and bridge toward next scene.",
              },
              title: { type: "string", description: "Short beat title (4-14 chars)." },
              detail: {
                type: "string",
                description: "Director/author-facing guidance (not shown directly to characters).",
              },
              targetCastIds: {
                type: "array",
                items: { type: "string" },
                description: "Optional cast IDs (from the roster) to address/focus on in an interact beat.",
              },
              enterCastIds: {
                type: "array",
                items: { type: "string" },
                description: "Cast IDs to bring into the scene in a cast-change beat.",
              },
              leaveCastIds: {
                type: "array",
                items: { type: "string" },
                description: "Cast IDs to step out of the scene in a cast-change beat.",
              },
              maxTurns: {
                type: "number",
                description: "Max dialogue turns for an interact beat (1..10, typically 2-4).",
              },
              directorCue: {
                type: "string",
                description: "For interact beats: a short, non-spoilery out-of-character cue injected to participating AI characters (pacing/focus). Must NEVER reveal hidden facets, private memories, or secrets unknown to all present characters. Omit for non-interact beats.",
              },
            },
            required: ["kind", "title", "detail"],
          },
        },
      },
      required: ["approach", "beats"],
    },
  },
};

const VALID_BEAT_KINDS = new Set<DirectorBeatKind>(["narration", "cast-change", "interact", "transition"]);

function filterValidIds(ids: unknown, validSet: ReadonlySet<string>): string[] | undefined {
  if (!Array.isArray(ids)) return undefined;
  const cleaned = [...new Set(ids.filter((id): id is string => typeof id === "string" && validSet.has(id)))];
  return cleaned.length ? cleaned : undefined;
}

export async function planSceneProgression(opts: {
  conn: ConnOptions;
  accounting?: StreamAccounting;
  context: DirectorContextBundle;
  authorIdea: string;
  directorInstruction?: string;
  revisionFeedback?: string;
  existingPlan?: StoryDirectorPlan | null;
  signal?: AbortSignal;
  now?: number;
}): Promise<StoryDirectorPlan> {
  const idea = opts.authorIdea.trim();
  const feedback = opts.revisionFeedback?.trim() ?? "";
  const extraDirection = opts.directorInstruction?.trim() ?? "";

  const systemParts = [
    "你是故事剧场中的内置导演（Director），拥有当前场景的全局视野（掌握在场角色完整档案、设定、截至本场的记忆以及场内全部场记），负责统筹单场戏剧的场面描写、角色调度、对手戏节拍与转场衔接。",
    "硬性准则：",
    "1. 只依据提供的因果前置与当前场景全局档案来规划，尊重各角色自身的信息边界，且不得杜撰未发生的未来剧情或替任何角色代写台词。`detail` 仅供作者与导演的全局视角阅读，不会直接发给角色；凡是 `interact` 步骤，请另外填写简短、无剧透的 `directorCue` 作为发给在场 AI 角色的戏外节拍与焦点引导（严禁在 `directorCue` 中泄露任何隐藏分面、私有记忆或角色本人不知晓的秘密）；非 `interact` 步骤不要填写 `directorCue`。",
    "2. 只能使用花名册里真实存在的 cast id（如 sc-xxx）填写 targetCastIds / enterCastIds / leaveCastIds；如果没有合适对象就省略或留空数组。",
    "3. 每个步骤必须是 4 种类型之一：narration（旁白/场面描写/上下文填补）、cast-change（角色入场或离场）、interact（角色互动回合）、transition（收束本场并衔接下场）。",
    "4. 如果作者写了推进思路，必须严格忠实拆解为可执行步骤，不要擅自推翻或篡改作者给出的走势；如果作者未写思路，则顺应当前张力与人物动机提出自然紧凑的推进方案（2～5 步）。",
  ];
  if (extraDirection) {
    systemParts.push(`导演附加风格与调度偏好：\n${extraDirection}`);
  }

  const userParts = [opts.context.summaryText];
  if (idea) {
    userParts.push(`【作者推进思路（请严格按此拆解规划）】\n${idea}`);
  } else {
    userParts.push("【作者推进思路】\n（作者未指定具体方向，请根据当前场记与张力自主规划 2～5 步推进方案）");
  }
  if (opts.existingPlan && feedback) {
    const prevSteps = opts.existingPlan.beats
      .map((b, i) => `${i + 1}. [${b.kind}] ${b.title}：${b.detail}${b.directorCue ? `（角色提示：${b.directorCue}）` : ""}`)
      .join("\n");
    userParts.push(`【上一版草案】\n思路：${opts.existingPlan.approach}\n步骤：\n${prevSteps}`);
    userParts.push(`【作者修改意见（请据此修订）】\n${feedback}`);
  }

  const raw = await runStructuredTask({
    ...pickConnOptions(opts.conn),
    systemPrompt: systemParts.join("\n\n"),
    toolInstruction: "Call propose_progression_plan once with approach and 2-6 concrete beats.",
    jsonInstruction:
      'Respond with ONLY JSON matching {"approach": string, "beats": [{"kind": "narration"|"cast-change"|"interact"|"transition", "title": string, "detail": string, "targetCastIds"?: string[], "enterCastIds"?: string[], "leaveCastIds"?: string[], "maxTurns"?: number, "directorCue"?: string}]}.',
    outputTool: PROPOSE_PROGRESSION_PLAN_TOOL,
    userContent: userParts.join("\n\n"),
    ...(opts.accounting ? { accounting: opts.accounting } : {}),
    signal: opts.signal,
  });

  const parsedRaw = JSON.parse(raw) as unknown;
  if (!parsedRaw || typeof parsedRaw !== "object" || Array.isArray(parsedRaw)) {
    throw new Error("导演未能生成有效的推进步骤，请补充提示后重试。");
  }
  const parsed = parsedRaw as {
    approach?: unknown;
    beats?: unknown[];
  };
  const validCastSet = new Set(opts.context.allCast.map((c) => c.id));
  const rawBeats = Array.isArray(parsed.beats) ? parsed.beats : [];
  const beats: DirectorBeat[] = [];

  for (let i = 0; i < rawBeats.length && beats.length < MAX_DIRECTOR_BEATS; i++) {
    const item = rawBeats[i];
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const kind = VALID_BEAT_KINDS.has(r.kind as DirectorBeatKind)
      ? (r.kind as DirectorBeatKind)
      : "narration";
    const title = typeof r.title === "string" ? r.title.trim() : "";
    const detail = typeof r.detail === "string" ? r.detail.trim() : "";
    if (!title && !detail) continue;

    const targetCastIds = filterValidIds(r.targetCastIds, validCastSet);
    const enterCastIds = filterValidIds(r.enterCastIds, validCastSet);
    const leaveCastIds = filterValidIds(r.leaveCastIds, validCastSet);
    const maxTurns = kind === "interact"
      ? clampAutoTurnLimit(typeof r.maxTurns === "number" ? r.maxTurns : 2)
      : undefined;
    const directorCue = typeof r.directorCue === "string" && r.directorCue.trim()
      ? r.directorCue.trim()
      : undefined;

    beats.push({
      id: `b${beats.length + 1}`,
      kind,
      title: title || detail.slice(0, 18),
      detail,
      status: "pending",
      ...(kind === "interact" && targetCastIds ? { targetCastIds } : {}),
      ...(kind === "cast-change" && enterCastIds ? { enterCastIds } : {}),
      ...(kind === "cast-change" && leaveCastIds ? { leaveCastIds } : {}),
      ...(maxTurns !== undefined ? { maxTurns } : {}),
      ...(kind === "interact" && directorCue ? { directorCue } : {}),
    });
  }

  if (!beats.length) {
    throw new Error("导演未能生成有效的推进步骤，请补充提示后重试。");
  }

  const nowMs = opts.now ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const approach = typeof parsed.approach === "string" && parsed.approach.trim()
    ? parsed.approach.trim()
    : idea || beats.map((b) => b.title).join(" → ");

  return {
    id: generatePlanId(nowMs, Math.random()),
    sceneId: opts.context.sceneId,
    authorIdea: idea,
    approach,
    status: "draft",
    beats,
    createdAt: nowSec,
    updatedAt: nowSec,
  };
}

export async function streamDirectorNarration(opts: {
  conn: ConnOptions;
  accounting?: StreamAccounting;
  context: DirectorContextBundle;
  mode: "narration" | "entrance" | "transition";
  beatTitle?: string;
  beatDetail?: string;
  hint?: string;
  directorInstruction?: string;
  signal?: AbortSignal;
  onText?: (accumulated: string) => void;
}): Promise<string> {
  const modePrompt =
    opts.mode === "transition"
      ? "当前任务是撰写【转场衔接 / 收束描写】：自然收拢本场氛围或时间推移，为下一场做好时空与情绪桥梁。"
      : opts.mode === "entrance"
        ? "当前任务是撰写【角色动向与场内衔接描写】：用简练的画面感交代角色进退场后的场内变化。"
        : "当前任务是撰写【场面描写 / 上下文填补】：补充环境细节、时间流逝、气氛变化或客观事件，自然衔接当前戏份。";

  const systemParts = [
    "你是故事剧场里的内置导演，拥有当前场景角色完整设定作为描写参考，负责撰写直接呈现在剧本舞台上的第三人称场面描写与转场过渡。",
    modePrompt,
    "硬性限制：",
    "1. 只写舞台上可被在场人物直接观察到的环境、光影、声响、节奏与客观动向，让外貌、气质与动作细节贴合角色档案。",
    "2. 严禁替任何角色（尤其是玩家角色）说出对白、决定行动走向或揣测私密心理。",
    "3. 公开旁白中不要直接拆穿或泄露角色的私有记忆/私密设定（除非通过可观察到的表面迹象体现）。",
    "4. 直接输出紧凑克制的文学性正文（通常 1～3 段），不要加标题、编号、括号注脚或任何解释。",
  ];
  if (opts.directorInstruction?.trim()) {
    systemParts.push(`导演叙事偏好：\n${opts.directorInstruction.trim()}`);
  }

  const userParts = [opts.context.summaryText];
  if (opts.beatTitle || opts.beatDetail) {
    userParts.push(`【本步执行要求】\n${[opts.beatTitle, opts.beatDetail].filter(Boolean).join("：")}`);
  }
  if (opts.hint?.trim()) {
    userParts.push(`【补充指示】\n${opts.hint.trim()}`);
  }

  let accumulated = "";
  await streamCompletion({
    ...pickConnOptions(opts.conn),
    serverTools: undefined,
    messages: [
      { role: "system", content: systemParts.join("\n\n") },
      { role: "user", content: userParts.join("\n\n") },
    ],
    ...(opts.accounting ? { accounting: opts.accounting } : {}),
    signal: opts.signal,
    onChunk: (chunk) => {
      if ("text" in chunk) {
        accumulated += chunk.text;
        opts.onText?.(accumulated);
      }
    },
  });

  return accumulated.trim();
}

const DRAFT_TRANSITION_TOOL: ToolDefinition = {
  type: "function",
  function: {
    name: "draft_transition_suggestion",
    description: "Draft metadata for transitioning into the next story scene after a transition beat.",
    parameters: {
      type: "object",
      properties: {
        nextSceneTitle: { type: "string", description: "Concise title for the next scene." },
        nextScenePremise: {
          type: "string",
          description: "Opening premise (time, place, immediate situation) carrying over from this scene.",
        },
        suggestedCastIds: {
          type: "array",
          items: { type: "string" },
          description: "Cast IDs expected to start in the next scene.",
        },
        suggestSettleCurrent: {
          type: "boolean",
          description: "True if current scene had meaningful events that should be settled into cast memory first.",
        },
      },
      required: ["nextSceneTitle", "nextScenePremise"],
    },
  },
};

export async function draftTransitionSuggestion(opts: {
  conn: ConnOptions;
  accounting?: StreamAccounting;
  context: DirectorContextBundle;
  nextNodeLabel?: string | null;
  hint?: string;
  directorInstruction?: string;
  signal?: AbortSignal;
}): Promise<TransitionSuggestion> {
  const systemParts = [
    "你是故事剧场里的内置导演。当前场景即将转入下一场，请起草下一场的基础开场信息，供作者确认后再创建/切换场景。",
    "仅使用花名册中真实存在的 cast id。",
  ];
  if (opts.directorInstruction?.trim()) {
    systemParts.push(`导演风格偏好：\n${opts.directorInstruction.trim()}`);
  }

  const userParts = [opts.context.summaryText];
  if (opts.nextNodeLabel?.trim()) {
    userParts.push(`【目标时间线节点】\n${opts.nextNodeLabel.trim()}`);
  }
  if (opts.hint?.trim()) {
    userParts.push(`【转场提示】\n${opts.hint.trim()}`);
  }

  const raw = await runStructuredTask({
    ...pickConnOptions(opts.conn),
    systemPrompt: systemParts.join("\n\n"),
    toolInstruction: "Call draft_transition_suggestion once with next scene title, premise, and suggested cast ids.",
    jsonInstruction:
      'Respond with ONLY JSON: {"nextSceneTitle": string, "nextScenePremise": string, "suggestedCastIds": string[], "suggestSettleCurrent": boolean}.',
    outputTool: DRAFT_TRANSITION_TOOL,
    userContent: userParts.join("\n\n"),
    ...(opts.accounting ? { accounting: opts.accounting } : {}),
    signal: opts.signal,
  });

  const parsedRaw = JSON.parse(raw) as unknown;
  const parsed =
    parsedRaw && typeof parsedRaw === "object" && !Array.isArray(parsedRaw)
      ? (parsedRaw as Record<string, unknown>)
      : {};
  const validCast = new Set(opts.context.allCast.map((c) => c.id));
  const pickedIds = filterValidIds(parsed.suggestedCastIds, validCast)
    ?? opts.context.presentCast.map((c) => c.id);

  const nextSceneTitle = typeof parsed.nextSceneTitle === "string" && parsed.nextSceneTitle.trim()
    ? parsed.nextSceneTitle.trim()
    : (opts.nextNodeLabel?.trim() || "下一场");
  const nextScenePremise = typeof parsed.nextScenePremise === "string"
    ? parsed.nextScenePremise.trim()
    : "";
  const suggestSettleCurrent = typeof parsed.suggestSettleCurrent === "boolean"
    ? parsed.suggestSettleCurrent
    : opts.context.summaryText.includes("[#");

  return {
    nextSceneTitle,
    nextScenePremise,
    suggestedCastIds: pickedIds,
    suggestSettleCurrent,
  };
}
