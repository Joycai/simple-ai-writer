/**
 * Review card for a pending manuscript proposal (L2 "write-approval").
 *
 * The agent's tool loop is blocked on this decision: approve applies the
 * proposal (with automatic backup) and unblocks the run; reject feeds the
 * optional reason back to the model verbatim so it can adjust course.
 *
 * The card is one frame — title, file, a metric, the reason, and the
 * approve/reject footer — around a body that varies by proposal kind. Adding a
 * kind means adding a body and a case to each switch, not reshaping the frame.
 */

import { Fragment, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import {
  ArrowRight, ChevronDown, ChevronRight, ExternalLink, FilePenLine, FilePlus2,
  FileText, FolderInput, MapPin, Mic, Presentation, Sparkles, Table2, Terminal, Trash2, Wrench,
} from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { renderMarkdown } from "../../lib/fs/markdown";
import { isHtmlPath } from "../../lib/fs/images";
import { HtmlFrame } from "../editor/HtmlPreview";
import type {
  McpProposal,
  McpSettingsProposal,
  AppendProposal,
  CopyProposal,
  CreateProposal,
  DeleteProposal,
  EditProposal,
  InsertProposal,
  RewriteProposal,
  IllustrateProposal,
  PptxProposal,
  DocxProposal,
  XlsxProposal,
  ConvertProposal,
  MoveProposal,
  LoreStepProposal,
  GoogleSlidesCreateProposal,
  GoogleSlidesEditProposal,
  Proposal,
} from "../../lib/agent/registry";
import type { EditMatch } from "../../lib/agent/editApply";
import {
  COMMAND_GRANT_MAX, ILLUSTRATE_GRANT_MAX,
  autoApproveScope, canGrantCommand, isAutoApprovable,
} from "../../lib/agent/autoApprove";
import type { CommandProposal, TranscribeProposal } from "../../lib/agent/registry";
import { shellLabel, shellSyntax } from "../../lib/cli/shell";
import { addCliAllowedAll } from "../../lib/cli/allowlist";
import { groupLint } from "../../lib/pptx/lint";
import { formatBytes, formatClock, isVideoExt } from "../../lib/asr";
import { useImageDataUrl, useImageThumbnails } from "../lore/useImageDataUrl";
import { editWindows, type EditWindows, type WindowRow } from "../../lib/diff/windows";
import { rewriteWindows, type BlockChangeKind, type RewriteWindows } from "../../lib/diff/blocks";
import { BlockWindows } from "./BlockWindows";
import { useNarrow } from "../common/useNarrow";
import { Select } from "../common/Select";
import { modifiedLabel } from "../../lib/fs/modified";
import { ChangeWindows, WindowRows } from "./ChangeWindows";
import { useAgentStore, type PendingApproval } from "../../stores/agentStore";
import { useAppStore } from "../../stores/appStore";
import { useEditorStore } from "../../stores/editorStore";
import { whenFocusSettles } from "../../stores/openDocument";
import { useProjectStore, useTerms } from "../../stores/projectStore";
import type { ResolvedTerms } from "../../lib/profile";
import styles from "./ApprovalCard.module.css";
import { baseName, dirName, isSamePath, projectRelative as projectRel, toPosixPath } from "../../lib/paths";

/** Above this, a new chapter's preview is clipped behind a toggle. */
const CLIP_CHARS = 600;

/** Opening lines of a file its deletion card shows before the count stands in. */
const DELETE_LINES_SHOWN = 3;

/** Files a folder's deletion card names before it says "and N more" (设计稿 1c). */
const DELETE_ROWS_SHOWN = 8;

/**
 * Card width at which the rail's degradations take over (设计稿 02h 1k).
 *
 * Measured on the card, not the window: the same card is 1100 wide in the
 * drawer and 240 in the rail, and a media query cannot tell those apart.
 */
const NARROW_CARD = 480;

/** Windows drawn at each width before the rest fold into a sentence (1z A). */
const WINDOWS_WIDE = 6;
const WINDOWS_NARROW = 2;

/** Drop the project prefix — the author knows which project they are in. */
function projectRelative(path: string): string {
  const root = useProjectStore.getState().projectPath;
  return (root ? projectRel(root, path) : null) ?? toPosixPath(path);
}

/** Card title — what the author is being asked to authorise. */
function headerTitle(proposal: Proposal, t: TFunction, terms: ResolvedTerms): string {
  const words = { doc: terms.doc, group: terms.group };
  switch (proposal.kind) {
    case "edit":
      return t("ai.approval.title", words);
    case "rewrite":
      return t("ai.approval.titleRewrite", words);
    case "append":
      return t("ai.approval.titleAppend", { ...words, defaultValue: "追加内容" });
    case "insert":
      return t("ai.approval.titleInsert", { ...words, defaultValue: "插入内容" });
    case "create":
      return proposal.isDir ? t("ai.approval.titleCreateFolder", words) : t("ai.approval.titleCreate", words);
    case "move":
      return proposal.isDir ? t("ai.approval.titleMoveVolume", words) : t("ai.approval.titleMove", words);
    case "copy":
      return proposal.isDir ? t("ai.approval.titleCopyFolder", words) : t("ai.approval.titleCopy", words);
    case "delete":
      return proposal.isDir ? t("ai.approval.titleDeleteVolume", words) : t("ai.approval.titleDelete", words);
    case "illustrate":
      return proposal.sourcePath
        ? t("ai.approval.titleEditImage")
        : t("ai.approval.titleIllustrate");
    case "pptx":
      return t("ai.approval.titlePptx");
    case "docx":
      return t("ai.approval.titleDocx");
    case "xlsx":
      return t("ai.approval.titleXlsx", { defaultValue: "导出 Excel" });
    case "convert":
      return t("ai.approval.titleConvert", { defaultValue: "转换为 Markdown" });
    case "transcribe":
      return t("ai.approval.titleTranscribe", { defaultValue: "请求转写" });
    case "mcpSettings":
      return t("mcp.settingsApprovalTitle");
    case "mcp":
      return t("mcp.approvalTitle");
    case "command":
      return t("ai.approval.titleCommand", { defaultValue: "运行命令" });
    case "loreStep":
      return proposal.trigger === "deleteEntity"
        ? t("ai.approval.loreStep.titleDelete")
        : t("ai.approval.loreStep.titleRewrite");
    case "googleSlidesCreate":
      return t("ai.approval.titleGoogleSlidesCreate");
    case "googleSlidesEdit":
      return t("ai.approval.titleGoogleSlidesEdit");
  }
}

/** Header metric — the size of what the author is being asked to weigh. */
function headerMeta(proposal: Proposal, t: TFunction): string {
  const chars = t("ai.panel.unitChars", { defaultValue: "字" });
  switch (proposal.kind) {
    case "edit":
      // Drawn by EditMeta instead: this metric carries two coloured numbers
      // (+12 −2), and the colours are half of what it says.
      return "";
    case "rewrite":
      // Drawn by RewriteMeta: the delta is this card's whole headline, and the
      // direction it went is carried by colour as much as by the word.
      return "";
    case "append":
      // Both ends, like a rewrite: what matters is that the file *grew* by this
      // much and lost nothing — an append that reads as a replacement would be
      // the one thing worth catching here.
      return `${proposal.originalChars} → ${proposal.originalChars + proposal.content.length} ${chars}`;
    case "insert":
      // How many places, not how many characters: the stake here is the number
      // of decisions the author is signing off in one click. Nothing existing
      // changes, so a size delta would measure the wrong thing entirely.
      return t("ai.approval.insertCount", {
        n: proposal.insertions.length,
        defaultValue: "{{n}} 处",
      });
    case "create":
      return proposal.isDir ? "" : `${proposal.content.length} ${chars}`;
    case "move":
    case "copy":
      return "";
    case "delete":
      // Drawn by DeleteMeta: the number is a loss, and it is coloured like one.
      return "";
    case "illustrate":
      // The price is the metric here — it is what makes this decision
      // different from every other card.
      return proposal.costUsd > 0 ? `≈ $${proposal.costUsd.toFixed(3)}` : "";
    case "pptx":
      // Nothing to weigh in advance: the slide count is only known once the
      // page has been rendered, which is what approving sets off.
      return "";
    case "docx":
      // Page count would need Word's own layout, so the honest metric is the
      // size of what is being converted. The *format* is the thing to weigh
      // here, and it gets the band below rather than this one line.
      return `${kilo(proposal.sourceChars)} ${chars}`;
    case "xlsx":
      // 工作表数是这张卡最上面该有的那个数：它是「这份文档被读成了几张表」的
      // 全部答案，而每张表多大、格子被判成了什么在下面逐行写着。
      return t("ai.approval.xlsxSheetCount", {
        n: proposal.summaries.length,
        defaultValue: "{{n}} 个工作表",
      });
    case "convert":
      // How much text came out — for a scan that is the number that says
      // "nothing", which the body then explains.
      return `${kilo(proposal.chars)} ${chars}`;
    case "transcribe":
      // The size of what is about to be uploaded — the only number known
      // before the paid step (设计稿 02f 屏 1e: mono right column "2.4 MB").
      return formatBytes(proposal.bytes);
    case "mcpSettings":
      return proposal.after.name;
    case "mcp":
      return proposal.serverName;
    case "command":
      // The one number known before it runs: how long it may take before the
      // app kills it. Not the shell — that sits in the body next to the line.
      return t("ai.approval.commandTimeout", { s: Math.round(proposal.timeoutMs / 1000), defaultValue: "≤ {{s}} 秒" });
    case "loreStep":
      // Drawn by LoreStepMeta: which step of the plan, and what it costs.
      return "";
    case "googleSlidesCreate":
      return t("ai.approval.googleSlidesSlidesCount", { n: proposal.slides.length });
    case "googleSlidesEdit":
      return t("ai.approval.googleSlidesEditsCount", { n: proposal.edits.length });
  }
}

/** 9412 → "9.4k"；小于一千就写原数。 */
function kilo(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

/**
 * How big the change is, and which way it went (1z D).
 *
 * Two numbers, coloured: the size of the passage either side, then what the
 * change added and removed. When the tokens are lit those counts are
 * token-level (「金」→「银」 is +1 −1, not +17 −16); when the passage was
 * rewritten they are the whole lines, which is the honest answer for a
 * replacement nobody can read character by character.
 */
/**
 * The figures a narrow header moves off its first line (设计稿 02h 1k).
 *
 * In the rail the first line keeps only the number the author is deciding on —
 * 「少了 812 字」, 「+12 −2」 — and the sizes join the file name on the second.
 * One function for both places, so the wide header and the narrow one cannot
 * come to describe the same card in different figures.
 */
function headerScale(proposal: Proposal, t: TFunction): string | null {
  const chars = t("ai.panel.unitChars", { defaultValue: "字" });
  switch (proposal.kind) {
    case "edit":
      return proposal.target === "all"
        ? t("ai.approval.placeCount", { n: proposal.occurrences })
        : `${proposal.find.length} → ${proposal.replace.length} ${chars}`;
    case "rewrite":
      return `${proposal.original.length} → ${proposal.content.length} ${chars}`;
    case "delete":
      // A folder's count moves only when there is a size to stay behind.
      return proposal.isDir && proposal.chars > 0 ? t("ai.approval.docCount", { n: proposal.fileCount ?? 0 }) : null;
    case "loreStep":
      return t("ai.approval.loreStep.stepOf", { n: proposal.stepNumber, total: proposal.stepTotal });
    default:
      return null;
  }
}

function EditMeta({
  proposal,
  model,
  narrow,
}: {
  proposal: EditProposal;
  model: EditWindows;
  narrow: boolean;
}) {
  const { t } = useTranslation();
  return (
    <span className={styles.headerDelta}>
      {!narrow && <>{headerScale(proposal, t)} ·{" "}</>}
      {model.empty ? (
        "±0"
      ) : model.whitespaceOnly ? (
        t("ai.approval.whitespaceOnly")
      ) : (
        <>
          <span className={styles.metaAdd}>+{model.addedChars}</span>{" "}
          <span className={styles.metaDel}>−{model.removedChars}</span>
        </>
      )}
    </span>
  );
}

/**
 * A rewrite's headline: both sizes, then which way it went (1z D).
 *
 * Shrinking is the direction that loses the author's words, so it is the one
 * that takes the warning colour — 「少了 812 字」 is the sentence this whole
 * card exists to make answerable.
 */
function RewriteMeta({ proposal, narrow }: { proposal: RewriteProposal; narrow: boolean }) {
  const { t } = useTranslation();
  const delta = proposal.content.length - proposal.original.length;
  const direction = delta !== 0 && (
    <span className={delta < 0 ? styles.metaDel : styles.metaAdd}>
      {t(delta < 0 ? "ai.approval.rewriteShrink" : "ai.approval.rewriteGrow", { n: Math.abs(delta) })}
    </span>
  );
  return (
    <span className={styles.headerDelta}>
      {narrow ? (
        direction || "±0"
      ) : (
        <>
          {headerScale(proposal, t)}
          {direction && <>{" · "}{direction}</>}
        </>
      )}
    </span>
  );
}

/**
 * What a deletion costs (1z D): 「−3 042 字」, or a folder's 「12 个文档 · −41 200 字」.
 *
 * Signed and coloured, unlike every other card's metric. Nothing else here
 * removes the author's words outright, and the minus is the difference between
 * a number they read and a number they check.
 */
function DeleteMeta({ proposal, narrow }: { proposal: DeleteProposal; narrow: boolean }) {
  const { t } = useTranslation();
  const chars = t("ai.panel.unitChars", { defaultValue: "字" });
  // In the rail a folder's count goes to the file line — unless it is the only
  // figure the card has (a folder of empty files).
  const showCount = proposal.isDir && (!narrow || proposal.chars === 0);
  return (
    <span className={styles.headerDelta}>
      {showCount && (
        <>
          {t("ai.approval.docCount", { n: proposal.fileCount ?? 0 })}
          {proposal.chars > 0 ? " · " : ""}
        </>
      )}
      {(!proposal.isDir || proposal.chars > 0) && (
        <span className={styles.metaDel}>
          −{proposal.chars} {chars}
        </span>
      )}
    </span>
  );
}

/**
 * Which step of the approved plan this is, and what it costs (1z D):
 * 「方案第 3 / 3 步 · −2 个文件 · 380 字」, or 「方案第 2 / 3 步 · 替换 18 / 19 字」.
 */
function LoreStepMeta({ proposal, narrow }: { proposal: LoreStepProposal; narrow: boolean }) {
  const { t } = useTranslation();
  return (
    <span className={styles.headerDelta}>
      {!narrow && <>{headerScale(proposal, t)}{" · "}</>}
      <span className={styles.metaDel}>
        {proposal.trigger === "deleteEntity"
          ? t("ai.approval.loreStep.deleteMeta", {
              n: proposal.fileCount ?? 0,
              chars: proposal.totalChars ?? 0,
            })
          : t("ai.approval.loreStep.rewriteMeta", {
              removed: proposal.removedChars ?? 0,
              original: proposal.originalChars ?? 0,
            })}
      </span>
    </span>
  );
}

/**
 * An approved lore step that stopped before it was written (设计稿 02h 1g).
 *
 * The locator leads with *why* it stopped — the plan was already approved, so
 * a card appearing mid-pass needs to say what makes this step different from
 * the ones that went through without asking. Then the plan's own sentence for
 * the step, then what would go.
 */
function LoreStepBody({ proposal, narrow }: { proposal: LoreStepProposal; narrow: boolean }) {
  const { t } = useTranslation();
  const deleting = proposal.trigger === "deleteEntity";
  const model = useMemo(
    () =>
      !deleting && proposal.before !== undefined && proposal.after !== undefined
        ? rewriteWindows(proposal.before, proposal.after, {
            context: narrow ? 1 : 2,
            maxWindows: narrow ? WINDOWS_NARROW : WINDOWS_WIDE,
          })
        : null,
    [deleting, proposal.before, proposal.after, narrow],
  );

  const cited = proposal.citedBy ?? [];
  const locator = deleting
    ? [
        t("ai.approval.loreStep.whyDelete"),
        cited.length > 0
          ? t("ai.approval.loreStep.citedBy", { n: cited.length, who: cited.slice(0, 3).join(" · ") })
          : proposal.citedPartial
            ? t("ai.approval.loreStep.notCitedPartial")
            : t("ai.approval.loreStep.notCited"),
      ]
    : [
        t("ai.approval.loreStep.rewriteMeta", {
          removed: proposal.removedChars ?? 0,
          original: proposal.originalChars ?? 0,
        }),
        t("ai.approval.loreStep.whyRewrite"),
      ];
  const files = proposal.files ?? [];
  const moreFiles = (proposal.fileCount ?? files.length) - files.length;

  return (
    <>
      <div className={styles.locatorWarn}>{locator.join(" · ")}</div>
      <div className={styles.reason}>{proposal.detail}</div>
      {deleting ? (
        <>
          <div className={styles.deleteList}>
            {files.map((file) => (
              <div key={file.name} className={styles.deleteRow}>
                <span className={styles.deleteMark}>−</span>
                <span className={styles.deleteName}>
                  {file.name}
                  {file.head && <span className={styles.deleteRef}>{file.head}</span>}
                </span>
                <span className={styles.deleteSize}>
                  {t("ai.approval.charCount", { n: file.chars })}
                </span>
              </div>
            ))}
          </div>
          {moreFiles > 0 && (
            <div className={styles.emptyNote}>{t("ai.approval.loreStep.moreFiles", { n: moreFiles })}</div>
          )}
        </>
      ) : model && !model.empty ? (
        <BlockWindows windows={model.windows} lineNumbers={!narrow} clip={narrow} />
      ) : (
        <div className={styles.emptyNote}>{t("ai.approval.loreStep.tooLong")}</div>
      )}
      <div className={styles.emptyNote}>{t("ai.approval.loreStep.note")}</div>
    </>
  );
}

/** Everything the edit card's frame and body share, computed once per render. */
interface EditView {
  model: EditWindows;
  narrow: boolean;
  expanded: boolean;
  onExpand: (v: boolean) => void;
}

/**
 * The occurrences this edit actually touches — one, the Nth, or all of them.
 *
 * `matches[i]` is occurrence `i+1` (agent/editApply), so `target` indexes
 * straight into it.
 */
function editAnchors(proposal: EditProposal): EditMatch[] {
  if (proposal.target === "all") return proposal.matches;
  const at = typeof proposal.target === "number" ? proposal.target - 1 : 0;
  const match = proposal.matches[at] ?? proposal.matches[0];
  // The fallback cannot happen — a proposal with no match was never proposable
  // — but a card that throws is worse than a card without line numbers.
  return match ? [match] : [{ line: 1, endLine: 1, before: [], after: [] }];
}

/**
 * An edit is a window onto the changed place (设计稿 02h 1a).
 *
 * What this replaced: the new text in full with the original folded away
 * behind a toggle. Two blocks of prose, and the author had to align them in
 * their head to find out whether one word or the whole paragraph had moved —
 * which is the question the card exists to answer.
 *
 * The locator above the window is the other half of that answer: which lines,
 * which occurrence of how many, and which section. A line number says where in
 * the file; a section title says where in the book.
 */
function EditBody({
  proposal,
  model,
  narrow,
  expanded,
  onExpand,
}: {
  proposal: EditProposal;
  model: EditWindows;
  narrow: boolean;
  expanded: boolean;
  onExpand: (v: boolean) => void;
}) {
  const { t } = useTranslation();
  const anchors = editAnchors(proposal);
  const first = anchors[0];
  const last = anchors[anchors.length - 1] ?? first;
  const all = proposal.target === "all";

  if (model.empty) {
    return <div className={styles.emptyNote}>{t("ai.approval.editNoChange")}</div>;
  }

  // `rewrite_lines` names its own range; a find/replace has one looked up when
  // the proposal was built. Either way the author reads the same thing.
  const range = proposal.range
    ? t("ai.approval.editLines", { from: proposal.range.from, to: proposal.range.to })
    : t("ai.approval.editLines", { from: first.line, to: all ? last.line : first.endLine });
  const sections = new Set(anchors.map((a) => a.section).filter(Boolean));
  const section =
    sections.size > 1
      ? t("ai.approval.editSections", { n: sections.size })
      : first.section
        ? t("ai.approval.editSection", { title: first.section })
        : null;
  const nth = all
    ? t("ai.approval.editAll", { n: proposal.occurrences })
    : proposal.occurrences > 1
      ? t("ai.approval.editNth", {
          n: typeof proposal.target === "number" ? proposal.target : 1,
          total: proposal.occurrences,
        })
      : null;
  // "All 40 of them" is the headline when it applies; otherwise the range is.
  const locator = (all ? [nth, range, section] : [range, nth, section]).filter(Boolean);
  if (model.whitespaceOnly) locator.push(t("ai.approval.editSameLength"));

  return (
    <>
      <div className={all ? styles.locatorWarn : styles.locator}>{locator.join(" · ")}</div>
      {!model.uniform && (
        <div className={styles.changeCount}>
          {t("ai.approval.changeCount", { n: model.windows.length })}
          {model.windows[0]?.wholesale ? ` · ${t("ai.approval.editWholesale")}` : ""}
        </div>
      )}
      <ChangeWindows
        windows={model.windows}
        lineNumbers={!narrow}
        whitespace={model.whitespaceOnly}
      />
      {model.hidden > 0 && (
        <button className={styles.foldRow} onClick={() => onExpand(true)}>
          <ChevronRight size={10} />
          {model.uniform
            ? t("ai.approval.moreUniform", { n: model.hidden })
            : t("ai.approval.moreOccurrences", { n: model.hidden })}
          <span className={styles.foldAction}>{t("ai.approval.showAll")}</span>
        </button>
      )}
      {expanded && (
        <button className={styles.foldRow} onClick={() => onExpand(false)}>
          <ChevronDown size={10} />
          {t("ai.approval.collapse")}
        </button>
      )}
    </>
  );
}

/**
 * An .html proposal is judged as a page, not a source listing — the card
 * renders it in the same sandboxed frame the editor's preview pane uses
 * (HtmlFrame owns the sandbox parameters, so they cannot drift). The toggle
 * here trades viewport height rather than clipping text: a page has no
 * natural "first 600 characters".
 */
function HtmlProposalBody({ path, content }: { path: string; content: string }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const baseDir = dirName(path);

  return (
    <>
      <HtmlFrame
        source={content}
        baseDir={baseDir}
        className={expanded ? styles.htmlFrameTall : styles.htmlFrame}
      />
      <button className={styles.originalToggle} onClick={() => setExpanded((v) => !v)}>
        {expanded ? <ChevronDown size={10} /> : <ChevronRight size={10} />}
        {expanded ? t("ai.approval.collapse") : t("ai.approval.expand")}
      </button>
    </>
  );
}

/**
 * A rewrite replaces everything, so unlike an edit there is no "original" worth
 * folding away — the decision is entirely "is this still my chapter?". The new
 * text is therefore rendered in full (clipped, expandable) the way a new
 * chapter is, with the size change called out above it because that is the one
 * signal that a formatting pass has quietly eaten a section.
 */
/** The summary line: what happened to the document, in one row of figures. */
function RewriteSummaryRow({ model }: { model: RewriteWindows }) {
  const { t } = useTranslation();
  const s = model.summary;
  const parts = [
    s.deletedBlocks > 0 &&
      t("ai.approval.sumDeleted", { n: s.deletedBlocks, chars: s.deletedChars }),
    s.mergeCount > 0 && t("ai.approval.sumMerge", { n: s.mergeCount }),
    s.replaceCount > 0 && t("ai.approval.sumReplace", { n: s.replaceCount }),
    s.addedBlocks > 0 && t("ai.approval.sumAdd", { n: s.addedBlocks }),
    s.punctCount > 0 && t("ai.approval.sumPunct", { n: s.punctCount }),
  ].filter(Boolean) as string[];
  if (parts.length === 0) return null;
  return (
    <div className={styles.summaryRow}>
      {parts.map((part, i) => (
        <span key={i} className={i === 0 && s.deletedBlocks > 0 ? styles.summaryLead : undefined}>
          {part}
        </span>
      ))}
    </div>
  );
}

/**
 * A rewrite replaces everything, so the question is never "is this good prose"
 * — it is 「少了 812 字」，**哪 812 字**. The card opens on the answer: the
 * removed paragraphs first, each with its section and its weight, and the
 * finished text one tab away for when the author does want to read it.
 *
 * The old card was that second tab alone: the new text rendered, with a size
 * delta above it. A formatting pass that quietly ate a section looked exactly
 * like one that did not.
 */
function RewriteBody({ proposal, narrow }: { proposal: RewriteProposal; narrow: boolean }) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<"changes" | "prose">("changes");
  const [expandedProse, setExpandedProse] = useState(false);
  const [allWindows, setAllWindows] = useState(false);
  // Narrowed while on 看成文: that tab is gone, so the card is back on the changes.
  const showing = narrow ? "changes" : tab;
  // A whole chapter's markdown — parsed once, not on every parent re-render
  // (approvals sit next to surfaces that re-render while other runs stream).
  const html = useMemo(() => renderMarkdown(proposal.content), [proposal.content]);
  const model = useMemo(
    () =>
      rewriteWindows(proposal.original, proposal.content, {
        context: narrow ? 1 : 2,
        maxWindows: allWindows ? Number.MAX_SAFE_INTEGER : narrow ? WINDOWS_NARROW : WINDOWS_WIDE,
      }),
    [proposal.original, proposal.content, narrow, allWindows],
  );

  const hiddenParts = (Object.keys(model.hidden) as BlockChangeKind[])
    .filter((kind) => model.hidden[kind] > 0)
    .map((kind) => t(`ai.approval.hiddenOf.${kind}`, { n: model.hidden[kind] }));

  const prose = isHtmlPath(proposal.path) ? (
    <HtmlProposalBody path={proposal.path} content={proposal.content} />
  ) : (
    <>
      <div
        className={expandedProse ? styles.previewBlock : styles.previewBlockClipped}
        dangerouslySetInnerHTML={{ __html: html }}
      />
      {proposal.content.length > CLIP_CHARS && (
        <button className={styles.originalToggle} onClick={() => setExpandedProse((v) => !v)}>
          {expandedProse ? <ChevronDown size={10} /> : <ChevronRight size={10} />}
          {expandedProse
            ? t("ai.approval.collapse")
            : t("ai.approval.proseClip", { shown: CLIP_CHARS, total: proposal.content.length })}
        </button>
      )}
    </>
  );

  return (
    <>
      {/* 看成文 is hidden in the rail: 600 characters of rendered markdown is a
          screen and a half there, which is the "card as reader" failure the
          whole design is against. With one tab left the row goes too — a lone
          tab is a label pretending to be a choice, and 1k draws none. */}
      {!narrow && (
        <div className={styles.tabs}>
          <button
            className={showing === "changes" ? styles.tabOn : styles.tab}
            onClick={() => setTab("changes")}
          >
            {t("ai.approval.tabChanges")}
          </button>
          <button
            className={showing === "prose" ? styles.tabOn : styles.tab}
            onClick={() => setTab("prose")}
          >
            {t("ai.approval.tabProse")}
          </button>
        </div>
      )}

      <RewriteSummaryRow model={model} />

      {showing === "prose" ? (
        prose
      ) : model.empty ? (
        <div className={styles.emptyNote}>{t("ai.approval.editNoChange")}</div>
      ) : model.degraded ? (
        // Past the diff's ceilings there is no readable set of windows; the
        // finished text is the honest fallback, and it is one tab away anyway.
        <div className={styles.emptyNote}>{t("ai.approval.rewriteTooBig")}</div>
      ) : (
        <>
          <BlockWindows windows={model.windows} lineNumbers={!narrow} clip={narrow} />
          {model.hiddenTotal > 0 && (
            <button className={styles.foldRow} onClick={() => setAllWindows(true)}>
              <ChevronRight size={10} />
              {t("ai.approval.hiddenKinds", { what: hiddenParts.join("、") })}
              <span className={styles.foldAction}>
                {t("ai.approval.showAllWindows", { n: model.windows.length + model.hiddenTotal })}
              </span>
            </button>
          )}
          {allWindows && (
            <button className={styles.foldRow} onClick={() => setAllWindows(false)}>
              <ChevronDown size={10} />
              {t("ai.approval.collapse")}
            </button>
          )}
          {model.summary.punctCount > 0 && (
            <div className={styles.emptyNote}>{t("ai.approval.punctNote")}</div>
          )}
        </>
      )}
    </>
  );
}

/**
 * A new chapter is prose the author is about to accept into the book, so it is
 * rendered rather than shown as source — the same reading surface the preview
 * pane gives them. Long openings collapse: the card is a decision, not a reader.
 */
function CreateBody({ proposal }: { proposal: CreateProposal }) {
  const { t } = useTranslation();
  const terms = useTerms();
  const [expanded, setExpanded] = useState(false);
  // Before the early returns (hooks are unconditional); empty for the branches
  // that never render markdown so their proposals don't pay for a parse.
  const html = useMemo(
    () =>
      proposal.isDir || !proposal.content.trim() || isHtmlPath(proposal.path)
        ? ""
        : renderMarkdown(proposal.content),
    [proposal.isDir, proposal.content, proposal.path],
  );

  if (proposal.isDir) {
    return <div className={styles.emptyNote}>{t("ai.approval.emptyFolder")}</div>;
  }
  if (!proposal.content.trim()) {
    return <div className={styles.emptyNote}>{t("ai.approval.emptyChapter", { doc: terms.doc })}</div>;
  }
  if (isHtmlPath(proposal.path)) {
    return <HtmlProposalBody path={proposal.path} content={proposal.content} />;
  }
  return (
    <>
      <div
        className={expanded ? styles.previewBlock : styles.previewBlockClipped}
        dangerouslySetInnerHTML={{ __html: html }}
      />
      {proposal.content.length > CLIP_CHARS && (
        <button className={styles.originalToggle} onClick={() => setExpanded((v) => !v)}>
          {expanded ? <ChevronDown size={10} /> : <ChevronRight size={10} />}
          {expanded ? t("ai.approval.collapse") : t("ai.approval.expand")}
        </button>
      )}
    </>
  );
}

/** Old → new, with the shared leading directories dropped so the change stands out. */
function MoveBody({ proposal }: { proposal: MoveProposal }) {
  const from = projectRelative(proposal.path);
  const to = projectRelative(proposal.newPath);
  return (
    <div className={styles.moveBlock}>
      <span className={styles.movePath}>{from}</span>
      <ArrowRight size={12} className={styles.moveArrow} />
      <span className={styles.movePath}>{to}</span>
    </div>
  );
}

/**
 * Page → deck. Both ends and nothing else: the content is a page the author
 * already has and has already seen previewed, so re-rendering it on the card
 * would ask them to review the same thing twice. What is new is that a file
 * appears — so the card says which file, from what.
 */
/** Lines named per rule on the pptx card before the rest are counted. */
const LINT_LINES_SHOWN = 4;

function PptxBody({ proposal }: { proposal: PptxProposal }) {
  const { t } = useTranslation();
  // 源码里查出来的、导出时会丢或走样的写法（lib/pptx/lint），按规则折叠成一行一
  // 条。和「整页压成一张」一样：不拦着，说清楚——作者可能就是要这份不完美的。
  if (proposal.format === "native") return (
    <>
      <div className={styles.moveBlock}>
        <span className={styles.movePath}>{projectRelative(proposal.sourcePath)}</span>
        <ArrowRight size={12} className={styles.moveArrow} />
        <span className={styles.movePath}>{projectRelative(proposal.path)}</span>
      </div>
      <div className={styles.pptxSplit}>
        <span className={styles.pptxSlides}>{t("ai.approval.pptxSlideCount", { n: proposal.slides })}</span>
        <span className={styles.pptxTier}>{t("ai.approval.pptxNative")}</span>
      </div>
      <div className={styles.emptyNote}>{t("ai.approval.pptxNativeTheme", { theme: proposal.native.theme })}</div>
      <div className={styles.emptyNote}>{t("ai.approval.pptxNativeFonts", { fonts: [...new Set(Object.values(proposal.native.fonts))].join(", ") })}</div>
      {proposal.native.targetHash !== null && <div className={styles.pptxWarn}>{t("ai.approval.pptxNativeOverwrite")}</div>}
      <div className={styles.emptyNote}>{t("ai.approval.pptxNativeRisk")}</div>
      <div className={styles.emptyNote}>{t("ai.approval.pptxNativeSnapshot")}</div>
    </>
  );
  const lint = groupLint(proposal.lint);
  return (
    <>
      <div className={styles.moveBlock}>
        <span className={styles.movePath}>{projectRelative(proposal.sourcePath)}</span>
        <ArrowRight size={12} className={styles.moveArrow} />
        <span className={styles.movePath}>{projectRelative(proposal.path)}</span>
      </div>

      <div className={styles.pptxSplit}>
        <span className={styles.pptxSlides}>
          {t("ai.approval.pptxSlideCount", {
            n: proposal.slides,
            defaultValue: "{{n}} 张幻灯片",
          })}
        </span>
        {/* 兜底那一支没有选择器可报，下面那句警告才是它要说的话。 */}
        {!proposal.wholePage && <span className={styles.pptxTier}>{proposal.tier}</span>}
      </div>

      {proposal.wholePage && (
        <div className={styles.pptxWarn}>
          {t("ai.approval.pptxWholePage", {
            defaultValue:
              "页面里没有幻灯片分节，整页会压成一张。分页请用 <section class=\"slide\">。",
          })}
        </div>
      )}

      {lint.length > 0 && (
        <div className={styles.pptxLint}>
          <div className={styles.pptxLintHead}>
            {t("ai.approval.pptxLintHead", { n: proposal.lint.length })}
          </div>
          {lint.map((g) => (
            <div key={g.rule} className={g.level === "lost" ? styles.pptxLintLost : styles.pptxLintRow}>
              <span>{t(`ai.approval.pptxLint.${g.rule}`)}</span>
              <span className={styles.pptxLintLines}>
                {t("ai.approval.pptxLintLines", { lines: g.lines.slice(0, LINT_LINES_SHOWN).join("、") })}
                {g.lines.length > LINT_LINES_SHOWN &&
                  t("ai.approval.pptxLintMore", { n: g.lines.length - LINT_LINES_SHOWN })}
              </span>
            </div>
          ))}
        </div>
      )}

      <div className={styles.emptyNote}>{t("ai.approval.pptxNote")}</div>
    </>
  );
}


/**
 * 导出 Word。
 *
 * 和 pptx 卡的关键差别：那张卡批准前没什么可权衡的（页数要渲染完才知道），这
 * 张**恰恰相反——可权衡的东西就是格式，而且它在批准前完全已知**。所以卡上有
 * 两样 pptx 没有的东西：一条说清「这次用的是哪来的格式」的带子，和一张写着
 * 最终值的规格表。
 *
 * 「默认格式」是最常见的一种，所以它最安静（没有竖条）；其余三种都带赭石竖
 * 条，因为它们都是作者这一次特意要的东西。
 */
function DocxBody({ proposal }: { proposal: DocxProposal }) {
  const { t } = useTranslation();
  // 「页码 / 编号」那一行永远不会被改过：overrides 只有六项，不含这两组（05h 1z · C3）。
  const changedKeys = new Set<string>((proposal.changed ?? []).map((c) => c.key));
  const quiet = proposal.originKind === "default";

  return (
    <>
      <div className={styles.moveBlock}>
        <span className={styles.movePath}>{projectRelative(proposal.sourcePath)}</span>
        <ArrowRight size={12} className={styles.moveArrow} />
        <span className={styles.movePath}>{projectRelative(proposal.path)}</span>
      </div>

      {/* 内容侧的预检。格式那一栏说的是「长什么样」，这一行说的是「有什么」——
          一份作者以为写了三张表的报告在这里写着「表格 0」，是打开 Word 之前
          唯一能发现它的地方。 */}
      <div className={styles.docxOutline}>
        <span>
          {t("ai.approval.docxBlocks", { n: proposal.outline.blocks, defaultValue: "{{n}} 块" })}
        </span>
        {proposal.outline.headings > 0 && (
          <span>
            {t("ai.approval.docxHeadings", {
              n: proposal.outline.headings,
              defaultValue: "标题 {{n}}",
            })}
          </span>
        )}
        {proposal.outline.tables > 0 && (
          <span>
            {t("ai.approval.docxTables", { n: proposal.outline.tables, defaultValue: "表格 {{n}}" })}
          </span>
        )}
        {proposal.outline.images > 0 && (
          <span>
            {t("ai.approval.docxImages", { n: proposal.outline.images, defaultValue: "图片 {{n}}" })}
          </span>
        )}
      </div>

      {proposal.outline.degraded.length > 0 && (
        <div className={styles.emptyNote}>
          {t("ai.approval.docxWillDegrade", {
            what: proposal.outline.degraded.join("、"),
            defaultValue: "会落成简单形式：{{what}}",
          })}
        </div>
      )}

      <div
        className={`${styles.docxOrigin} ${quiet ? "" : styles.docxOriginMarked} ${
          proposal.originKind === "imitated" ? styles.docxOriginImitated : ""
        }`}
      >
        <div className={styles.docxOriginTop}>
          <span className={styles.docxOriginLabel}>{t("ai.approval.docxOrigin")}</span>
          <span className={quiet ? styles.docxOriginNameQuiet : styles.docxOriginName}>
            {proposal.originLabel}
          </span>
          {proposal.changed && proposal.changed.length > 0 && (
            <span className={styles.docxChangedChip}>
              {t("ai.approval.docxChanged", { count: proposal.changed.length })}
            </span>
          )}
          {proposal.originNote && <span className={styles.docxOriginNote}>{proposal.originNote}</span>}
        </div>
        {proposal.changed && proposal.changed.length > 0 && (
          <div className={styles.docxChanges}>
            {proposal.changed.map((c, i) => (
              <div key={i} className={styles.docxChange}>
                <span className={styles.docxChangeMark}>{t("ai.approval.docxChangeMark")}</span>
                <span className={styles.docxChangeLabel}>{c.label}</span>
                <span className={styles.docxChangeValue}>
                  <span className={styles.docxChangeFrom}>{c.from}</span>
                  <span className={styles.docxChangeArrow}> → </span>
                  <span className={styles.docxChangeTo}>{c.to}</span>
                </span>
              </div>
            ))}
          </div>
        )}
        {/* 「未在文件里出现的项按 Word 默认值补（2 项）」——只有照文件模仿时才有话可说。
            它在带子里面、贴着底边：说的是这条来源本身的成色，不是导出的结果。 */}
        {proposal.originFootnote && (
          <div className={styles.docxOriginFoot}>{proposal.originFootnote}</div>
        )}
      </div>

      <div className={styles.docxSpec}>
        {proposal.spec.map((row) => (
          <Fragment key={row.key}>
            <span className={styles.docxSpecLabel}>{row.label}</span>
            <span className={changedKeys.has(row.key) ? styles.docxSpecValueChanged : styles.docxSpecValue}>
              {row.value}
            </span>
          </Fragment>
        ))}
      </div>

      {/* 字体没装不是错误：文件仍然是对的，只是本机预览会替换。中性一句话。 */}
      {proposal.missingFonts.length > 0 && (
        <div className={styles.docxFontNote}>
          {t("ai.approval.docxFontMissing", { fonts: proposal.missingFonts.join("、") })}
        </div>
      )}
    </>
  );
}

/**
 * 导出 Excel。
 *
 * 这张卡要替作者核对的只有一件事，而它恰恰是打开 Excel 之前唯一看不出来的：
 * **数字有没有被当成数字**。所以每张工作表一行，右边写着这张表里有多少个格子
 * 被判成了数字 / 日期 / 公式——一张明明是报价表却写着「数字 0」的表，在这里
 * 一眼就能看见，而不是等到求和栏里出现 0 才发现。
 *
 * 表格之外的段落不进工作簿（工作表没有地方放一段话），所以最后那句把跳过的
 * 东西数出来：悄悄扔掉才是错的。
 */
function XlsxBody({ proposal }: { proposal: XlsxProposal }) {
  const { t } = useTranslation();
  return (
    <>
      <div className={styles.moveBlock}>
        <span className={styles.movePath}>{projectRelative(proposal.sourcePath)}</span>
        <ArrowRight size={12} className={styles.moveArrow} />
        <span className={styles.movePath}>{projectRelative(proposal.path)}</span>
      </div>

      <div className={styles.xlsxSheets}>
        {proposal.summaries.map((sheet, i) => (
          <div key={i} className={styles.xlsxSheet}>
            <span className={styles.xlsxSheetName}>{sheet.name}</span>
            <span className={styles.xlsxSheetSize}>
              {sheet.rows}×{sheet.cols}
            </span>
            <span className={styles.xlsxTypes}>
              <span className={sheet.numbers === 0 ? styles.xlsxTypeZero : undefined}>
                {t("ai.approval.xlsxNumbers", { n: sheet.numbers, defaultValue: "数字 {{n}}" })}
              </span>
              {sheet.dates > 0 && (
                <span>{t("ai.approval.xlsxDates", { n: sheet.dates, defaultValue: "日期 {{n}}" })}</span>
              )}
              {sheet.formulas > 0 && (
                <span>
                  {t("ai.approval.xlsxFormulas", { n: sheet.formulas, defaultValue: "公式 {{n}}" })}
                </span>
              )}
            </span>
          </div>
        ))}
      </div>

      {proposal.skipped.length > 0 && (
        <div className={styles.emptyNote}>
          {t("ai.approval.xlsxSkipped", {
            what: proposal.skipped.join("、"),
            defaultValue: "不会进工作簿：{{what}}",
          })}
        </div>
      )}
    </>
  );
}

/**
 * Source → destination folder. The copy's decision is only "should this exist
 * twice" — no content to weigh, so the card stays two lines plus the note
 * that a name collision auto-numbers rather than overwrites.
 */
function CopyBody({ proposal }: { proposal: CopyProposal }) {
  const { t } = useTranslation();
  const from = projectRelative(proposal.path);
  // A renamed copy shows its full landing path — the rename is part of what
  // the author is approving, not a detail to discover afterwards.
  const to = projectRelative(
    proposal.newName ? `${proposal.destDir}/${proposal.newName}` : proposal.destDir,
  );
  return (
    <>
      <div className={styles.moveBlock}>
        <span className={styles.movePath}>{from}</span>
        <ArrowRight size={12} className={styles.moveArrow} />
        <span className={styles.movePath}>{to || "/"}</span>
      </div>
      <div className={styles.emptyNote}>{t("ai.approval.copyNote")}</div>
    </>
  );
}

/**
 * 把项目里的 Office / PDF 文件转成旁边的一份 markdown。
 *
 * 转换在提卡片时就跑完了，所以卡上给作者看的是**真会落盘的那份**的开头，而不是
 * 「将要转换」的承诺——一份转出来全是乱码或全是空白的文档，在这里就该看见。
 * 扫描件单独说：字数为 0 不是转换失败，是原件没有文本层。
 */
function ConvertBody({ proposal }: { proposal: ConvertProposal }) {
  const { t } = useTranslation();
  const html = useMemo(
    () => (proposal.excerpt.trim() ? renderMarkdown(proposal.excerpt) : ""),
    [proposal.excerpt],
  );
  return (
    <>
      <div className={styles.moveBlock}>
        <span className={styles.movePath}>{projectRelative(proposal.sourcePath)}</span>
        <ArrowRight size={12} className={styles.moveArrow} />
        <span className={styles.movePath}>{projectRelative(proposal.path)}</span>
      </div>
      {proposal.scanned ? (
        <div className={styles.emptyNote}>
          {t("ai.approval.convertScanned", { defaultValue: "这份 PDF 没有文本层（扫描件）：转出来只有页面图片，没有文字。" })}
        </div>
      ) : html ? (
        <div className={styles.previewBlockClipped} dangerouslySetInnerHTML={{ __html: html }} />
      ) : (
        <div className={styles.emptyNote}>{t("ai.approval.convertEmpty", { defaultValue: "转换结果为空。" })}</div>
      )}
      {proposal.pictures > 0 && (
        <div className={styles.emptyNote}>
          {t("ai.approval.convertPictures", { n: proposal.pictures, defaultValue: "抽出 {{n}} 张图片，落在文档旁的 assets/ 里。" })}
        </div>
      )}
      <div className={styles.emptyNote}>
        {t("ai.approval.convertNote", { defaultValue: "原件保留不动；重名时新文件自动编号，不会覆盖任何文件。" })}
      </div>
    </>
  );
}

/**
 * A deletion the author can recognise (设计稿 02h 1c).
 *
 * What this replaced said 「3 042 字」 and nothing else — a number, and a
 * request to authorise it. The opening lines are what tells an author *which*
 * draft this is, and the backlink line is the only fact on the card that stops
 * being knowable the moment the file is gone: afterwards those links are
 * simply broken, and nobody remembers they were whole.
 */
function DeleteBody({ proposal, narrow }: { proposal: DeleteProposal; narrow: boolean }) {
  const { t, i18n } = useTranslation();
  const [expanded, setExpanded] = useState(false);

  if (proposal.isDir) return <DeleteFolderBody proposal={proposal} />;

  const lines = (proposal.excerpt ?? "").split("\n");
  const shown = expanded ? lines : lines.slice(0, DELETE_LINES_SHOWN);
  const rows = shown.map((text, i) => ({ type: "del" as const, text, line: i + 1 }));
  const more = lines.length > shown.length;
  const locator = [
    proposal.lines ? t("ai.approval.lineCount", { n: proposal.lines }) : null,
    proposal.modifiedAt !== undefined
      ? t("ai.approval.modifiedAt", { when: modifiedLabel(t, proposal.modifiedAt, { locale: i18n.language }) })
      : null,
    backlinkLine(proposal, t),
  ].filter(Boolean);

  return (
    <>
      <div className={proposal.backlinks?.length ? styles.locatorWarn : styles.locator}>
        {locator.join(" · ")}
      </div>
      {rows.length > 0 && <WindowRows rows={rows} lineNumbers={!narrow} />}
      {(more || (proposal.lines ?? 0) > shown.length) && (
        <button
          className={styles.foldRow}
          onClick={() => setExpanded(true)}
          disabled={!more}
        >
          <ChevronRight size={10} />
          {t("ai.approval.deleteAllLines", { n: proposal.lines ?? lines.length })}
          {more && <span className={styles.foldAction}>{t("ai.approval.expand")}</span>}
        </button>
      )}
      <div className={styles.emptyNote}>{t("ai.approval.deleteRecoverable")}</div>
    </>
  );
}

/** The sentence about inbound links, in the author's terms. */
function backlinkLine(proposal: DeleteProposal, t: TFunction): string {
  const links = proposal.backlinks ?? [];
  if (links.length > 0) {
    return t("ai.approval.linkedBy", { n: links.length, who: links.slice(0, 3).join(" · ") });
  }
  // A capped scan cannot claim "nothing links to it" — only that nothing it
  // looked at does, which is a different sentence and has to read like one.
  return proposal.backlinksPartial
    ? t("ai.approval.noLinksFound")
    : t("ai.approval.noLinks");
}

/**
 * A folder takes everything inside it, so the card is the list — biggest first,
 * because what an author checks a bulk deletion against is whether something
 * large is in it that they did not expect.
 */
function DeleteFolderBody({ proposal }: { proposal: DeleteProposal }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const entries = proposal.entries ?? [];
  const shown = expanded ? entries : entries.slice(0, DELETE_ROWS_SHOWN);
  const restCount = (proposal.fileCount ?? entries.length) - shown.length;
  const restChars = proposal.chars - shown.reduce((n, e) => n + e.chars, 0);
  const linked = entries.filter((e) => e.backlinks?.length).length;
  const locator = [
    proposal.dirCount ? t("ai.approval.subfolderCount", { n: proposal.dirCount }) : null,
    linked > 0 ? t("ai.approval.linkedCount", { n: linked }) : null,
  ].filter(Boolean);

  return (
    <>
      {locator.length > 0 && (
        <div className={linked > 0 ? styles.locatorWarn : styles.locator}>{locator.join(" · ")}</div>
      )}
      <div className={styles.deleteList}>
        {shown.map((entry) => (
          <div key={entry.path} className={styles.deleteRow}>
            <span className={styles.deleteMark}>−</span>
            <span className={styles.deleteName}>
              {entry.path}
              {entry.backlinks?.length ? (
                <span className={styles.deleteRef}>
                  {t("ai.approval.linkedFrom", { who: entry.backlinks[0] })}
                </span>
              ) : null}
            </span>
            <span className={styles.deleteSize}>
              {entry.chars > 0 ? t("ai.approval.charCount", { n: entry.chars }) : ""}
            </span>
          </div>
        ))}
      </div>
      {restCount > 0 && (
        <button className={styles.foldRow} onClick={() => setExpanded(true)} disabled={entries.length <= shown.length}>
          <ChevronRight size={10} />
          {restChars > 0
            ? t("ai.approval.deleteRestSized", { n: restCount, chars: restChars })
            : t("ai.approval.deleteRest", { n: restCount })}
          {entries.length > shown.length && (
            <span className={styles.foldAction}>{t("ai.approval.expand")}</span>
          )}
        </button>
      )}
      <div className={styles.emptyNote}>
        {t("ai.approval.deleteFolderRecoverable", { n: proposal.fileCount ?? 0 })}
      </div>
    </>
  );
}

/**
 * The prompt leads, because it is the thing being approved — everything else
 * on this card is context for judging it. An edit additionally shows the
 * picture it would change: "make her hair silver" is not reviewable without
 * seeing whose hair.
 */
function IllustrateBody({ proposal }: { proposal: IllustrateProposal }) {
  const { t } = useTranslation();
  const sourceUrl = useImageDataUrl(proposal.sourcePath);
  const refUrls = useImageThumbnails(proposal.refPaths ?? []);

  return (
    <div className={styles.illustrateBlock}>
      {proposal.sourcePath && (
        <div className={styles.illustrateSource}>
          {sourceUrl && <img src={sourceUrl} alt="" />}
          <span className={styles.emptyNote}>{t("ai.approval.imageSource")}</span>
        </div>
      )}
      {/* References ride the same visual slot as an edit's source: a prompt
          that leans on them is only reviewable next to them. */}
      {(proposal.refPaths?.length ?? 0) > 0 && (
        <div className={styles.illustrateSource}>
          {proposal.refPaths!.map((p) => refUrls[p] && <img key={p} src={refUrls[p]} alt="" />)}
          <span className={styles.emptyNote}>{t("ai.approval.imageRefs")}</span>
        </div>
      )}
      <pre className={styles.replaceBlock}>{proposal.prompt}</pre>
      {/* Only ever present for a ComfyUI model (the proposal drops it
          otherwise), and shown as its own line rather than appended to the
          prompt — it is the half the author is most likely to want to veto,
          and reading it inside the positive prompt is exactly the confusion
          that makes someone approve a picture of what they excluded. */}
      {proposal.negative && (
        <pre className={styles.replaceBlock}>{t("ai.approval.imageNegative", { text: proposal.negative })}</pre>
      )}
      <div className={styles.emptyNote}>
        {t("ai.approval.imageMeta", {
          destination: proposal.destination,
          model: proposal.modelName,
        })}
        {proposal.modelGroup && (
          <div>{t("ai.approval.imageGroupOrder", { models: proposal.modelGroup.members.map(({ name }) => name).join(" → ") })}</div>
        )}
        {/* The framing/tier being paid for — quality tiers differ in price by
            an order of magnitude, so they belong on the card, not in a log. */}
        {(() => {
          const params = [proposal.aspect, proposal.resolution, proposal.quality]
            .filter(Boolean)
            .join(" · ");
          return params ? ` · ${params}` : "";
        })()}
      </div>
    </div>
  );
}

/**
 * An append shows only what is being added — the existing file is untouched by
 * definition, so putting it on the card would bury the decision under text
 * nobody needs to re-read. Rendered raw rather than as markdown or a page: a
 * section pulled out of its document is a fragment, and previewing a fragment
 * as if it were the whole (half an HTML page, a heading with no context) is
 * more misleading than showing the source.
 */
function AppendBody({ proposal }: { proposal: AppendProposal }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);

  return (
    <>
      <pre className={expanded ? styles.replaceBlock : styles.replaceBlockClipped}>
        {proposal.content}
      </pre>
      {proposal.content.length > CLIP_CHARS && (
        <button className={styles.originalToggle} onClick={() => setExpanded((v) => !v)}>
          {expanded ? <ChevronDown size={10} /> : <ChevronRight size={10} />}
          {expanded ? t("ai.approval.collapse") : t("ai.approval.expand")}
        </button>
      )}
    </>
  );
}

