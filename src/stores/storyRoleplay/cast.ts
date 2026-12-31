import { toPosixPath } from "../../lib/paths";
import { createArea, loadAreaMeta, saveAreaMeta } from "../../lib/roleplay/area";
import { defaultCharacterKnowledge, effectiveKnowledge, sanitizeKnowledge } from "../../lib/roleplay/knowledge";
import {
  defaultDirectorConfig, generateCastId, isSceneEditable, type PlayerStance, type StoryCastMember,
  type StoryFile,
} from "../../lib/roleplay/story/model";
import {
  saveCastPersonaCard, saveSceneMeta, saveStoryFile, saveTimelineFile, storyAreasRoot,
  storyFilePath,
} from "../../lib/roleplay/story/store";
import { queueStoryFiles } from "../../lib/roleplay/story/writeQueue";
import { type StoryRoleplayState, emptyActorContext, summaryOf } from "./types";
import type { StoryRuntime } from "./runtime";

type Actions = Pick<StoryRoleplayState,
  "applyPrunedBindings" | "updateSharedKnowledge" | "upsertCastMember" | "setCastModel" |
  "setDirectorModel" | "setDirectorInstruction" | "resetAllCastModels" |
  "importCastFromSoloAgent" | "removeCastMember"
>;

export function createCastActions(runtime: StoryRuntime): Actions {
  const {
    get, set, bumpStaticRev, bumpAllStaticRev, metadataAction, abortSceneEntries,
  } = runtime;
  return {
    // Called synchronously by the maintenance sweep before it releases story.json.
    applyPrunedBindings: (projectPath, storyId, removed) => {
      const { activeStory, actorContexts } = get();
      if (get().projectPath !== projectPath || activeStory?.meta.id !== storyId) return;
      const keep = (entry: { dirPath: string }) => !removed.has(toPosixPath(entry.dirPath));
      const shared = activeStory.meta.sharedKnowledge;
      const cast = activeStory.cast.map((member) => {
        const primary = member.primaryDirPath;
        const primaryDirPath = primary && removed.has(toPosixPath(primary)) ? null : primary;
        const knowledge = member.knowledge;
        return {
          ...member,
          primaryDirPath,
          ...(knowledge ? {
            knowledge: sanitizeKnowledge({ ...knowledge, pool: knowledge.pool.filter(keep) }, primaryDirPath),
          } : {}),
        };
      });
      bumpAllStaticRev(cast);
      const nextContexts = { ...actorContexts };
      for (const id of Object.keys(nextContexts)) {
        nextContexts[id] = { ...nextContexts[id], contextStale: true };
      }
      set({
        activeStory: {
          meta: { ...activeStory.meta, sharedKnowledge: { ...shared, pool: shared.pool.filter(keep) } },
          cast,
        },
        actorContexts: nextContexts,
      });
    },

    updateSharedKnowledge: metadataAction("story", undefined, async (shared) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory) return;
      const storyId = activeStory.meta.id;
      const nowSec = Math.floor(Date.now() / 1000);
      const nextStory: StoryFile = {
        ...activeStory,
        meta: { ...activeStory.meta, sharedKnowledge: shared, updatedAt: nowSec },
      };
      await saveStoryFile(projectPath, nextStory);
      bumpAllStaticRev(nextStory.cast);
      if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;
      set((st) => {
        const nextContexts = { ...st.actorContexts };
        for (const id of Object.keys(nextContexts)) {
          nextContexts[id] = { ...nextContexts[id], contextStale: true };
        }
        return {
          activeStory: nextStory,
          actorContexts: nextContexts,
          storySummaries: activeTimeline
            ? { ...st.storySummaries, [storyId]: summaryOf(nextStory, activeTimeline) }
            : st.storySummaries,
        };
      });
    }),

    upsertCastMember: metadataAction("story", null, async (draft) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory) return null;
      const storyId = activeStory.meta.id;
      const nowMs = Date.now();
      const nowSec = Math.floor(nowMs / 1000);
      const existing = draft.id ? activeStory.cast.find((c) => c.id === draft.id) : undefined;
      const castId = existing?.id ?? generateCastId(nowMs, Math.random());
      const name = draft.name.trim() || castId;

      let areaId = draft.control === "agent" ? (existing?.areaId ?? null) : null;
      if (draft.control === "agent" && !areaId) {
        const rootDir = storyAreasRoot(projectPath, storyId);
        const areaMeta = await createArea(projectPath, `${name}的旧事`, nowMs, Math.random(), rootDir);
        areaMeta.boundTo = castId;
        await saveAreaMeta(projectPath, areaMeta, rootDir);
        areaId = areaMeta.id;
      }

      const member: StoryCastMember = {
        id: castId,
        control: draft.control,
        name,
        primaryDirPath: draft.primaryDirPath,
        ...(draft.control === "agent"
          ? { knowledge: sanitizeKnowledge(draft.knowledge ?? defaultCharacterKnowledge(), draft.primaryDirPath) }
          : {}),
        modelId: draft.control === "agent" ? draft.modelId : null,
        areaId,
        ...(existing?.sourceAgentId ? { sourceAgentId: existing.sourceAgentId } : {}),
        personaInstruction: draft.personaInstruction,
        createdAt: existing?.createdAt ?? nowSec,
        updatedAt: nowSec,
      };

      const curStory = get().activeStory;
      if (get().projectPath !== projectPath || !curStory || curStory.meta.id !== storyId) return null;
      const nextCast = existing
        ? curStory.cast.map((c) => (c.id === castId ? member : c))
        : [...curStory.cast, member];
      const nextStory: StoryFile = {
        meta: { ...curStory.meta, updatedAt: nowSec },
        cast: nextCast,
      };

      await saveCastPersonaCard(projectPath, storyId, member, draft.personaInstruction);
      await saveStoryFile(projectPath, nextStory);
      bumpStaticRev(castId);
      if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return null;

      set((st) => {
        const nextContexts = { ...st.actorContexts };
        if (member.control === "agent") {
          nextContexts[castId] = {
            ...(nextContexts[castId] ?? emptyActorContext()),
            ...(existing ? { contextStale: true } : {}),
          };
        }
        return {
          activeStory: nextStory,
          actorContexts: nextContexts,
          storySummaries: activeTimeline
            ? { ...st.storySummaries, [storyId]: summaryOf(nextStory, activeTimeline) }
            : st.storySummaries,
        };
      });
      return castId;
    }),

    setCastModel: async (castId, modelId) => {
      const { projectPath, activeStory } = get();
      if (!projectPath || !activeStory) return;
      const storyId = activeStory.meta.id;
      const normalized = typeof modelId === "string" && modelId.trim() ? modelId.trim() : null;
      await queueStoryFiles([storyFilePath(projectPath, storyId)], async () => {
        const curStory = get().activeStory;
        if (get().projectPath !== projectPath || !curStory || curStory.meta.id !== storyId) return;
        const target = curStory.cast.find((c) => c.id === castId);
        if (!target || target.control !== "agent" || target.modelId === normalized) return;
        const nowSec = Math.floor(Date.now() / 1000);
        const nextStory: StoryFile = {
          meta: { ...curStory.meta, updatedAt: nowSec },
          cast: curStory.cast.map((c) => (c.id === castId ? { ...c, modelId: normalized, updatedAt: nowSec } : c)),
        };
        await saveStoryFile(projectPath, nextStory);
        if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;
        set((st) => ({
          activeStory: nextStory,
          storySummaries: st.activeTimeline
            ? { ...st.storySummaries, [storyId]: summaryOf(nextStory, st.activeTimeline) }
            : st.storySummaries,
        }));
      });
    },

    setDirectorModel: async (modelId) => {
      const { projectPath, activeStory } = get();
      if (!projectPath || !activeStory) return;
      const storyId = activeStory.meta.id;
      const normalized = typeof modelId === "string" && modelId.trim() ? modelId.trim() : null;
      await queueStoryFiles([storyFilePath(projectPath, storyId)], async () => {
        const curStory = get().activeStory;
        if (get().projectPath !== projectPath || !curStory || curStory.meta.id !== storyId) return;
        const curDirector = curStory.meta.director ?? defaultDirectorConfig();
        if (curDirector.modelId === normalized) return;
        const nowSec = Math.floor(Date.now() / 1000);
        const nextStory: StoryFile = {
          meta: {
            ...curStory.meta,
            director: { ...curDirector, modelId: normalized },
            updatedAt: nowSec,
          },
          cast: curStory.cast,
        };
        await saveStoryFile(projectPath, nextStory);
        if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;
        set((st) => ({
          activeStory: nextStory,
          storySummaries: st.activeTimeline
            ? { ...st.storySummaries, [storyId]: summaryOf(nextStory, st.activeTimeline) }
            : st.storySummaries,
        }));
      });
    },

    setDirectorInstruction: async (instruction) => {
      const { projectPath, activeStory } = get();
      if (!projectPath || !activeStory) return;
      const storyId = activeStory.meta.id;
      const cleaned = instruction.trim();
      await queueStoryFiles([storyFilePath(projectPath, storyId)], async () => {
        const curStory = get().activeStory;
        if (get().projectPath !== projectPath || !curStory || curStory.meta.id !== storyId) return;
        const curDirector = curStory.meta.director ?? defaultDirectorConfig();
        if (curDirector.instruction === cleaned) return;
        const nowSec = Math.floor(Date.now() / 1000);
        const nextStory: StoryFile = {
          meta: {
            ...curStory.meta,
            director: { ...curDirector, instruction: cleaned },
            updatedAt: nowSec,
          },
          cast: curStory.cast,
        };
        await saveStoryFile(projectPath, nextStory);
        if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;
        set((st) => ({
          activeStory: nextStory,
          storySummaries: st.activeTimeline
            ? { ...st.storySummaries, [storyId]: summaryOf(nextStory, st.activeTimeline) }
            : st.storySummaries,
        }));
      });
    },

    resetAllCastModels: async () => {
      const { projectPath, activeStory } = get();
      if (!projectPath || !activeStory) return;
      const storyId = activeStory.meta.id;
      await queueStoryFiles([storyFilePath(projectPath, storyId)], async () => {
        const curStory = get().activeStory;
        if (get().projectPath !== projectPath || !curStory || curStory.meta.id !== storyId) return;
        const curDirector = curStory.meta.director ?? defaultDirectorConfig();
        const hasDirectorPinned = curDirector.modelId !== null;
        const hasCastPinned = curStory.cast.some((c) => c.control === "agent" && c.modelId !== null);
        if (!hasDirectorPinned && !hasCastPinned) return;
        const nowSec = Math.floor(Date.now() / 1000);
        const nextStory: StoryFile = {
          meta: {
            ...curStory.meta,
            director: hasDirectorPinned ? { ...curDirector, modelId: null } : curDirector,
            updatedAt: nowSec,
          },
          cast: curStory.cast.map((c) =>
            c.control === "agent" && c.modelId !== null ? { ...c, modelId: null, updatedAt: nowSec } : c),
        };
        await saveStoryFile(projectPath, nextStory);
        if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;
        set((st) => ({
          activeStory: nextStory,
          storySummaries: st.activeTimeline
            ? { ...st.storySummaries, [storyId]: summaryOf(nextStory, st.activeTimeline) }
            : st.storySummaries,
        }));
      });
    },

    importCastFromSoloAgent: metadataAction("story", null, async (agent, instruction) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory || agent.kind !== "character") return null;
      const storyId = activeStory.meta.id;
      const nowMs = Date.now();
      const nowSec = Math.floor(nowMs / 1000);
      const castId = generateCastId(nowMs, Math.random());
      const rootDir = storyAreasRoot(projectPath, storyId);
      const areaMeta = await createArea(projectPath, `${agent.name}的旧事`, nowMs, Math.random(), rootDir);
      areaMeta.boundTo = castId;
      await saveAreaMeta(projectPath, areaMeta, rootDir);
      if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return null;

      const latestStory = get().activeStory!;
      const knowledge = effectiveKnowledge(agent) ?? defaultCharacterKnowledge();
      const member: StoryCastMember = {
        id: castId,
        control: "agent",
        name: agent.name,
        primaryDirPath: agent.primaryDirPath,
        knowledge: sanitizeKnowledge(knowledge, agent.primaryDirPath),
        modelId: agent.modelId,
        areaId: areaMeta.id,
        sourceAgentId: agent.id,
        personaInstruction: instruction,
        createdAt: nowSec,
        updatedAt: nowSec,
      };

      const nextStory: StoryFile = {
        meta: { ...latestStory.meta, updatedAt: nowSec },
        cast: [...latestStory.cast, member],
      };

      await saveCastPersonaCard(projectPath, storyId, member, instruction);
      await saveStoryFile(projectPath, nextStory);
      bumpStaticRev(castId);
      if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return null;

      set((st) => {
        const tl = st.activeTimeline ?? activeTimeline;
        return {
          activeStory: nextStory,
          actorContexts: { ...st.actorContexts, [castId]: emptyActorContext() },
          storySummaries: tl
            ? { ...st.storySummaries, [storyId]: summaryOf(nextStory, tl) }
            : st.storySummaries,
        };
      });
      return castId;
    }),

    removeCastMember: metadataAction("both", undefined, async (castId) => {
      const { projectPath, activeStory, activeTimeline } = get();
      if (!projectPath || !activeStory) return;
      const storyId = activeStory.meta.id;
      const target = activeStory.cast.find((c) => c.id === castId);
      if (!target) return;

      // Abort if currently generating for this cast member.
      const castAbortScenes = Object.entries(get().sceneRuns)
        .filter(([, run]) => run.runningActorId === castId)
        .map(([scId]) => scId);
      if (castAbortScenes.length) abortSceneEntries(castAbortScenes);

      const nowSec = Math.floor(Date.now() / 1000);
      if (target.areaId) {
        const rootDir = storyAreasRoot(projectPath, storyId);
        const areaMeta = await loadAreaMeta(projectPath, target.areaId, false, rootDir).catch(() => null);
        if (areaMeta) {
          await saveAreaMeta(
            projectPath,
            { ...areaMeta, boundTo: null, formerName: target.name },
            rootDir,
          ).catch(() => {});
        }
      }
      if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;

      const curStory = get().activeStory!;
      const curTimeline = get().activeTimeline ?? activeTimeline;
      const nextStory: StoryFile = {
        meta: { ...curStory.meta, updatedAt: nowSec },
        cast: curStory.cast.filter((c) => c.id !== castId),
      };
      await saveStoryFile(projectPath, nextStory);
      bumpStaticRev(castId);

      let nextTimeline = curTimeline;
      if (curTimeline) {
        const nextScenes = curTimeline.scenes.map((scene) => {
          if (!isSceneEditable(scene.status) || !scene.castIds.includes(castId)) return scene;
          return { ...scene, castIds: scene.castIds.filter((id) => id !== castId), updatedAt: nowSec };
        });
        nextTimeline = { ...curTimeline, scenes: nextScenes };
        await saveTimelineFile(projectPath, storyId, nextTimeline);
        await Promise.all(
          nextScenes
            .filter((s, i) => s !== curTimeline.scenes[i])
            .map((s) => saveSceneMeta(projectPath, storyId, s)),
        );
      }
      if (get().projectPath !== projectPath || get().activeStory?.meta.id !== storyId) return;

      const curStance = get().stance;
      const nextStance: PlayerStance =
        (curStance.mode === "player-role" && curStance.playerCastId === castId)
        || (curStance.mode === "takeover" && curStance.castId === castId)
          ? { mode: "director", targetCastId: null }
          : curStance;

      set((st) => {
        const nextContexts = { ...st.actorContexts };
        delete nextContexts[castId];
        return {
          activeStory: nextStory,
          activeTimeline: nextTimeline,
          actorContexts: nextContexts,
          stance: nextStance,
          storySummaries: nextTimeline
            ? { ...st.storySummaries, [storyId]: summaryOf(nextStory, nextTimeline) }
            : st.storySummaries,
        };
      });
    }),
  };
}
