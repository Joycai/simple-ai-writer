/**
 * External multi-character SceneOrchestrator state machine with:
 * - Priority queue (director chime-in / pull-in > author `@` > AI `targetActorIds` > fallback)
 * - Immediate pause when targeting Player Role or Taken-Over AI actor (`awaiting-player`)
 * - Live re-reading of `autoInteract` & `autoTurnLimit` (1..MAX_AUTO_TURNS=10) before every turn
 * - Consecutive-2 anti-monopoly protection & instant AbortController preemption
 */

import type { ConnOptions } from "../../ai/conn";
import type { StreamAccounting } from "../../ai/streamUsage";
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
  trigger: "author-turn" | "director-join" | "auto-step" | "continue" | "director-beat";
  explicitTargets?: string[];
  directorNote?: string;
  priorBeatActorIds?: string[];
  requestedLimit?: number;
  beatContext?: { approach?: string; beatTitle: string; beatDetail: string };
}

interface OrchestratorProgress {
  burstCompleted: number;
  pauseReason: OrchestratorPauseReason;
  awaitingTargetName: string | null;
  failed?: boolean;
}

interface OrchestratorDeps {
  signal: AbortSignal;
  getLiveInteractionConfig: () => SceneInteractionConfig;
  getPresentCast: () => StoryCastMember[];
  getStance: () => PlayerStance;
  getTurns: () => StoryTurn[];
  popPriorityQueue: () => PriorityQueueItem | undefined;
  getRouterConn?: (
    modelId: string | null,
  ) =>
    | Promise<{ conn: ConnOptions; accounting?: StreamAccounting } | ConnOptions | undefined>
    | { conn: ConnOptions; accounting?: StreamAccounting }
    | ConnOptions
    | undefined;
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
  let aiFollowupQueue: string[] = [];
  let deferredPriority: PriorityQueueItem | undefined;
  const beatCueDelivered = new Set<string>(request.priorBeatActorIds ?? []);
  const beatDirectorNote = request.trigger === "director-beat"
    ? request.directorNote?.trim() || undefined
    : undefined;
  let pendingExplicitNote = request.trigger === "director-beat"
    ? undefined
    : request.directorNote;
  let lastConsumedTargetTurnIndex = explicitQueue.length
    ? (deps.getTurns()[deps.getTurns().length - 1]?.index ?? -1)
    : -1;

