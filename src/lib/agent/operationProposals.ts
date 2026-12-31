import type { ShellInfo } from "../cli/shell";
import type { DangerKind } from "../cli/command";
import type { GoogleSlidesThemeId, SlideDraftSpec } from "../googleSlides";
import type { ProposalBase } from "./manuscriptProposals";

/**
 * Run one shell command on the author's machine (lib/cli, the `run_command`
 * tool). Like `transcribe`, the card comes *before* the action: nothing has
 * run when it is raised, and approval is what starts the process. The card
 * shows `command` verbatim — it is the only thing between the model and the
 * author's account (docs/feature/agent/shell-command-plan.md §1 不变量 1–3).
 *
 * The command judgements `lib/cli/command` makes are computed before this
 * proposal: reads may still need one after runtime checks; compound/danger are carried so
 * the card and the counted-batch gate see the same answer for a write.
 */
export interface CommandProposal extends ProposalBase {
  kind: "command";
  /** The line, exactly as it will be handed to the shell. `path` is the cwd. */
  command: string;
  /** Project-relative spelling of the cwd, for the card (`.` = the root). */
  cwdLabel: string;
  timeoutMs: number;
  /** The shell it will run in — the card says so, next to the syntax. */
  shell: ShellInfo;
  /** `isCompound(command)`: separators, pipes, redirections, substitution. */
  compound: boolean;
  /** Automatic read verification failed, or a code grant was revoked before
   * spawn; no counted, code-development or persistent grant may cover this. */
  requiresIndividualApproval?: boolean;
  /** `looksDangerous(command)`: changes the card's face, never blocks. */
  danger: DangerKind | null;
  /**
   * The programs 「始终允许」 would add — exactly those this line lacks, and
   * only when adding them would let this very line through
   * (`allowlistCandidates`). Absent: the card offers no such button.
   */
  allowPrograms?: string[];
}

/**
 * An approved lore step that still stops before it is written (设计稿 02h 1g).
 *
 * The plan was the author's grant for the pass, and most of its steps land
 * without asking. Two do not: deleting an entry, and replacing most of an
 * entry's text (`agent/destructive`). The lore tool raises this card and does
 * the write itself once it hears yes — so approving applies nothing here, and
 * declining skips this one step while the rest of the plan stands.
 *
 * Never covered by a standing grant: it is not in `AUTO_APPROVABLE`, and the
 * plan being approved is exactly the grant this card exists to second-guess.
 */
export interface LoreStepProposal extends ProposalBase {
  kind: "loreStep";
  trigger: "deleteEntity" | "majorRewrite";
  entity: string;
  category: string;
  /** The plan step's own sentence — what the author approved, word for word. */
  detail: string;
  /** 1-based position among the run's approved steps, and how many there are. */
  stepNumber: number;
  stepTotal: number;
  /** majorRewrite: which file of the entry. */
  file?: string;
  /** majorRewrite: the texts, when small enough to carry (`CHANGE_TEXT_CHARS`). */
  before?: string;
  after?: string;
  /** majorRewrite: the body's length, and how much of it the write removes. */
  originalChars?: number;
  removedChars?: number;
  /** deleteEntity: the entry's files, capped, each with its opening line. */
  files?: { name: string; chars: number; head: string }[];
  totalChars?: number;
  fileCount?: number;
  /** deleteEntity: documents that cite the entry, project-relative. */
  citedBy?: string[];
  /** The citation scan hit its cap, so `citedBy` is a floor. */
  citedPartial?: true;
}

/**
 * Something the agent wants done that only the author may authorise. Nothing
 * happens until the card is approved, and the tool call stays blocked until it
 * is decided either way.
 *
 * A discriminated union rather than one wide shape: each kind carries only the
 * fields it needs, so the approval card and the apply step both narrow instead
 * of guessing which optional fields are meaningful.
 */
export interface McpProposal extends ProposalBase {
  kind: "mcp";
  serverId: string;
  serverName: string;
  serverUrl: string;
  revision: string;
  tool: string;
  toolSchema: string;
  /** Snapshot of the tools covered by an explicit server/session grant. */
  serverTools?: Record<string, string>;
  arguments: Record<string, unknown>;
}

export interface McpSettingsProposal extends ProposalBase {
  kind: "mcpSettings";
  before?: { id: string; revision: string; name: string; url: string; enabled: boolean };
  after: { name: string; url: string; enabled: boolean };
}

export interface GoogleSlidesCreateProposal extends ProposalBase {
  kind: "googleSlidesCreate";
  title: string;
  theme?: GoogleSlidesThemeId;
  sources?: string[];
  slides: SlideDraftSpec[];
  requestKey: string;
  reusePresentationId?: string;
  reuseEditUrl?: string;
}

export interface GoogleSlidesEditProposal extends ProposalBase {
  kind: "googleSlidesEdit";
  presentationId: string;
  presentationTitle: string;
  editUrl: string;
  boundRelativePath?: string;
  revisionId: string;
  edits: {
    slideNumber: number;
    elementId: string;
    elementKind: string;
    originalText: string;
    newText: string;
  }[];
  conflictNotice?: string;
}
