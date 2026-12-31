import type { TurnContextTrace } from "../../lib/roleplay/trace";
import {
  loadStoryActorSession,
  prepareStoryContinuedHistory,
  prepareStorySeededHistory,
} from "../../lib/roleplay/story/run";
import type { StoryRuntime } from "./runtime";

type ActorInput = Parameters<typeof prepareStorySeededHistory>[0];
type Continuation = Pick<Parameters<typeof prepareStoryContinuedHistory>[0],
  "ceilingTokens" | "autoCompact" | "triggerTokens" | "summarize"
>;

/** Seed or continue a private session. Compare per-cast revisions before
 * publishing so a slow read cannot undo a concurrent notebook or card edit. */
export async function prepareActorHistory(
  runtime: StoryRuntime,
  input: ActorInput,
  continuation: Continuation,
  charsPerToken: number,
  signal: AbortSignal,
  isCurrentRun: () => boolean,
) {
  const {
    get, actorSignatures, tracesByScene, memoryRevByCast, staticRevByCast,
    bumpMemoryRev, bumpStaticRev, patchActorContext,
  } = runtime;
  const { projectPath, storyId, scene: { id: sceneId }, member: { id: castId }, turns } = input;
  const session = await loadStoryActorSession(projectPath, storyId, sceneId, castId, input.timeline);
  signal.throwIfAborted();
  if (!isCurrentRun()) return null;
  const maxTurnIndex = turns[turns.length - 1]?.index ?? 0;
  const startMemRev = memoryRevByCast.get(castId) ?? 0;
  const startStaticRev = staticRevByCast.get(castId) ?? 0;
  const valid = session && session.meta.lastSyncedTurnIndex <= maxTurnIndex ? session : null;
  const prepared = valid
    ? {
        ...await prepareStoryContinuedHistory({ ...input, ...continuation, history: valid.history, meta: valid.meta }),
        meta: valid.meta,
      }
    : await prepareStorySeededHistory(input);
  signal.throwIfAborted();
  if (!isCurrentRun()) return null;

  const seeded = "contextHash" in prepared ? prepared : null;
  if (seeded) actorSignatures.set(`${storyId}:${sceneId}:${castId}`, seeded.contextHash);
  const memory = (memoryRevByCast.get(castId) ?? 0) === startMemRev ? prepared.memoryRecords : null;
  const isSameStory = get().activeStory?.meta.id === storyId;
  const isViewing = isSameStory && get().activeSceneId === sceneId;
  const freshStatic = seeded && isViewing && (staticRevByCast.get(castId) ?? 0) === startStaticRev;
  if (isViewing && memory) bumpMemoryRev(castId);
  if (freshStatic) bumpStaticRev(castId);
  if (isSameStory && (seeded || memory)) {
    patchActorContext(castId, (c) => ({
      ...c,
      ...(memory ? { memory, ...(isViewing ? { memoryStale: false } : {}) } : {}),
      ...(freshStatic ? { contextStale: false } : {}),
    }));
  }

  const prevTraces = tracesByScene.get(`${storyId}:${sceneId}`)?.[castId] ?? {};
  const prevKeys = Object.keys(prevTraces).map(Number);
  const lastTrace = prevKeys.length ? prevTraces[Math.max(...prevKeys)] : undefined;
  const contextTrace: TurnContextTrace = {
    resident: seeded?.resident ?? lastTrace?.resident ?? [],
    stalePaths: seeded?.stalePaths ?? lastTrace?.stalePaths ?? [],
    lore: "report" in prepared ? prepared.report : prepared.loreReport,
    area: prepared.recall,
    refs: [],
    charsPerToken,
  };
  return {
    history: prepared.history,
    meta: prepared.meta,
    contextTrace,
    maxTurnIndex,
  };
}
