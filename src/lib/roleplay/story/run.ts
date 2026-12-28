/**
 * Story actor history preparation (`prepareStorySeededHistory` &
 * `prepareStoryContinuedHistory`), causal memory area retrieval, and
 * `sessions/<castId>.json` persistence.
 */

import i18n from "../../../i18n";
import {
  coreDoneFor,
  excludeDirsFor,
  injectedFacetsFor,
  noteTurnStart,
  recordInjections,
  recordInjectionsFromReport,
} from "../../agent/compact";
import { compactChatHistory, type SummarizeInput } from "../../agent/compactRun";
import { deserializeChatSession, serializeChatSession, type ChatSnapshot } from "../../agent/chatSession";
import type { AgentEvent } from "../../agent/events";
import { repairToolCallPairing } from "../../agent/runtime";
import type { StreamMessage } from "../../ai/types";
import { hashText } from "../../context/memory";
import { selectLore, type LoreActivationReport } from "../../context/loreSelect";
import { assembleTurnInjection } from "../../context/rag";
import { fileExists, makeDir, readFile, writeFile } from "../../fs/fileio";
import { parseFrontmatter } from "../../fs/markdown";
import type { LoreScope } from "../../lore/collections";
import { readEntityFile } from "../../lore/entity";
import type { LoreIndex } from "../../lore/model";
import { isSamePath } from "../../paths";
import { areaEntities, scanArea } from "../area";
import { buildBoundContent } from "../context";
import { loadMemoryDoc } from "../memory";
import { type MemoryRecord } from "../model";
import { indexByDir, type PreflightEstimate, type ResidentPiece } from "../trace";
import {
  refreshStoryMemoryBlock,
  seedStoryActorHistory,
  storyBlockSizes,
  type StoryActorSessionMeta,
} from "./context";
import { mergeStoryKnowledge, storyContextSignature } from "./knowledge";
import type {
  StoryCastMember,
  StoryScene,
  StorySharedKnowledge,
  StoryTurn,
  TimelineFile,
} from "./model";
import { projectDeltaForActor, selectStoryReplayTurns } from "./projection";
import {
  actorSessionPath,
  castMemoryPath,
  loadCastPersonaCard,
  storyAreasRoot,
} from "./store";
import { causalUpstreamSceneIds, filterCausalAreaEntities, filterCausalRecords } from "./timeline";
import { currentPresentCastIds, derivePresenceSpans } from "./transcript";

interface StoryActorSessionData {
  history: StreamMessage[];
  meta: StoryActorSessionMeta;
}

interface SerializedStorySession {
  v: 1;
  castId: string;
  chat: string;
  boundBlock: number;
  memoryBlock: number;
  lastSyncedTurnIndex: number;
  sharedKnowledgeHash: string;
  contextHash?: string;
  causalUpstreamIds?: string[];
  upstreamMemoryHash?: string;
}

export function computeUpstreamMemoryHash(
  records: readonly MemoryRecord[],
  sceneId: string,
  timeline: TimelineFile,
): string {
  const upstream = filterCausalRecords(records, sceneId, timeline)
    .filter((r) => r.storySceneId !== sceneId)
    .map((r) => {
      const resolvedHere = r.resolvedInSceneId === sceneId && r.status !== "open";
      return {
        id: r.id,
        kind: r.kind,
        title: r.title,
        body: r.body,
        status: resolvedHere ? ("open" as const) : r.status,
        turn: r.turn,
        scene: r.scene,
        subject: r.subject,
        keys: r.keys,
        storySceneId: r.storySceneId ?? null,
        resolvedInSceneId: resolvedHere ? null : (r.resolvedInSceneId ?? null),
      };
    });
  return hashText(JSON.stringify(upstream));
}

export async function saveStoryActorSession(
  projectPath: string,
  storyId: string,
  sceneId: string,
  castId: string,
  session: StoryActorSessionData,
): Promise<void> {
  const path = actorSessionPath(projectPath, storyId, sceneId, castId);
  const slash = path.lastIndexOf("/");
  if (slash > 0) await makeDir(path.slice(0, slash));
  const snapshot: ChatSnapshot = {
    turns: [],
    history: session.history,
    meta: session.meta,
    usage: null,
    taskId: null,
  };
  const payload: SerializedStorySession = {
    v: 1,
    castId,
    chat: serializeChatSession(snapshot),
    boundBlock: session.meta.boundBlock ? session.history.indexOf(session.meta.boundBlock) : -1,
    memoryBlock: session.meta.memoryBlock ? session.history.indexOf(session.meta.memoryBlock) : -1,
    lastSyncedTurnIndex: session.meta.lastSyncedTurnIndex,
    sharedKnowledgeHash: session.meta.sharedKnowledgeHash,
    ...(session.meta.contextHash ? { contextHash: session.meta.contextHash } : {}),
    ...(session.meta.causalUpstreamIds ? { causalUpstreamIds: session.meta.causalUpstreamIds } : {}),
    ...(session.meta.upstreamMemoryHash !== undefined ? { upstreamMemoryHash: session.meta.upstreamMemoryHash } : {}),
  };
  await writeFile(path, JSON.stringify(payload));
}

