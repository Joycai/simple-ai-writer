import { distributionAllows } from "../../lib/distribution";
import {
  defaultDirectorConfig, defaultSceneInteraction, emptySharedKnowledge, generateNodeId,
  generateSceneId, generateStoryId, type StoriesIndex, type StoryFile, type StoryScene,
  type StorySummary, type TimelineFile, type TimelineNode,
} from "../../lib/roleplay/story/model";
import {
  deleteStoryDir, loadStoriesIndex, loadStoryFile, loadStorySummary, loadTimelineFile,
  saveSceneMeta, saveStoriesIndex, saveStoryFile, saveTimelineFile, storiesIndexPath,
} from "../../lib/roleplay/story/store";
import { queueStoryFiles } from "../../lib/roleplay/story/writeQueue";
import { type StoryRoleplayState, emptySceneRun, EMPTY_INDEX, initialStoryData, summaryOf, pickInitialSceneId } from "./types";
import type { StoryRuntime } from "./runtime";
import { loadSceneAndCastContexts } from "./loadScene";

type Actions = Pick<StoryRoleplayState,
  "reset" | "loadStories" | "createStory" | "selectStory" | "renameStory" | "deleteStory"
>;

export function createCatalogActions(runtime: StoryRuntime): Actions {
  const {
    get, set, counters, memoryRevByCast, staticRevByCast, workspaces, actorSignatures,
    tracesByScene, pendingInteractions, catalogPaths, metadataAction, abortAllScenes,
  } = runtime;
  return {
    reset: () => {
      counters.projectEpoch++;
      pendingInteractions.clear();
      counters.loadGeneration++;
      counters.recheckSeq++;
      abortAllScenes();
      workspaces.clear();
      actorSignatures.clear();
      tracesByScene.clear();
      memoryRevByCast.clear();
      staticRevByCast.clear();
      set(initialStoryData());
    },

    loadStories: async (projectPath) => {
      if (!distributionAllows("roleplay")) return;
      if (get().projectPath === projectPath && get().loaded) return;
      if (get().projectPath !== projectPath) {
        counters.projectEpoch++;
        pendingInteractions.clear();
        counters.recheckSeq++;
        abortAllScenes();
        workspaces.clear();
        actorSignatures.clear();
        tracesByScene.clear();
        memoryRevByCast.clear();
        staticRevByCast.clear();
      }
      const gen = ++counters.loadGeneration;
      set({
        projectPath, loaded: false, loadError: null, sceneRuns: {}, actorContexts: {},
        activeStory: null, activeTimeline: null, activeSceneId: null,
        storiesIndex: EMPTY_INDEX, storySummaries: {},
      });
      try {
        const index = await queueStoryFiles([storiesIndexPath(projectPath)], async () => {
          const { index, rebuilt } = await loadStoriesIndex(projectPath);
          if (rebuilt && gen === counters.loadGeneration) await saveStoriesIndex(projectPath, index).catch(() => {});
          return index;
        });
        if (gen !== counters.loadGeneration) return;
        await queueStoryFiles(catalogPaths(projectPath, index), async () => {
          const summaries: Record<string, StorySummary> = {};
          await Promise.all(index.order.map(async (id) => {
            const summary = await loadStorySummary(projectPath, id);
            if (summary) summaries[id] = summary;
          }));
          if (gen !== counters.loadGeneration) return;

          const validOrder = index.order.filter((id) => Boolean(summaries[id]));
          const activeId =
            index.activeStoryId && summaries[index.activeStoryId]
              ? index.activeStoryId
              : (validOrder[0] ?? null);
          const cleanIndex: StoriesIndex = { activeStoryId: activeId, order: validOrder };

          let activeStory: StoryFile | null = null;
          let activeTimeline: TimelineFile | null = null;
          let activeSceneId: string | null = null;
          if (activeId) {
            const [story, timeline] = await Promise.all([
              loadStoryFile(projectPath, activeId),
              loadTimelineFile(projectPath, activeId),
            ]);
            if (gen !== counters.loadGeneration) return;
            activeStory = story;
            activeTimeline = timeline;
            if (story) activeSceneId = pickInitialSceneId(story, timeline);
          }

          set({
            projectPath,
            loaded: true,
            loadError: null,
            storiesIndex: cleanIndex,
            storySummaries: summaries,
            activeStory,
            activeTimeline,
            activeSceneId,
            stance: { mode: "director", targetCastId: null },
          });

          if (activeStory && activeTimeline) {
            await loadSceneAndCastContexts(runtime, projectPath, activeStory, activeTimeline, activeSceneId, gen);
          }
        });
      } catch (e) {
        if (gen !== counters.loadGeneration) return;
        set({
          projectPath,
          loaded: true,
          loadError: String(e),
          storiesIndex: EMPTY_INDEX,
          storySummaries: {},
          activeStory: null,
          activeTimeline: null,
          activeSceneId: null,
        });
      }
    },

    createStory: metadataAction("catalog", null, async (title, sharedKnowledge) => {
      const { projectPath } = get();
      if (!projectPath || !distributionAllows("roleplay")) return null;
      abortAllScenes();
      const gen = ++counters.loadGeneration;
      counters.recheckSeq++;
      workspaces.clear();
      actorSignatures.clear();
      tracesByScene.clear();
      memoryRevByCast.clear();
      staticRevByCast.clear();
      const nowMs = Date.now();
      const nowSec = Math.floor(nowMs / 1000);
      const storyId = generateStoryId(nowMs, Math.random());
      const nodeId = generateNodeId(nowMs, Math.random());
      const sceneId = generateSceneId(nowMs, Math.random());

      const node: TimelineNode = {
        id: nodeId,
        label: "序幕",
        summary: "",
        status: "active",
      };
      const scene: StoryScene = {
        id: sceneId,
        title: "开场",
        timelineNodeId: nodeId,
        premise: "",
        goal: "",
        status: "draft",
        castIds: [],
        interaction: defaultSceneInteraction(),
        createdAt: nowSec,
        updatedAt: nowSec,
      };
      const story: StoryFile = {
        meta: {
          id: storyId,
          title: title.trim() || "未命名故事",
          sharedKnowledge: sharedKnowledge ?? emptySharedKnowledge(),
          director: defaultDirectorConfig(),
          cursorNodeId: nodeId,
          activeSceneId: sceneId,
          createdAt: nowSec,
          updatedAt: nowSec,
        },
        cast: [],
      };
      const timeline: TimelineFile = { nodes: [node], scenes: [scene] };

      await saveStoryFile(projectPath, story);
      if (gen !== counters.loadGeneration || get().projectPath !== projectPath) return null;
      await saveTimelineFile(projectPath, storyId, timeline);
      if (gen !== counters.loadGeneration || get().projectPath !== projectPath) return null;
      await saveSceneMeta(projectPath, storyId, scene);
      if (gen !== counters.loadGeneration || get().projectPath !== projectPath) return null;

      const freshIndex = get().storiesIndex;
      const nextIndex: StoriesIndex = {
        activeStoryId: storyId,
        order: [storyId, ...freshIndex.order.filter((id) => id !== storyId)],
      };
      await saveStoriesIndex(projectPath, nextIndex);
      if (gen !== counters.loadGeneration || get().projectPath !== projectPath) return null;

      set((st) => ({
        storiesIndex: nextIndex,
        storySummaries: { ...st.storySummaries, [storyId]: summaryOf(story, timeline) },
        activeStory: story,
        activeTimeline: timeline,
        activeSceneId: sceneId,
        stance: { mode: "director", targetCastId: null },
        sceneRuns: { [sceneId]: { ...emptySceneRun(), loaded: true } },
        actorContexts: {},
      }));
      await loadSceneAndCastContexts(runtime, projectPath, story, timeline, sceneId, gen);
      return storyId;
    }),

    selectStory: metadataAction("catalog", undefined, async (storyId) => {
      const { projectPath, storiesIndex } = get();
      if (!projectPath || !storiesIndex.order.includes(storyId)) return;
      abortAllScenes();
      workspaces.clear();
      actorSignatures.clear();
      tracesByScene.clear();
      memoryRevByCast.clear();
      staticRevByCast.clear();
      const gen = ++counters.loadGeneration;
      counters.recheckSeq++;
      const [story, timeline] = await Promise.all([
        loadStoryFile(projectPath, storyId),
        loadTimelineFile(projectPath, storyId),
      ]);
      if (!story || gen !== counters.loadGeneration || get().projectPath !== projectPath) return;
      const nextIndex: StoriesIndex = { ...storiesIndex, activeStoryId: storyId };
      await saveStoriesIndex(projectPath, nextIndex);
      if (gen !== counters.loadGeneration || get().projectPath !== projectPath) return;
      const nextSceneId = pickInitialSceneId(story, timeline);
      set((st) => ({
        storiesIndex: nextIndex,
        storySummaries: { ...st.storySummaries, [storyId]: summaryOf(story, timeline) },
        activeStory: story,
        activeTimeline: timeline,
        activeSceneId: nextSceneId,
        stance: { mode: "director", targetCastId: null },
        sceneRuns: {},
        actorContexts: {},
        unreadByScene: {},
      }));
      await loadSceneAndCastContexts(runtime, projectPath, story, timeline, nextSceneId, gen);
    }),

    renameStory: metadataAction("catalog", undefined, async (storyId, title) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath) return;
      const trimmed = title.trim();
      if (!trimmed) return;
      const target =
        activeStory?.meta.id === storyId ? activeStory : await loadStoryFile(projectPath, storyId);
      if (!target || get().projectPath !== projectPath) return;
      const nowSec = Math.floor(Date.now() / 1000);
      const nextStory: StoryFile = {
        ...target,
        meta: { ...target.meta, title: trimmed, updatedAt: nowSec },
      };
      await saveStoryFile(projectPath, nextStory);
      if (get().projectPath !== projectPath) return;
      set((st) => ({
        activeStory: st.activeStory?.meta.id === storyId ? nextStory : st.activeStory,
        storySummaries: {
          ...st.storySummaries,
          [storyId]: st.activeStory?.meta.id === storyId && activeTimeline
            ? summaryOf(nextStory, activeTimeline)
            : {
                ...(st.storySummaries[storyId] ?? { id: storyId, castCount: nextStory.cast.length, sceneCount: 0 }),
                title: trimmed,
                updatedAt: nowSec,
              },
        },
      }));
    }),

    deleteStory: metadataAction("catalog", undefined, async (storyId) => {
      const { projectPath } = get();
      if (!projectPath) return;
      abortAllScenes();
      const gen = ++counters.loadGeneration;
      counters.recheckSeq++;
      workspaces.clear();
      actorSignatures.clear();
      memoryRevByCast.clear();
      staticRevByCast.clear();
      for (const k of [...tracesByScene.keys()]) {
        if (k.startsWith(`${storyId}:`)) tracesByScene.delete(k);
      }
      await deleteStoryDir(projectPath, storyId, Date.now());
      if (gen !== counters.loadGeneration || get().projectPath !== projectPath) return;
      const curIndex = get().storiesIndex;
      const nextOrder = curIndex.order.filter((id) => id !== storyId);
      const nextActiveId =
        curIndex.activeStoryId === storyId ? (nextOrder[0] ?? null) : curIndex.activeStoryId;
      const nextIndex: StoriesIndex = { activeStoryId: nextActiveId, order: nextOrder };
      await saveStoriesIndex(projectPath, nextIndex);
      if (gen !== counters.loadGeneration || get().projectPath !== projectPath) return;

      const nextSummaries = { ...get().storySummaries };
      delete nextSummaries[storyId];

      let nextStory: StoryFile | null = null;
      let nextTimeline: TimelineFile | null = null;
      let nextSceneId: string | null = null;
      if (nextActiveId) {
        const [story, timeline] = await Promise.all([
          loadStoryFile(projectPath, nextActiveId),
          loadTimelineFile(projectPath, nextActiveId),
        ]);
        if (gen !== counters.loadGeneration || get().projectPath !== projectPath) return;
        nextStory = story;
        nextTimeline = timeline;
        if (story) nextSceneId = pickInitialSceneId(story, timeline);
      }

      set((st) => {
        const nextNarratorRuns = { ...st.narratorRuns };
        delete nextNarratorRuns[storyId];
        return {
          storiesIndex: nextIndex,
          storySummaries: nextSummaries,
          activeStory: nextStory,
          activeTimeline: nextTimeline,
          activeSceneId: nextSceneId,
          stance: { mode: "director", targetCastId: null },
          sceneRuns: {},
          actorContexts: {},
          unreadByScene: {},
          narratorRuns: nextNarratorRuns,
        };
      });
      if (nextStory && nextTimeline) {
        await loadSceneAndCastContexts(runtime, projectPath, nextStory, nextTimeline, nextSceneId, gen);
      }
    }),
  };
}
