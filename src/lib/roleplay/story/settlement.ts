/**
 * Scene lifecycle management for Theater Story Mode:
 * - Multi-actor settlement preview & commit (0-turn auto-skip, first-person recaps,
 *   atomic memory sinking into story-isolated areas, summary persistence, downstream `staleUpstream`)
 * - Scene discard (`discardStoryScene`: backup-first, selective cleanup by `storySceneId` & `resolvedInSceneId`)
 * - Turn-level rewind (`rewindStoryScene`: backup-first, truncate transcript, drop turns >= beforeTurnIndex)
 */

import { backupFile } from "../../agent/backup";
import type { ConnOptions } from "../../ai/conn";
import { fileExists, makeDir, removeFile, writeFile } from "../../fs/fileio";
import type { LoreIndex } from "../../lore/model";
import { addAreaEntry, createArea, saveAreaMeta } from "../area";
import { loadMemoryDoc, saveMemoryDoc, takeSinkable, type MemoryDoc } from "../memory";
import type { MemoryRecord } from "../model";
import { runSceneRecap } from "../recap";
import { buildStorySystemPrompt } from "./context";
import type {
  StoryCastMember,
  StoryFile,
  StoryScene,
  StoryTurn,
  TimelineFile,
} from "./model";
import {
  actorSessionPath,
  castMemoryPath,
  saveSceneMeta,
  saveStoryFile,
  saveTimelineFile,
  sceneSummaryPath,
  sceneTranscriptPath,
  storyAreasRoot,
} from "./store";
import { loadStoryActorStatic } from "./run";
import { filterCausalRecords, markDownstreamStale, sceneOrderMap } from "./timeline";
import {
  derivePresenceSpans,
  isTurnVisibleToActor,
  loadStoryTranscript,
  renderStoryTranscript,
} from "./transcript";

export interface ActorSettlementDraft {
  castId: string;
  actorName: string;
  spokenTurns: number;
  skipped: boolean;
  skipReason: "no-turns" | "author" | null;
  title: string;
  body: string;
  keys: string[];
  sinkableCount: number;
}

export interface StorySettlementPreview {
  sceneId: string;
  drafts: ActorSettlementDraft[];
  summaryDraft: string;
}

function visibleLinesForActor(
  scene: StoryScene,
  turns: readonly StoryTurn[],
  castId: string,
  castMap: ReadonlyMap<string, Pick<StoryCastMember, "id" | "name">>,
): string {
  const spans = derivePresenceSpans(scene.castIds, turns);
  return turns
    .filter((t) => isTurnVisibleToActor(t, castId, spans))
    .map((t) => {
      const speaker =
        t.kind === "director"
          ? "导演"
          : t.kind === "system"
            ? "系统"
            : t.actorId === castId
              ? `${castMap.get(castId)?.name ?? "你"}（自己）`
              : (t.actorName || (t.actorId ? castMap.get(t.actorId)?.name : undefined) || "角色");
      return `[${t.index}] ${speaker}：${t.text}`;
    })
    .join("\n\n");
}

function spokenTurnCount(turns: readonly StoryTurn[], castId: string): number {
  let count = 0;
  for (const t of turns) {
    if (t.kind === "dialogue" && t.actorId === castId) count++;
  }
  return count;
}

/** Partition sinkable records scoped so downstream scenes' records are never mutated. */
function partitionSinkableForScene(
  doc: MemoryDoc,
  sceneId: string,
  timeline: TimelineFile,
): { remaining: MemoryDoc; sinking: MemoryRecord[] } {
  const { sceneOrder } = sceneOrderMap(timeline);
  const currentOrder = sceneOrder.get(sceneId) ?? 0;

  const { sinking: globalSinkable } = takeSinkable(doc);
  const sinkableSet = new Set(globalSinkable.map((r) => r.id));

  const actuallySinking: MemoryRecord[] = [];
  const kept: MemoryRecord[] = [];

  for (const rec of doc.records) {
    if (!sinkableSet.has(rec.id)) {
      kept.push(rec);
      continue;
    }
    const origin = rec.storySceneId;
    const resolvedOrder = rec.resolvedInSceneId ? sceneOrder.get(rec.resolvedInSceneId) : undefined;
    const resolvedLaterOrParallel = Boolean(
      rec.resolvedInSceneId
      && rec.resolvedInSceneId !== sceneId
      && (resolvedOrder === undefined
        || resolvedOrder > currentOrder
        || resolvedOrder === currentOrder),
    );
    if (resolvedLaterOrParallel) {
      kept.push(rec);
      continue;
    }
    if (!origin || origin === sceneId) {
      actuallySinking.push(rec);
      continue;
    }
    const originOrder = sceneOrder.get(origin);
    if (originOrder !== undefined && originOrder <= currentOrder) {
      actuallySinking.push(rec);
      continue;
    }
    // Downstream record — leave untouched in memory.md!
    kept.push(rec);
  }

  return {
    remaining: { records: kept, next: doc.next },
    sinking: actuallySinking,
  };
}

