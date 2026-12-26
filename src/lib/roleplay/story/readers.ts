/**
 * Story Mode tool readers (`storyConversationReader` & `storySceneReader`).
 *
 * Implements the exact existing `ConversationReader` and `SceneReader` interfaces so
 * Story Mode characters and Story Narrator work with 0 new tool schemas.
 */

import { fileExists, readFile } from "../../fs/fileio";
import { parseFrontmatter } from "../../fs/markdown";
import { areaEntities, scanArea } from "../area";
import type { ConversationReader } from "../conversationTools";
import { loadMemoryDoc } from "../memory";
import type { MemoryRecord, SceneTurn } from "../model";
import type { AreaNote, SceneInfo, SceneReader, SceneSlice } from "../sceneTools";
import type { StoryCastMember, StoryFile, StoryScene, TimelineFile } from "./model";
import {
  castMemoryPath,
  sceneSummaryPath,
  sceneTranscriptPath,
  storyAreasRoot,
} from "./store";
import { sceneOrderMap } from "./timeline";
import { derivePresenceSpans, isTurnVisibleToActor, loadStoryTranscript } from "./transcript";

/**
 * Create a `ConversationReader` scoped to one AI cast member's causally valid
 * and participated scenes within a story.
 */
export function storyConversationReader(
  projectPath: string,
  storyId: string,
  currentSceneId: string,
  castId: string,
  timeline: TimelineFile | (() => TimelineFile),
  castMap: ReadonlyMap<string, Pick<StoryCastMember, "id" | "name">>,
): ConversationReader {
  const resolveScenes = async (): Promise<{
    ordered: { no: number; scene: StoryScene; visibleTurns: SceneTurn[]; renumbered: boolean }[];
    currentNo: number;
  }> => {
    const tl = typeof timeline === "function" ? timeline() : timeline;
    const { sceneOrder, discarded } = sceneOrderMap(tl);
    const currentOrder = sceneOrder.get(currentSceneId) ?? 0;

    // Collect non-discarded scenes at order <= currentOrder in causal order.
    const candidates = tl.scenes
      .filter((s) => {
        if (discarded.has(s.id)) return false;
        if (s.id === currentSceneId) return true;
        const order = sceneOrder.get(s.id);
        return order !== undefined && order < currentOrder;
      })
      .sort((a, b) => (sceneOrder.get(a.id) ?? 0) - (sceneOrder.get(b.id) ?? 0) || a.createdAt - b.createdAt);

    const participated: { scene: StoryScene; visibleTurns: SceneTurn[]; renumbered: boolean }[] = [];
    for (const scene of candidates) {
      const { turns, renumbered } = await loadStoryTranscript(
        sceneTranscriptPath(projectPath, storyId, scene.id),
      );
      const spans = derivePresenceSpans(scene.castIds, turns);
      const actorEverPresent = (spans.get(castId)?.length ?? 0) > 0;
      if (scene.id !== currentSceneId && !actorEverPresent) continue;

      const visible = turns
        .filter((t) => isTurnVisibleToActor(t, castId, spans))
        .map((t, idx): SceneTurn => {
          const isSelf = t.kind === "dialogue" && t.actorId === castId;
          const label = t.kind === "director"
            ? (t.visibility === "public" ? "导演" : "导演（私密）")
            : t.kind === "system"
              ? "系统"
              : (t.actorName || (t.actorId ? castMap.get(t.actorId)?.name : undefined) || "角色");
          return {
            index: idx + 1,
            speaker: isSelf ? "agent" : "author",
            speakerName: label,
            at: t.at,
            text: t.text,
          };
        });
      if (scene.id !== currentSceneId && !visible.length) continue;
      participated.push({ scene, visibleTurns: visible, renumbered });
    }

    const ordered = participated.map((item, idx) => ({ ...item, no: idx + 1 }));
    const currentEntry = ordered.find((x) => x.scene.id === currentSceneId);
    return {
      ordered,
      currentNo: currentEntry?.no ?? Math.max(1, ordered.length),
    };
  };

  return {
    scenes: async () => {
      const { ordered, currentNo } = await resolveScenes();
      return {
        current: currentNo,
        past: ordered.filter((x) => x.no !== currentNo).map((x) => x.no),
      };
    },
    read: async (sceneNo) => {
      const { ordered } = await resolveScenes();
      const hit = ordered.find((x) => x.no === sceneNo);
      return hit
        ? { turns: hit.visibleTurns, renumbered: hit.renumbered }
        : { turns: [], renumbered: false };
    },
  };
}

