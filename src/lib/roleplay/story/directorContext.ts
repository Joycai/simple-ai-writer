import { fileExists, readFile } from "../../fs/fileio";
import type { LoreScope } from "../../lore/collections";
import type { LoreIndex } from "../../lore/model";
import { isSamePath } from "../../paths";
import {
  buildPresentCastDossier,
  collectSharedResidentPaths,
  directorPinKey,
  formatOffstageCastLine,
  renderDirectorBoundPins,
} from "./directorDossier";
import type { StoryCastMember, StoryFile, StoryScene, StoryTurn, TimelineFile } from "./model";
import { sceneSummaryPath } from "./store";
import { causalUpstreamSceneIds, sceneOrderMap } from "./timeline";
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

export interface DirectorContextBundle {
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
