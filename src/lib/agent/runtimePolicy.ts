import { nonWebServerTools, type ServerToolId } from "../ai/serverTools";
import type { TaskPreset } from "./presets";

interface RoundPosition {
  round: number;
  maxRounds: number;
  finalizationStarted: boolean;
}

function inCollectorWindow(preset: TaskPreset, { round, maxRounds }: RoundPosition): boolean {
  return !!preset.finalization && round > maxRounds - preset.finalization.rounds;
}

/**
 * Ask before withholding tools, while resuming research is still possible.
 * Single-shot tasks, runtime-initiated retries and a collector already in
 * progress never need a second decision from the author.
 */
export function shouldAskRoundLimit(
  preset: TaskPreset,
  position: RoundPosition & { retryingAfterCut: boolean; researchEnded: boolean },
): boolean {
  const { round, maxRounds, finalizationStarted, retryingAfterCut, researchEnded } = position;
  if (round <= 1 || retryingAfterCut || !preset.tools.length) return false;
  if (preset.finalization) {
    return !finalizationStarted && !researchEnded && inCollectorWindow(preset, position);
  }
  return round === maxRounds && (preset.finishPolicy === "force-text" || preset.finishPolicy === "handoff");
}

/** Resolve the wire policy only after a possible extension. An author can
 * reopen research before collection starts, never once it has started. */
export function roundPolicy(
  preset: TaskPreset,
  position: RoundPosition & { extended: boolean; handoffForced: boolean },
  serverTools: ServerToolId[] | undefined,
) {
  const { round, maxRounds, extended, finalizationStarted, handoffForced } = position;
  const last = !extended && round === maxRounds;
  const finalizing = !!preset.finalization && (finalizationStarted || inCollectorWindow(preset, position));
  const forceText = last && preset.finishPolicy === "force-text";

  // The writer can be called from round one. Prose is never an accepted
  // ending in this mode. At the cap, or after an early prose reply, offer
  // only the handoff tool so further research cannot delay the writer.
  const handoffPreset = preset.finishPolicy === "handoff";
  const forceHandoff = handoffPreset && (handoffForced || last);
  const withholdTools = !handoffPreset && (preset.tools.length === 0 || forceText);
  const policy = preset.serverTools ?? "final-round-off";
  const withholdServerTools = finalizing || forceHandoff || policy === "off" ||
    (forceText && (policy === "final-round-off" || policy === "no-web"));
  const roundServerTools = withholdServerTools
    ? undefined
    : policy === "no-web" ? nonWebServerTools(serverTools) : serverTools;
  return {
    finalizing, handoffPreset, forceHandoff, withholdTools, roundServerTools,
    forceTextNotice: forceText && preset.tools.length > 0,
  };
}

/** The writer handoff is resolved first. For other prose rounds a missing
 * plan takes precedence over entering the bounded submission phase. */
export function proseDisposition(preset: TaskPreset, hasPlan: boolean, finalizing: boolean) {
  if (!finalizing && !hasPlan) return { kind: "require-plan" } as const;
  if (!finalizing && preset.finalization) return { kind: "begin-collection", rounds: preset.finalization.rounds } as const;
  return { kind: "answer" } as const;
}