/**
 * What the author is actually being asked to approve here is a **structure** —
 * a list of headings and breaks — so the card is that list, one row per
 * insertion, and not a diff of the document.
 *
 * The temptation was to compose the result and show it as a rewrite: the apply
 * path already exists and the author would see the finished file. It is the
 * wrong unit of review. Forty insertions into a long document produce a card
 * whose new text is 99% text the author already approved by writing it, and the
 * decisions — is this the right heading, does it belong here — are buried in
 * it. Each row instead carries only the inserted text and the line it lands
 * before, with that line quoted so "here" means something without scrolling.
 */
function InsertBody({ proposal, narrow }: { proposal: InsertProposal; narrow: boolean }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const limit = expanded ? proposal.insertions.length : narrow ? WINDOWS_NARROW : WINDOWS_WIDE;
  const shown = proposal.insertions.slice(0, limit);
  const hidden = proposal.insertions.length - shown.length;

  // One window per place, the same rows the other cards draw. The line above
  // is new here: 「before line 120」 reads better with the sentence that comes
  // before it than with the one that comes after alone.
  const windows = shown.map((ins, i) => {
    const rows: WindowRow[] = [];
    const around = proposal.context[i];
    if (around?.before) rows.push({ type: "context", text: around.before, line: ins.line - 1 });
    ins.text.replace(/\n+$/, "").split("\n").forEach((text, k) => {
      rows.push({ type: "add", text, line: ins.line + k });
    });
    // Numbered by its own side: the line it lands in front of still has its old
    // number until the write happens.
    if (around?.after) rows.push({ type: "context", text: around.after, line: ins.line });
    return { rows, wholesale: false };
  });

  return (
    <>
      <ChangeWindows windows={windows} lineNumbers={!narrow} />
      {hidden > 0 && (
        <button className={styles.foldRow} onClick={() => setExpanded(true)}>
          <ChevronRight size={10} />
          {t("ai.approval.moreOccurrences", { n: hidden })}
          <span className={styles.foldAction}>{t("ai.approval.showAll")}</span>
        </button>
      )}
      {expanded && (
        <button className={styles.foldRow} onClick={() => setExpanded(false)}>
          <ChevronDown size={10} />
          {t("ai.approval.collapse")}
        </button>
      )}
      <div className={styles.emptyNote}>
        {t("ai.approval.insertNote", {
          defaultValue: "只插入这些内容，文档里已有的一个字都不会改动。",
        })}
      </div>
    </>
  );
}

