type Api = typeof import("./index");
type Connection = Pick<Api, "resolveAsrConn" | "isAsrUnavailable">;
type Approval = NonNullable<Parameters<Api["resolveAsrConn"]>[1]> & {
  selectionId?: string | null;
  sync?: boolean;
  modelGroup?: Parameters<Api["resolveAsrConn"]>[2];
};

/** Recheck selection and transport before the first upload. An individual
 * approval cannot silently grow into a model group with paid retries. */
export async function resolveApprovedAsr(
  asr: Connection, settings: Parameters<Api["resolveAsrConn"]>[0],
  approval: Approval, changed: string,
) {
  if (approval.selectionId !== undefined && settings.subAgents.asr?.modelId !== approval.selectionId) {
    throw new Error(changed);
  }
  const conn = await asr.resolveAsrConn(settings, approval, approval.modelGroup);
  if (asr.isAsrUnavailable(conn)) throw new Error(conn.error);
  if ((conn.format === "dashscope-sync") !== !!approval.sync || (conn.modelGroup && !approval.modelGroup)) {
    throw new Error(changed);
  }
  return conn;
}

type Transcription = Pick<Api,
  "transcribeModelGroup" | "recordTranscriptionUsage" | "writeTranscript">;

/** A completed paid request belongs to its originating project even after a switch.
 * transcribeModelGroup delegates a single model directly to transcribeFile. */
export async function transcribeApproved(
  asr: Transcription,
  request: Parameters<Transcription["transcribeModelGroup"]>[0],
  presentation: { timestamps: boolean | (() => boolean); speakers: boolean },
) {
  const { projectPath, sourcePath } = request;
  const { conn: used, outcome } = await asr.transcribeModelGroup(request);
  const cost = projectPath ? await asr.recordTranscriptionUsage(projectPath, used.model, outcome) : null;
  const target = await asr.writeTranscript(sourcePath, outcome.transcript, {
    modelId: used.modelId,
    timestamps: typeof presentation.timestamps === "function" ? presentation.timestamps() : presentation.timestamps,
    speakers: presentation.speakers,
  });
  return { used, outcome, cost, target };
}
