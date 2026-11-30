import { mediaProjection, requestMedia } from "../ai/capability/plan";
import type { ConnOptions } from "../ai/conn";
import { imagePayload } from "../ai/imagePart";
import { estimateMessagesTokens } from "../ai/tokenEstimate";
import { applyPrefix, type StreamMessage } from "../ai/types";
import { prepareFacetImages, type FacetImageCandidate } from "./facetImages";
import type { LoreActivationReport } from "./loreSelect";
import { includeWorkspaceInstructions } from "./workspaceInstructions";

/** Budget against the actual outgoing history, including author attachments. */
export async function prepareTurnFacetImages(
  candidates: readonly FacetImageCandidate[] | undefined,
  options: {
    history: StreamMessage[];
    conn: ConnOptions;
    messageCeiling: number;
    workspaceInstructions?: string;
    turn?: StreamMessage;
    signal: AbortSignal;
    report?: LoreActivationReport;
  },
) {
  if (!candidates?.length) return undefined;
  const { history, conn, messageCeiling, workspaceInstructions = "", signal, report } = options;
  const project = mediaProjection(conn);
  const wire = project(applyPrefix(includeWorkspaceInstructions(history, workspaceInstructions), conn.prefix));
  const turn = options.turn ?? history[history.length - 1];
  return prepareFacetImages(candidates, {
    allowImages: requestMedia(conn).image, signal, report,
    spentImageChars: imagePayload(wire).chars,
    spentImageCount: turn ? imagePayload(project([turn])).count : 0,
    availableImageTokens: Math.max(0, messageCeiling - estimateMessagesTokens(wire)),
  });
}