export async function previewStorySettlement(opts: {
  projectPath: string;
  story: StoryFile;
  timeline: TimelineFile;
  scene: StoryScene;
  loreIndex: LoreIndex;
  brief?: string;
  getConnForMember: (member: StoryCastMember) => Promise<ConnOptions | null>;
  signal?: AbortSignal;
}): Promise<StorySettlementPreview> {
  const storyId = opts.story.meta.id;
  const { turns } = await loadStoryTranscript(sceneTranscriptPath(opts.projectPath, storyId, opts.scene.id));
  const aiCast = opts.story.cast.filter((c) => c.control === "agent");
  const castMap = new Map(opts.story.cast.map((c) => [c.id, c] as const));

  const drafts: ActorSettlementDraft[] = [];

  for (const member of aiCast) {
    opts.signal?.throwIfAborted();
    const count = spokenTurnCount(turns, member.id);
    const memDoc = await loadMemoryDoc(castMemoryPath(opts.projectPath, storyId, member.id));
    const causalMemory = filterCausalRecords(memDoc.records, opts.scene.id, opts.timeline);
    const { sinking } = partitionSinkableForScene(memDoc, opts.scene.id, opts.timeline);

    if (count === 0) {
      drafts.push({
        castId: member.id,
        actorName: member.name,
        spokenTurns: 0,
        skipped: true,
        skipReason: "no-turns",
        title: opts.scene.title,
        body: "",
        keys: [],
        sinkableCount: sinking.length,
      });
      continue;
    }

    const conn = await opts.getConnForMember(member);
    const transcriptText = visibleLinesForActor(opts.scene, turns, member.id, castMap);
    const { primaryText, personaCard } = await loadStoryActorStatic(opts.projectPath, storyId, member);

    if (!conn || !transcriptText.trim()) {
      drafts.push({
        castId: member.id,
        actorName: member.name,
        spokenTurns: count,
        skipped: false,
        skipReason: null,
        title: opts.scene.title,
        body: transcriptText.slice(0, 400),
        keys: [],
        sinkableCount: sinking.length,
      });
      continue;
    }

    const systemPrompt = buildStorySystemPrompt({
      member,
      personaCard,
      primaryText,
      shared: opts.story.meta.sharedKnowledge,
    });
    const recap = await runSceneRecap({
      ...conn,
      systemPrompt,
      turns: [],
      transcriptText,
      brief: opts.brief,
      memory: causalMemory,
      signal: opts.signal,
    });
    drafts.push({
      castId: member.id,
      actorName: member.name,
      spokenTurns: count,
      skipped: false,
      skipReason: null,
      title: recap.title,
      body: recap.body,
      keys: recap.keys,
      sinkableCount: sinking.length,
    });
  }

  const summaryParts = drafts
    .filter((d) => !d.skipped && d.body.trim())
    .map((d) => `### ${d.actorName}（${d.title}）\n${d.body.trim()}`);
  const summaryDraft = summaryParts.length
    ? `# ${opts.scene.title}\n\n${summaryParts.join("\n\n")}`
    : `# ${opts.scene.title}\n\n${opts.scene.premise || opts.scene.goal || ""}`.trim();

  return { sceneId: opts.scene.id, drafts, summaryDraft };
}

