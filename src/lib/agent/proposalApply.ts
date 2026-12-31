import i18n from "../../i18n";
import { terminalAvailable } from "../distribution";
import { backupFile, backupText } from "./backup";
import { isWorkspaceInstructionsWrite } from "./workspaceInit";
import { applyFindReplace, applyInsertions } from "./editApply";
import type { ToolProgress } from "./events";
import type { TurnExport } from "./chatSession";
import type { AppendProposal, EditProposal, InsertProposal, Proposal, RewriteProposal } from "./registry";
import type { AiSettingsSnapshot } from "./subagentModel";
import { parentDir } from "../context/outline";
import { readWorkspaceInstructionsFile, writeWorkspaceInstructionsFile } from "../context/workspaceInstructions";
import { readFile, writeFile } from "../fs/fileio";
import { isSamePath } from "../paths";
import type { LoreEntityAddress, LoreIndex } from "../lore";
import { applyGoogleSlides, applyConversion, applyPptx, applyDocx, applyXlsx } from "./proposalExports";
import { applyTranscription, applyIllustration } from "./proposalMedia";

/**
 * Carrying out an approved proposal: the write half of every L2 card.
 *
 * The pure text transforms are `editApply.ts`; this is where they meet the
 * disk — backup first, then through the open editor when the target is the
 * file on screen (so unsaved typing is kept and the change shows at once),
 * straight to disk otherwise — and where the kinds whose approval *is* the
 * work (illustrate, transcribe, command, the three exports) run.
 *
 * Moved out of `agentStore` (docs/feature/code-structure-plan.md P5). What it
 * needs from the app — the project, the open editor, the file tree, the AI
 * settings, the lore index — comes in as {@link ProposalApplyDeps}, because
 * `lib/` does not import `stores/`; the store builds those from its
 * neighbours. Getters, not values: each is read at the moment the apply
 * reaches it, exactly as the store reads were.
 */


/** What an apply reads from the app, handed in by the store that approves. */
export interface ProposalApplyDeps {
  /** Live session grant recheck, after imports and immediately before spawn. */
  checkCommandAuthorization?: () => void;
  projectPath: () => string | null;
  inProject?: () => boolean;
  /** The file the author has open (projectStore.activeFilePath). */
  activeFilePath: () => string | null;
  /** The open editor's buffer — writes to the open file go through it. */
  editor: () => { content: string; isDirty?: boolean; setContent: (content: string) => void; saveNow: () => Promise<void>; adoptSavedContent?: (path: string, expected: string, content: string) => void };
  /** projectStore's entry operations (they keep the open document pointed at a moved file). */
  entries: () => {
    createEntry: (parentDir: string, name: string, type: "file" | "folder", content?: string) => Promise<string>;
    moveEntry: (from: string, to: string) => Promise<void>;
    copyEntry: (from: string, destDir: string, isDir: boolean, newName?: string) => Promise<string>;
    deleteEntry: (path: string, isDir: boolean, opts?: { backup?: boolean }) => Promise<string | null>;
  };
  /** Anything written with the raw byte writer is invisible to the tree until this runs. */
  refreshFileTree: () => Promise<void>;
  aiSettings: () => AiSettingsSnapshot;
  lore: () => {
    index: LoreIndex;
    refreshEntities: (projectPath: string, targets: readonly LoreEntityAddress[], current: () => boolean) => Promise<void>;
    scanProject: (projectPath: string, current: () => boolean) => Promise<void>;
    markMutated?: () => void;
  };
}

/**
 * Put a change that went through the open editor on disk now, not in two
 * seconds. Everything after an approval reads the file back — the write
 * receipt's line echo, the log's change record and its fingerprint — and a
 * debounced save hands all three the text from before the change: a diff that
 * says nothing happened, and an undo that later refuses because the file
 * "changed after" the write. A failed save is logged by the store and retried
 * on the next edit; the change is in the buffer either way.
 */
