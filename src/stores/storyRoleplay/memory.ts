import type { AgentMemoryStore } from "../../lib/roleplay/memoryTools";
import type { TimelineFile } from "../../lib/roleplay/story/model";
import { reviseStoryMemory } from "../../lib/roleplay/story/memory";
import type { storyConversationReader } from "../../lib/roleplay/story/readers";
import { addRecord, loadMemoryDoc, reviseRecord, type MemoryPatch } from "../../lib/roleplay/memory";
import { refreshStoryMemoryBlock, refreshStoryStaticContext } from "../../lib/roleplay/story/context";
import {
  computeUpstreamMemoryHash, inspectStoryActor, loadStoryActorSession, loadStoryActorStatic,
  saveStoryActorSession,
} from "../../lib/roleplay/story/run";
import { castMemoryPath, sceneTranscriptPath } from "../../lib/roleplay/story/store";
import { filterCausalRecords, sceneOrderMap } from "../../lib/roleplay/story/timeline";
import { queueStoryFiles } from "../../lib/roleplay/story/writeQueue";
import { useLoreStore } from "../loreStore";
import type { StoryRoleplayState } from "./types";
import type { StoryRuntime } from "./runtime";

type Actions = Pick<StoryRoleplayState,
  "addCastMemory" | "reviseCastMemory" | "refreshCastMemory" | "refreshActorContext" |
  "recheckActorContexts" | "bumpAreaRevision"
>;