function mapStoryTurnToNarrator(
  t: {
    index: number;
    kind: "director" | "dialogue" | "system";
    actorId: string | null;
    actorName: string;
    visibility: "public" | { only: string[] };
    at: number;
    text: string;
  },
  castMap: ReadonlyMap<string, Pick<StoryCastMember, "id" | "name">>,
): SceneTurn {
  const baseName = t.kind === "director"
    ? "导演"
    : t.kind === "system"
      ? "系统"
      : (t.actorName || (t.actorId ? castMap.get(t.actorId)?.name : undefined) || "角色");
  const priv = t.visibility !== "public"
    ? `（私密→${t.visibility.only.map((id) => castMap.get(id)?.name ?? id).join("、")}）`
    : "";
  return {
    index: t.index,
    speaker: "agent",
    speakerName: `${baseName}${priv}`,
    at: t.at,
    text: t.text,
  };
}

function projectNarratorRecord(
  r: MemoryRecord,
  sceneOrder: ReadonlyMap<string, number>,
  discarded: ReadonlySet<string>,
): MemoryRecord {
  if (
    r.resolvedInSceneId
    && r.status !== "open"
    && (discarded.has(r.resolvedInSceneId) || !sceneOrder.has(r.resolvedInSceneId))
  ) {
    return { ...r, status: "open", resolvedInSceneId: null };
  }
  return r;
}

/**
 * Build a read-only `SceneReader` over a Story's timeline-ordered non-discarded scenes
 * (`sn-*`) AND each AI cast member's subjective memory / story-isolated area (`sc-*`).
 *
 * Uses zero new tool schemas — reuses `list_scenes`, `read_scene`, `read_scene_summary`,
 * `read_scene_memory`, and `search_scenes` from `NARRATOR_PRESET`.
 */