export async function flushEditor(editor: { saveNow: () => Promise<void> }): Promise<void> {
  await editor.saveNow().catch(() => {});
}

/**
 * Apply an approved edit. Returns the pre-write backup path.
 *
 * The find text is re-located at apply time rather than trusting the offset the
 * proposal was built from: the author may have kept typing while the card sat
 * there, and silently writing at a stale position would corrupt the passage.
 */
async function applyEdit(proposal: EditProposal, deps: ProposalApplyDeps): Promise<string | null> {
  const projectPath = deps.projectPath();
  const activeFilePath = deps.activeFilePath();
  const backupPath = projectPath ? await backupFile(projectPath, proposal.path) : null;

  // Which occurrence(s), and what to do when the file has moved on, are
  // `agent/editApply`'s job — the same reasoning as rag.ts's resolveEditRange
  // (repeated lines are ordinary in a draft, so writing at "wherever it happens
  // to appear first" would change text the author never approved), generalised
  // to the targeted edits propose_edit can now make.
  const rewrite = (text: string): string =>
    applyFindReplace(text, proposal.find, proposal.replace, proposal.occurrences, proposal.target);

  if (isSamePath(activeFilePath, proposal.path)) {
    // The file is open — go through the editor so unsaved edits are kept
    // and the change is visible (and autosaved) immediately.
    const { content, setContent } = deps.editor();
    setContent(rewrite(content));
    await flushEditor(deps.editor());
  } else {
    await writeFile(proposal.path, rewrite(await readFile(proposal.path)));
  }
  return backupPath;
}

/**
 * Apply an approved whole-file rewrite. Returns the pre-write backup path.
 *
 * Unlike applyEdit there is nothing to re-locate — the proposal is the entire
 * new file — so the author's concurrent typing cannot be detected, only
 * overwritten. The backup is therefore load-bearing rather than a courtesy,
 * and it is taken before anything is written.
 */
async function applyRewrite(proposal: RewriteProposal, deps: ProposalApplyDeps): Promise<string | null> {
  const projectPath = deps.projectPath();
  const activeFilePath = deps.activeFilePath();
  const backupPath = projectPath ? await backupFile(projectPath, proposal.path) : null;

  if (isSamePath(activeFilePath, proposal.path)) {
    // Same reason as applyEdit: go through the editor so the change is visible
    // and autosaved rather than being clobbered by the open buffer on next save.
    deps.editor().setContent(proposal.content);
    await flushEditor(deps.editor());
  } else {
    await writeFile(proposal.path, proposal.content);
  }
  return backupPath;
}

/**
 * Apply an approved append. Returns the pre-write backup path.
 *
 * Reads the file *now* rather than trusting the length the proposal recorded:
 * the author may have kept typing while the card sat there, and an append is
 * the one write where that is harmless — whatever they added stays, and the
 * new section lands after it. The recorded length is only the card's "grew
 * from" figure, never a precondition.
 */
async function applyAppend(proposal: AppendProposal, deps: ProposalApplyDeps): Promise<string | null> {
  const projectPath = deps.projectPath();
  const activeFilePath = deps.activeFilePath();
  const backupPath = projectPath ? await backupFile(projectPath, proposal.path) : null;

  if (isSamePath(activeFilePath, proposal.path)) {
    // Same reason as applyEdit/applyRewrite: through the editor, so the open
    // buffer doesn't overwrite the append on its next autosave.
    const { content, setContent } = deps.editor();
    setContent(content + proposal.content);
    await flushEditor(deps.editor());
  } else {
    const raw = await readFile(proposal.path);
    await writeFile(proposal.path, raw + proposal.content);
  }
  return backupPath;
}

/**
 * Apply approved insertions. Returns the pre-write backup path.
 *
 * The recorded line count is passed through to be re-checked against the file
 * as it stands now — `applyInsertions` owns that refusal, exactly as
 * `applyFindReplace` owns the occurrence check `applyEdit` relies on. The
 * author may have kept typing while the card sat there, and every line number
 * on that card points somewhere else the moment they did.
 */
