/**
 * Scene lifecycle management for Theater Story Mode:
 * - Multi-actor settlement preview & commit (0-turn auto-skip, first-person recaps,
 *   atomic memory sinking into story-isolated areas, summary persistence, downstream `staleUpstream`)
 * - Scene discard (`discardStoryScene`: backup-first, selective cleanup by `storySceneId` & `resolvedInSceneId`)
 * - Turn-level rewind (`rewindStoryScene`: backup-first, truncate transcript, drop turns >= beforeTurnIndex)
 */

import { backupFile } from "../../agent/backup";
import type { ConnOptions } from "../../ai/conn";
import type { StreamAccounting } from "../../ai/streamUsage";
import { fileExists, makeDir, readFile, removeDir, removeFile, writeFile } from "../../fs/fileio";
import type { LoreIndex } from "../../lore/model";
import { dirName } from "../../paths";
import { addAreaEntry, areaDir, createArea, loadAreaMeta, saveAreaMeta } from "../area";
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
  truncateStoryTurns,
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
  cap = 24000,
): string {
  const spans = derivePresenceSpans(scene.castIds, turns);
  const formatted = turns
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
    });
  const picked: string[] = [];
  let used = 0;
  for (let i = formatted.length - 1; i >= 0; i--) {
    const cost = formatted[i].length + (picked.length ? 2 : 0);
    if (used + cost > cap && picked.length) break;
    picked.unshift(formatted[i]);
    used += cost;
  }
  return picked.join("\n\n");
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
  const { sceneOrder, discarded } = sceneOrderMap(timeline);
  const currentOrder = sceneOrder.get(sceneId);
  if (currentOrder === undefined) {
    return { remaining: { records: [...doc.records], next: doc.next }, sinking: [] };
  }
  const sceneById = new Map(timeline.scenes.map((s) => [s.id, s] as const));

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
      && (discarded.has(rec.resolvedInSceneId)
        || resolvedOrder === undefined
        || resolvedOrder > currentOrder
        || resolvedOrder === currentOrder
        || sceneById.get(rec.resolvedInSceneId)?.status !== "settled"),
    );
    if (resolvedLaterOrParallel) {
      kept.push(rec);
      continue;
    }
    if (origin === sceneId) {
      actuallySinking.push(rec);
      continue;
    }
    if (origin && discarded.has(origin)) {
      kept.push(rec);
      continue;
    }
    const originOrder = origin ? sceneOrder.get(origin) : undefined;
    if (origin && (originOrder === undefined || originOrder >= currentOrder || sceneById.get(origin)?.status !== "settled")) {
      // Unsettled earlier scene, same-node parallel, or downstream record — leave untouched in memory.md!
      kept.push(rec);
      continue;
    }
    const hasUnsettledPeer = timeline.scenes.some((other) => {
      if (other.id === sceneId || other.status === "settled" || other.status === "discarded") return false;
      const otherOrder = sceneOrder.get(other.id);
      if (otherOrder === undefined || otherOrder > currentOrder) return false;
      if (!origin) return true;
      return originOrder !== undefined && originOrder < otherOrder;
    });
    if (hasUnsettledPeer) {
      kept.push(rec);
      continue;
    }
    actuallySinking.push(rec);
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
  getConnForMember: (
    member: StoryCastMember,
  ) => Promise<(ConnOptions & { accounting?: StreamAccounting }) | { conn: ConnOptions; accounting?: StreamAccounting } | null>;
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

    const rawConn = await opts.getConnForMember(member);
    const conn = rawConn && "conn" in rawConn ? rawConn.conn : rawConn;
    const accounting = rawConn && "accounting" in rawConn ? rawConn.accounting : undefined;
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
      scenePremise: opts.scene.premise,
    });
    const recap = await runSceneRecap({
      ...conn,
      ...(accounting ? { accounting } : {}),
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
  if (opts.scene.status === "discarded" || opts.scene.status === "settled") {
    throw new Error(`Scene ${opts.scene.id} is already ${opts.scene.status}`);
  }
  const nowSec = opts.now ?? Math.floor(Date.now() / 1000);
  const storyId = opts.story.meta.id;
  const areasRoot = storyAreasRoot(opts.projectPath, storyId);
  const { sceneOrder, nodeOrder } = sceneOrderMap(opts.timeline);
  const sceneOrderNo = (sceneOrder.get(opts.scene.id) ?? 0) + 1;

  // Validate active drafts before mutating any persistent files.
  for (const d of opts.drafts) {
    if (!d.skipped && (!d.title.trim() || !d.body.trim())) {
      throw new Error(`Incomplete recap draft for ${d.actorName}`);
    }
  }

  // Pre-load all participating memory files before making any disk changes.
  type PreparedWrite = {
    memberIdx: number;
    member: StoryCastMember;
    draft: ActorSettlementDraft;
    memPath: string;
    existed: boolean;
    originalText: string | null;
    remaining: MemoryDoc;
    sinking: MemoryRecord[];
  };
  const prepared: PreparedWrite[] = [];
  for (const draft of opts.drafts) {
    if (draft.skipped) continue;
    const memberIdx = opts.story.cast.findIndex((c) => c.id === draft.castId);
    if (memberIdx < 0) continue;
    const member = opts.story.cast[memberIdx];
    const memPath = castMemoryPath(opts.projectPath, storyId, member.id);
    const existed = await fileExists(memPath);
    const originalText = existed ? await readFile(memPath) : null;
    const memDoc = await loadMemoryDoc(memPath, true);
    const { remaining, sinking } = partitionSinkableForScene(memDoc, opts.scene.id, opts.timeline);
    prepared.push({ memberIdx, member, draft, memPath, existed, originalText, remaining, sinking });
  }

  const createdEntryDirs: string[] = [];
  const createdAreaDirs: string[] = [];
  const touchedMemoryPaths: { path: string; existed: boolean; originalText: string | null }[] = [];
  const restoredAreaMeta: { meta: Awaited<ReturnType<typeof loadAreaMeta>> }[] = [];
  let touchedSummary: { path: string; existed: boolean; originalText: string | null } | null = null;
  const wroteSceneMetas: StoryScene[] = [];
  let wroteTimeline = false;
  let wroteStory = false;

  const rollback = async () => {
    for (const m of touchedMemoryPaths) {
      try {
        if (m.existed && m.originalText !== null) await writeFile(m.path, m.originalText);
        else await removeFile(m.path).catch(() => {});
      } catch { /* best-effort rollback */ }
    }
    if (touchedSummary) {
      try {
        if (touchedSummary.existed && touchedSummary.originalText !== null) {
          await writeFile(touchedSummary.path, touchedSummary.originalText);
        } else {
          await removeFile(touchedSummary.path).catch(() => {});
        }
      } catch { /* best-effort rollback */ }
    }
    for (const prevScene of wroteSceneMetas) {
      await saveSceneMeta(opts.projectPath, storyId, prevScene).catch(() => {});
    }
    if (wroteTimeline) {
      await saveTimelineFile(opts.projectPath, storyId, opts.timeline).catch(() => {});
    }
    if (wroteStory) {
      await saveStoryFile(opts.projectPath, opts.story).catch(() => {});
    }
    for (const dir of createdEntryDirs) {
      await removeDir(dir).catch(() => {});
    }
    for (const dir of createdAreaDirs) {
      await removeDir(dir).catch(() => {});
    }
    for (const { meta } of restoredAreaMeta) {
      await saveAreaMeta(opts.projectPath, meta, areasRoot).catch(() => {});
    }
  };

  let updatedCast = [...opts.story.cast];
  const participatingIds = new Set<string>();
  for (const p of prepared) participatingIds.add(p.member.id);

  let affectedDownstreamIds: string[] = [];
  let nextTimeline: TimelineFile = opts.timeline;
  let nextStory: StoryFile = opts.story;

  try {
    for (const item of prepared) {
      const { memberIdx, member, draft, memPath, existed, originalText, remaining, sinking } = item;
      if (existed) await backupFile(opts.projectPath, memPath);

      let areaId = member.areaId;
      if (!areaId) {
        const created = await createArea(
          opts.projectPath,
          `${member.name}的旧事`,
          Date.now(),
          Math.random(),
          areasRoot,
        );
        areaId = created.id;
        createdAreaDirs.push(areaDir(opts.projectPath, areaId, areasRoot));
        await saveAreaMeta(opts.projectPath, { ...created, boundTo: member.id, lastScene: sceneOrderNo }, areasRoot);
        updatedCast[memberIdx] = { ...member, areaId, updatedAt: nowSec };
      } else {
        const prevMeta = await loadAreaMeta(opts.projectPath, areaId, false, areasRoot);
        restoredAreaMeta.push({ meta: prevMeta });
        if (sceneOrderNo > prevMeta.lastScene) {
          await saveAreaMeta(opts.projectPath, { ...prevMeta, lastScene: sceneOrderNo }, areasRoot);
        }
      }

      for (const rec of sinking) {
        const keys = [...new Set([...(rec.keys ?? []), ...(rec.subject ? [rec.subject] : [])])];
        const entId = await addAreaEntry(
          opts.projectPath,
          areaId,
          {
            title: rec.title,
            body: rec.body || rec.title,
            keys,
            scene: sceneOrderNo,
            storySceneId: rec.resolvedInSceneId ?? rec.storySceneId ?? opts.scene.id,
          },
          nowSec,
          areasRoot,
        );
        createdEntryDirs.push(`${areaDir(opts.projectPath, areaId, areasRoot)}/history/${entId}`);
      }

      const recapEntId = await addAreaEntry(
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
      createdEntryDirs.push(`${areaDir(opts.projectPath, areaId, areasRoot)}/history/${recapEntId}`);

      if (sinking.length > 0) {
        touchedMemoryPaths.push({ path: memPath, existed, originalText });
        await saveMemoryDoc(memPath, member.id, remaining);
      }
    }

    // Persist scene summary.
    const sumPath = sceneSummaryPath(opts.projectPath, storyId, opts.scene.id);
    const sumDir = dirName(sumPath);
    if (sumDir) await makeDir(sumDir);
    if (opts.summaryText.trim()) {
      const existed = await fileExists(sumPath);
      const originalText = existed ? await readFile(sumPath) : null;
      touchedSummary = { path: sumPath, existed, originalText };
      await writeFile(sumPath, `${opts.summaryText.trim()}\n`);
    }

    // Derive ever-present participants on downstream settled scenes (including mid-scene entrants).
    const currentNodeOrder = nodeOrder.get(opts.scene.timelineNodeId) ?? 0;
    const downstreamParticipants = new Map<string, Set<string>>();
    for (const s of opts.timeline.scenes) {
      if (s.id === opts.scene.id || s.status !== "settled") continue;
      const o = nodeOrder.get(s.timelineNodeId);
      if (o === undefined || o <= currentNodeOrder) continue;
      const { turns: dsTurns } = await loadStoryTranscript(sceneTranscriptPath(opts.projectPath, storyId, s.id));
      const set = new Set<string>(s.castIds);
      for (const t of dsTurns) {
        if (t.kind === "system" && t.systemEvent?.type === "enter") {
          const id = t.systemEvent.actorId ?? t.actorId;
          if (id) set.add(id);
        }
      }
      downstreamParticipants.set(s.id, set);
    }

    // Mark scene settled & flag downstream settled scenes sharing participating cast.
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
      downstreamParticipants,
    );
    affectedDownstreamIds = withStale
      .filter((s, idx) => s.staleUpstream && !replaced[idx].staleUpstream)
      .map((s) => s.id);

    // Only mark TimelineNode "settled" when every non-discarded scene on that node is settled.
    const nodeFullySettled = withStale
      .filter((s) => s.timelineNodeId === opts.scene.timelineNodeId && s.status !== "discarded")
      .every((s) => s.status === "settled");

    nextTimeline = {
      nodes: opts.timeline.nodes.map((n) =>
        n.id === opts.scene.timelineNodeId && nodeFullySettled
          ? { ...n, status: "settled" as const }
          : n,
      ),
      scenes: withStale,
    };
    nextStory = {
      meta: { ...opts.story.meta, updatedAt: nowSec },
      cast: updatedCast,
    };

    const origSceneById = new Map(opts.timeline.scenes.map((s) => [s.id, s] as const));
    for (const s of withStale) {
      if (s.id === opts.scene.id || affectedDownstreamIds.includes(s.id)) {
        const orig = origSceneById.get(s.id);
        if (orig) wroteSceneMetas.push(orig);
        await saveSceneMeta(opts.projectPath, storyId, s);
      }
    }
    wroteTimeline = true;
    await saveTimelineFile(opts.projectPath, storyId, nextTimeline);
    wroteStory = true;
    await saveStoryFile(opts.projectPath, nextStory);
  } catch (err) {
    await rollback();
    throw err;
  }

  // Drop cached wire sessions for settled scene and downstream scenes so later revisits reseed cleanly.
  const { sceneOrder: nextSceneOrder } = sceneOrderMap(nextTimeline);
  const currentOrder = nextSceneOrder.get(opts.scene.id);
  const sessionsToClear = [
    opts.scene.id,
    ...nextTimeline.scenes
      .filter((s) => {
        if (s.id === opts.scene.id || s.status === "discarded") return false;
        const ord = nextSceneOrder.get(s.id);
        return currentOrder !== undefined && ord !== undefined && ord > currentOrder;
      })
      .map((s) => s.id),
  ];
  await Promise.all(
    updatedCast
      .filter((c) => c.control === "agent")
      .flatMap((c) =>
        sessionsToClear.map((sid) =>
          removeFile(actorSessionPath(opts.projectPath, storyId, sid, c.id)).catch(() => {}),
        ),
      ),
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
  if (opts.scene.status === "discarded" || opts.scene.status === "settled") {
    throw new Error(`Cannot discard ${opts.scene.status} scene ${opts.scene.id}`);
  }
  const nowSec = opts.now ?? Math.floor(Date.now() / 1000);
  const storyId = opts.story.meta.id;
  const { sceneOrder } = sceneOrderMap(opts.timeline);
  const currentOrder = sceneOrder.get(opts.scene.id);
  const sessionsToClear = [
    opts.scene.id,
    ...(currentOrder !== undefined
      ? opts.timeline.scenes
          .filter((s) => s.id !== opts.scene.id && (sceneOrder.get(s.id) ?? -1) > currentOrder)
          .map((s) => s.id)
      : []),
  ];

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
    await Promise.all(
      sessionsToClear.map((sid) => removeFile(actorSessionPath(opts.projectPath, storyId, sid, member.id)).catch(() => {})),
    );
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
  timeline?: TimelineFile;
  now?: number;
}): Promise<StoryTurn[]> {
  if (opts.scene.status === "discarded" || opts.scene.status === "settled") {
    throw new Error(`Cannot rewind ${opts.scene.status} scene ${opts.scene.id}`);
  }
  const storyId = opts.story.meta.id;
  const tPath = sceneTranscriptPath(opts.projectPath, storyId, opts.scene.id);
  if (await fileExists(tPath)) {
    await backupFile(opts.projectPath, tPath);
  }
  const { turns } = await loadStoryTranscript(tPath);
  const keptTurns = truncateStoryTurns(turns, opts.beforeTurnIndex);
  await writeFile(tPath, renderStoryTranscript(storyId, opts.scene.id, keptTurns));

  const downstreamIds: string[] = [];
  if (opts.timeline) {
    const { sceneOrder } = sceneOrderMap(opts.timeline);
    const currentOrder = sceneOrder.get(opts.scene.id);
    if (currentOrder !== undefined) {
      for (const s of opts.timeline.scenes) {
        if (s.id !== opts.scene.id && (sceneOrder.get(s.id) ?? -1) > currentOrder) {
          downstreamIds.push(s.id);
        }
      }
    }
  }
  const sessionsToClear = [opts.scene.id, ...downstreamIds];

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
      if (r.storySceneId === opts.scene.id && r.turn > 0 && r.turn >= opts.beforeTurnIndex) {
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
    await Promise.all(
      sessionsToClear.map((sid) => removeFile(actorSessionPath(opts.projectPath, storyId, sid, member.id)).catch(() => {})),
    );
  }

  return keptTurns;
}
