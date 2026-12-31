/**
 * Zustand store for Theater Story Mode (`.ai-writer/roleplay/stories/`).
 *
 * Keeps story state strictly isolated per story and does not touch 1:1 Theater's
 * `roleplayStore`. Cross-store concurrency limits are enforced via `scheduler.ts`.
 */

import { create } from "zustand";
import { createStoryRuntime } from "./storyRoleplay/runtime";
import { initialStoryData, type StoryRoleplayState } from "./storyRoleplay/types";
import { createCatalogActions } from "./storyRoleplay/catalog";
import { createCastActions } from "./storyRoleplay/cast";
import { createTimelineActions } from "./storyRoleplay/timeline";
import { createSceneActions } from "./storyRoleplay/scene";
import { createInteractionActions } from "./storyRoleplay/interaction";
import { createMemoryActions } from "./storyRoleplay/memory";
import { createLifecycleActions } from "./storyRoleplay/lifecycle";
import { createNarratorActions } from "./storyRoleplay/narrator";
import { createDirectorActions } from "./storyRoleplay/director";
import { createTransitionActions } from "./storyRoleplay/transition";

export { hasActiveStoryRuns } from "./storyRoleplay/runtime";
export type { CastMemberDraft } from "./storyRoleplay/types";

export const useStoryRoleplayStore = create<StoryRoleplayState>((set, get) => {
  const runtime = createStoryRuntime(set, get);
  return {
    ...initialStoryData(),
    ...createCatalogActions(runtime),
    ...createCastActions(runtime),
    ...createTimelineActions(runtime),
    ...createSceneActions(runtime),
    ...createInteractionActions(runtime),
    ...createMemoryActions(runtime),
    ...createLifecycleActions(runtime),
    ...createNarratorActions(runtime),
    ...createDirectorActions(runtime),
    ...createTransitionActions(runtime),
  };
});