async function applyInsert(proposal: InsertProposal, deps: ProposalApplyDeps): Promise<string | null> {
  const projectPath = deps.projectPath();
  const activeFilePath = deps.activeFilePath();
  const backupPath = projectPath ? await backupFile(projectPath, proposal.path) : null;

  const splice = (text: string): string =>
    applyInsertions(text, proposal.insertions, proposal.lineCount);

  if (isSamePath(activeFilePath, proposal.path)) {
    // Same reason as applyEdit: through the editor, so unsaved work survives
    // and the change is visible and autosaved at once.
    const { content, setContent } = deps.editor();
    setContent(splice(content));
    await flushEditor(deps.editor());
  } else {
    await writeFile(proposal.path, splice(await readFile(proposal.path)));
  }
  return backupPath;
}

/**
 * What an applied proposal reports.
 *
 * `report` is what the model is told (historically just a backup path, hence
 * the field it travels back in). `imagePath` is carried separately rather than
 * scraped out of that prose — the wording is for a reader, and parsing it
 * would silently break the transcript the next time it is reworded.
 */
export interface ApplyOutcome {
  report: string | null;
  imagePath?: string;
  /** Where a copy actually landed (collision auto-numbering decides at apply time). */
  resultPath?: string;
  /**
   * An export that finished, for the turn to keep (设计稿 05f 屏 1k). Carried
   * separately from `report` for the same reason `imagePath` is: that prose is
   * addressed to the model, and reparsing it would break the author's card the
   * next time it is reworded.
   */
  exportSummary?: TurnExport;
}

// Two chats can approve proposals for the same workspace file at once.
let workspaceWriteChain = Promise.resolve();

async function applyWorkspaceInstructions(
  proposal: EditProposal | RewriteProposal | Extract<Proposal, { kind: "create" }>,
  projectPath: string,
  deps: ProposalApplyDeps,
  signal?: AbortSignal,
): Promise<ApplyOutcome> {
  const checkRun = () => {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    if (!isSamePath(projectPath, deps.projectPath())) throw new Error("The workspace changed before applying AGENTS.md.");
  };
  checkRun();
  if (proposal.kind === "create") {
    await writeWorkspaceInstructionsFile(projectPath, null, proposal.content);
    await deps.refreshFileTree();
    return { report: null };
  }

  const original = (await readWorkspaceInstructionsFile(projectPath, true))?.content;
  if (original === undefined || (proposal.kind === "rewrite" && original !== proposal.original)) {
    throw new Error("AGENTS.md changed after the proposal. Read it again before updating it.");
  }
  const content = proposal.kind === "rewrite" ? proposal.content
    : applyFindReplace(original, proposal.find, proposal.replace, proposal.occurrences, proposal.target);
  const report = await backupText(projectPath, proposal.path, original);
  checkRun();
  if (isSamePath(deps.activeFilePath(), proposal.path)) {
    const editor = deps.editor();
    if (editor.isDirty || editor.content !== original) throw new Error("AGENTS.md changed in the editor. Save or reload it before applying this change.");
  }
  await writeWorkspaceInstructionsFile(projectPath, original, content);
  deps.editor().adoptSavedContent?.(proposal.path, original, content);
  return { report };
}

/**
 * Carry out what an approved proposal asked for. Throwing here is how a failure
 * reaches the model as a rejection — never swallow one and report success.
 */
export async function applyProposal(
  proposal: Proposal,
  deps: ProposalApplyDeps,
  signal?: AbortSignal,
  onProgress?: (p: ToolProgress) => void,
): Promise<ApplyOutcome> {
  const projectPath = deps.projectPath();
  if (!projectPath || !isWorkspaceInstructionsWrite(projectPath, proposal)) {
    return applyApprovedProposal(proposal, deps, signal, onProgress);
  }

  const write = workspaceWriteChain.then(() => applyWorkspaceInstructions(proposal, projectPath, deps, signal));
  workspaceWriteChain = write.then(() => {}, () => {});
  return write;
}