export async function loadStoryActorSession(
  projectPath: string,
  storyId: string,
  sceneId: string,
  castId: string,
  timeline?: TimelineFile,
): Promise<StoryActorSessionData | null> {
  try {
    const path = actorSessionPath(projectPath, storyId, sceneId, castId);
    if (!(await fileExists(path))) return null;
    const raw = JSON.parse(await readFile(path)) as Partial<SerializedStorySession>;
    if (raw.v !== 1 || raw.castId !== castId || typeof raw.chat !== "string") return null;
    if (
      typeof raw.lastSyncedTurnIndex !== "number"
      || !Number.isInteger(raw.lastSyncedTurnIndex)
      || raw.lastSyncedTurnIndex < 0
    ) {
      return null;
    }
    const snapshot = deserializeChatSession(raw.chat);
    if (!snapshot || snapshot.history[0]?.role !== "system") return null;

    if (
      !Number.isInteger(raw.boundBlock)
      || !Number.isInteger(raw.memoryBlock)
      || raw.boundBlock === raw.memoryBlock
      || (raw.boundBlock as number) < 1
      || (raw.memoryBlock as number) < 1
      || (raw.boundBlock as number) >= snapshot.history.length
      || (raw.memoryBlock as number) >= snapshot.history.length
    ) {
      return null;
    }
    const boundBlock = snapshot.history[raw.boundBlock as number];
    const memoryBlock = snapshot.history[raw.memoryBlock as number];
    if (boundBlock.role !== "user" || memoryBlock.role !== "user") return null;
    if (
      boundBlock === snapshot.meta.seedContext
      || memoryBlock === snapshot.meta.seedContext
      || boundBlock === snapshot.meta.summary
      || memoryBlock === snapshot.meta.summary
    ) {
      return null;
    }
    const turnStartSet = new Set(snapshot.meta.turnStarts);
    if (turnStartSet.has(boundBlock) || turnStartSet.has(memoryBlock)) return null;
    if (snapshot.meta.turnStarts.length === 0) return null;
    let minTurnStartIdx = Infinity;
    for (const ts of snapshot.meta.turnStarts) {
      const idx = snapshot.history.indexOf(ts);
      if (!ts || ts.role !== "user" || idx < 1) return null;
      if (idx < minTurnStartIdx) minTurnStartIdx = idx;
    }
    if ((raw.boundBlock as number) >= minTurnStartIdx || (raw.memoryBlock as number) >= minTurnStartIdx) {
      return null;
    }
    const seed = snapshot.meta.seedContext;
    const summary = snapshot.meta.summary;
    if (seed) {
      const seedIdx = snapshot.history.indexOf(seed);
      if (seed.role !== "user" || seedIdx < 1 || seedIdx >= minTurnStartIdx) return null;
    }
    if (summary) {
      const summaryIdx = snapshot.history.indexOf(summary);
      if (summary.role !== "user" || summaryIdx < 1 || summaryIdx >= minTurnStartIdx) return null;
    }
    if (seed && summary && seed === summary) return null;

    const savedUpstream = Array.isArray(raw.causalUpstreamIds)
      && raw.causalUpstreamIds.every((id): id is string => typeof id === "string")
      ? [...raw.causalUpstreamIds].sort()
      : undefined;
    if (timeline) {
      const expected = causalUpstreamSceneIds(sceneId, timeline);
      if (
        !savedUpstream
        || savedUpstream.length !== expected.length
        || savedUpstream.some((id, i) => id !== expected[i])
      ) {
        return null;
      }
    }

    const meta: StoryActorSessionMeta = {
      ...snapshot.meta,
      boundBlock,
      memoryBlock,
      lastSyncedTurnIndex: raw.lastSyncedTurnIndex,
      sharedKnowledgeHash: typeof raw.sharedKnowledgeHash === "string" ? raw.sharedKnowledgeHash : "",
      contextHash: typeof raw.contextHash === "string" ? raw.contextHash : "",
      ...(savedUpstream ? { causalUpstreamIds: savedUpstream } : {}),
      ...(typeof raw.upstreamMemoryHash === "string" ? { upstreamMemoryHash: raw.upstreamMemoryHash } : {}),
    };
    return { history: snapshot.history, meta };
  } catch (e) {
    console.warn(`[roleplay/story] session unreadable for ${castId}, will reseed:`, e);
    return null;
  }
}