export async function commitStorySettlement(opts: {
  projectPath: string;
  story: StoryFile;
  timeline: TimelineFile;
  scene: StoryScene;
  drafts: readonly ActorSettlementDraft[];
  summaryText: string;
  now?: number;
}): Promise<{ story: StoryFile; timeline: TimelineFile; affectedDownstreamIds: string[] }> {
  const nowSec = opts.now ?? Math.floor(Date.now() / 1000);
  const storyId = opts.story.meta.id;
  const areasRoot = storyAreasRoot(opts.projectPath, storyId);
  const { sceneOrder } = sceneOrderMap(opts.timeline);
  const sceneOrderNo = (sceneOrder.get(opts.scene.id) ?? 0) + 1;

  // Validate active drafts before mutating any persistent files.
  for (const d of opts.drafts) {
    if (!d.skipped && (!d.title.trim() || !d.body.trim())) {
      throw new Error(`Incomplete recap draft for ${d.actorName}`);
    }
  }

  let updatedCast = [...opts.story.cast];
  const participatingIds = new Set<string>(opts.scene.castIds);

  for (const draft of opts.drafts) {
    if (draft.skipped) continue;
    const memberIdx = updatedCast.findIndex((c) => c.id === draft.castId);
    if (memberIdx < 0) continue;
    const member = updatedCast[memberIdx];
    participatingIds.add(member.id);

    const memPath = castMemoryPath(opts.projectPath, storyId, member.id);
    if (await fileExists(memPath)) {
      await backupFile(opts.projectPath, memPath);
    }
    const memDoc = await loadMemoryDoc(memPath, true);
    const { remaining, sinking } = partitionSinkableForScene(memDoc, opts.scene.id, opts.timeline);

    let areaId = member.areaId;
    if (!areaId) {
      const created = await createArea(
        opts.projectPath,
        `${member.name}的旧事`,
        Date.now(),
        Math.random(),
        areasRoot,
      );
      await saveAreaMeta(opts.projectPath, { ...created, boundTo: member.id }, areasRoot);
      areaId = created.id;
      updatedCast[memberIdx] = { ...member, areaId, updatedAt: nowSec };
    }

    for (const rec of sinking) {
      await addAreaEntry(
        opts.projectPath,
        areaId,
        {
          title: rec.title,
          body: rec.body || rec.title,
          keys: rec.subject ? [rec.subject] : [],
          scene: sceneOrderNo,
          storySceneId: rec.storySceneId ?? opts.scene.id,
        },
        nowSec,
        areasRoot,
      );
    }

    await addAreaEntry(
      opts.projectPath,
      areaId,
      {
        title: draft.title.trim(),
        body: draft.body.trim(),
        keys: draft.keys,
        summary: draft.body.trim().slice(0, 120),
        scene: sceneOrderNo,
        storySceneId: opts.scene.id,
      },
      nowSec,
      areasRoot,
    );

    if (sinking.length > 0) {
      await saveMemoryDoc(memPath, member.id, remaining);
    }
  }

  // Persist scene summary.
  const sumPath = sceneSummaryPath(opts.projectPath, storyId, opts.scene.id);
  await makeDir(sumPath.slice(0, sumPath.lastIndexOf("/")));
  if (opts.summaryText.trim()) {
    await writeFile(sumPath, `${opts.summaryText.trim()}\n`);
  }

  // Mark scene settled & flag only downstream settled scenes sharing participating cast.
  const updatedCurrent: StoryScene = {
    ...opts.scene,
    status: "settled",
    staleUpstream: false,
    updatedAt: nowSec,
  };
  const replaced = opts.timeline.scenes.map((s) => (s.id === opts.scene.id ? updatedCurrent : s));
  const withStale = markDownstreamStale(
    replaced,
    opts.timeline.nodes,
    opts.scene.id,
    [...participatingIds],
  );
  const affectedDownstreamIds = withStale
    .filter((s, idx) => s.staleUpstream && !replaced[idx].staleUpstream)
    .map((s) => s.id);

  const nextTimeline: TimelineFile = {
    nodes: opts.timeline.nodes.map((n) =>
      n.id === opts.scene.timelineNodeId ? { ...n, status: "settled" as const } : n,
    ),
    scenes: withStale,
  };
  const nextStory: StoryFile = {
    meta: { ...opts.story.meta, updatedAt: nowSec },
    cast: updatedCast,
  };

  for (const s of withStale) {
    if (s.id === opts.scene.id || affectedDownstreamIds.includes(s.id)) {
      await saveSceneMeta(opts.projectPath, storyId, s);
    }
  }
  await saveTimelineFile(opts.projectPath, storyId, nextTimeline);
  await saveStoryFile(opts.projectPath, nextStory);

  // Drop cached wire sessions for settled scene so any later revisit reseeds cleanly.
  await Promise.all(
    updatedCast
      .filter((c) => c.control === "agent")
      .map((c) => removeFile(actorSessionPath(opts.projectPath, storyId, opts.scene.id, c.id)).catch(() => {})),
  );

  return { story: nextStory, timeline: nextTimeline, affectedDownstreamIds };
}

