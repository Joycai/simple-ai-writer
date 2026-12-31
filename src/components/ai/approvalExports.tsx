import { Fragment, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { ArrowRight, ExternalLink } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { renderMarkdown } from "../../lib/fs/markdown";
import type {
  CopyProposal,
  PptxProposal,
  DocxProposal,
  XlsxProposal,
  ConvertProposal,
  GoogleSlidesCreateProposal,
  GoogleSlidesEditProposal,
} from "../../lib/agent/registry";
import { groupLint } from "../../lib/pptx/lint";
import styles from "./ApprovalCard.module.css";
import { projectRelative } from "./approvalSummary";

/**
 * Page → deck. Both ends and nothing else: the content is a page the author
 * already has and has already seen previewed, so re-rendering it on the card
 * would ask them to review the same thing twice. What is new is that a file
 * appears — so the card says which file, from what.
 */
/** Lines named per rule on the pptx card before the rest are counted. */
const LINT_LINES_SHOWN = 4;

export function PptxBody({ proposal }: { proposal: PptxProposal }) {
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
export function DocxBody({ proposal }: { proposal: DocxProposal }) {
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
export function XlsxBody({ proposal }: { proposal: XlsxProposal }) {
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
export function CopyBody({ proposal }: { proposal: CopyProposal }) {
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
export function ConvertBody({ proposal }: { proposal: ConvertProposal }) {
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

export function GoogleSlidesCreateBody({ proposal }: { proposal: GoogleSlidesCreateProposal }) {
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

export function GoogleSlidesEditBody({ proposal }: { proposal: GoogleSlidesEditProposal }) {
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