export function createMemoryActions(runtime: StoryRuntime): Actions {
  const {
    get, set, counters, staticRevByCast, bumpMemoryRev, bumpStaticRev, actorSignatures,
    queueMemoryWrite, canAdvanceScene, patchActorContext, mutateCastMemory,
  } = runtime;
  return {
    addCastMemory: async (castId, draft) => {
      const { projectPath, activeStory, activeTimeline, activeSceneId } = get();
      if (!projectPath || !activeStory || (activeSceneId && !canAdvanceScene(activeSceneId))) return;
      const sceneOrderNo = activeSceneId && activeTimeline
        ? (sceneOrderMap(activeTimeline).sceneOrder.get(activeSceneId) ?? 0) + 1
        : 1;
      await mutateCastMemory(projectPath, activeStory.meta.id, castId, (doc) => {
        if (activeSceneId && !canAdvanceScene(activeSceneId)) return null;
        return addRecord(
          doc,
          { ...draft, turn: 0, scene: sceneOrderNo, ...(activeSceneId ? { storySceneId: activeSceneId } : {}) },
          Math.floor(Date.now() / 1000),
        );
      });
    },

    reviseCastMemory: async (castId, recId, patch) => {
      const { projectPath, activeStory, activeSceneId } = get();
      if (!projectPath || !activeStory || (activeSceneId && !canAdvanceScene(activeSceneId))) return;
      await mutateCastMemory(projectPath, activeStory.meta.id, castId, (doc) => {
        if (activeSceneId && !canAdvanceScene(activeSceneId)) return null;
        const nextPatch: MemoryPatch =
          (patch.status === "done" || patch.status === "void") && activeSceneId
            ? { ...patch, resolvedInSceneId: activeSceneId }
            : patch.status === "open"
              ? { ...patch, resolvedInSceneId: null }
              : patch;
        return reviseRecord(doc, recId, nextPatch, Math.floor(Date.now() / 1000));
      });
    },

    refreshCastMemory: async (castId) => {
      const { projectPath, activeStory, activeTimeline, activeSceneId } = get();
      if (!projectPath || !activeStory || !activeTimeline || !activeSceneId || !canAdvanceScene(activeSceneId)) return;
      if (get().sceneRuns[activeSceneId]?.runningActorId === castId) return;
      const storyId = activeStory.meta.id;
      const isCurrent = () => get().projectPath === projectPath && get().activeStory?.meta.id === storyId
        && get().activeSceneId === activeSceneId && canAdvanceScene(activeSceneId)
        && get().sceneRuns[activeSceneId]?.runningActorId !== castId;
      const memPath = castMemoryPath(projectPath, storyId, castId);
      await queueStoryFiles([sceneTranscriptPath(projectPath, storyId, activeSceneId)], () =>
        queueMemoryWrite(memPath, async () => {
          if (!isCurrent()) return;
          const doc = await loadMemoryDoc(memPath);
          const curTimeline = get().activeTimeline ?? activeTimeline;
          const session = await loadStoryActorSession(projectPath, storyId, activeSceneId, castId, curTimeline);
          if (!isCurrent()) return;
          if (session) {
            refreshStoryMemoryBlock(session.meta, doc.records, activeSceneId, curTimeline);
            session.meta.upstreamMemoryHash = computeUpstreamMemoryHash(doc.records, activeSceneId, curTimeline);
            await saveStoryActorSession(projectPath, storyId, activeSceneId, castId, session);
          }
          bumpMemoryRev(castId);
          if (!isCurrent()) return;
          patchActorContext(castId, (cur) => ({ ...cur, memory: doc.records, memoryStale: false }));
        }),
      );
    },

    refreshActorContext: async (castId) => {
      const { projectPath, activeStory, activeTimeline, activeSceneId } = get();
      if (!projectPath || !activeStory || !activeTimeline || !activeSceneId || !canAdvanceScene(activeSceneId)) return;
      if (get().sceneRuns[activeSceneId]?.runningActorId === castId) return;
      const member = activeStory.cast.find((c) => c.id === castId && c.control === "agent");
      if (!member) return;
      const storyId = activeStory.meta.id;
      const isCurrent = () => get().projectPath === projectPath && get().activeStory?.meta.id === storyId
        && get().activeSceneId === activeSceneId && canAdvanceScene(activeSceneId)
        && get().sceneRuns[activeSceneId]?.runningActorId !== castId;
      const loreIndex = useLoreStore.getState().index;
      await queueStoryFiles([sceneTranscriptPath(projectPath, storyId, activeSceneId)], async () => {
        if (!isCurrent()) return;
        const startStaticRev = staticRevByCast.get(castId) ?? 0;
        const curStory = get().activeStory;
        const curTimeline = get().activeTimeline ?? activeTimeline;
        const curMember = curStory?.cast.find((c) => c.id === castId && c.control === "agent");
        if (!curStory || !curMember) return;
        const { primaryText, personaCard } = await loadStoryActorStatic(projectPath, storyId, curMember);
        if (!isCurrent()) return;
        const session = await loadStoryActorSession(projectPath, storyId, activeSceneId, castId, curTimeline);
        if (!isCurrent()) return;
        let contextHash: string | undefined;
        if (session) {
          const curScene = curTimeline.scenes.find((s) => s.id === activeSceneId);
          await refreshStoryStaticContext({
            history: session.history,
            meta: session.meta,
            member: curMember,
            personaCard,
            primaryText,
            shared: curStory.meta.sharedKnowledge,
            scenePremise: curScene?.premise ?? "",
            loreIndex,
          });
          if (!isCurrent()) return;
          await saveStoryActorSession(projectPath, storyId, activeSceneId, castId, session);
          contextHash = session.meta.contextHash;
        } else {
          contextHash = (await inspectStoryActor({
            projectPath,
            storyId,
            sceneId: activeSceneId,
            timeline: curTimeline,
            shared: curStory.meta.sharedKnowledge,
            member: curMember,
            loreIndex,
          })).contextHash;
        }
        if (!isCurrent()) return;
        const staticUnchanged = (staticRevByCast.get(castId) ?? 0) === startStaticRev;
        if (contextHash && (session || staticUnchanged)) {
          actorSignatures.set(`${storyId}:${activeSceneId}:${castId}`, contextHash);
        }
        if (staticUnchanged) {
          bumpStaticRev(castId);
          patchActorContext(castId, (cur) => ({ ...cur, contextStale: false }));
        }
      });
    },

    recheckActorContexts: async () => {
      const { projectPath, activeStory, activeTimeline, activeSceneId } = get();
      if (!projectPath || !activeStory || !activeTimeline || !activeSceneId) return;
      const storyId = activeStory.meta.id;
      const seq = ++counters.recheckSeq;
      const loreIndex = useLoreStore.getState().index;
      const startInfo = new Map<string, { rev: number; baseline: string }>();
      for (const member of activeStory.cast) {
        if (member.control !== "agent") continue;
        const baseline = actorSignatures.get(`${storyId}:${activeSceneId}:${member.id}`);
        if (!baseline) continue;
        startInfo.set(member.id, { rev: staticRevByCast.get(member.id) ?? 0, baseline });
      }
      if (!startInfo.size) return;
      const updates: Record<string, boolean> = {};
      await Promise.all(
        activeStory.cast
          .filter((m) => m.control === "agent")
          .map(async (member) => {
            const start = startInfo.get(member.id);
            if (!start) return;
            const info = await inspectStoryActor({
              projectPath,
              storyId,
              sceneId: activeSceneId,
              timeline: activeTimeline,
              shared: activeStory.meta.sharedKnowledge,
              member,
              loreIndex,
            }).catch(() => null);
            if (info) updates[member.id] = info.contextHash !== start.baseline;
          }),
      );
      if (
        seq !== counters.recheckSeq
        || get().projectPath !== projectPath
        || get().activeStory?.meta.id !== storyId
        || get().activeSceneId !== activeSceneId
      ) {
        return;
      }
      set((st) => {
        const nextContexts = { ...st.actorContexts };
        for (const [id, stale] of Object.entries(updates)) {
          const start = startInfo.get(id);
          if (
            start
            && nextContexts[id]
            && (staticRevByCast.get(id) ?? 0) === start.rev
            && actorSignatures.get(`${storyId}:${activeSceneId}:${id}`) === start.baseline
          ) {
            nextContexts[id] = { ...nextContexts[id], contextStale: stale };
          }
        }
        return { actorContexts: nextContexts };
      });
    },

    bumpAreaRevision: () => {
      set((st) => ({ areaRevision: st.areaRevision + 1 }));
    },
  };
}

