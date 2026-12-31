/** Rewind owns the durable scene changes. The store holds the transcript,
 * notebook and director-plan queues until this resolves and the UI is updated. */
import { backupText } from "../../agent/backup";
import { readFile, removeFile, statPath, writeFile } from "../../fs/fileio";
import { parseMemory, saveMemoryDoc } from "../memory";
import { dropStoryMemory } from "./memory";
import { isSceneEditable } from "./model";
import type { DirectorBeat, StoryDirectorPlan, StoryFile, StoryScene, StoryTurn, TimelineFile } from "./model";
import {
  actorSessionPath,
  castMemoryPath,
  coerceDirectorPlan,
  isConsumedDirectorPlan,
  saveDirectorPlan,
  sceneDirectorPlanPath,
  sceneSummaryPath,
  sceneTranscriptPath,
} from "./store";
import { sceneOrderMap } from "./timeline";
import { parseStoryTranscript, renderStoryTranscript, truncateStoryTurns } from "./transcript";

interface RewindOptions {
  projectPath: string;
  story: StoryFile;
  scene: StoryScene;
  beforeTurnIndex: number;
  timeline?: TimelineFile;
  now?: number;
  /** An optimistic director-plan edit can land while its disk save waits in the queue. */
  isCurrent?: () => boolean;
}

function rewindPlan(
  plan: StoryDirectorPlan,
  kept: readonly StoryTurn[],
  before: number,
  now: number,
): StoryDirectorPlan {
  const beats = plan.beats.map((beat): DirectorBeat => {
    const indices = beat.producedTurnIndices ?? [];
    const remaining = indices.filter((n) => n < before);
    if (remaining.length === indices.length && beat.status !== "active" && beat.status !== "blocked-player") {
      return beat;
    }
    return {
      ...beat,
      status: beat.status === "skipped" ? "skipped" : "pending",
      producedTurnIndices: remaining.length ? remaining : undefined,
      ...(beat.kind === "interact"
        ? { turnsExecuted: remaining.filter((index) => kept[index - 1]?.kind === "dialogue").length }
        : beat.turnsExecuted !== undefined ? { turnsExecuted: 0 } : {}),
    };
  });
  return {
    ...plan,
    status: plan.status === "draft" ? "draft" : beats.some((b) => b.status === "pending") ? "paused" : "completed",
    beats,
    // Standalone transitions on an existing plan have no beat tracking their source turns.
    transitionSuggestion: null,
    updatedAt: now,
  };
}

// Unlike fileExists, statPath distinguishes a missing notebook from an inaccessible one.
async function readOptional(path: string): Promise<string | null> {
  return (await statPath(path)) ? readFile(path) : null;
}

interface Change {
  path: string;
  original: string;
  apply: () => Promise<void>;
}

async function commitChanges({ projectPath, isCurrent }: RewindOptions, changes: Change[], sessions: string[]) {
  const checkCurrent = () => {
    if (isCurrent && !isCurrent()) throw new Error("Scene changed during rewind");
  };
  checkCurrent();
  for (const change of changes) await backupText(projectPath, change.path, change.original);

  const attempted: Change[] = [];
  try {
    for (const change of changes) {
      checkCurrent();
      // fs_write_text_file can truncate the target before reporting an I/O error.
      attempted.push(change);
      await change.apply();
    }
    // A surviving cache could replay a removed turn. Deleted caches can always
    // reseed from the transcript, including after rolling back an interrupted purge.
    const results = await Promise.allSettled(sessions.map((path) => removeFile(path)));
    for (const result of results) if (result.status === "rejected") throw result.reason;
    checkCurrent();
  } catch (error) {
    const failed: string[] = [];
    for (const { path, original } of attempted.reverse()) {
      try {
        // A failed atomic plan replacement often leaves the original intact.
        if (await readFile(path).catch(() => null) !== original) await writeFile(path, original);
      } catch (restoreError) {
        failed.push(path);
        console.error("[roleplay/story] rewind rollback failed", path, restoreError);
      }
    }
    if (failed.length) {
      throw new Error(`${String(error)}. Rewind rollback failed for ${failed.join(", ")}. Check .ai-writer/backups/.`);
    }
    throw error;
  }
}

