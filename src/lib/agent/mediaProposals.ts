import type { DocxOutline } from "../docx";
import type { LintFinding } from "../pptx/lint";
import type { DocFormat, SpecRow } from "../docx/format";
import type { SheetSpec, SheetSummary } from "../xlsx/sheets";
import type { FormatChange, FormatOrigin } from "../docx/resolve";
import type { ConvertExt } from "../import";
import type { AsrGroupApproval } from "../asr/conn";
import type { ProposalBase } from "./manuscriptProposals";

/**
 * Draw a picture and file it.
 *
 * The odd one out: approving this **spends money**, where the other kinds only
 * move text around. That is precisely why generation happens on approval
 * rather than before it — the author reviews the prompt and the price, and a
 * rejected proposal costs nothing. Everything the run needs is carried here so
 * the card can show it and `applyProposal` can act on it without re-deriving.
 */
export interface IllustrateProposal extends ProposalBase {
  kind: "illustrate";
  /** The prompt exactly as it will be sent. The thing being approved. */
  prompt: string;
  /** Where the picture lands, in words the author recognises. */
  destination: string;
  dest:
    | {
        kind: "lore";
        entityName: string;
        entityDir: string;
        /** Image slot the new picture files into; null/absent = unclassified. */
        slot?: string | null;
      }
    | { kind: "document"; docPath: string }
    /**
     * Beside an existing picture, in the folder it already lives in.
     *
     * The destination for an edit that names no home — the author handed the
     * agent a project image and asked for a change. Its own folder is the one
     * place that needs no guessing: a document's asset folder is named after
     * the document through a lossy `safeAssetName`, so a picture's path cannot
     * be reversed into the document that owns it.
     */
    | { kind: "file"; dir: string };
  /** One line describing the picture — alt text / gallery description. */
  note: string;
  /** Config-row id of the image model, resolved at apply time. */
  modelId: string;
  /** Display name, so the card can say what is about to be paid for. */
  modelName: string;
  /** Ordered physical choices approved with the proposal. */
  modelGroup?: { id: string; name: string; members: { id: string; name: string; costUsd: number }[] };
  /** Estimated USD for this run. Zero when the model has no price configured. */
  costUsd: number;
  aspect?: string;
  /** Resolution tier ("1K"/"2K"/"4K") — resolved through the model's dialect. */
  resolution?: string;
  /** Quality tier ("low"/"medium"/"high") — GPT-Image dialect only. */
  quality?: string;
  /**
   * What must NOT appear — the sampler's own negative conditioning.
   *
   * Only ever set when the bound model runs the comfyui route, because it is
   * the only route with a wire field for it. Filtered at proposal time rather
   * than at apply time so the card never shows the author a line that will be
   * dropped — and never folded into `prompt` for the routes that lack it: SD
   * attracts what it reads, so "no watermark" in the positive invites one.
   */
  negative?: string;
  /**
   * Existing picture this one edits, as an absolute path. Present makes the
   * run an edit; the card shows it, since "change this picture" is only
   * reviewable when you can see the picture.
   */
  sourcePath?: string;
  /**
   * Reference images for a generation, as absolute paths — sent to the model
   * alongside the prompt ("draw her in this outfit", "match this style").
   * Unlike `sourcePath` the result is still a new picture, not a variation of
   * one; the card shows them, since a prompt that leans on a reference is only
   * reviewable next to it.
   */
  refPaths?: string[];
  /**
   * The agent said this edit's result needs a filled background, so a
   * transparent source's see-through background must not be kept. Only the
   * explicit `false` is stored: keeping it is the default, and it applies only
   * where the model can (`keepsTransparentBackground`) and the source is a
   * lone PNG with alpha (illustrate.ts).
   */
  keepTransparency?: false;
}

/** Legacy HTML payloads have no discriminator; preserve them when reading old records. */
interface HtmlPptxProposal extends ProposalBase {
  format?: "html";
  kind: "pptx";
  /** The `.html` the deck is rendered from. `path` is where the .pptx lands. */
  sourcePath: string;
  /** How many slides the page divides into, counted at proposal time. */
  slides: number;
  /** The selector that divided it, or the "whole page" fallback's own name. */
  tier: string;
  /** True when no slide selector matched and the page became one slide. */
  wholePage: boolean;
  /**
   * What the source says will not carry across (lib/pptx/lint) — found at
   * proposal time, like the slide count, because it needs no rendering. The
   * card shows it so the author approves knowing what the file will lack;
   * the apply report repeats it beside what the conversion itself degraded.
   */
  lint: LintFinding[];
}

/** Native proposals carry only a small receipt; prepared bytes never enter chat JSON. */
interface NativePptxProposal extends ProposalBase {
  kind: "pptx";
  format: "native";
  sourcePath: string;
  slides: number;
  native: import("../pptx/native/approval").NativePptxReceipt;
}
export type PptxProposal = HtmlPptxProposal | NativePptxProposal;