function ProposalBody({
  proposal,
  edit,
  narrow,
}: {
  proposal: Proposal;
  /** Everything the edit card's frame and body share; null for every other kind. */
  edit: EditView | null;
  narrow: boolean;
}) {
  switch (proposal.kind) {
    case "edit":
      return edit ? <EditBody proposal={proposal} {...edit} /> : null;
    case "rewrite":
      return <RewriteBody proposal={proposal} narrow={narrow} />;
    case "append":
      return <AppendBody proposal={proposal} />;
    case "insert":
      return <InsertBody proposal={proposal} narrow={narrow} />;
    case "create":
      return <CreateBody proposal={proposal} />;
    case "move":
      return <MoveBody proposal={proposal} />;
    case "copy":
      return <CopyBody proposal={proposal} />;
    case "delete":
      return <DeleteBody proposal={proposal} narrow={narrow} />;
    case "illustrate":
      return <IllustrateBody proposal={proposal} />;
    case "pptx":
      return <PptxBody proposal={proposal} />;
    case "docx":
      return <DocxBody proposal={proposal} />;
    case "xlsx":
      return <XlsxBody proposal={proposal} />;
    case "convert":
      return <ConvertBody proposal={proposal} />;
    case "transcribe":
      return <TranscribeBody proposal={proposal} />;
    case "mcpSettings":
      return <McpSettingsBody proposal={proposal} />;
    case "mcp":
      return <McpBody proposal={proposal} />;
    case "command":
      return <CommandBody proposal={proposal} />;
    case "loreStep":
      return <LoreStepBody proposal={proposal} narrow={narrow} />;
    case "googleSlidesCreate":
      return <GoogleSlidesCreateBody proposal={proposal} />;
    case "googleSlidesEdit":
      return <GoogleSlidesEditBody proposal={proposal} />;
  }
}