export async function rewindSceneAndPlan(opts: RewindOptions): Promise<{
  turns: StoryTurn[];
  directorPlan: StoryDirectorPlan | null;
}> {
  const { projectPath, story, scene, timeline, beforeTurnIndex } = opts;
  if (!isSceneEditable(scene.status)) {
    throw new Error(`Cannot rewind ${scene.status} scene ${scene.id}`);
  }
  const storyId = story.meta.id;
  const path = sceneTranscriptPath(projectPath, storyId, scene.id);
  // Never use loadStoryTranscript here. Its UI fallback for unreadable files is [].
  const original = await readFile(path);
  const { turns } = parseStoryTranscript(original);
  if (!Number.isSafeInteger(beforeTurnIndex) || beforeTurnIndex < 0 || beforeTurnIndex > turns.length || !turns.length) {
    throw new Error(`Invalid rewind target for scene ${scene.id}`);
  }
  const kept = truncateStoryTurns(turns, beforeTurnIndex);
  const changes: Change[] = [{
    path,
    original,
    apply: () => writeFile(path, renderStoryTranscript(storyId, scene.id, kept)),
  }];

  const invalidate = [scene.id];
  if (timeline) {
    const { sceneOrder } = sceneOrderMap(timeline);
    const order = sceneOrder.get(scene.id);
    if (order !== undefined) {
      for (const [id, n] of sceneOrder) if (n > order) invalidate.push(id);
    }
  }
  const sessions: string[] = [];
  const affected = new Set([scene.id]);
  for (const member of story.cast) {
    if (member.control !== "agent") continue;
    for (const id of invalidate) sessions.push(actorSessionPath(projectPath, storyId, id, member.id));
    const memoryPath = castMemoryPath(projectPath, storyId, member.id);
    const memory = await readOptional(memoryPath);
    if (memory === null) continue;
    const doc = parseMemory(memory);
    const next = dropStoryMemory(doc, affected, beforeTurnIndex);
    if (doc !== next) {
      changes.push({ path: memoryPath, original: memory, apply: () => saveMemoryDoc(memoryPath, member.id, next) });
    }
  }

  const summaryPath = sceneSummaryPath(projectPath, storyId, scene.id);
  const summary = await readOptional(summaryPath);
  if (summary !== null) {
    changes.push({ path: summaryPath, original: summary, apply: () => removeFile(summaryPath) });
  }

  const planPath = sceneDirectorPlanPath(projectPath, storyId, scene.id);
  const planText = await readOptional(planPath);
  let directorPlan: StoryDirectorPlan | null = null;
  if (planText !== null) {
    const raw: unknown = JSON.parse(planText);
    const plan = coerceDirectorPlan(scene.id, raw);
    if (!plan && !isConsumedDirectorPlan(scene.id, raw)) {
      throw new Error(`Invalid director plan for scene ${scene.id}`);
    }
    // A suggestion-only plan with its suggestion cleared would fail to parse on the next rewind.
    const next = plan?.beats.length
      ? rewindPlan(plan, kept, beforeTurnIndex, opts.now ?? Math.floor(Date.now() / 1000))
      : null;
    changes.push({
      path: planPath,
      original: planText,
      apply: () => next ? saveDirectorPlan(projectPath, storyId, scene.id, next) : removeFile(planPath),
    });
    directorPlan = next;
  }
  await commitChanges(opts, changes, sessions);
  return { turns: kept, directorPlan };
}

export async function rewindStoryScene(opts: RewindOptions): Promise<StoryTurn[]> {
  return (await rewindSceneAndPlan(opts)).turns;
}