/**
 * Turn a markdown document into a Word file.
 *
 * Unlike the pptx card, this one has something to weigh **before** approving,
 * and it is the whole point: the format. So the proposal carries the already
 * resolved spec rather than an id — re-resolving at apply time would silently
 * use a different preset if the author changed their default in between.
 */
export interface DocxProposal extends ProposalBase {
  kind: "docx";
  /** The `.md` the document is converted from. `path` is where the .docx lands. */
  sourcePath: string;
  /** Exactly what will be applied. Resolved once, at proposal time. */
  format: DocFormat;
  /**
   * Where that format came from — the card's headline, see `originName`. It is
   * deliberately the *short* name: the preset's own name and the override count
   * ride in `originNote` and the 改了 N 项 chip beside it, and repeating either
   * here reads as two different facts (设计稿 05f 屏 1j).
   */
  originKind: FormatOrigin["kind"];
  originLabel: string;
  /** The quiet right-hand note: 内置 · 未改动 / 未存为预设 / the preset's name. */
  originNote?: string;
  /** One parenthetical under the band — today only "N items Word defaulted". */
  originFootnote?: string;
  /** Only when the preset was overridden this once: which fields, from → to. */
  changed?: FormatChange[];
  /** The five-row spec table, already in final values. */
  spec: SpecRow[];
  /** Fonts this format names that are not installed here. Not an error. */
  missingFonts: string[];
  sourceChars: number;
  /**
   * What the conversion will produce, counted from the markdown at proposal
   * time — the content half of the preflight the format half already had.
   */
  outline: DocxOutline;
}

/**
 * Turn a markdown document's tables into an Excel workbook.
 *
 * The card's job is the one thing an author cannot check afterwards without
 * opening Excel: **whether the numbers are numbers**. So the proposal carries
 * the finished grid — every cell already classified — and a per-sheet tally of
 * those decisions. Nothing is re-derived at apply time, which is why what was
 * approved and what lands are the same workbook even if the source file moves
 * on in between (pptx cannot promise that: it must render to measure).
 */
export interface XlsxProposal extends ProposalBase {
  kind: "xlsx";
  /** The `.md` the tables come from. `path` is where the .xlsx lands. */
  sourcePath: string;
  /** Exactly what will be written. Built once, at proposal time. */
  sheets: SheetSpec[];
  /** One row per sheet on the card: size, and how the cells were read. */
  summaries: SheetSummary[];
  /** What the document holds that a worksheet has nowhere to put. */
  skipped: string[];
}

/**
 * Land a Word / Excel / PDF / PowerPoint file in the project as a markdown
 * document beside it — the write half of `read_document`.
 *
 * The conversion has already run when the card is raised (through the same
 * cache `read_document` reads from), so the card shows what will land and the
 * apply step copies that entry out rather than converting again: what was
 * approved and what lands are the same bytes even if the source moved on
 * (lib/import/materialize). The source is never touched; a name collision
 * numbers the new file. docs/feature/agent/document-read-plan.md §10.
 */
export interface ConvertProposal extends ProposalBase {
  kind: "convert";
  /** The office file. `path` is the intended `.md` beside it, before numbering. */
  sourcePath: string;
  ext: ConvertExt;
  /** The cache entry holding the finished conversion. */
  cacheDir: string;
  chars: number;
  pictures: number;
  /** A PDF whose text layer came out empty — a scan. The card says so. */
  scanned: boolean;
  /** The opening of the converted text, for the card. */
  excerpt: string;
}

/**
 * Transcribe an audio / video file in the project into a timestamped markdown
 * transcript beside it (lib/asr). The one proposal whose card comes *before*
 * the expensive step rather than after it: the transcription is the paid,
 * uploading, uncancellable action, so nothing has run when the card is raised
 * — the card carries only what the file header gives (size, a WAV's duration,
 * an estimate when the model row has a price). Approval runs upload → submit
 * → poll → write in the apply step, reporting the three stages through
 * `onApplyProgress`. docs/feature/asr/01-execution-plan.md §1 不变量 4.
 */
export interface TranscribeProposal extends ProposalBase {
  kind: "transcribe";
  /** The audio / video file. `path` is the intended `.md` beside it, after numbering. */
  sourcePath: string;
  /** Project-relative spelling of `sourcePath`, for the card. */
  sourceLabel: string;
  ext: string;
  bytes: number;
  /** Known before upload only for WAV; null means "billed by actual seconds once done". */
  seconds: number | null;
  /** The model row's per-second price; undefined = the usage page cannot price the run. */
  pricePerSecond: number | undefined;
  /** `seconds × pricePerSecond` when both exist. */
  estimate: number | null;
  /** This run's speaker diarization — the card's own switch may flip it before approval. */
  diarization: boolean;
  speakerCount?: number;
  languageHints?: string[];
  /**
   * The bound row uses the synchronous endpoint: nothing goes to temporary
   * storage, and the transcript comes back without timestamps or speakers —
   * the card says so and has no diarization switch.
   */
  sync?: boolean;
  /** The bound model's display name. */
  modelName: string;
  /** Ordered candidates and transport reviewed by the author. */
  modelGroup?: AsrGroupApproval;
  selectionId?: string;
}