function McpSettingsBody({ proposal }: { proposal: McpSettingsProposal }) {
  const { t } = useTranslation();
  const rows = proposal.before
    ? [{ label: "mcp.settingsBefore", value: proposal.before }, { label: "mcp.settingsAfter", value: proposal.after }]
    : [{ label: "mcp.settingsAfter", value: proposal.after }];
  return <>
    <div className={styles.emptyNote}>{t("mcp.settingsApprovalNote")}</div>
    <div className={styles.specRows}>
      {rows.map(({ label, value }) => <div className={styles.specRow} key={label}>
        <span className={styles.specKey}>{t(label)}</span>
        <span className={styles.specVal}>{value.name} · {value.url} · {t(value.enabled ? "mcp.manage.enabled" : "mcp.manage.disabled")}</span>
      </div>)}
    </div>
  </>;
}

function McpBody({ proposal }: { proposal: McpProposal }) {
  const { t } = useTranslation();
  return <>
    <div className={styles.emptyNote}>{t("mcp.approvalNote")}</div>
    <div className={styles.specRows}>
      <div className={styles.specRow}><span className={styles.specKey}>{t("mcp.server")}</span><span className={styles.specVal}>{proposal.serverName} · {proposal.serverUrl}</span></div>
      <div className={styles.specRow}><span className={styles.specKey}>{t("mcp.tool")}</span><span className={styles.specVal}>{proposal.tool}</span></div>
    </div>
    <pre className={styles.commandBlock}>{JSON.stringify(proposal.arguments, null, 2)}</pre>
  </>;
}