/** Model-facing memory is always a projection. Keep the author's unrestricted
 * notebook mutations and the actor's in-story edits as separate operations. */
export function actorMemory(runtime: StoryRuntime, input: {
  projectPath: string;
  storyId: string;
  sceneId: string;
  castId: string;
  signal: AbortSignal;
  turnCount: number;
  resolveTimeline: () => TimelineFile;
  conversation: ReturnType<typeof storyConversationReader>;
}) {
  const { get, mutateCastMemory } = runtime;
  const { projectPath, storyId, sceneId, castId, resolveTimeline, conversation, signal, turnCount } = input;
  const pendingAdds = new Set<string>();
  const pendingRevisions = new Set<string>();
  // The notebook is reloaded on every write. A run ID survives that reload,
  // timeline reordering and author corrections that remove individual edits.
  const pendingRunId = crypto.randomUUID();
  const store: AgentMemoryStore = {
    list: async () => {
      const tl = resolveTimeline();
      const doc = await loadMemoryDoc(castMemoryPath(projectPath, storyId, castId));
      return conversation.memoryReferences(filterCausalRecords(doc.records, sceneId, tl));
    },
    add: async (rec) => {
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      const tl = resolveTimeline();
      const sceneOrderNo = (sceneOrderMap(tl).sceneOrder.get(sceneId) ?? 0) + 1;
      const nextTurnNo = (get().sceneRuns[sceneId]?.turns.length ?? turnCount) + 1;
      const record = await mutateCastMemory(
        projectPath,
        storyId,
        castId,
        (doc) =>
          addRecord(
            doc,
            { ...rec, turn: 0, pendingTurn: nextTurnNo, scene: sceneOrderNo, storySceneId: sceneId },
            Math.floor(Date.now() / 1000),
          ),
        signal,
      );
      if (!record) throw new Error("memory unavailable");
      pendingAdds.add(record.id);
      return (await conversation.memoryReferences([record]))[0];
    },
    revise: async (recId, patch) => {
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      const turn = (get().sceneRuns[sceneId]?.turns.length ?? turnCount) + 1;
      const record = await mutateCastMemory(
        projectPath,
        storyId,
        castId,
        (doc) => reviseStoryMemory(
          doc, recId, { ...patch, sceneId, turn, pendingRunId }, resolveTimeline(), Math.floor(Date.now() / 1000),
        ),
        signal,
      );
      if (!record) return null;
      pendingRevisions.add(recId);
      return (await conversation.memoryReferences([record]))[0];
    },
  };

  // A silent or interrupted turn must not point to the next person's line.
  // A revision may belong to this reply even if the original note came from another scene.
  const confirmTurn = async (turn: number) => {
    if (!pendingAdds.size && !pendingRevisions.size) return;
    await mutateCastMemory(projectPath, storyId, castId, (doc) => {
      const records = doc.records.map((r) => {
        const note = r.storySceneId === sceneId && r.pendingTurn && pendingAdds.has(r.id)
          ? { ...r, turn, pendingTurn: undefined }
          : r;
        const history = note.storyHistory;
        if (!history || !pendingRevisions.has(r.id)) return note;
        const edits = history.edits.map((e) => e.sceneId === sceneId && e.pendingRunId === pendingRunId
          ? { ...e, turn, pendingRunId: undefined }
          : e);
        return edits.some((e, i) => e !== history.edits[i])
          ? { ...note, storyHistory: { ...history, edits } }
          : note;
      });
      const record = records.find((r, i) => r !== doc.records[i]);
      return record ? { doc: { ...doc, records }, record } : null;
    });
  };
  return { store, confirmTurn };
}
