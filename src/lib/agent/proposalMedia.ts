import { resolveApprovedAsr, transcribeApproved } from "../asr/approved";
import i18n from "../../i18n";
import type { ToolProgress } from "./events";
import type { Proposal } from "./registry";
import type { ProposalApplyDeps, ApplyOutcome } from "./proposalApply";

function mediaSession(deps: ProposalApplyDeps, signal?: AbortSignal) {
  const root = deps.projectPath();
  const current = () => root === deps.projectPath() && (deps.inProject?.() ?? true);
  const check = () => {
    signal?.throwIfAborted();
    if (!current()) throw new Error("The workspace changed before approval.");
  };
  check();
  return { root, current, check };
}

// Once the artifact is on disk, a UI refresh is never a rejection. The
// assistant must not retry a paid action just to refresh the tree.
async function refreshSaved(current: () => boolean, refresh: () => Promise<void>): Promise<string> {
  if (!current()) return "";
  try {
    await refresh();
    return "";
  } catch {
    return "The file was saved but the view did not refresh. Do not repeat the paid operation.";
  }
}

export async function applyTranscription(
  proposal: Extract<Proposal, { kind: "transcribe" }>,
  deps: ProposalApplyDeps,
  signal?: AbortSignal,
  onProgress?: (p: ToolProgress) => void,
): Promise<ApplyOutcome> {
  // The opposite of `convert`: nothing has run yet. Approval *is* the
  // paid step — upload, submit, poll, write — and the three stages report
  // through `onProgress` so the tool row shows where the wait is
  // (docs/feature/asr/01-execution-plan.md §5).
  const { root, current, check } = mediaSession(deps, signal);
  const asr = await import("../asr");
  check();
  const settings = deps.aiSettings();
  const conn = await resolveApprovedAsr(asr, settings, proposal, i18n.t("ai.approval.transcribeGroupChanged"));
  let runningModel = "";
  const { formatBytes, formatClock } = asr;
  const label = (p: import("../asr").TranscribeProgress): string => {
    switch (p.phase) {
      case "reading": return "读取中";
      case "uploading": return `上传中 · ${formatBytes(proposal.bytes)}`;
      case "queued": return "排队中";
      case "running": return p.polls ? `识别中 · 第 ${p.polls} 次查询` : "识别中";
      case "downloading": return "取回结果";
    }
  };
  const request: import("../asr").TranscribeRequest = {
    projectPath: root ?? "",
    sourcePath: proposal.sourcePath,
    conn,
    options: {
      diarization: proposal.diarization,
      ...(proposal.speakerCount ? { speakerCount: proposal.speakerCount } : {}),
      ...(proposal.languageHints?.length ? { languageHints: proposal.languageHints } : {}),
    },
    onProgress: (p) => onProgress?.({ label: runningModel ? `${runningModel} · ${label(p)}` : label(p) }),
    signal,
  };
  check();
  const { used, outcome, target: landed } = await transcribeApproved(asr, {
    ...request, conn,
    onAttempt: ({ groupName, modelName, state }) => {
      runningModel = modelName;
      onProgress?.({ label: i18n.t("ai.approval.transcribeGroupProgress", {
        group: groupName, model: modelName, state: i18n.t(`ai.modelGroupAttempt.${state}`),
      }) });
    },
  }, { timestamps: asr.isAsrTimestampsEnabled, speakers: proposal.diarization });
  const warning = await refreshSaved(current, deps.refreshFileTree);
  const seconds = outcome.billedSeconds ?? Math.round(outcome.transcript.durationMs / 1000);
  return {
    resultPath: landed,
    report: [
      `Transcribed ${proposal.sourcePath} to ${landed} (${formatClock(outcome.transcript.durationMs)}, ${outcome.transcript.sentences.length} sentences${outcome.transcript.speakers ? ", speakers labelled" : ""}). Read it with read_file.`,
      ...(conn.modelGroup ? [`Model group ${conn.modelGroup.name} completed with ${used.model.name}.`] : []),
      outcome.cached ? "Served from the transcription cache — the file had been transcribed before with the same settings, so nothing was billed." : `Billed ${seconds} seconds of audio.`,
      ...(asr.speakersMissing(proposal.diarization, outcome.transcript)
        ? ["Speaker separation was requested, but the result carries no speaker labels — the endpoint ignored it. Tell the author the transcript is unlabelled; do not retry, the same request gets the same answer."]
        : []),
      ...(warning ? [warning] : []),
    ].join("\n"),
  };
}

export async function applyIllustration(
  proposal: Extract<Proposal, { kind: "illustrate" }>,
  deps: ProposalApplyDeps,
  signal?: AbortSignal,
  onProgress?: (p: ToolProgress) => void,
): Promise<ApplyOutcome> {
  // Like transcription, this operation calls a paid provider.
  // Approving is the author paying, so it happens here rather than at
  // proposal time — a rejected card costs nothing.
  const { root, current, check } = mediaSession(deps, signal);
  const { runIllustration } = await import("../image/illustrate");
  check();
  const outcome = await runIllustration(proposal, root ?? "", deps.aiSettings(), signal, onProgress);
  const warning = await refreshSaved(current, async () => {
    if (proposal.dest.kind !== "lore") return deps.refreshFileTree();
    // The gallery grew — refresh so the entity view shows it at once.
    // Awaited: this function's caller reports the outcome to the model, and
    // an unawaited refresh makes "saved" race the index that proves it.
    // One folder when the index still knows it; the walk otherwise (the
    // proposal carries the folder, not the entry, and only the walk can
    // place a folder the index has lost track of).
    if (root) {
      const lore = deps.lore();
      const dir = proposal.dest.entityDir;
      const entity = Object.values(lore.index).flat().find((e) => e.dirPath === dir);
      if (entity) await lore.refreshEntities(root, [entity], current);
      else {
        await lore.scanProject(root, current);
        if (current()) lore.markMutated?.();
      }
    }
  });
  // Reported back to the model through backupPath (see the shared apply
  // contract): the document case needs the markdown to place next, and
  // every case needs to know whether an edit was silently regenerated.
  return {
    imagePath: outcome.path,
    report: [
      `Saved to ${outcome.path}.`,
      warning,
      // Without this the assistant apologises for being unable to show the
      // picture it just made — it has no other way to know the app has
      // already put it in the transcript.
      "This picture is shown to the author in the conversation, so do not say you cannot display it — just say what you made and offer the next step.",
      outcome.markdown
        ? `Place it with propose_edit using exactly:\n${outcome.markdown.trim()}`
        : "",
      outcome.degraded
        ? "NOTE: this request was regenerated from text without its input images, because input images were disabled in the current configuration or this endpoint rejected the edit request. Tell the author the source/references were not used. This does not establish that the model or another endpoint can never edit; do not carry that claim into later turns."
        : "",
    ].filter(Boolean).join("\n"),
  };
}