function GoogleSlidesCreateBody({ proposal }: { proposal: GoogleSlidesCreateProposal }) {
  const { t } = useTranslation();
  return (
    <>
      <div className={styles.emptyNote}>{t("ai.approval.googleSlidesCreateLead")}</div>
      {proposal.reusePresentationId && (
        <div className={styles.locatorWarn}>
          {t("ai.approval.googleSlidesReuseNotice", { id: proposal.reusePresentationId })}
        </div>
      )}
      <div className={styles.specRows}>
        <div className={styles.specRow}>
          <span className={styles.specKey}>{t("ai.approval.googleSlidesDeck")}</span>
          <span className={styles.specVal}>{proposal.title}</span>
        </div>
        {proposal.theme && (
          <div className={styles.specRow}>
            <span className={styles.specKey}>{t("ai.approval.googleSlidesTheme")}</span>
            <span className={styles.specVal}>
              {t(`ai.approval.googleSlidesThemes.${proposal.theme}`, { defaultValue: proposal.theme })}
            </span>
          </div>
        )}
        {proposal.sources && proposal.sources.length > 0 && (
          <div className={styles.specRow}>
            <span className={styles.specKey}>{t("ai.approval.googleSlidesSources")}</span>
            <span className={styles.specVal}>{proposal.sources.join(" · ")}</span>
          </div>
        )}
      </div>
      <div className={styles.gsOutlineList}>
        {proposal.slides.map((slide, idx) => (
          <div key={idx} className={styles.gsOutlineItem}>
            <div className={styles.gsOutlineHead}>
              <span className={styles.gsSlideNum}>
                {t("ai.approval.googleSlidesSlideLabel", { n: idx + 1 })}
              </span>
              <span className={styles.gsSlideTitle}>{slide.title}</span>
              {slide.layout && <span className={styles.gsLayoutTag}>{slide.layout}</span>}
            </div>
            {slide.subtitle && <div className={styles.gsSlideSubtitle}>{slide.subtitle}</div>}
            {slide.body && <div className={styles.gsSlideBody}>{slide.body}</div>}
            {slide.items && slide.items.length > 0 && (
              <div className={styles.gsItemsSummary}>
                {slide.items.map((it, itemIdx) => (
                  <div key={itemIdx} className={styles.gsItemChip}>
                    {it.value && <strong className={styles.gsItemValue}>{it.value}</strong>}
                    {it.heading && <span className={styles.gsItemHeading}>{it.heading}</span>}
                    {!it.value && !it.heading && it.body && (
                      <span className={styles.gsItemHeading}>{it.body.slice(0, 60)}</span>
                    )}
                  </div>
                ))}
              </div>
            )}
            {slide.table && (
              <div className={styles.gsSlideMeta}>
                {t("ai.approval.googleSlidesTableMeta", {
                  cols: slide.table.headers.length || (slide.table.rows[0]?.length ?? 0),
                  rows: slide.table.rows.length + (slide.table.headers.length ? 1 : 0),
                })}
                {slide.table.headers.length > 0 ? ` · ${slide.table.headers.join(" / ")}` : ""}
              </div>
            )}
            {slide.notes && (
              <div className={styles.gsSlideMeta}>
                {t("ai.approval.googleSlidesNotes")}: {slide.notes}
              </div>
            )}
          </div>
        ))}
      </div>
    </>
  );
}

