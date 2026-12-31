import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { DeleteProposal, EditProposal, RewriteProposal, LoreStepProposal, Proposal } from "../../lib/agent/registry";
import { formatBytes } from "../../lib/asr";
import { type EditWindows } from "../../lib/diff/windows";
import { rewriteWindows } from "../../lib/diff/blocks";
import { BlockWindows } from "./BlockWindows";
import { useProjectStore } from "../../stores/projectStore";
import type { ResolvedTerms } from "../../lib/profile";
import styles from "./ApprovalCard.module.css";
import { projectRelative as projectRel, toPosixPath } from "../../lib/paths";

/** Above this, a new chapter's preview is clipped behind a toggle. */
export const CLIP_CHARS = 600;

/** Opening lines of a file its deletion card shows before the count stands in. */
export const DELETE_LINES_SHOWN = 3;

/** Files a folder's deletion card names before it says "and N more" (设计稿 1c). */
export const DELETE_ROWS_SHOWN = 8;

/**
 * Card width at which the rail's degradations take over (设计稿 02h 1k).
 *
 * Measured on the card, not the window: the same card is 1100 wide in the
 * drawer and 240 in the rail, and a media query cannot tell those apart.
 */
export const NARROW_CARD = 480;

/** Windows drawn at each width before the rest fold into a sentence (1z A). */
export const WINDOWS_WIDE = 6;
export const WINDOWS_NARROW = 2;

/** Drop the project prefix — the author knows which project they are in. */
export function projectRelative(path: string): string {
  const root = useProjectStore.getState().projectPath;
  return (root ? projectRel(root, path) : null) ?? toPosixPath(path);
}

/** Card title — what the author is being asked to authorise. */
export function headerTitle(proposal: Proposal, t: TFunction, terms: ResolvedTerms): string {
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
export function headerMeta(proposal: Proposal, t: TFunction): string {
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
export function headerScale(proposal: Proposal, t: TFunction): string | null {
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

export function EditMeta({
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
export function RewriteMeta({ proposal, narrow }: { proposal: RewriteProposal; narrow: boolean }) {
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
export function DeleteMeta({ proposal, narrow }: { proposal: DeleteProposal; narrow: boolean }) {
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
export function LoreStepMeta({ proposal, narrow }: { proposal: LoreStepProposal; narrow: boolean }) {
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
export function LoreStepBody({ proposal, narrow }: { proposal: LoreStepProposal; narrow: boolean }) {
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