async function applyCommand(
  proposal: Extract<Proposal, { kind: "command" }>,
  deps: ProposalApplyDeps,
  signal?: AbortSignal,
  onProgress?: (p: ToolProgress) => void,
): Promise<ApplyOutcome> {
  if (!terminalAvailable()) throw new Error(i18n.t("ai.approval.commandUnavailable"));
  // Like `transcribe`: nothing has run yet, and approval is what starts
  // the process. The runner owns the abort → kill wiring and the log; the
  // tool row gets a once-a-second elapsed label so a long command reads as
  // running rather than hung (docs/feature/agent/shell-command-plan.md §3.7).
  const { runCommand } = await import("../cli/run");
  deps.checkCommandAuthorization?.();
  const outcome = await runCommand({
    projectPath: deps.projectPath() ?? "",
    command: proposal.command,
    cwd: proposal.path,
    timeoutMs: proposal.timeoutMs,
    signal,
    onTick: (ms) =>
      onProgress?.({ label: i18n.t("ai.approval.commandRunning", { s: Math.round(ms / 1000), defaultValue: "运行中 · {{s}} 秒" }) }),
  });
  return { report: outcome.report };
}

async function applyApprovedProposal(
  proposal: Proposal,
  deps: ProposalApplyDeps,
  signal?: AbortSignal,
  onProgress?: (p: ToolProgress) => void,
): Promise<ApplyOutcome> {
  const { createEntry, moveEntry, deleteEntry, copyEntry } = deps.entries();

  switch (proposal.kind) {
    case "mcpSettings": {
      const { applyMcpSettings } = await import("../mcp/settingsTool");
      return { report: await applyMcpSettings(proposal, signal) };
    }
    case "mcp": {
      const { applyMcpCall } = await import("../mcp/tools");
      return applyMcpCall(proposal, signal);
    }
    case "googleSlidesCreate":
    case "googleSlidesEdit":
      return applyGoogleSlides(proposal, deps, signal);
    case "edit":
      return { report: await applyEdit(proposal, deps) };

    case "rewrite":
      return { report: await applyRewrite(proposal, deps) };

    case "append":
      return { report: await applyAppend(proposal, deps) };

    case "insert":
      return { report: await applyInsert(proposal, deps) };

    case "create": {
      const dir = parentDir(proposal.path);
      const name = proposal.path.slice(dir.length + 1);
      await createEntry(dir, name, proposal.isDir ? "folder" : "file", proposal.content);
      return { report: null }; // nothing existed to back up
    }

    case "move":
      await moveEntry(proposal.path, proposal.newPath);
      return { report: null }; // the file still exists, at its new path

    case "copy":
      // The source is untouched; the interesting fact is where the copy
      // landed, which collision auto-numbering decides only now.
      return {
        report: null,
        resultPath: await copyEntry(proposal.path, proposal.destDir, proposal.isDir, proposal.newName),
      };

    case "convert":
      return applyConversion(proposal, deps);

    case "loreStep":
      // Approval is the whole act: the lore tool that raised the card does the
      // write itself once it hears yes (writeTools `pauseForStep`), with its
      // own backup — there is nothing to apply or back up on this side.
      return { report: null };

    case "command":
      return applyCommand(proposal, deps, signal, onProgress);
    case "transcribe":
      return applyTranscription(proposal, deps, signal, onProgress);

    case "delete":
      // The backup is what makes an approved deletion recoverable, so it is
      // not optional. The entry — file or folder — is renamed into backups whole.
      return { report: await deleteEntry(proposal.path, !!proposal.isDir, { backup: true }) };

    case "illustrate":
      return applyIllustration(proposal, deps, signal, onProgress);
    case "pptx":
      return applyPptx(proposal, deps, signal);
    case "docx":
      return applyDocx(proposal, deps);
    case "xlsx":
      return applyXlsx(proposal, deps);
  }
}