function GoogleSlidesEditBody({ proposal }: { proposal: GoogleSlidesEditProposal }) {
  const { t } = useTranslation();
  return (
    <>
      {proposal.conflictNotice ? (
        <div className={styles.commandLeadWarn}>{proposal.conflictNotice}</div>
      ) : (
        <div className={styles.emptyNote}>{t("ai.approval.googleSlidesEditLead")}</div>
      )}
      <div className={styles.specRows}>
        <div className={styles.specRow}>
          <span className={styles.specKey}>{t("ai.approval.googleSlidesDeck")}</span>
          <span className={styles.specBody}>
            <span className={styles.specVal}>
              {proposal.presentationTitle}
              {proposal.boundRelativePath ? ` · ${proposal.boundRelativePath}` : ""}
            </span>
            <span className={styles.specSub}>
              {t("ai.approval.googleSlidesRevision")}: {proposal.revisionId}
            </span>
          </span>
        </div>
        <div className={styles.specRow}>
          <span className={styles.specKey}>URL</span>
          <button
            type="button"
            className={styles.gsOpenLink}
            onClick={() => void openUrl(proposal.editUrl).catch(() => {})}
          >
            <span>{t("ai.approval.googleSlidesOpenCloud")}</span>
            <ExternalLink size={11} />
          </button>
        </div>
      </div>
      <div className={styles.gsOutlineList}>
        {proposal.edits.map((ed, idx) => (
          <div key={`${ed.slideNumber}-${ed.elementId}-${idx}`} className={styles.gsOutlineItem}>
            <div className={styles.gsOutlineHead}>
              <span className={styles.gsSlideNum}>
                {t("ai.approval.googleSlidesSlideLabel", { n: ed.slideNumber })}
              </span>
              <span className={styles.gsLayoutTag}>{ed.elementKind}</span>
            </div>
            <div className={styles.gsDiffRow}>
              <span className={styles.gsDiffTag}>{t("ai.approval.googleSlidesOriginal")}</span>
              <span className={styles.gsDiffOld}>{ed.originalText || "—"}</span>
            </div>
            <div className={styles.gsDiffRow}>
              <span className={styles.gsDiffTag}>{t("ai.approval.googleSlidesProposed")}</span>
              <span className={styles.gsDiffNew}>{ed.newText || "—"}</span>
            </div>
          </div>
        ))}
      </div>
    </>
  );
}


/**
 * 「要不要让它跑」。这张卡是命令行工具**唯一**的防线，所以正文的第一件事是
 * 命令原文——等宽、不折行省略、横向可滚（shell-command-plan §1 不变量 2）；
 * 引导句说清它以作者的账户权限运行，「危险形状」命中时只在引导句前加一个
 * 告警词、给命令块一道色边，不整卡换色（§5 第二个张力：`git push` 也会命中）。
 * 下面两行是运行于哪里、用哪个 shell——后者也告诉作者助手写的是哪种语法。
 * 没有正文类的「本次都批准」（`isAutoApprovable("command")` 为假）；普通写命令
 * 可以像配图一样拿到只对当前运行生效的计数批次，危险命令永远逐条看。
 */