export function storySceneReader(
  projectPath: string,
  storyId: string,
  getStory: () => StoryFile | null,
  getTimeline: () => TimelineFile | null,
): SceneReader {
  return {
    list: async (): Promise<SceneInfo[]> => {
      const story = getStory();
      const timeline = getTimeline();
      if (!story || !timeline) return [];

      const { nodeOrder, sceneOrder, discarded } = sceneOrderMap(timeline);
      const isLiveStoryScene = (sid: string | null | undefined): boolean =>
        !sid || (!discarded.has(sid) && sceneOrder.has(sid));
      const nodeById = new Map(timeline.nodes.map((n) => [n.id, n] as const));
      const orderedScenes = timeline.scenes
        .filter((s) => s.status !== "discarded")
        .sort((a, b) =>
          (nodeOrder.get(a.timelineNodeId) ?? 0) - (nodeOrder.get(b.timelineNodeId) ?? 0)
          || a.createdAt - b.createdAt,
        );

      const sceneInfos: SceneInfo[] = await Promise.all(orderedScenes.map(async (scene, idx) => {
        const nodeLabel = nodeById.get(scene.timelineNodeId)?.label ?? "时间线";
        const { turns } = await loadStoryTranscript(sceneTranscriptPath(projectPath, storyId, scene.id));
        const sPath = sceneSummaryPath(projectPath, storyId, scene.id);
        let gist = "";
        if (await fileExists(sPath)) {
          const sum = (await readFile(sPath)).trim();
          gist = sum.split(/\r?\n/).find((l) => l.trim() && !l.startsWith("#"))?.trim().slice(0, 80) ?? "";
        }
        if (!gist && turns.length) {
          const last = turns[turns.length - 1];
          gist = `${last.actorName || last.kind}: ${last.text.slice(0, 60)}`;
        }
        return {
          agentId: scene.id,
          name: `[T${(nodeOrder.get(scene.timelineNodeId) ?? idx) + 1} ${nodeLabel}] ${scene.title}（${scene.status === "settled" ? "已结算" : "进行中"}）`,
          primary: "",
          turnCount: turns.length,
          openMemory: 0,
          lastAt: turns[turns.length - 1]?.at ?? scene.updatedAt,
          gist,
          sceneNo: 1,
          archives: [],
        };
      }));

      const castInfos: SceneInfo[] = await Promise.all(
        story.cast
          .filter((c) => c.control === "agent")
          .map(async (member) => {
            const doc = await loadMemoryDoc(castMemoryPath(projectPath, storyId, member.id));
            const openCount = doc.records
              .filter((r) => isLiveStoryScene(r.storySceneId))
              .map((r) => projectNarratorRecord(r, sceneOrder, discarded))
              .filter((r) => r.status === "open")
              .length;
            return {
              agentId: member.id,
              name: `${member.name}（角色主观记忆 · 仅为其以为之事，未必等同客观事实）`,
              primary: "",
              turnCount: 0,
              openMemory: openCount,
              lastAt: member.updatedAt,
              gist: member.personaInstruction.slice(0, 60),
              sceneNo: 1,
              archives: [],
            };
          }),
      );

      return [...sceneInfos, ...castInfos];
    },

    read: async (id): Promise<SceneSlice> => {
      const story = getStory();
      const timeline = getTimeline();
      if (!story || !timeline) return { turns: [], total: 0, renumbered: false };
      const scene = timeline.scenes.find((s) => s.id === id && s.status !== "discarded");
      if (!scene) {
        return { turns: [], total: 0, renumbered: false };
      }
      const castMap = new Map(story.cast.map((c) => [c.id, c] as const));
      const { turns, renumbered } = await loadStoryTranscript(
        sceneTranscriptPath(projectPath, storyId, id),
      );
      const mapped = turns.map((t) => mapStoryTurnToNarrator(t, castMap));
      return { turns: mapped, total: mapped.length, renumbered };
    },

    summary: async (id): Promise<string> => {
      const timeline = getTimeline();
      const scene = timeline?.scenes.find((s) => s.id === id && s.status !== "discarded");
      if (!scene) return "";
      const sPath = sceneSummaryPath(projectPath, storyId, id);
      if (await fileExists(sPath)) {
        const text = (await readFile(sPath)).trim();
        if (text) return text;
      }
      const fallback = [scene.premise, scene.goal].filter((x) => x.trim()).join("\n");
      return fallback || "";
    },

    memory: async (id, includeClosed): Promise<MemoryRecord[]> => {
      const story = getStory();
      const timeline = getTimeline();
      const member = story?.cast.find((c) => c.id === id && c.control === "agent");
      if (!member) return [];
      const { sceneOrder, discarded } = timeline
        ? sceneOrderMap(timeline)
        : { sceneOrder: new Map<string, number>(), discarded: new Set<string>() };
      const doc = await loadMemoryDoc(castMemoryPath(projectPath, storyId, id));
      return doc.records
        .filter((r) => !(r.storySceneId && (discarded.has(r.storySceneId) || (timeline && !sceneOrder.has(r.storySceneId)))))
        .map((r) => (timeline ? projectNarratorRecord(r, sceneOrder, discarded) : r))
        .filter((r) => includeClosed || r.status === "open");
    },

    area: async (id): Promise<AreaNote[]> => {
      const story = getStory();
      const timeline = getTimeline();
      const member = story?.cast.find((c) => c.id === id && c.control === "agent");
      if (!member?.areaId) return [];
      const { sceneOrder, discarded } = timeline
        ? sceneOrderMap(timeline)
        : { sceneOrder: new Map<string, number>(), discarded: new Set<string>() };
      const rootDir = storyAreasRoot(projectPath, storyId);
      const idx = await scanArea(projectPath, member.areaId, rootDir);
      const rows = await Promise.all(
        areaEntities(idx).map(async (entity): Promise<{ note: AreaNote; order: number } | null> => {
          let sceneOrderNo = 0;
          try {
            const md = await readFile(`${entity.dirPath}/index.md`);
            const { data } = parseFrontmatter(md);
            const sid = typeof data.storySceneId === "string" ? data.storySceneId.trim() : "";
            if (sid && (discarded.has(sid) || (timeline && !sceneOrder.has(sid)))) return null;
            sceneOrderNo = typeof data.scene === "number" ? data.scene : Number(data.scene) || 0;
          } catch {
            return null;
          }
          return {
            order: sceneOrderNo,
            note: {
              title: entity.name,
              summary: entity.summary ?? "",
              keys: entity.aliases,
              // Scene 0 stops `search_scenes` from fabricating invalid `→ sc-*#N` links.
              scene: 0,
            },
          };
        }),
      );
      return rows
        .filter((r): r is { note: AreaNote; order: number } => r !== null)
        .sort((a, b) => b.order - a.order)
        .map((r) => r.note);
    },
  };
}