export async function discardStoryScene(opts: {
  projectPath: string;
  story: StoryFile;
  timeline: TimelineFile;
  scene: StoryScene;
  now?: number;
}): Promise<TimelineFile> {
  const nowSec = opts.now ?? Math.floor(Date.now() / 1000);
  const storyId = opts.story.meta.id;

  for (const member of opts.story.cast) {
    if (member.control !== "agent") continue;
    const memPath = castMemoryPath(opts.projectPath, storyId, member.id);
    if (await fileExists(memPath)) {
      await backupFile(opts.projectPath, memPath);
    }
    const doc = await loadMemoryDoc(memPath, true);
    let changed = false;
    const nextRecords: MemoryRecord[] = [];
    for (const r of doc.records) {
      if (r.storySceneId === opts.scene.id) {
        changed = true;
        continue;
      }
      if (r.resolvedInSceneId === opts.scene.id && r.status !== "open") {
        changed = true;
        nextRecords.push({ ...r, status: "open", resolvedInSceneId: null });
        continue;
      }
      nextRecords.push(r);
    }
    if (changed) {
      await saveMemoryDoc(memPath, member.id, { records: nextRecords, next: doc.next });
    }
    await removeFile(actorSessionPath(opts.projectPath, storyId, opts.scene.id, member.id)).catch(() => {});
  }

  const discardedScene: StoryScene = {
    ...opts.scene,
    status: "discarded",
    staleUpstream: false,
    updatedAt: nowSec,
  };
  await saveSceneMeta(opts.projectPath, storyId, discardedScene);
  const nextTimeline: TimelineFile = {
    ...opts.timeline,
    scenes: opts.timeline.scenes.map((s) => (s.id === opts.scene.id ? discardedScene : s)),
  };
  await saveTimelineFile(opts.projectPath, storyId, nextTimeline);
  return nextTimeline;
}

export async function rewindStoryScene(opts: {
  projectPath: string;
  story: StoryFile;
  scene: StoryScene;
  beforeTurnIndex: number;
  now?: number;
}): Promise<StoryTurn[]> {
  const storyId = opts.story.meta.id;
  const tPath = sceneTranscriptPath(opts.projectPath, storyId, opts.scene.id);
  if (await fileExists(tPath)) {
    await backupFile(opts.projectPath, tPath);
  }
  const { turns } = await loadStoryTranscript(tPath);
  const keptTurns = turns.filter((t) => t.index < opts.beforeTurnIndex);
  await writeFile(tPath, renderStoryTranscript(storyId, opts.scene.id, keptTurns));

  for (const member of opts.story.cast) {
    if (member.control !== "agent") continue;
    const memPath = castMemoryPath(opts.projectPath, storyId, member.id);
    if (await fileExists(memPath)) {
      await backupFile(opts.projectPath, memPath);
    }
    const doc = await loadMemoryDoc(memPath, true);
    let changed = false;
    const nextRecords: MemoryRecord[] = [];
    for (const r of doc.records) {
      if (r.storySceneId === opts.scene.id && r.turn >= opts.beforeTurnIndex) {
        changed = true;
        continue;
      }
      if (r.resolvedInSceneId === opts.scene.id && r.status !== "open") {
        changed = true;
        nextRecords.push({ ...r, status: "open", resolvedInSceneId: null });
        continue;
      }
      nextRecords.push(r);
    }
    if (changed) {
      await saveMemoryDoc(memPath, member.id, { records: nextRecords, next: doc.next });
    }
    await removeFile(actorSessionPath(opts.projectPath, storyId, opts.scene.id, member.id)).catch(() => {});
  }

  return keptTurns;
}