function CommandBody({ proposal }: { proposal: CommandProposal }) {
  const { t } = useTranslation();
  const danger = proposal.danger;
  const syntax = shellSyntax(proposal.shell) === "powershell" ? "PowerShell" : "POSIX";
  return (
    <>
      <div className={danger ? styles.commandLeadWarn : styles.emptyNote}>
        {danger && (
          <span className={styles.commandDangerWord}>
            {t(`ai.approval.commandDanger.${danger}`, { defaultValue: "看起来会删改或推送" })} ·{" "}
          </span>
        )}
        {t("ai.approval.commandLead", { defaultValue: "这条命令以你的账户权限运行，能做你在终端里能做的一切；批准即运行。" })}
      </div>
      <pre className={danger ? styles.commandBlockWarn : styles.commandBlock}>{proposal.command}</pre>
      <div className={styles.specRows}>
        <div className={styles.specRow}>
          <span className={styles.specKey}>{t("ai.approval.commandCwd", { defaultValue: "运行于" })}</span>
          <span className={styles.specBody}>
            <span className={styles.specVal}>{proposal.cwdLabel}</span>
            {proposal.compound && (
              <span className={styles.specSub}>
                {t("ai.approval.commandCompound", { defaultValue: "复合命令：含分隔、管道、重定向或替换，请整行读完" })}
              </span>
            )}
          </span>
        </div>
        <div className={styles.specRow}>
          <span className={styles.specKey}>{t("ai.approval.commandShell", { defaultValue: "用" })}</span>
          <span className={styles.specBody}>
            <span className={styles.specVal}>{shellLabel(proposal.shell)}</span>
            <span className={styles.specSub}>
              {t("ai.approval.commandShellSub", { syntax, defaultValue: "{{syntax}} 语法 · 标准输入已关闭，要交互的命令会立刻失败" })}
            </span>
          </span>
        </div>
      </div>
    </>
  );
}

/**
 * 「要不要花这笔钱」——和 `convert` 那张「已经转好了，看一眼再落盘」相反，这张卡
 * 出现时什么都还没跑（设计稿 02f 屏 1e）。四行按「是什么 → 花多少 → 去哪里 →
 * 落在哪」排；估价只有 WAV 算得出时长且模型行填了单价时才有数，否则虚线 + 一句
 * 「转写完成后按实际秒数计」。「去处」那句是隐私事实，陈述句、不加色、不进 tooltip。
 *
 * 说话人分离是**本次**的值：默认来自子代理里的偏好，作者在卡上改的只管这一次。
 * 直接写回 `proposal.diarization`——apply 读的就是这个对象，而不是这张卡的 state。
 */
function TranscribeBody({ proposal }: { proposal: TranscribeProposal }) {
  const { t } = useTranslation();
  const [dia, setDia] = useState(proposal.diarization);
  const video = isVideoExt(proposal.ext);
  const sizeLine = proposal.seconds !== null
    ? `${formatBytes(proposal.bytes)} · ${formatClock(proposal.seconds * 1000)}`
    : t("ai.approval.transcribeNoLength", { size: formatBytes(proposal.bytes), ext: proposal.ext, defaultValue: "{{size}} · {{ext}} 上传前算不出时长" });
  const estimate = proposal.estimate !== null && proposal.seconds !== null
    ? {
        v: `¥ ${proposal.estimate.toFixed(2)}`,
        sub: t("ai.approval.transcribeEstimateSub", {
          s: Math.round(proposal.seconds).toLocaleString(),
          p: proposal.pricePerSecond,
          defaultValue: "{{s}} 秒 × ¥{{p}} / 秒",
        }),
        dash: false,
      }
    : {
        v: t("ai.approval.transcribeEstimateUnknown", { defaultValue: "转写完成后按实际秒数计" }),
        sub: proposal.pricePerSecond === undefined
          ? t("ai.approval.transcribeNoPrice", { defaultValue: "模型行没填每秒单价 · 用量页记不了这笔钱" })
          : t("ai.approval.transcribeRate", { defaultValue: "约 ¥0.8 / 小时" }),
        dash: true,
      };
  const rows: { k: string; v: string; sub?: string; dash?: boolean }[] = [
    { k: t("ai.approval.transcribeFile", { defaultValue: "文件" }), v: proposal.sourceLabel, sub: sizeLine },
    ...(proposal.modelGroup ? [{
      k: t("ai.modelPicker.modelGroups"),
      v: proposal.modelGroup.name,
      sub: t("ai.approval.transcribeGroupPlan", { models: proposal.modelGroup.candidates.map(({ name }) => name).join(" → ") }),
    }] : []),
    { k: t("ai.approval.transcribeEstimate", { defaultValue: "估价" }), ...estimate },
    {
      k: t("ai.approval.transcribeGoesTo", { defaultValue: "去处" }),
      v: proposal.sync
        ? t("ai.approval.transcribeGoesToSync", { defaultValue: "随请求直接发给千问同步识别模型，不经临时存储。" })
        : video
        ? t("ai.approval.transcribeGoesToVideo", { defaultValue: "上传到阿里云临时存储（会抽取音轨），48 小时后自动清理。由千问录音文件识别模型处理。" })
        : t("ai.approval.transcribeGoesToText", { defaultValue: "上传到阿里云临时存储，48 小时后自动清理。由千问录音文件识别模型处理。" }),
    },
    {
      k: t("ai.approval.transcribeWrites", { defaultValue: "写到" }),
      v: projectRelative(proposal.path),
      sub: t("ai.approval.transcribeWritesSub", { defaultValue: "已有同名则加序号" }),
    },
  ];
  return (
    <>
      <div className={styles.emptyNote}>
        {proposal.sync
          ? t("ai.approval.transcribeLeadSync", { defaultValue: "这一步会把文件发给识别模型并按秒计费。" })
          : t("ai.approval.transcribeLead", { defaultValue: "这一步会上传文件并按秒计费；任务提交后不能取消。" })}
      </div>
      <div className={styles.specRows}>
        {rows.map((r) => (
          <div key={r.k} className={styles.specRow}>
            <span className={styles.specKey}>{r.k}</span>
            <span className={styles.specBody}>
              <span className={r.dash ? styles.specValDash : styles.specVal}>{r.v}</span>
              {r.sub && <span className={styles.specSub}>{r.sub}</span>}
            </span>
          </div>
        ))}
        {proposal.sync ? (
          // The synchronous endpoint returns one plain string: a diarization
          // switch here would be a choice with no effect.
          <div className={styles.specRow}>
            <span className={styles.specKey}>{t("ai.approval.transcribeThisRun", { defaultValue: "本次" })}</span>
            <span className={styles.specBody}>
              <span className={styles.specVal}>{t("ai.approval.transcribeSyncPlain", { defaultValue: "整段纯文字" })}</span>
              <span className={styles.specSub}>
                {t("ai.approval.transcribeSyncPlainSub", { defaultValue: "同步识别不给时间戳和说话人 · 需要它们请在子代理里绑定录音文件识别模型" })}
              </span>
            </span>
          </div>
        ) : (
        <label className={styles.specRow}>
          <span className={styles.specKey}>{t("ai.approval.transcribeThisRun", { defaultValue: "本次" })}</span>
          <span className={styles.specBody}>
            <span className={styles.specToggleLine}>
              <input
                type="checkbox"
                checked={dia}
                onChange={(e) => {
                  proposal.diarization = e.target.checked;
                  setDia(e.target.checked);
                }}
              />
              <span className={styles.specVal}>{t("ai.approval.transcribeDiarization", { defaultValue: "说话人分离" })}</span>
            </span>
            <span className={styles.specSub}>
              {t("ai.approval.transcribeDiarizationSrc", { defaultValue: "默认来自 子代理 → 音频转写 · 只改这一次 · 开了多约 2 秒，多一列「说话人 N」" })}
            </span>
          </span>
        </label>
        )}
      </div>
    </>
  );
}

function ProposalIcon({ kind, className }: { kind: Proposal["kind"]; className: string }) {
  switch (kind) {
    case "create":
    case "loreStep":
      return <FilePlus2 size={13} strokeWidth={1.8} className={className} aria-hidden />;
    case "delete":
      return <Trash2 size={13} strokeWidth={1.8} className={className} aria-hidden />;
    case "move":
    case "copy":
      return <FolderInput size={13} strokeWidth={1.8} className={className} aria-hidden />;
    case "command":
      return <Terminal size={13} strokeWidth={1.8} className={className} aria-hidden />;
    case "transcribe":
      return <Mic size={13} strokeWidth={1.8} className={className} aria-hidden />;
    case "illustrate":
      return <Sparkles size={13} strokeWidth={1.8} className={className} aria-hidden />;
    case "docx":
    case "convert":
      return <FileText size={13} strokeWidth={1.8} className={className} aria-hidden />;
    case "xlsx":
      return <Table2 size={13} strokeWidth={1.8} className={className} aria-hidden />;
    case "pptx":
    case "googleSlidesCreate":
    case "googleSlidesEdit":
      return <Presentation size={13} strokeWidth={1.8} className={className} aria-hidden />;
    case "mcp":
    case "mcpSettings":
      return <Wrench size={13} strokeWidth={1.8} className={className} aria-hidden />;
    default:
      return <FilePenLine size={13} strokeWidth={1.8} className={className} aria-hidden />;
  }
}