export async function loadStoryActorStatic(
  projectPath: string,
  storyId: string,
  member: StoryCastMember,
): Promise<{ primaryText: string; personaCard: string }> {
  let primaryText = "";
  if (member.primaryDirPath) {
    try {
      primaryText = await readEntityFile(member.primaryDirPath, "index.md");
    } catch { /* missing lore entity keeps role alive */ }
  }
  const diskCard = await loadCastPersonaCard(projectPath, storyId, member.id);
  return {
    primaryText,
    personaCard: diskCard ?? member.personaInstruction,
  };
}

export async function injectStoryAreaRecall(opts: {
  projectPath: string;
  storyId: string;
  sceneId: string;
  timeline: TimelineFile;
  areaId: string | null;
  matchText: string;
  history: StreamMessage[];
  meta: StoryActorSessionMeta;
  insertIndex: number;
  budgetChars: number;
}): Promise<LoreActivationReport | null> {
  if (!opts.areaId) return null;
  try {
    const rootDir = storyAreasRoot(opts.projectPath, opts.storyId);
    const rawIndex = await scanArea(opts.projectPath, opts.areaId, rootDir);
    const all = areaEntities(rawIndex);
    if (!all.length) return null;

    const sceneByDir = new Map<string, string | null>();
    const readable: typeof all = [];
    await Promise.all(all.map(async (entity) => {
      try {
        const md = await readFile(`${entity.dirPath}/index.md`);
        const { data } = parseFrontmatter(md);
        sceneByDir.set(
          entity.dirPath,
          typeof data.storySceneId === "string" && data.storySceneId.trim() ? data.storySceneId.trim() : null,
        );
        readable.push(entity);
      } catch {
        // Fail closed when frontmatter is unreadable so future/discarded L0 summaries cannot leak.
      }
    }));

    const causalEntities = filterCausalAreaEntities(readable, sceneByDir, opts.sceneId, opts.timeline);
    if (!causalEntities.length) return null;

    const filteredIndex: LoreIndex = { history: causalEntities };
    const picked = await selectLore(
      opts.matchText,
      filteredIndex,
      [],
      opts.budgetChars,
      { excludeDirs: excludeDirsFor(opts.meta, filteredIndex) },
    );
    if (!picked.text) return null;

    const label = i18n.t("roleplay.section.recall", { defaultValue: "记忆" });
    const lead = i18n.t("roleplay.section.recallLead", {
      defaultValue: "以下是你想起来的旧事。这是**你记得的**，未必和别人说的一致。",
    });
    const carrier: StreamMessage = {
      role: "user",
      content: `【${label}】\n${lead}\n${picked.text}`,
    };
    opts.history.splice(opts.insertIndex, 0, carrier);
    const starts = new Set(opts.meta.turnStarts);
    if (!opts.history.slice(0, opts.insertIndex).some((m) => starts.has(m))) {
      noteTurnStart(opts.meta, carrier);
    }
    const byDir = new Map(causalEntities.map((e) => [e.dirPath, e]));
    recordInjections(
      opts.meta,
      picked.report.entities.flatMap((r) => byDir.get(r.dirPath) ?? []),
      carrier,
    );
    return picked.report;
  } catch (e) {
    console.warn("[roleplay/story] memory area not read:", e);
    return null;
  }
}

interface StorySeedOutcome {
  history: StreamMessage[];
  meta: StoryActorSessionMeta;
  report: LoreActivationReport | null;
  recall: LoreActivationReport | null;
  memoryRecords: MemoryRecord[];
  resident: ResidentPiece[];
  stalePaths: string[];
  contextHash: string;
}

