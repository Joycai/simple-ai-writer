import type { ChangeRecord, PlanRecord } from "./events";
export type { WritingFileSnapshot } from "./readSnapshot";
export { formatLoreIndex, findEntityByName, allEntityNames, type GalleryViewer, readLoreEntity } from "./readLore";
export { pageLines } from "./readPages";
export { readLoreImage, shrunkNote, loadProjectImage, readProjectImage } from "./readImages";
export { listWritingFiles } from "./listFiles";
export { searchWritingFiles } from "./searchFiles";
export { headingIndex, paragraphIndex, readWritingFile, formatSlideRange, readSlidesFile } from "./readFiles";

/**
 * Tool implementations for the agent runtime.
 *
 * This module owns the *handlers* — reading lore, listing/reading project
 * files. Wire definitions and dispatch live in registry.ts; the loop that
 * drives calls lives in runtime.ts; the path-containment helpers that keep
 * model-controlled path arguments inside the project live in lib/paths.ts,
 * shared with the file-mutation actions in stores/projectStore.
 */

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface ToolResult {
  toolCallId: string;
  content: string;
  imageDataUrls?: string[];
  /**
   * What this call did to a file, for the execution log to show.
   *
   * Out of band from `content` on purpose: `content` is what the model reads
   * and every character of it is paid for on the next round, while this is for
   * the author's eyes only and never enters the conversation.
   */
  change?: ChangeRecord;
  /** `propose_lore_plan`, approved: the plan the ledger is built on. */
  plan?: PlanRecord;
  /** An approved write that went through under a standing grant. */
  autoApproved?: true;
}