export function ApprovalCard({ item }: { item: PendingApproval }) {
  const { t } = useTranslation();
  const terms = useTerms();
  const { approve, reject, enableAutoApprove, grantAppendPath, grantIllustrations, grantCommands, grantMcpServer } = useAgentStore();
  const [rejectReason, setRejectReason] = useState("");
  const [deciding, setDeciding] = useState(false);
  /** How many follow-up pictures or commands 批准并连批 covers. */
  const [batchCount, setBatchCount] = useState(3);

  const cardRef = useRef<HTMLDivElement>(null);
  const narrow = useNarrow(cardRef, NARROW_CARD);
  /** Whether the folded-away windows are showing (edit cards only). */
  const [expanded, setExpanded] = useState(false);

  const { proposal, autoApproveKey } = item;
  const fileName = proposal.kind === "googleSlidesCreate"
    ? proposal.title
    : proposal.kind === "googleSlidesEdit"
      ? (proposal.boundRelativePath ? baseName(proposal.boundRelativePath) : proposal.presentationTitle)
      : baseName(proposal.path) || proposal.path;
  const scale = headerScale(proposal, t);

  // Built once for the whole card: the header's numbers, the body's windows and
  // the footer's buttons are three readings of the same model, and computing it
  // three times is how they would come to disagree.
  const editProposal = proposal.kind === "edit" ? proposal : null;
  const editModel = useMemo(
    () =>
      editProposal
        ? editWindows(editProposal.find, editProposal.replace, editAnchors(editProposal), {
            context: narrow ? 1 : 2,
            maxWindows: expanded
              ? Number.MAX_SAFE_INTEGER
              : narrow
                ? WINDOWS_NARROW
                : WINDOWS_WIDE,
          })
        : null,
    [editProposal, narrow, expanded],
  );
  const editView: EditView | null = editModel
    ? { model: editModel, narrow, expanded, onExpand: setExpanded }
    : null;
  /** An edit whose replacement is the text it replaces: nothing to authorise. */
  const nothingToDo = editModel?.empty ?? false;
  // Absent on a surface that cannot hold a grant, and never offered for the
  // two kinds a grant may not cover — so 删除 and 配图 cards simply don't grow
  // a third button, which needs no explaining.
  // A card with nothing to authorise does not offer a standing grant either:
  // "approve everything like this" means nothing when this one is a no-op.
  const canGrant = autoApproveKey !== undefined && isAutoApprovable(proposal.kind) && !nothingToDo;
  const canLocate = proposal.kind === "edit" || proposal.kind === "rewrite" || proposal.kind === "append"
    || proposal.kind === "insert";
  const handleLocate = async () => {
    if (!canLocate) return;
    const line = proposal.kind === "edit"
      ? (editAnchors(proposal)[0]?.line ?? 1)
      : proposal.kind === "insert"
        ? (proposal.insertions[0]?.line ?? 1)
        : 1;
    const app = useAppStore.getState();
    const leavingWide = app.aiCompanionMode === "wide";
    if (leavingWide) app.setAiCompanionMode("docked");
    app.setMainView("editor");
    const editor = useEditorStore.getState();
    if (editor.viewMode === "preview") editor.setViewMode("editor");
    const project = useProjectStore.getState();
    const switching = !isSamePath(editor.filePath, proposal.path);
    project.setActiveFilePath(proposal.path);
    if (switching) {
      const settled = await whenFocusSettles(proposal.path);
      if (!settled) return;
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      if (!isSamePath(useEditorStore.getState().filePath, proposal.path)) return;
    } else if (leavingWide) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      if (!isSamePath(useEditorStore.getState().filePath, proposal.path)) return;
    }
    useEditorStore.getState().jumpToLine(line);
  };

  return (
    <div ref={cardRef} className={nothingToDo ? `${styles.card} ${styles.cardQuiet}` : styles.card}>
      <div className={styles.header}>
        <ProposalIcon kind={proposal.kind} className={styles.headerIcon} />
        <span className={styles.headerTitle}>{headerTitle(proposal, t, terms)}</span>
        <span className={styles.headerFile} title={proposal.path}>
          {fileName}
          {narrow && scale ? ` · ${scale}` : ""}
        </span>
        {editModel && proposal.kind === "edit" ? (
          <EditMeta proposal={proposal} model={editModel} narrow={narrow} />
        ) : proposal.kind === "rewrite" ? (
          <RewriteMeta proposal={proposal} narrow={narrow} />
        ) : proposal.kind === "delete" ? (
          <DeleteMeta proposal={proposal} narrow={narrow} />
        ) : proposal.kind === "loreStep" ? (
          <LoreStepMeta proposal={proposal} narrow={narrow} />
        ) : (
          <span className={styles.headerDelta}>{headerMeta(proposal, t)}</span>
        )}
        <span className={styles.statusTag}>
          {nothingToDo
            ? t("ai.approval.statusSkip", { defaultValue: "无改动" })
            : t("ai.approval.statusPending", { defaultValue: "待确认" })}
        </span>
      </div>

      <div className={styles.body}>
        {proposal.reason && <div className={styles.reason}>{proposal.reason}</div>}
        <ProposalBody proposal={proposal} edit={editView} narrow={narrow} />
      </div>

      <div className={styles.footer}>
        <div className={styles.footerTop}>
          {canLocate && (
            <button
              type="button"
              className={styles.btnLocate}
              onClick={handleLocate}
              disabled={deciding}
              title={proposal.path}
            >
              <MapPin size={12} strokeWidth={1.8} />
              <span>{t("ai.approval.locateParagraph", { defaultValue: "定位段落" })}</span>
            </button>
          )}
          {proposal.fromWriter && (
            <span className={styles.verbatim}>{t("ai.approval.verbatimFromWriter")}</span>
          )}
          <input
            className={styles.rejectInput}
            value={rejectReason}
            onChange={(e) => setRejectReason(e.target.value)}
            placeholder={t("ai.approval.rejectPlaceholder")}
            disabled={deciding}
          />
        </div>
        <div className={styles.footerBtns}>
        <button
          className={styles.btnReject}
          onClick={() => { setDeciding(true); reject(proposal.id, rejectReason.trim() || undefined); }}
          disabled={deciding}
        >
          {proposal.kind === "loreStep" ? t("ai.approval.loreStep.skip") : t("ai.approval.reject")}
        </button>
        {proposal.kind === "mcp" && autoApproveKey !== undefined && proposal.serverTools && (
          <button
            className={styles.btnApproveAlways}
            onClick={() => {
              setDeciding(true);
              grantMcpServer(autoApproveKey, proposal);
              void approve(proposal.id);
            }}
            disabled={deciding}
            title={t("mcp.allowSessionHint", { server: proposal.serverName })}
          >
            {t(autoApproveScope(autoApproveKey) === "session" ? "mcp.allowSession" : "mcp.allowRun")}
          </button>
        )}
        {/* Building one deliverable is a dozen appends to the same file, and a
            dozen identical cards is how an author learns to stop reading them.
            Narrower than 本次都批准 on both axes — this file, appends only —
            so the click that ends the noise is not also a blanket write grant. */}
        {proposal.kind === "append" && autoApproveKey !== undefined && (
          <button
            className={styles.btnApproveAlways}
            onClick={() => {
              setDeciding(true);
              grantAppendPath(autoApproveKey, proposal.path);
              void approve(proposal.id);
            }}
            disabled={deciding}
            title={t("ai.approval.appendAlwaysHint", {
              defaultValue: "之后追加到这个文件都直接应用，其它改动照常询问",
            })}
          >
            {t("ai.approval.appendAlways", { defaultValue: "本文件都追加" })}
          </button>
        )}
        {/* Read commands never reach a card. An ordinary write can grant a
            small counted batch for this run, mirroring image generation; a
            dangerous-looking write never offers this control and never rides
            an existing batch. */}
        {proposal.kind === "command" && autoApproveKey !== undefined && canGrantCommand(proposal) && (
          <div className={styles.batchGroup}>
            <Select
              className={styles.batchCount}
              value={String(batchCount)}
              onChange={(v) => setBatchCount(parseInt(v, 10))}
              disabled={deciding}
              ariaLabel={t("ai.approval.commandBatchCount", { defaultValue: "连批命令数" })}
              options={Array.from({ length: COMMAND_GRANT_MAX }, (_, i) => ({
                value: String(i + 1),
                label: String(i + 1),
              }))}
            />
            <button
              className={styles.btnApproveAlways}
              onClick={() => {
                setDeciding(true);
                grantCommands(autoApproveKey, item.runId, batchCount);
                void approve(proposal.id);
              }}
              disabled={deciding}
              title={t("ai.approval.commandBatchHint", {
                n: batchCount,
                defaultValue: "接下来 {{n}} 条非危险的单条写命令不再逐条询问；含分隔、管道、重定向或看起来危险的仍会出卡。本轮结束或次数用完即恢复审批",
              })}
            >
              {t("ai.approval.commandBatch", { n: batchCount, defaultValue: "批准并连批 {{n}} 条" })}
            </button>
          </div>
        )}
        {/* 始终允许（shell-command-plan §3.8）：写进设置里的免审批命令，不是这次
            运行的授权——所以不要求 autoApproveKey，也不随运行结束失效。只在
            加进去之后这一行本身就能免审时出现（allowPrograms 建卡时算好）；
            程序名等宽嵌在句子里，和「本文件都追加」是同一族的带参数授权。 */}
        {proposal.kind === "command" && proposal.allowPrograms && proposal.allowPrograms.length > 0 && (
          <button
            className={`${styles.btnApproveAlways} ${styles.btnAllowProgram}`}
            onClick={() => {
              setDeciding(true);
              addCliAllowedAll(proposal.allowPrograms ?? []);
              void approve(proposal.id);
            }}
            disabled={deciding}
            title={t("ai.approval.commandAllowHint", {
              programs: proposal.allowPrograms.join(" · "),
              defaultValue: "之后只由 {{programs}} 和只读命令组成的命令（含 && || ; | 串起来的）不再询问；看起来危险、带重定向或指向项目外的仍会出卡。可在 设置 → 实验室 → 命令行 移除",
            })}
          >
            {t("ai.approval.commandAllow", { defaultValue: "始终允许" })}{" "}
            <span className={styles.allowProgramName}>{proposal.allowPrograms.join(" · ")}</span>
          </button>
        )}
        {/* The counted grant an illustrate card gets INSTEAD of 本次都批准:
            approving a picture spends money, so the author authorises an
            amount — the next N pictures of this run — never a mode. */}
        {proposal.kind === "illustrate" && autoApproveKey !== undefined && (
          <div className={styles.batchGroup}>
            <Select
              className={styles.batchCount}
              value={String(batchCount)}
              onChange={(v) => setBatchCount(parseInt(v, 10))}
              disabled={deciding}
              ariaLabel={t("ai.approval.illustrateBatchCount", { defaultValue: "连批张数" })}
              options={Array.from({ length: ILLUSTRATE_GRANT_MAX }, (_, i) => ({
                value: String(i + 1),
                label: String(i + 1),
              }))}
            />
            <button
              className={styles.btnApproveAlways}
              onClick={() => {
                setDeciding(true);
                grantIllustrations(autoApproveKey, item.runId, batchCount);
                void approve(proposal.id);
              }}
              disabled={deciding}
              title={t("ai.approval.illustrateBatchHint", {
                defaultValue: "接下来 {{n}} 张配图不再逐张询问（每张仍会计费）；本轮结束或次数用完即恢复审批",
                n: batchCount,
              })}
            >
              {t("ai.approval.illustrateBatch", { defaultValue: "批准并连批 {{n}} 张", n: batchCount })}
            </button>
          </div>
        )}
        {canGrant && (
          <button
            className={styles.btnApproveAlways}
            onClick={() => {
              setDeciding(true);
              enableAutoApprove(autoApproveKey, "proposals");
              void approve(proposal.id);
            }}
            disabled={deciding}
          >
            {autoApproveScope(autoApproveKey) === "session"
              ? t("ai.approval.approveAlways", { defaultValue: "本次对话都批准" })
              : t("ai.approval.approveAlwaysRun", { defaultValue: "本次任务都批准" })}
          </button>
        )}
        <button
          className={nothingToDo ? styles.btnSkip : styles.btnApprove}
          onClick={() => { setDeciding(true); void approve(proposal.id); }}
          disabled={deciding}
        >
          {nothingToDo
            ? t("ai.approval.skip")
            : proposal.kind === "transcribe"
              ? t("ai.approval.approveTranscribe", { defaultValue: "批准并转写" })
              : proposal.kind === "command"
                ? t("ai.approval.approveCommand", { defaultValue: "批准并运行" })
                : proposal.kind === "googleSlidesCreate"
                  ? t("ai.approval.approveGoogleSlidesCreate")
                  : proposal.kind === "googleSlidesEdit"
                    ? t(
                        proposal.conflictNotice
                          ? "ai.approval.reconfirmGoogleSlidesEdit"
                          : "ai.approval.approveGoogleSlidesEdit",
                      )
                    : t("ai.approval.approve")}
        </button>
        </div>
      </div>
    </div>
  );
}