export async function prepareStorySeededHistory(opts: {
  projectPath: string;
  storyId: string;
  scene: StoryScene;
  timeline: TimelineFile;
  shared: StorySharedKnowledge;
  member: StoryCastMember;
  castMap: ReadonlyMap<string, Pick<StoryCastMember, "id" | "name">>;
  turns: readonly StoryTurn[];
  loreIndex: LoreIndex;
  loreScope?: LoreScope;
  loreBudgetChars: number;
  areaBudgetChars: number;
  directorNote?: string;
}): Promise<StorySeedOutcome> {
  const [{ primaryText, personaCard }, memoryDoc] = await Promise.all([
    loadStoryActorStatic(opts.projectPath, opts.storyId, opts.member),
    loadMemoryDoc(castMemoryPath(opts.projectPath, opts.storyId, opts.member.id)),
  ]);

  const spans = derivePresenceSpans(opts.scene.castIds, opts.turns);
  const replay = selectStoryReplayTurns({
    turns: opts.turns,
    actorId: opts.member.id,
    castMap: opts.castMap,
    presenceSpans: spans,
  });

  // Never load multi-actor scene `summary.md` into an individual actor's private
  // `priorSummary` (prevents leaking offstage/private turns on reseed).
  const lastReplayRole = replay.messages[replay.messages.length - 1]?.role === "assistant"
    ? "assistant"
    : "user";
  const delta = replay.messages.length === 0 || opts.directorNote?.trim()
    ? projectDeltaForActor({
        turns: [],
        lastSyncedTurnIndex: replay.syncedUpTo,
        actorId: opts.member.id,
        castMap: opts.castMap,
        presenceSpans: spans,
        previousRole: lastReplayRole,
        hasOpenUserTurn: replay.messages.length > 0,
        directorNote: opts.directorNote,
      })
    : { messages: [] as StreamMessage[], syncedUpTo: replay.syncedUpTo, matchText: "" };

  const matchText = [
    ...replay.messages.map((m) => (typeof m.content === "string" ? m.content : "")),
    delta.matchText,
  ].filter(Boolean).join("\n");

  const presentNames = currentPresentCastIds(opts.scene.castIds, opts.turns)
    .map((id) => opts.castMap.get(id)?.name)
    .filter((n): n is string => Boolean(n));

  const seeded = await seedStoryActorHistory({
    member: opts.member,
    personaCard,
    primaryText,
    shared: opts.shared,
    scene: opts.scene,
    timeline: opts.timeline,
    presentNames,
    loreIndex: opts.loreIndex,
    loreScope: opts.loreScope,
    memory: memoryDoc.records,
    replayMessages: replay.messages,
    deltaMessages: delta.messages,
    matchText,
    loreBudgetChars: opts.loreBudgetChars,
  });
  seeded.meta.lastSyncedTurnIndex = Math.max(replay.syncedUpTo, delta.syncedUpTo);
  seeded.meta.causalUpstreamIds = causalUpstreamSceneIds(opts.scene.id, opts.timeline);
  seeded.meta.upstreamMemoryHash = computeUpstreamMemoryHash(memoryDoc.records, opts.scene.id, opts.timeline);

  const recall = await injectStoryAreaRecall({
    projectPath: opts.projectPath,
    storyId: opts.storyId,
    sceneId: opts.scene.id,
    timeline: opts.timeline,
    areaId: opts.member.areaId,
    matchText,
    history: seeded.messages,
    meta: seeded.meta,
    insertIndex: Math.max(0, seeded.messages.length - 1),
    budgetChars: opts.areaBudgetChars,
  });

  const contextHash = hashText(storyContextSignature({
    member: opts.member,
    personaCard,
    primaryText,
    shared: opts.shared,
    scenePremise: opts.scene.premise,
    boundText: `${seeded.sharedBound.text}\n${seeded.privateBound.text}`,
  }));
  seeded.meta.contextHash = contextHash;

  return {
    history: seeded.messages,
    meta: seeded.meta,
    report: seeded.report,
    recall,
    memoryRecords: memoryDoc.records,
    resident: seeded.residentPieces,
    stalePaths: seeded.stalePaths,
    contextHash,
  };
}

interface StoryContinueOutcome {
  history: StreamMessage[];
  compactedEvent: AgentEvent | null;
  summaryToSave: string | null;
  memoryRecords: MemoryRecord[] | null;
  loreReport: LoreActivationReport | null;
  recall: LoreActivationReport | null;
}

