import { describe, expect, it } from "vitest";
import {
  MAX_AUTO_TURNS,
  type PlayerStance,
  type SceneInteractionConfig,
  type StoryCastMember,
  type StoryTurn,
} from "../model";
import { runSceneOrchestration, type PriorityQueueItem } from "../orchestrator";

const AI_A: StoryCastMember = {
  id: "sc-a",
  control: "agent",
  name: "沈砚",
  primaryDirPath: null,
  knowledge: { mode: "restricted", pool: [] },
  areaId: null,
  modelId: null,
  personaInstruction: "",
  createdAt: 0,
  updatedAt: 0,
};

const AI_B: StoryCastMember = {
  id: "sc-b",
  control: "agent",
  name: "林微",
  primaryDirPath: null,
  knowledge: { mode: "restricted", pool: [] },
  areaId: null,
  modelId: null,
  personaInstruction: "",
  createdAt: 0,
  updatedAt: 0,
};

const PLAYER_C: StoryCastMember = {
  id: "sc-p",
  control: "player",
  name: "旅行者",
  primaryDirPath: null,
  knowledge: { mode: "restricted", pool: [] },
  areaId: null,
  modelId: null,
  personaInstruction: "",
  createdAt: 0,
  updatedAt: 0,
};

function makeHarness(opts?: {
  cast?: StoryCastMember[];
  stance?: PlayerStance;
  interaction?: SceneInteractionConfig;
  initialTurns?: StoryTurn[];
  onTurnRun?: (castId: string, step: number, live: SceneInteractionConfig) => {
    targetActorIds?: string[];
    explicitPause?: boolean;
    failed?: boolean;
    skipTurnPush?: boolean;
  };
  getRouterConn?: () => Promise<undefined>;
}) {
  const turns: StoryTurn[] = [...(opts?.initialTurns ?? [])];
  const live: SceneInteractionConfig = opts?.interaction ?? {
    autoInteract: true,
    autoTurnLimit: 3,
    fallbackMode: "pause",
    routerModelId: null,
  };
  let stance: PlayerStance = opts?.stance ?? { mode: "director", targetCastId: null };
  const cast = opts?.cast ?? [AI_A, AI_B];
  const priorityQueue: PriorityQueueItem[] = [];
  const spoken: string[] = [];
  const receivedNotes: Array<{ castId: string; note: string | undefined }> = [];

  return {
    turns,
    live,
    priorityQueue,
    spoken,
    receivedNotes,
    setStance: (next: PlayerStance) => {
      stance = next;
    },
    run: (trigger: "author-turn" | "director-join" | "auto-step" | "continue" | "director-beat", explicitTargets?: string[], controller?: AbortController, extra?: { directorNote?: string; priorBeatActorIds?: string[]; requestedLimit?: number; beatContext?: { approach?: string; beatTitle: string; beatDetail: string } }) =>
      runSceneOrchestration(
        {
          signal: (controller ?? new AbortController()).signal,
          getLiveInteractionConfig: () => live,
          getPresentCast: () => cast,
          getStance: () => stance,
          getTurns: () => turns,
          popPriorityQueue: () => priorityQueue.shift(),
          ...(opts?.getRouterConn ? { getRouterConn: opts.getRouterConn } : {}),
          runActorTurn: async (castId, turnOpts) => {
            spoken.push(castId);
            receivedNotes.push({ castId, note: turnOpts.directorNote });
            const outcome = opts?.onTurnRun?.(castId, spoken.length, live) ?? {};
            if (outcome.failed) return { failed: true };
            if (!outcome.skipTurnPush) {
              turns.push({
                index: turns.length + 1,
                kind: "dialogue",
                actorId: castId,
                actorName: cast.find((c) => c.id === castId)?.name ?? castId,
                controlledBy: "agent",
                visibility: "public",
                ...(outcome.targetActorIds?.length ? { targetActorIds: outcome.targetActorIds } : {}),
                at: 1000 + turns.length,
                text: `line ${turns.length + 1}`,
              });
            }
            return { explicitPause: outcome.explicitPause };
          },
        },
        { trigger, explicitTargets, ...extra },
      ),
  };
}

