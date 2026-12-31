import type { EditMatch, Insertion } from "./editApply";

/** What every proposal carries, whatever it wants done. */
export interface ProposalBase {
  id: string;
  /**
   * Absolute path the proposal acts on — a project file for the manuscript
   * kinds (never inside .ai-writer/), the destination folder or file for an
   * illustration.
   */
  path: string;
  /** Model's one-line justification, shown on the approval card. */
  reason?: string;
  /**
   * The content came straight from the writer subagent's stream — no model
   * re-typed it (lib/agent/handoff `deliverWriterOutput`).
   *
   * The card says so, and that claim is the whole trust argument for the
   * feature: the author approves the same bytes they just read in the
   * conversation. Set it only where that is literally true; the moment some
   * model transcribes the text on the way here, this flag has to come off.
   */
  fromWriter?: true;
}

/** Rewrite a passage in place. */
export interface EditProposal extends ProposalBase {
  kind: "edit";
  /** Exact text to replace. */
  find: string;
  replace: string;
  /**
   * How many times `find` occurred when this proposal was built.
   *
   * Recorded rather than recomputed at apply time: it is what the card showed
   * the author, so it is what the write must still find to be the write they
   * approved. See `agent/editApply`.
   */
  occurrences: number;
  /**
   * Where each occurrence sits, in document order, with the line either side.
   *
   * `matches[i]` is occurrence `i+1`, so `target` indexes straight into it —
   * and `matches.length` is `occurrences` by construction, both being read off
   * the same scan of the file. The pair is kept rather than collapsed because
   * `occurrences` is what the apply step re-checks the document against, and a
   * safety count is not something to make a card's display data responsible
   * for.
   *
   * This is what lets an edit card say *where* the change lands. Before it,
   * only an edit that came from `rewrite_lines` could — the model had named a
   * range there, and everywhere else the card knew the text and not the place.
   */
  matches: EditMatch[];
  /**
   * Which occurrence to replace — a 1-based index, or "all". Absent means the
   * only one, which is the shape every edit had before targeting existed.
   */
  target?: number | "all";
  /**
   * Present when the edit came from `rewrite_lines`: the line range the model
   * named. Display only — the write is located by `find` like any other edit —
   * but it is what tells the author on the card that they are approving a
   * region of the file rather than a snippet somewhere in it.
   */
  range?: { from: number; to: number };
}

/**
 * Replace a whole manuscript file's contents.
 *
 * The counterpart to `edit`, and it exists because formatting work is not
 * expressible as find/replace: normalising blank lines, indents or quote marks
 * targets precisely the text that *repeats*, so every such edit bounces off
 * `edit`'s uniqueness rule, and a document-wide pass would be dozens of cards
 * besides. One card for the whole file is the honest unit of review here.
 *
 * The text being replaced rides along in `original`. The size delta computed
 * from it is the one number that catches the failure mode this kind introduces
 * — a rewrite composed from a partial read, silently truncating the document —
 * and the text itself is what lets a card show *which* passage a shrinking
 * rewrite dropped. It is already in hand when the proposal is built (the tool
 * has to read the file to compare), so carrying it costs a reference; pending
 * proposals live in memory for as long as the card is on screen and are never
 * persisted.
 */
export interface RewriteProposal extends ProposalBase {
  kind: "rewrite";
  /** Full new file body, replacing everything currently there. */
  content: string;
  /** The file's body at proposal time — what `content` replaces. */
  original: string;
}

/**
 * Add text to the end of a file that already exists.
 *
 * The tool that makes a big deliverable possible at all. A model's *output*
 * cap — not its context window — is what a 60k-character HTML page runs into,
 * and neither `create_file` nor `rewrite_document` can express "the rest of
 * it": both take the whole body as one argument, so the whole body has to fit
 * in one reply. Appending is the one write whose per-call size is decoupled
 * from the file's size, which is why every agent that writes real files has
 * some version of it.
 */
export interface AppendProposal extends ProposalBase {
  kind: "append";
  /** Text added at the end; the existing content is never touched. */
  content: string;
  /** Length of the file before the append — the card's "grew from" figure. */
  originalChars: number;
}

/**
 * Splice new lines into a document without touching a byte of what is there.
 *
 * The kind that exists because "add structure to this" — headings over a wall
 * of text, section breaks, a blank line between welded paragraphs — is not a
 * replacement at all, and expressing it as one is what made it expensive. As an
 * `edit` it is unaddressable (the text being inserted *at* repeats), and as a
 * `rewrite`/`rewrite_lines` the model has to re-emit every original line it is
 * keeping: the body is paid for twice, once on the way in and once on the way
 * back, and each character it re-types is one it can quietly paraphrase. On a
 * long document, after compaction has folded the original read away, "re-type
 * it" means "reconstruct it from memory" — which is the one failure the author
 * cannot see on a card, because the diff they would have to read is the whole
 * file.
 *
 * So the model sends coordinates and new text only, and the runtime assembles
 * the bytes. `lineCount` is this kind's version of `EditProposal.occurrences`:
 * the file's length when the author saw the card, re-checked at apply time, so
 * a document that moved on while the card waited is refused rather than
 * spliced at stale positions.
 */
