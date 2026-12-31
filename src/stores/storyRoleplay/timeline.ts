import { backupFile } from "../../lib/agent/backup";
import { removeFile } from "../../lib/fs/fileio";
import { loadMemoryDoc, saveMemoryDoc } from "../../lib/roleplay/memory";
import { dropStoryMemory } from "../../lib/roleplay/story/memory";
import {
  generateNodeId, type StoryFile, type TimelineFile, type TimelineNode,
} from "../../lib/roleplay/story/model";
import { actorSessionPath, castMemoryPath, saveStoryFile, saveTimelineFile } from "../../lib/roleplay/story/store";
import {
  advanceCursor as advanceTimelineCursor, insertNodeAt, removeNode, sceneOrderMap,
} from "../../lib/roleplay/story/timeline";
import { type StoryRoleplayState, summaryOf } from "./types";
import type { StoryRuntime } from "./runtime";
import { loadSceneAndCastContexts } from "./loadScene";

type Actions = Pick<StoryRoleplayState,
  "insertTimelineNode" | "updateTimelineNode" | "deleteTimelineNode" | "advanceCursor"
>;

export function createTimelineActions(runtime: StoryRuntime): Actions {
  const {
    get, set, sceneAborts, counters, bumpMemoryRev, workspaces, tracesByScene, metadataAction,
    withMemoryLocks, withTranscriptLocks, abortSceneEntries, ensureSceneTurns, reconcileStance,
  } = runtime;
  return {
    insertTimelineNode: metadataAction("both", null, async (index, label, summary = "") => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return null;
      const storyId = activeStory.meta.id;
      const nowMs = Date.now();
      const nowSec = Math.floor(nowMs / 1000);
      const nodeId = generateNodeId(nowMs, Math.random());
      const node: TimelineNode = {
        id: nodeId,
        label: label.trim() || "新节点",
        summary: summary.trim(),
        status: "planned",
      };
      const nextTimeline = insertNodeAt(activeTimeline, index, node);
      const nextStory: StoryFile = {
        ...activeStory,
        meta: {
          ...activeStory.meta,
          cursorNodeId: activeStory.meta.cursorNodeId ?? nodeId,
          updatedAt: nowSec,
        },
      };
      await saveTimelineFile(projectPath, storyId, nextTimeline);
      await saveStoryFile(projectPath, nextStory);
      if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return null;
      set({ activeTimeline: nextTimeline, activeStory: nextStory });
      return nodeId;
    }),

    updateTimelineNode: metadataAction("timeline", undefined, async (nodeId, patch) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      const storyId = activeStory.meta.id;
      const nodes = activeTimeline.nodes.map((n) => (n.id === nodeId ? { ...n, ...patch } : n));
      const nextTimeline: TimelineFile = { ...activeTimeline, nodes };
      await saveTimelineFile(projectPath, storyId, nextTimeline);
      if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;
      set({ activeTimeline: nextTimeline });
    }),

    deleteTimelineNode: async (nodeId) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      if (activeTimeline.nodes.length <= 1) return;
      const initialOrder = activeTimeline.nodes.findIndex((n) => n.id === nodeId);
      if (initialOrder < 0) return;
      const storyId = activeStory.meta.id;
      const { sceneOrder: initialSceneOrder } = sceneOrderMap(activeTimeline);
      const initialRemovedIds = activeTimeline.scenes
        .filter((s) => s.timelineNodeId === nodeId)
        .map((s) => s.id);
      const initialAffectedIds = [
        ...initialRemovedIds,
        ...activeTimeline.scenes
          .filter((s) => s.status !== "discarded" && (initialSceneOrder.get(s.id) ?? -1) >= initialOrder)
          .map((s) => s.id),
      ];
      for (const scId of initialRemovedIds) {
        tracesByScene.delete(`${storyId}:${scId}`);
        for (const key of [...workspaces.keys()]) {
          if (key.startsWith(`${storyId}:${scId}:`)) workspaces.delete(key);
        }
      }
      abortSceneEntries(initialAffectedIds);

      const lockSceneIds = [
        ...new Set(
          activeTimeline.scenes
            .filter((s) => s.timelineNodeId === nodeId || (initialSceneOrder.get(s.id) ?? -1) >= initialOrder)
            .map((s) => s.id),
        ),
      ];
      const applied = await withTranscriptLocks(projectPath, storyId, lockSceneIds, async () => {
        const liveStory = get().activeStory;
        const liveTimeline = get().activeTimeline;
        if (get().projectPath !== projectPath || !liveStory || liveStory.meta.id !== storyId || !liveTimeline) {
          return null;
        }
        const memPaths = liveStory.cast
          .filter((c) => c.control === "agent")
          .map((c) => castMemoryPath(projectPath, storyId, c.id));
        return withMemoryLocks(memPaths, async () => {
          const curStory = get().activeStory;
          const curTimeline = get().activeTimeline;
          if (get().projectPath !== projectPath || !curStory || curStory.meta.id !== storyId || !curTimeline) {
            return null;
          }
          const deletedNodeOrder = curTimeline.nodes.findIndex((n) => n.id === nodeId);
          if (deletedNodeOrder < 0 || curTimeline.nodes.length <= 1) return null;
          const removedSceneIds = new Set(
            curTimeline.scenes.filter((s) => s.timelineNodeId === nodeId).map((s) => s.id),
          );
          const nowSec = Math.floor(Date.now() / 1000);
          const nextTimeline = removeNode(curTimeline, nodeId);
          const { sceneOrder: nextSceneOrder } = sceneOrderMap(nextTimeline);
          const sessionScenesToClear = nextTimeline.scenes
            .filter((s) => s.status !== "discarded" && (nextSceneOrder.get(s.id) ?? -1) >= deletedNodeOrder)
            .map((s) => s.id);

          for (const scId of [...removedSceneIds, ...sessionScenesToClear]) {
            sceneAborts.get(scId)?.abort();
            sceneAborts.delete(scId);
            tracesByScene.delete(`${storyId}:${scId}`);
            for (const key of [...workspaces.keys()]) {
              if (key.startsWith(`${storyId}:${scId}:`)) workspaces.delete(key);
            }
          }

          const liveAiMembers = curStory.cast.filter((c) => c.control === "agent");
          for (const member of liveAiMembers) {
            const memPath = castMemoryPath(projectPath, storyId, member.id);
            const doc = await loadMemoryDoc(memPath, true);
            const nextDoc = dropStoryMemory(doc, removedSceneIds);
            if (nextDoc !== doc) {
              await backupFile(projectPath, memPath);
              await saveMemoryDoc(memPath, member.id, nextDoc);
              bumpMemoryRev(member.id);
            }
            await Promise.all(
              sessionScenesToClear.map((sid) =>
                removeFile(actorSessionPath(projectPath, storyId, sid, member.id)).catch(() => {}),
              ),
            );
          }

          const liveActiveSceneId = get().activeSceneId;
          const nextSceneId =
            liveActiveSceneId && nextTimeline.scenes.some((s) => s.id === liveActiveSceneId && s.status !== "discarded")
              ? liveActiveSceneId
              : (nextTimeline.scenes.find((s) => s.status !== "discarded")?.id ?? null);
          const nextCursor =
            curStory.meta.cursorNodeId === nodeId
              ? (nextTimeline.nodes[0]?.id ?? null)
              : curStory.meta.cursorNodeId;
          const nextStory: StoryFile = {
            ...curStory,
            meta: {
              ...curStory.meta,
              cursorNodeId: nextCursor,
              activeSceneId: nextSceneId,
              updatedAt: nowSec,
            },
          };
          await saveTimelineFile(projectPath, storyId, nextTimeline);
          await saveStoryFile(projectPath, nextStory);
          if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return null;
          const nextSceneObj = nextSceneId ? nextTimeline.scenes.find((s) => s.id === nextSceneId) : undefined;
          const gen = ++counters.loadGeneration;
          set((st) => {
            const nextSceneRuns = { ...st.sceneRuns };
            const nextUnread = { ...st.unreadByScene };
            for (const scId of removedSceneIds) {
              delete nextSceneRuns[scId];
              delete nextUnread[scId];
            }
            for (const scId of sessionScenesToClear) {
              if (nextSceneRuns[scId]) {
                nextSceneRuns[scId] = {
                  ...nextSceneRuns[scId],
                  runningActorId: null,
                  streamingText: "",
                  pauseReason: "aborted",
                  priorityQueue: [],
                };
              }
            }
            const loadedTurns = nextSceneId && nextSceneRuns[nextSceneId]?.loaded ? nextSceneRuns[nextSceneId].turns : [];
            return {
              activeTimeline: nextTimeline,
              activeStory: nextStory,
              activeSceneId: nextSceneId,
              stance: reconcileStance(st.stance, nextSceneObj, loadedTurns),
              sceneRuns: nextSceneRuns,
              unreadByScene: nextUnread,
              storySummaries: { ...st.storySummaries, [storyId]: summaryOf(nextStory, nextTimeline) },
            };
          });
          return { nextTimeline, nextStory, nextSceneId, gen };
        });
      });
      if (!applied || get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;
      await loadSceneAndCastContexts(runtime, projectPath, applied.nextStory, applied.nextTimeline, applied.nextSceneId, applied.gen);
    },

    advanceCursor: metadataAction("both", undefined, async () => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || !activeTimeline) return;
      const storyId = activeStory.meta.id;
      const nowSec = Math.floor(Date.now() / 1000);
      const advanced = advanceTimelineCursor(activeStory.meta, activeTimeline, nowSec);
      const nextStory: StoryFile = { ...activeStory, meta: advanced.meta };
      await saveTimelineFile(projectPath, storyId, advanced.timeline);
      await saveStoryFile(projectPath, nextStory);
      if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;
      const targetSceneId = advanced.meta.activeSceneId;
      const targetScene = targetSceneId ? advanced.timeline.scenes.find((s) => s.id === targetSceneId) : undefined;
      const targetTurns = targetSceneId ? await ensureSceneTurns(projectPath, storyId, targetSceneId) : [];
      if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;
      const gen = ++counters.loadGeneration;
      set((st) => ({
        activeStory: nextStory,
        activeTimeline: advanced.timeline,
        activeSceneId: targetSceneId,
        stance: reconcileStance(st.stance, targetScene, targetTurns),
      }));
      await loadSceneAndCastContexts(runtime, projectPath, nextStory, advanced.timeline, targetSceneId, gen);
    }),
  };
}