describe("runSceneOrchestration", () => {
  it("relays between addressed actors up to autoTurnLimit", async () => {
    const h = makeHarness({
      onTurnRun: (castId) => ({ targetActorIds: [castId === "sc-a" ? "sc-b" : "sc-a"] }),
    });
    const res = await h.run("author-turn", ["sc-a"]);
    expect(h.spoken).toEqual(["sc-a", "sc-b", "sc-a"]);
    expect(res).toEqual({ burstCompleted: 3, pauseReason: "limit", awaitingTargetName: null });
  });

  it("picks up live autoTurnLimit increase from 3 to 6 mid-burst seamlessly", async () => {
    const h = makeHarness({
      onTurnRun: (castId, step, live) => {
        if (step === 2) live.autoTurnLimit = 6;
        return { targetActorIds: [castId === "sc-a" ? "sc-b" : "sc-a"] };
      },
    });
    const res = await h.run("author-turn", ["sc-a"]);
    expect(h.spoken).toHaveLength(6);
    expect(res.pauseReason).toBe("limit");
    expect(res.burstCompleted).toBe(6);
  });

  it("stops after current turn when autoInteract is switched off mid-burst", async () => {
    const h = makeHarness({
      onTurnRun: (castId, step, live) => {
        if (step === 2) live.autoInteract = false;
        return { targetActorIds: [castId === "sc-a" ? "sc-b" : "sc-a"] };
      },
    });
    const res = await h.run("author-turn", ["sc-a"]);
    expect(h.spoken).toEqual(["sc-a", "sc-b"]);
    expect(res.pauseReason).toBe("natural");
  });

  it("pauses with awaiting-player when targeting player role or taken-over AI", async () => {
    const h1 = makeHarness({
      cast: [AI_A, PLAYER_C],
      onTurnRun: () => ({ targetActorIds: ["sc-p"] }),
    });
    const r1 = await h1.run("author-turn", ["sc-a"]);
    expect(r1).toEqual({
      burstCompleted: 1,
      pauseReason: "awaiting-player",
      awaitingTargetName: "旅行者",
    });

    const h2 = makeHarness({
      cast: [AI_A, AI_B],
      stance: { mode: "takeover", castId: "sc-b" },
      onTurnRun: () => ({ targetActorIds: ["sc-b"] }),
    });
    const r2 = await h2.run("author-turn", ["sc-a"]);
    expect(r2).toEqual({
      burstCompleted: 1,
      pauseReason: "awaiting-player",
      awaitingTargetName: "林微",
    });
  });

  it("prioritizes director chime-in queue over AI target", async () => {
    const h = makeHarness({
      cast: [AI_A, AI_B],
      onTurnRun: (castId, step) => {
        if (step === 1) h.priorityQueue.push({ actorId: "sc-b", directorNote: "立刻打断" });
        return { targetActorIds: [castId === "sc-a" ? "sc-a" : "sc-a"] };
      },
    });
    await h.run("author-turn", ["sc-a"]);
    expect(h.spoken[0]).toBe("sc-a");
    expect(h.spoken[1]).toBe("sc-b");
  });

  it("honors explicit [@停顿] even when fallbackMode is heuristic", async () => {
    const h = makeHarness({
      interaction: { autoInteract: true, autoTurnLimit: 5, fallbackMode: "heuristic", routerModelId: null },
      onTurnRun: () => ({ explicitPause: true }),
    });
    const res = await h.run("author-turn", ["sc-a"]);
    expect(h.spoken).toEqual(["sc-a"]);
    expect(res.pauseReason).toBe("natural");
  });

  it("enforces MAX_AUTO_TURNS hard cap and anti-monopoly >2 consecutive turns", async () => {
    const h = makeHarness({
      interaction: { autoInteract: true, autoTurnLimit: 99, fallbackMode: "heuristic", routerModelId: null },
      onTurnRun: (castId) => ({ targetActorIds: [castId === "sc-a" ? "sc-b" : "sc-a"] }),
    });
    const res = await h.run("author-turn", ["sc-a", "sc-a", "sc-a"]);
    expect(res.burstCompleted).toBe(MAX_AUTO_TURNS);
    expect(h.spoken[0]).toBe("sc-a");
    expect(h.spoken[1]).toBe("sc-a");
    // 3rd turn cannot remain sc-a because of consecutive-2 anti-monopoly rule.
    expect(h.spoken[2]).toBe("sc-b");
  });

  it("stops cleanly on downward live limit change or AbortController abort", async () => {
    const h1 = makeHarness({
      interaction: { autoInteract: true, autoTurnLimit: 6, fallbackMode: "pause", routerModelId: null },
      onTurnRun: (castId, step, live) => {
        if (step === 2) live.autoTurnLimit = 1;
        return { targetActorIds: [castId === "sc-a" ? "sc-b" : "sc-a"] };
      },
    });
    const r1 = await h1.run("author-turn", ["sc-a"]);
    expect(h1.spoken).toEqual(["sc-a", "sc-b"]);
    expect(r1.pauseReason).toBe("limit");

    const controller = new AbortController();
    const h2 = makeHarness({
      onTurnRun: (castId, step) => {
        if (step === 1) controller.abort();
        return { targetActorIds: [castId === "sc-a" ? "sc-b" : "sc-a"] };
      },
    });
    const r2 = await h2.run("author-turn", ["sc-a"], controller);
    expect(r2.pauseReason).toBe("aborted");
  });

  it("preserves queued chime-ins on failed turn, respects multi-addressee followup queue, and exempts explicit targets from autoInteract=false", async () => {
    const hFail = makeHarness({
      onTurnRun: (_castId, step) => {
        if (step === 1) {
          hFail.priorityQueue.push({ actorId: "sc-b", directorNote: "插话" });
          return { failed: true };
        }
        return {};
      },
    });
    const resFail = await hFail.run("author-turn", ["sc-a"]);
    expect(hFail.spoken).toEqual(["sc-a", "sc-b"]);
    expect(resFail.pauseReason).toBe("natural");

    const hExplicitOff = makeHarness({
      interaction: { autoInteract: false, autoTurnLimit: 3, fallbackMode: "pause", routerModelId: null },
      onTurnRun: () => ({}),
    });
    await hExplicitOff.run("author-turn", ["sc-a", "sc-b"]);
    expect(hExplicitOff.spoken).toEqual(["sc-a", "sc-b"]);

    const hMulti = makeHarness({
      interaction: { autoInteract: true, autoTurnLimit: 3, fallbackMode: "pause", routerModelId: null },
      onTurnRun: (castId, step) => {
        if (step === 1 && castId === "sc-a") return { targetActorIds: ["sc-b", "sc-c"] };
        return {};
      },
      cast: [
        AI_A,
        AI_B,
        { ...AI_B, id: "sc-c", name: "周宁" },
      ],
    });
    await hMulti.run("author-turn", ["sc-a"]);
    expect(hMulti.spoken).toEqual(["sc-a", "sc-b", "sc-c"]);
  });

  it("handles auto-step with autoInteract=false, prevents empty Priority 3 loops, re-reads stance after async router, and skips taken-over sole AI fallback", async () => {
    const hAutoStep = makeHarness({
      interaction: { autoInteract: false, autoTurnLimit: 2, fallbackMode: "pause", routerModelId: null },
      onTurnRun: () => ({}),
    });
    const resAuto = await hAutoStep.run("auto-step");
    expect(hAutoStep.spoken).toEqual(["sc-a", "sc-b"]);
    expect(resAuto).toEqual({ burstCompleted: 2, pauseReason: "limit", awaitingTargetName: null });

    // Priority 3 should not re-consume the same un-advanced turn if the actor produces nothing.
    const hEmptyP3 = makeHarness({
      interaction: { autoInteract: true, autoTurnLimit: 5, fallbackMode: "pause", routerModelId: null },
      initialTurns: [
        {
          index: 1,
          kind: "dialogue",
          actorId: "sc-a",
          actorName: "沈砚",
          controlledBy: "agent",
          visibility: "public",
          targetActorIds: ["sc-b"],
          at: 100,
          text: "你怎么看？",
        },
      ],
      onTurnRun: () => ({ skipTurnPush: true }),
    });
    const resEmptyP3 = await hEmptyP3.run("continue");
    expect(hEmptyP3.spoken).toEqual(["sc-b"]);
    expect(resEmptyP3.pauseReason).toBe("natural");

    // Re-read stance after async router await: switching to takeover pauses instead of speaking.
    const hStanceRace = makeHarness({
      interaction: { autoInteract: true, autoTurnLimit: 3, fallbackMode: "heuristic", routerModelId: null },
      initialTurns: [
        {
          index: 1,
          kind: "dialogue",
          actorId: "sc-a",
          actorName: "沈砚",
          controlledBy: "agent",
          visibility: "public",
          at: 100,
          text: "请林微说话。",
        },
      ],
      getRouterConn: async () => {
        await Promise.resolve();
        hStanceRace.setStance({ mode: "takeover", castId: "sc-b" });
        return undefined;
      },
    });
    const resRace = await hStanceRace.run("auto-step");
    expect(hStanceRace.spoken).toEqual([]);
    expect(resRace).toEqual({ burstCompleted: 0, pauseReason: "awaiting-player", awaitingTargetName: "林微" });

    // Sole AI actor currently taken over must NOT be picked by Priority 4 fallback.
    const hSoleTaken = makeHarness({
      cast: [AI_A],
      stance: { mode: "takeover", castId: "sc-a" },
      interaction: { autoInteract: true, autoTurnLimit: 3, fallbackMode: "heuristic", routerModelId: null },
    });
    const resSole = await hSoleTaken.run("auto-step");
    expect(hSoleTaken.spoken).toEqual([]);
    expect(resSole).toEqual({ burstCompleted: 0, pauseReason: "natural", awaitingTargetName: null });

    // Re-read live autoInteract / autoTurnLimit after async router await.
    const hLiveAfterRouter = makeHarness({
      interaction: { autoInteract: true, autoTurnLimit: 3, fallbackMode: "heuristic", routerModelId: null },
      initialTurns: [
        { index: 1, kind: "dialogue", actorId: "sc-a", actorName: "沈砚", controlledBy: "agent", visibility: "public", at: 100, text: "谁来接话？" },
      ],
      getRouterConn: async () => {
        await Promise.resolve();
        hLiveAfterRouter.live.autoInteract = false;
        return undefined;
      },
    });
    const resLiveOff = await hLiveAfterRouter.run("continue");
    expect(hLiveAfterRouter.spoken).toEqual([]);
    expect(resLiveOff.pauseReason).toBe("natural");

    // Clear stale aiFollowupQueue when redirected to a single explicit addressee.
    const hClearFollowup = makeHarness({
      cast: [AI_A, AI_B, { ...AI_B, id: "sc-c", name: "周宁" }, { ...AI_B, id: "sc-d", name: "陆沉" }],
      interaction: { autoInteract: true, autoTurnLimit: 4, fallbackMode: "pause", routerModelId: null },
      onTurnRun: (castId, step) => {
        if (step === 1 && castId === "sc-a") return { targetActorIds: ["sc-b", "sc-c"] };
        if (step === 2 && castId === "sc-b") return { targetActorIds: ["sc-d"] };
        return {};
      },
    });
    const resClear = await hClearFollowup.run("author-turn", ["sc-a"]);
    expect(hClearFollowup.spoken).toEqual(["sc-a", "sc-b", "sc-d"]);
    expect(resClear.pauseReason).toBe("natural");

    // Late priority queue while-drain skips absent actor and runs valid follower.
    const hLateDrain = makeHarness({
      interaction: { autoInteract: true, autoTurnLimit: 2, fallbackMode: "heuristic", routerModelId: null },
      getRouterConn: async () => {
        await Promise.resolve();
        hLateDrain.priorityQueue.push({ actorId: "sc-absent" }, { actorId: "sc-b", directorNote: "补位" });
        hLateDrain.live.fallbackMode = "pause";
        throw new Error("router unavailable");
      },
    });
    const resDrain = await hLateDrain.run("continue");
    expect(hLateDrain.spoken).toEqual(["sc-b"]);
    expect(resDrain.burstCompleted).toBe(1);

    // Failed actor turn drains through absent queued entries to run next present follower.
    const hFailDrain = makeHarness({
      interaction: { autoInteract: false, autoTurnLimit: 3, fallbackMode: "pause", routerModelId: null },
      onTurnRun: (_castId, step) => {
        if (step === 1) {
          hFailDrain.priorityQueue.push({ actorId: "sc-absent" }, { actorId: "sc-b", directorNote: "补场" });
          return { failed: true };
        }
        return {};
      },
    });
    const resFailDrain = await hFailDrain.run("author-turn", ["sc-a"]);
    expect(hFailDrain.spoken).toEqual(["sc-a", "sc-b"]);
    expect(resFailDrain.pauseReason).toBe("natural");
  });

  it("supports director-beat trigger even when autoInteract=false and halts cleanly on player target", async () => {
    const h = makeHarness({
      cast: [AI_A, AI_B, PLAYER_C],
      interaction: { autoInteract: false, autoTurnLimit: 3, fallbackMode: "pause", routerModelId: null },
      onTurnRun: (_castId, step) => {
        if (step === 1) return { targetActorIds: ["sc-b"] };
        if (step === 2) return { targetActorIds: ["sc-p"] };
        return {};
      },
    });
    const res = await h.run("director-beat", ["sc-a"], undefined, {
      requestedLimit: 4,
      beatContext: { approach: "铺垫后问询", beatTitle: "追问", beatDetail: "查明钥匙去向" },
    });
    expect(h.spoken).toEqual(["sc-a", "sc-b"]);
    expect(res).toEqual({
      burstCompleted: 2,
      pauseReason: "awaiting-player",
      awaitingTargetName: "旅行者",
    });
  });

  it("delivers director-beat directorNote once per distinct AI actor even with empty explicitTargets, respects priorBeatActorIds, and does not duplicate on failure", async () => {
    // 1. Empty explicitTargets: routed actors both get the cue once; 3rd turn (sc-a again) does not repeat it.
    const hEmpty = makeHarness({
      cast: [AI_A, AI_B],
      interaction: { autoInteract: false, autoTurnLimit: 3, fallbackMode: "heuristic", routerModelId: null },
      onTurnRun: (castId) => ({ targetActorIds: [castId === "sc-a" ? "sc-b" : "sc-a"] }),
    });
    const resEmpty = await hEmpty.run("director-beat", undefined, undefined, {
      directorNote: "压低声线试探彼此",
      requestedLimit: 3,
      beatContext: { beatTitle: "试探", beatDetail: "查明来意" },
    });
    expect(resEmpty.burstCompleted).toBe(3);
    expect(hEmpty.receivedNotes).toEqual([
      { castId: "sc-a", note: "压低声线试探彼此" },
      { castId: "sc-b", note: "压低声线试探彼此" },
      { castId: "sc-a", note: undefined },
    ]);

    // 2. priorBeatActorIds skips already-cued actor on resume while still cueing new actor.
    const hResume = makeHarness({
      cast: [AI_A, AI_B],
      interaction: { autoInteract: false, autoTurnLimit: 2, fallbackMode: "pause", routerModelId: null },
    });
    await hResume.run("director-beat", ["sc-a", "sc-b"], undefined, {
      directorNote: "围绕信物继续拉扯",
      priorBeatActorIds: ["sc-a"],
      requestedLimit: 2,
    });
    expect(hResume.receivedNotes).toEqual([
      { castId: "sc-a", note: undefined },
      { castId: "sc-b", note: "围绕信物继续拉扯" },
    ]);

    // 3. Failure does not consume the beat cue, and a whitespace priority note does not swallow it.
    const hFailRetry = makeHarness({
      cast: [AI_A, AI_B],
      interaction: { autoInteract: false, autoTurnLimit: 2, fallbackMode: "pause", routerModelId: null },
      onTurnRun: (_castId, step) => {
        if (step === 1) {
          hFailRetry.priorityQueue.push({ actorId: "sc-a", directorNote: "   " });
          return { failed: true };
        }
        return {};
      },
    });
    await hFailRetry.run("director-beat", ["sc-a"], undefined, {
      directorNote: "注意停顿与眼神",
      requestedLimit: 2,
    });
    expect(hFailRetry.receivedNotes).toEqual([
      { castId: "sc-a", note: "注意停顿与眼神" },
      { castId: "sc-a", note: "注意停顿与眼神" },
      { castId: "sc-b", note: "注意停顿与眼神" },
    ]);
  });

  it("honors [@停顿] during director-beat even with remaining explicitTargets while keeping author-turn multi-@ intact", async () => {
    const hBeat = makeHarness({
      cast: [AI_A, AI_B],
      interaction: { autoInteract: false, autoTurnLimit: 3, fallbackMode: "pause", routerModelId: null },
      onTurnRun: (_castId, step) => (step === 1 ? { explicitPause: true } : {}),
    });
    const resBeat = await hBeat.run("director-beat", ["sc-a", "sc-b"], undefined, {
      requestedLimit: 3,
    });
    expect(hBeat.spoken).toEqual(["sc-a"]);
    expect(resBeat.pauseReason).toBe("natural");

    const hAuthor = makeHarness({
      cast: [AI_A, AI_B],
      interaction: { autoInteract: false, autoTurnLimit: 3, fallbackMode: "pause", routerModelId: null },
      onTurnRun: (_castId, step) => (step === 1 ? { explicitPause: true } : {}),
    });
    await hAuthor.run("author-turn", ["sc-a", "sc-b"]);
    expect(hAuthor.spoken).toEqual(["sc-a", "sc-b"]);
  });
});