export async function prepareStoryContinuedHistory(opts: {
  projectPath: string;
  storyId: string;
  scene: StoryScene;
  timeline: TimelineFile;
  shared: StorySharedKnowledge;
  member: StoryCastMember;
  castMap: ReadonlyMap<string, Pick<StoryCastMember, "id" | "name">>;
  turns: readonly StoryTurn[];
  history: StreamMessage[];
  meta: StoryActorSessionMeta;
  loreIndex: LoreIndex;
  loreScope?: LoreScope;
  loreBudgetChars: number;
  areaBudgetChars: number;
  ceilingTokens: number;
  autoCompact?: boolean;
  triggerTokens?: number;
  directorNote?: string;
  summarize: (input: SummarizeInput) => Promise<string>;
}): Promise<StoryContinueOutcome> {
  let history = opts.history;
  const meta = opts.meta;
  repairToolCallPairing(history);

  let compactedEvent: AgentEvent | null = null;
  let summaryToSave: string | null = null;
  let memoryRecords: MemoryRecord[] | null = null;

  const compacted = opts.autoCompact === false
    ? null
    : await compactChatHistory({
        history,
        meta,
        ceilingTokens: opts.ceilingTokens,
        triggerTokens: opts.triggerTokens,
        summarize: opts.summarize,
      });
  if (compacted) {
    history = compacted.history;
    compactedEvent = compacted.event;
    summaryToSave = meta.summaryText;
    const fresh = await loadMemoryDoc(castMemoryPath(opts.projectPath, opts.storyId, opts.member.id));
    refreshStoryMemoryBlock(meta, fresh.records, opts.scene.id, opts.timeline);
    meta.causalUpstreamIds = causalUpstreamSceneIds(opts.scene.id, opts.timeline);
    meta.upstreamMemoryHash = computeUpstreamMemoryHash(fresh.records, opts.scene.id, opts.timeline);
    memoryRecords = fresh.records;
  } else {
    const expectedUpstream = causalUpstreamSceneIds(opts.scene.id, opts.timeline);
    const upstreamChanged = !meta.causalUpstreamIds
      || meta.causalUpstreamIds.length !== expectedUpstream.length
      || meta.causalUpstreamIds.some((id, i) => id !== expectedUpstream[i]);
    const fresh = await loadMemoryDoc(castMemoryPath(opts.projectPath, opts.storyId, opts.member.id));
    const expectedUpstreamMemHash = computeUpstreamMemoryHash(fresh.records, opts.scene.id, opts.timeline);
    const memHashChanged = meta.upstreamMemoryHash !== expectedUpstreamMemHash;
    if (upstreamChanged || memHashChanged) {
      refreshStoryMemoryBlock(meta, fresh.records, opts.scene.id, opts.timeline);
      meta.causalUpstreamIds = expectedUpstream;
      meta.upstreamMemoryHash = expectedUpstreamMemHash;
      memoryRecords = fresh.records;
    }
  }

  const spans = derivePresenceSpans(opts.scene.castIds, opts.turns);
  const previousRole = history[history.length - 1]?.role === "assistant" ? "assistant" : "user";
  const hasOpenUserTurn = previousRole === "user" && meta.turnStarts.some((m) => history.includes(m));
  const delta = projectDeltaForActor({
    turns: opts.turns,
    lastSyncedTurnIndex: meta.lastSyncedTurnIndex,
    actorId: opts.member.id,
    castMap: opts.castMap,
    presenceSpans: spans,
    previousRole,
    hasOpenUserTurn,
    directorNote: opts.directorNote,
  });

  // Push any delta turns preceding the final driving `user` message first so
  // retrieval carriers sit cleanly before the new `user` turnStart (and are never
  // merged with dialogue messages, which would cause compaction to drop turns).
  const hasTrailingUser = delta.messages.length > 0 && delta.messages[delta.messages.length - 1].role === "user";
  const leadingDelta = hasTrailingUser ? delta.messages.slice(0, -1) : delta.messages;
  const trailingUser = hasTrailingUser ? delta.messages[delta.messages.length - 1] : null;

  const pushDialogueMsg = (m: StreamMessage) => {
    let copy: StreamMessage = { ...m };
    const prev = history[history.length - 1];
    if (copy.role === "user" && prev && prev.role === "user" && meta.turnStarts.includes(prev)) {
      const prevText = typeof prev.content === "string" ? prev.content : "";
      const nextText = typeof copy.content === "string" ? copy.content : "";
      prev.content = prevText && nextText ? `${prevText}\n\n${nextText}` : (prevText || nextText);
      return;
    }
    if (copy.role === "assistant" && (!prev || prev.role === "assistant")) {
      const body = typeof copy.content === "string" ? copy.content.trim() : "";
      if (!body) return;
      copy = { role: "user", content: `【你刚才的言行】\n${body}` };
    }
    if (copy.role === "user") noteTurnStart(meta, copy);
    history.push(copy);
  };

  for (const m of leadingDelta) pushDialogueMsg(m);

  const merged = mergeStoryKnowledge(opts.member, opts.shared, opts.loreIndex, opts.loreScope);
  const coreDone = coreDoneFor(meta, opts.loreIndex);
  const inj = await assembleTurnInjection({
    loreIndex: merged.resolved.effectiveIndex,
    matchTarget: delta.matchText,
    pinPaths: opts.member.primaryDirPath ? [opts.member.primaryDirPath] : [],
    coreDone,
    excludeFacets: injectedFacetsFor(meta, opts.loreIndex),
    hiddenAccess: merged.resolved.hiddenAccess,
    scope: merged.resolved.effectiveScope,
    loreBudgetChars: opts.loreBudgetChars,
    doc: null,
  });
  if (inj.text) {
    const carrier: StreamMessage = { role: "user", content: inj.text };
    history.push(carrier);
    const starts = new Set(meta.turnStarts);
    if (!history.slice(0, -1).some((m) => starts.has(m))) {
      noteTurnStart(meta, carrier);
    }
    recordInjectionsFromReport(meta, inj.loreReport, opts.loreIndex, carrier);
  }

  const recall = await injectStoryAreaRecall({
    projectPath: opts.projectPath,
    storyId: opts.storyId,
    sceneId: opts.scene.id,
    timeline: opts.timeline,
    areaId: opts.member.areaId,
    matchText: delta.matchText,
    history,
    meta,
    insertIndex: history.length,
    budgetChars: opts.areaBudgetChars,
  });

  if (trailingUser) {
    const copy: StreamMessage = { ...trailingUser };
    noteTurnStart(meta, copy);
    history.push(copy);
  }

  meta.lastSyncedTurnIndex = delta.syncedUpTo;

  return {
    history,
    compactedEvent,
    summaryToSave,
    memoryRecords,
    loreReport: inj.loreReport,
    recall,
  };
}

