/** The director can inspect present cast secrets. Keep these readers separate
 * from a performing actor's knowledge and causal memory projection. */
import { facetKey } from "../../context/loreSelect";
import { parseFrontmatter } from "../../fs/markdown";
import type { LoreScope } from "../../lore/collections";
import { readEntityFile } from "../../lore/entity";
import type { LoreEntity, LoreFacet, LoreIndex } from "../../lore/model";
import { resolveLorePins } from "../../lore/resolvePins";
import { isSamePath, pathKey } from "../../paths";
import { kindLabel, loadMemoryDoc } from "../memory";
import type { MemoryRecord } from "../model";
import { mergeStoryKnowledge } from "./knowledge";
import { clipText, packSectionsWithinBudget } from "./directorBudget";
import type { StoryCastMember, StoryFile, StoryScene, TimelineFile } from "./model";
import { castMemoryPath, loadCastPersonaCard } from "./store";
import { filterCausalRecords } from "./timeline";

function singleLineGist(text: string, maxChars = 90): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return "";
  return flat.length <= maxChars ? flat : `${flat.slice(0, maxChars - 1)}…`;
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

export function collectSharedResidentPaths(shared: StoryFile["meta"]["sharedKnowledge"]): string[] {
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

export function directorPinKey(entityDirPath: string, facetFile: string | null): string {
  return `${pathKey(entityDirPath)}\0${facetFile ?? ""}`;
}

export async function renderDirectorBoundPins(opts: {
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

export async function buildPresentCastDossier(opts: {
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

export async function formatOffstageCastLine(opts: {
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
