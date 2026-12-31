import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { ArrowRight, ChevronDown, ChevronRight } from "lucide-react";
import { renderMarkdown } from "../../lib/fs/markdown";
import { isHtmlPath } from "../../lib/fs/images";
import { HtmlFrame } from "../editor/HtmlPreview";
import type {
  AppendProposal,
  CreateProposal,
  DeleteProposal,
  EditProposal,
  InsertProposal,
  RewriteProposal,
  IllustrateProposal,
  MoveProposal,
} from "../../lib/agent/registry";
import type { EditMatch } from "../../lib/agent/editApply";
import { useImageDataUrl, useImageThumbnails } from "../lore/useImageDataUrl";
import { type EditWindows, type WindowRow } from "../../lib/diff/windows";
import { rewriteWindows, type BlockChangeKind, type RewriteWindows } from "../../lib/diff/blocks";
import { BlockWindows } from "./BlockWindows";
import { modifiedLabel } from "../../lib/fs/modified";
import { ChangeWindows, WindowRows } from "./ChangeWindows";
import { useTerms } from "../../stores/projectStore";
import styles from "./ApprovalCard.module.css";
import { dirName } from "../../lib/paths";
import {
  WINDOWS_NARROW,
  WINDOWS_WIDE,
  CLIP_CHARS,
  projectRelative,
  DELETE_LINES_SHOWN,
  DELETE_ROWS_SHOWN,
} from "./approvalSummary";

/** Everything the edit card's frame and body share, computed once per render. */
export interface EditView {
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
export function editAnchors(proposal: EditProposal): EditMatch[] {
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
export function EditBody({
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
export function RewriteBody({ proposal, narrow }: { proposal: RewriteProposal; narrow: boolean }) {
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
export function CreateBody({ proposal }: { proposal: CreateProposal }) {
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
export function MoveBody({ proposal }: { proposal: MoveProposal }) {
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
 * A deletion the author can recognise (设计稿 02h 1c).
 *
 * What this replaced said 「3 042 字」 and nothing else — a number, and a
 * request to authorise it. The opening lines are what tells an author *which*
 * draft this is, and the backlink line is the only fact on the card that stops
 * being knowable the moment the file is gone: afterwards those links are
 * simply broken, and nobody remembers they were whole.
 */
export function DeleteBody({ proposal, narrow }: { proposal: DeleteProposal; narrow: boolean }) {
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
export function IllustrateBody({ proposal }: { proposal: IllustrateProposal }) {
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
export function AppendBody({ proposal }: { proposal: AppendProposal }) {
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
export function InsertBody({ proposal, narrow }: { proposal: InsertProposal; narrow: boolean }) {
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
