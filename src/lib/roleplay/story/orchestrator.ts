/**
 * External multi-character SceneOrchestrator state machine with:
 * - Priority queue (director chime-in / pull-in > author `@` > AI `targetActorIds` > fallback)
 * - Immediate pause when targeting Player Role or Taken-Over AI actor (`awaiting-player`)
 * - Live re-reading of `autoInteract` & `autoTurnLimit` (1..MAX_AUTO_TURNS=10) before every turn
 * - Consecutive-2 anti-monopoly protection & instant AbortController preemption
 */

import type { ConnOptions } from "../../ai/conn";
import {
  clampAutoTurnLimit,
  type PlayerStance,
  type SceneInteractionConfig,
  type StoryCastMember,
  type StoryTurn,
} from "./model";
import { pickFallbackActor } from "./router";

export type OrchestratorPauseReason =
  | "idle"
  | "limit"
  | "awaiting-player"
  | "natural"
  | "aborted";

export interface PriorityQueueItem {
  actorId: string;
  directorNote?: string;
}

export interface OrchestratorRequest {
  trigger: "author-turn" | "director-join" | "auto-step" | "continue";
  explicitTargets?: string[];
  directorNote?: string;
  requestedLimit?: number;
}

interface OrchestratorProgress {
  burstCompleted: number;
  pauseReason: OrchestratorPauseReason;
  awaitingTargetName: string | null;
}

interface OrchestratorDeps {
  signal: AbortSignal;
  getLiveInteractionConfig: () => SceneInteractionConfig;
  getPresentCast: () => StoryCastMember[];
  getStance: () => PlayerStance;
  getTurns: () => StoryTurn[];
  popPriorityQueue: () => PriorityQueueItem | undefined;
  getRouterConn?: (modelId: string | null) => ConnOptions | undefined;
  runActorTurn: (
    castId: string,
    opts: { directorNote?: string; signal: AbortSignal },
  ) => Promise<{ explicitPause?: boolean; failed?: boolean } | void>;
  onProgress?: (progress: OrchestratorProgress) => void;
}

export async function runSceneOrchestration(
  deps: OrchestratorDeps,
  request: OrchestratorRequest,
): Promise<OrchestratorProgress> {
  let burstCompleted = 0;
  let consecutiveSameActor = 0;
  let lastActorId: string | null = null;
  let lastExplicitPause = false;
  const explicitQueue = [...(request.explicitTargets ?? [])];
  let pendingExplicitNote = request.directorNote;

  const finish = (
    pauseReason: OrchestratorPauseReason,
    awaitingTargetName: string | null = null,
  ): OrchestratorProgress => {
    const progress: OrchestratorProgress = { burstCompleted, pauseReason, awaitingTargetName };
    deps.onProgress?.(progress);
    return progress;
  };

  while (!deps.signal.aborted) {
    const live = deps.getLiveInteractionConfig();
    const presentCast = deps.getPresentCast();
    const stance = deps.getStance();
    const turns = deps.getTurns();
    const effectiveLimit = clampAutoTurnLimit(request.requestedLimit ?? live.autoTurnLimit);

    const presentMap = new Map(presentCast.map((m) => [m.id, m] as const));
    const lastTurn = turns[turns.length - 1];
    const lastTurnSpeaker = lastTurn?.kind === "dialogue" ? lastTurn.actorId : null;

    // Priority 1: director chime-in / pull-in
    const priorityItem = deps.popPriorityQueue();
    let fromPriority = false;
    let fromExplicit = false;
    let candidateId: string | null = null;
    let directorNote: string | undefined;

    if (priorityItem && presentMap.has(priorityItem.actorId)) {
      fromPriority = true;
      lastExplicitPause = false;
      candidateId = priorityItem.actorId;
      directorNote = priorityItem.directorNote;
    } else {
      // Priority 2: author `@` targets (consumed sequentially)
      while (explicitQueue.length && !candidateId) {
        const nextId = explicitQueue.shift()!;
        if (presentMap.has(nextId)) {
          fromExplicit = true;
          lastExplicitPause = false;
          candidateId = nextId;
          directorNote = pendingExplicitNote;
          pendingExplicitNote = undefined;
        }
      }

      // If previous AI ended with explicit `[@停顿]` and neither director nor author `@` overrode it, stop here.
      if (!candidateId && lastExplicitPause) {
        return finish("natural");
      }

      // Priority 3: last turn's explicit `targetActorIds`
      if (!candidateId && lastTurn?.targetActorIds?.length) {
        const hit = lastTurn.targetActorIds.find(
          (id) => presentMap.has(id) && id !== lastTurnSpeaker,
        );
        if (hit) candidateId = hit;
      }

      // Priority 4: fallback routing when `auto-step` (or director continue with non-paused fallback)
      if (!candidateId) {
        const nonTakenOverAi = presentCast.filter(
          (m) => m.control === "agent" && !(stance.mode === "takeover" && stance.castId === m.id),
        );
        const presentAi = nonTakenOverAi.length
          ? nonTakenOverAi
          : presentCast.filter((m) => m.control === "agent");
        const fallbackMode =
          request.trigger === "auto-step" && live.fallbackMode === "pause"
            ? "heuristic"
            : live.fallbackMode;
        if (request.trigger === "auto-step" || live.fallbackMode !== "pause") {
          candidateId = await pickFallbackActor({
            fallbackMode,
            turns,
            presentAi,
            lastSpeakerId: lastTurnSpeaker,
            routerConn: deps.getRouterConn?.(live.routerModelId),
            signal: deps.signal,
          });
        }
      }
    }

    if (deps.signal.aborted) return finish("aborted");
    if (!candidateId) return finish("natural");

    const target = presentMap.get(candidateId);
    if (!target) return finish("natural");

    // Player Role or Taken-Over AI -> immediately hand back to human player!
    if (
      target.control === "player"
      || (stance.mode === "takeover" && stance.castId === target.id)
    ) {
      return finish("awaiting-player", target.name);
    }

    // Live budget & auto-interact gate (checked right before launching each turn, D4).
    const isDirectFirstTurn =
      burstCompleted === 0
      && (fromPriority || fromExplicit || request.trigger === "director-join" || request.trigger === "author-turn");

    if (!isDirectFirstTurn && !fromPriority && !live.autoInteract && request.requestedLimit === undefined) {
      return finish("natural");
    }
    if (!fromPriority && burstCompleted >= effectiveLimit) {
      return finish("limit");
    }

    // Anti-monopoly: prevent same AI from speaking >2 turns in a row unless director explicitly cued them.
    if (!fromPriority && target.id === lastActorId && consecutiveSameActor >= 2) {
      const alternate = presentCast.find(
        (m) =>
          m.control === "agent"
          && m.id !== target.id
          && !(stance.mode === "takeover" && stance.castId === m.id),
      );
      if (!alternate) return finish("natural");
      candidateId = alternate.id;
    }

    const outcome = await deps.runActorTurn(candidateId, { directorNote, signal: deps.signal });
    if (deps.signal.aborted) return finish("aborted");
    if (outcome?.failed) return finish("natural");

    lastExplicitPause = Boolean(outcome?.explicitPause);
    burstCompleted++;
    if (candidateId === lastActorId) consecutiveSameActor++;
    else {
      lastActorId = candidateId;
      consecutiveSameActor = 1;
    }
    deps.onProgress?.({ burstCompleted, pauseReason: "idle", awaitingTargetName: null });
  }

  return finish("aborted");
}
