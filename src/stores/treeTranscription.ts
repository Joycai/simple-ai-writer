import type { TranscribeRequest } from "../lib/asr";
import { ownsProject, type ProjectSession } from "./projectSession";

type Transcription = Pick<typeof import("../lib/asr"),
  "transcribeModelGroup" | "recordTranscriptionUsage" | "writeTranscript">;

/** Each confirmation is consumed synchronously, before any credential or network await. */
export function transcriptionApproval(session: ProjectSession, active: () => ProjectSession) {
  let pending = true;
  return {
    cancel() { pending = false; },
    claim() {
      if (!pending || !ownsProject(session, active())) return false;
      pending = false;
      return true;
    },
  };
}

/** A completed paid request belongs to its originating project even after a switch.
 * transcribeModelGroup delegates a single model directly to transcribeFile. */
export async function transcribeApproved(
  asr: Transcription,
  request: Parameters<Transcription["transcribeModelGroup"]>[0],
  presentation: { timestamps: boolean; speakers: boolean },
) {
  const { projectPath, sourcePath }: TranscribeRequest = request;
  const { conn: used, outcome } = await asr.transcribeModelGroup(request);
  const cost = await asr.recordTranscriptionUsage(projectPath, used.model, outcome);
  const target = await asr.writeTranscript(sourcePath, outcome.transcript, {
    modelId: used.modelId, ...presentation,
  });
  return { used, outcome, cost, target };
}