export interface InsertProposal extends ProposalBase {
  kind: "insert";
  /** Each `text` goes in before its 1-based `line`, applied bottom-up. */
  insertions: Insertion[];
  /**
   * A line of the file either side of each insertion point, captured when the
   * proposal was built — so the card can show *where* each piece lands without
   * reading the file again. Indexed alongside `insertions`.
   */
  context: { before: string; after: string }[];
  /** Lines the file had when this proposal was built. See the note above. */
  lineCount: number;
}

/** Add a file (or folder) that does not exist yet, with its opening text. */
export interface CreateProposal extends ProposalBase {
  kind: "create";
  /** Body the new file starts with; may be empty. Always empty for a folder. */
  content: string;
  /** True when `path` is a new empty folder rather than a file. */
  isDir?: true;
}

/** Rename a chapter, or move it into another volume. */
export interface MoveProposal extends ProposalBase {
  kind: "move";
  newPath: string;
  /** True when `path` is a volume folder — the move carries every chapter in it. */
  isDir: boolean;
}

/**
 * Remove a chapter file, or (isDir) a whole folder. Sharing the "delete" kind
 * is what keeps the folder variant permanently outside 本次都批准 grants —
 * the exclusion is by kind (see autoApprove), so it cannot be forgotten per
 * tool. On approval the target moves into `.ai-writer/backups`, never unlink.
 */
export interface DeleteProposal extends ProposalBase {
  kind: "delete";
  /** Size at proposal time, so the card can say what is at stake. 0 for a folder. */
  chars: number;
  /** True when `path` is a folder — the deletion takes everything inside. */
  isDir?: true;
  /** Recursive file count, the folder card's headline number. */
  fileCount?: number;
  /**
   * A file's opening text, so the card can show what is about to go — a
   * deletion card that says only "3,042 字" is asking the author to authorise
   * a number. Absent for a folder, and for a file that could not be read
   * (still proposable: it exists, it is listed, it just cannot be shown).
   *
   * An excerpt rather than the whole body: the file is still on disk while the
   * card waits, so a surface that wants more can read it, and every other kind
   * of file in a project — a pasted book, a saved page — would otherwise ride
   * on a proposal whole.
   */
  excerpt?: string;
  /**
   * A folder's contents, capped — `fileCount` stays the true total, so a card
   * can say "and N more" without the list having to be complete. Absent when
   * the folder could not be listed.
   */
  entries?: DeleteEntry[];
  /** Sub-folders inside it, so the card can say the deletion goes deeper. */
  dirCount?: number;
  /** Lines in the file, for a card that shows only its opening. */
  lines?: number;
  /**
   * When the file last changed, ms since the epoch — the card's 「最后改于」.
   * Absent for a folder (its time moves only with its direct children, which
   * would say the wrong thing) and where the filesystem keeps none.
   */
  modifiedAt?: number;
  /**
   * Documents that link to this file, project-relative.
   *
   * The one fact about a deletion that cannot be established afterwards: the
   * text is in the backup and the size is on the log, but once the file is
   * gone its inbound links are just broken, and nobody knows they were whole.
   * Absent for a folder — its files carry their own.
   */
  backlinks?: string[];
  /**
   * The backlink scan stopped at its cap, so the list is a floor rather than a
   * total. The card has to say so: "no other document links to it" is a much
   * stronger claim than "none of the 600 I looked at".
   */
  backlinksPartial?: true;
}

/** One file inside a folder that is about to go. */
export interface DeleteEntry {
  /** Path relative to the deleted folder — its name is already on the card. */
  path: string;
  chars: number;
  /** Documents outside linking to it, project-relative. */
  backlinks?: string[];
}

/**
 * Duplicate a file (or folder) into a destination directory. The copy keeps
 * the source's name unless `newName` renames it; a collision is auto-numbered
 * ("稿 (1).md") by the apply step, and the actual landing path travels back on
 * the decision so the model can refer to the file it just made.
 */
export interface CopyProposal extends ProposalBase {
  kind: "copy";
  /** Directory the copy lands in. */
  destDir: string;
  /** Name for the copy; absent = the source's own name. */
  newName?: string;
  /** True when `path` is a folder — the copy carries everything in it. */
  isDir: boolean;
}