  const finish = (
    pauseReason: OrchestratorPauseReason,
    awaitingTargetName: string | null = null,
    failed = false,
  ): OrchestratorProgress => {
    const progress: OrchestratorProgress = {
      burstCompleted,
      pauseReason,
      awaitingTargetName,
      ...(failed ? { failed: true } : {}),
    };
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

    // Priority 1: director chime-in / pull-in (drain non-present stale entries cleanly).
    let priorityItem: PriorityQueueItem | undefined;
    while (true) {
      const popped = deferredPriority ?? deps.popPriorityQueue();
      deferredPriority = undefined;
      if (!popped) break;
      if (presentMap.has(popped.actorId)) {
        priorityItem = popped;
        break;
      }
    }

    let fromPriority = false;
    let fromExplicit = false;
    let candidateId: string | null = null;
    let directorNote: string | undefined;

    if (priorityItem) {
      fromPriority = true;
      lastExplicitPause = false;
      aiFollowupQueue = [];
      candidateId = priorityItem.actorId;
      directorNote = priorityItem.directorNote;
    } else {
      if (request.trigger === "director-beat" && lastExplicitPause) {
        return finish("natural");
      }

      // Priority 2: author `@` targets (run even if autoInteract is false, capped by effectiveLimit).
      const canRunExplicit = burstCompleted < effectiveLimit
        || (burstCompleted === 0 && (request.trigger === "author-turn" || request.trigger === "director-join"));
      if (canRunExplicit) {
        while (explicitQueue.length && !candidateId) {
          const nextId = explicitQueue.shift()!;
          if (presentMap.has(nextId)) {
            fromExplicit = true;
            lastExplicitPause = false;
            aiFollowupQueue = [];
            candidateId = nextId;
            directorNote = pendingExplicitNote;
            pendingExplicitNote = undefined;
          }
        }
      }

      if (!candidateId && lastExplicitPause) {
        return finish("natural");
      }

      // Priority 3: last AI turn's explicit `targetActorIds` (plus queued multi-addressee follow-ups).
      if (!candidateId && lastTurn?.targetActorIds?.length && lastTurn.index !== lastConsumedTargetTurnIndex) {
        lastConsumedTargetTurnIndex = lastTurn.index;
        const hits = lastTurn.targetActorIds.filter(
          (id) => presentMap.has(id) && id !== lastTurnSpeaker,
        );
        if (hits.length) {
          candidateId = hits[0];
          aiFollowupQueue = hits.slice(1);
        }
      }

      if (!candidateId) {
        while (aiFollowupQueue.length && !candidateId) {
          const nextId = aiFollowupQueue.shift()!;
          if (presentMap.has(nextId) && nextId !== lastTurnSpeaker) candidateId = nextId;
        }
      }

      // Evaluate player handoff BEFORE budget/autoInteract gate when AI/author explicitly targeted human,
      // and check budget/autoInteract gate BEFORE calling paid fallback routing.
      if (candidateId) {
        const prelim = presentMap.get(candidateId);
        if (
          prelim
          && (prelim.control === "player" || (stance.mode === "takeover" && stance.castId === prelim.id))
        ) {
          return finish("awaiting-player", prelim.name);
        }
      }

      const isDirectFirst = burstCompleted === 0
        && (fromExplicit || request.trigger === "director-join" || request.trigger === "author-turn");
      if (!isDirectFirst && !fromExplicit && !live.autoInteract && request.trigger !== "auto-step" && request.trigger !== "director-beat" && request.requestedLimit === undefined) {
        return finish("natural");
      }
      if (burstCompleted >= effectiveLimit) {
        return finish("limit");
      }

      // Priority 4: fallback routing.
      if (!candidateId) {
        const presentAi = presentCast.filter(
          (m) => m.control === "agent" && !(stance.mode === "takeover" && stance.castId === m.id),
        );
        const fallbackMode =
          request.trigger === "auto-step" && live.fallbackMode === "pause"
            ? "heuristic"
            : request.trigger === "director-beat" && live.fallbackMode === "pause"
              ? "director"
              : live.fallbackMode;
        if (request.trigger === "auto-step" || request.trigger === "director-beat" || live.fallbackMode !== "pause") {
          try {
            const rawRouter = await deps.getRouterConn?.(live.routerModelId);
            const routerConn = rawRouter && "conn" in rawRouter ? rawRouter.conn : rawRouter;
            const routerAccounting = rawRouter && "conn" in rawRouter ? rawRouter.accounting : undefined;
            candidateId = await pickFallbackActor({
              fallbackMode,
              turns,
              presentAi,
              lastSpeakerId: lastTurnSpeaker,
              ...(request.beatContext ? { beatContext: request.beatContext } : {}),
              routerConn,
              accounting: routerAccounting,
              signal: deps.signal,
            });
          } catch (e) {
            if ((e as Error).name === "AbortError" || deps.signal.aborted) {
              return finish("aborted");
            }
            candidateId = null;
          }
        }
      }
    }

    if (deps.signal.aborted) return finish("aborted");
    if (!candidateId) {
      // Check if a director chime-in arrived while awaiting fallback router (draining non-present entries).
      const liveCastSet = new Set(deps.getPresentCast().map((m) => m.id));
      while (true) {
        const latePriority = deps.popPriorityQueue();
        if (!latePriority) break;
        if (liveCastSet.has(latePriority.actorId)) {
          candidateId = latePriority.actorId;
          directorNote = latePriority.directorNote;
          fromPriority = true;
          break;
        }
      }
      if (!candidateId) return finish("natural");
    }

    const target = deps.getPresentCast().find((m) => m.id === candidateId);
    const latestStance = deps.getStance();
    const latestLive = deps.getLiveInteractionConfig();
    const latestLimit = clampAutoTurnLimit(request.requestedLimit ?? latestLive.autoTurnLimit);
    if (!target) return finish("natural");

    if (
      target.control === "player"
      || (latestStance.mode === "takeover" && latestStance.castId === target.id)
    ) {
      return finish("awaiting-player", target.name);
    }

    const isDirectFirstTurn =
      burstCompleted === 0
      && (fromPriority || fromExplicit || request.trigger === "director-join" || request.trigger === "author-turn");

    if (!isDirectFirstTurn && !fromPriority && !fromExplicit && !latestLive.autoInteract && request.trigger !== "auto-step" && request.trigger !== "director-beat" && request.requestedLimit === undefined) {
      return finish("natural");
    }
    if (!fromPriority && burstCompleted >= latestLimit) {
      return finish("limit");
    }

    // Anti-monopoly: prevent same AI from speaking >2 turns in a row unless director explicitly cued them.
    if (!fromPriority && target.id === lastActorId && consecutiveSameActor >= 2) {
      const latestCast = deps.getPresentCast();
      const alternate = latestCast.find(
        (m) =>
          m.control === "agent"
          && m.id !== target.id
          && !(latestStance.mode === "takeover" && latestStance.castId === m.id),
      );
      if (!alternate) return finish("natural");
      candidateId = alternate.id;
    }

    const explicitNote = directorNote?.trim() || undefined;
    const usedBeatCue = !explicitNote && Boolean(beatDirectorNote) && !beatCueDelivered.has(candidateId);
    const effectiveDirectorNote = explicitNote ?? (usedBeatCue ? beatDirectorNote : undefined);
    const outcome = await deps.runActorTurn(candidateId, { directorNote: effectiveDirectorNote, signal: deps.signal });
    if (deps.signal.aborted) return finish("aborted");
    if (outcome?.failed) {
      const presentSet = new Set(deps.getPresentCast().map((m) => m.id));
      let nextValid: PriorityQueueItem | undefined;
      while (true) {
        const nextPri = deps.popPriorityQueue();
        if (!nextPri) break;
        if (presentSet.has(nextPri.actorId)) {
          nextValid = nextPri;
          break;
        }
      }
      if (nextValid) {
        deferredPriority = nextValid;
        continue;
      }
      return finish("natural", null, true);
    }

    if (usedBeatCue) beatCueDelivered.add(candidateId);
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