export async function inspectStoryActor(opts: {
  projectPath: string;
  storyId: string;
  sceneId: string;
  timeline: TimelineFile;
  shared: StorySharedKnowledge;
  member: StoryCastMember;
  loreIndex: LoreIndex;
}): Promise<{ signature: string; contextHash: string; preflight: PreflightEstimate }> {
  const [{ primaryText, personaCard }, memoryDoc] = await Promise.all([
    loadStoryActorStatic(opts.projectPath, opts.storyId, opts.member),
    loadMemoryDoc(castMemoryPath(opts.projectPath, opts.storyId, opts.member.id)),
  ]);
  const merged = mergeStoryKnowledge(opts.member, opts.shared, opts.loreIndex);
  const [sharedBound, privateBound] = await Promise.all([
    buildBoundContent(opts.loreIndex, merged.sharedResidentPaths),
    buildBoundContent(opts.loreIndex, merged.privateResidentPaths),
  ]);
  const boundText = `${sharedBound.text}\n${privateBound.text}`;
  const entity = opts.member.primaryDirPath
    ? [...indexByDir(opts.loreIndex).values()].find((e) => isSamePath(e.dirPath, opts.member.primaryDirPath!))
    : undefined;
  const primaryRes: ResidentPiece[] = entity && primaryText.trim()
    ? [{
        kind: "primary",
        name: entity.name,
        dirPath: entity.dirPath,
        facetTitle: null,
        chars: primaryText.trim().length,
        unexpanded: false,
      }]
    : [];

  const scenePremise = opts.timeline.scenes.find((s) => s.id === opts.sceneId)?.premise ?? "";
  const signature = storyContextSignature({
    member: opts.member,
    personaCard,
    primaryText,
    shared: opts.shared,
    scenePremise,
    boundText,
  });

  return {
    signature,
    contextHash: hashText(signature),
    preflight: {
      ...storyBlockSizes({
        system: { member: opts.member, personaCard, primaryText, shared: opts.shared, scenePremise },
        sharedBoundText: sharedBound.text,
        privateBoundText: privateBound.text,
        memory: memoryDoc.records,
        sceneId: opts.sceneId,
        timeline: opts.timeline,
      }),
      resident: [...primaryRes, ...sharedBound.pieces, ...privateBound.pieces],
      stalePaths: [...sharedBound.stalePaths, ...privateBound.stalePaths],
    },
  };
}
