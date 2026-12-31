import type { Proposal } from "./registry";
import { formatLintFindings } from "../pptx/lint";
import { isSamePath } from "../paths";
import type { ProposalApplyDeps, ApplyOutcome } from "./proposalApply";

export async function applyGoogleSlides(
  proposal: Extract<Proposal, { kind: "googleSlidesCreate" | "googleSlidesEdit" }>,
  deps: ProposalApplyDeps,
  signal?: AbortSignal,
): Promise<ApplyOutcome> {
  const slides = await import("../googleSlides");
  if (!slides.isGoogleSlidesEnabled()) {
    throw new Error("Google Slides lab integration is disabled.");
  }
  if (!slides.isGoogleSlidesAuthorized()) {
    throw new Error("Google account is not connected.");
  }
  if (proposal.kind === "googleSlidesCreate") {
    const root = deps.projectPath();
    if (!root) {
      throw new Error("Open a project before creating a Google Slides presentation.");
    }
    const created = await slides.createPresentationWithSlides({
      projectPath: root,
      title: proposal.title,
      theme: proposal.theme,
      slides: proposal.slides,
      requestKey: proposal.requestKey,
      existingPresentationId: proposal.reusePresentationId,
      signal,
    });
    return {
      report: [
        `Created Google Slides presentation "${created.title}" (${created.slides} slide(s))${created.reusedPresentation ? " — reused existing unpopulated deck ID" : ""}.`,
        `presentation_id: ${created.presentationId}`,
        `edit_url: ${created.editUrl}`,
        `revision_id: ${created.revisionId}`,
      ].join("\n"),
    };
  }
  try {
    const updated = await slides.updateSlideElements({
      presentationId: proposal.presentationId,
      requiredRevisionId: proposal.revisionId,
      updates: proposal.edits.map((e) => ({
        slideNumber: e.slideNumber,
        elementId: e.elementId,
        originalText: e.originalText,
        newText: e.newText,
      })),
      signal,
    });
    return {
      report: [
        `Updated ${updated.updatedCount} element(s) in Google Slides "${proposal.presentationTitle}".`,
        `presentation_id: ${updated.presentationId}`,
        `edit_url: ${updated.editUrl}`,
        `revision_id: ${updated.revisionId}`,
      ].join("\n"),
    };
  } catch (err) {
    if (slides.isGoogleSlidesError(err, "revision_conflict")) {
      throw new Error(`GOOGLE_SLIDES_REVISION_CONFLICT: ${err.message}`);
    }
    throw err;
  }
}

export async function applyConversion(
  proposal: Extract<Proposal, { kind: "convert" }>,
  deps: ProposalApplyDeps,
): Promise<ApplyOutcome> {
  // The conversion already ran when the card was raised; this copies that
  // exact entry out of the cache beside the source (lib/import/materialize).
  const { materializeConversion } = await import("../import/materialize");
  const landed = await materializeConversion(proposal.sourcePath, proposal.cacheDir);
  // Written with the raw file writer — the tree needs telling.
  await deps.refreshFileTree();
  return {
    resultPath: landed,
    report: [
      `Converted ${proposal.sourcePath} to ${landed} (${proposal.chars} characters; the original is untouched).`,
      proposal.pictures > 0
        ? `${proposal.pictures} picture(s) extracted to the document's assets/ folder, linked from the text.`
        : "",
      proposal.scanned
        ? "NOTE: this PDF had no text layer (a scan), so the document holds page pictures and no text. Say so to the author."
        : "",
    ].filter(Boolean).join("\n"),
  };
}

export async function applyPptx(
  proposal: Extract<Proposal, { kind: "pptx" }>,
  deps: ProposalApplyDeps,
  signal?: AbortSignal,
): Promise<ApplyOutcome> {
  if (proposal.format === "native") {
    const { isPptxExportEnabled } = await import("../pptx/flag");
    if (!isPptxExportEnabled()) throw new Error("PPTX export is disabled. Enable it and request a new export.");
    const project = deps.projectPath();
    if (!project) throw new Error("Open the original project before exporting.");
    if (isSamePath(deps.activeFilePath(), proposal.sourcePath)) await deps.editor().saveNow();
    const { applyNativePptx } = await import("../pptx/native/approval");
    const backup = await applyNativePptx(project, proposal.sourcePath, proposal.path, proposal.native, signal);
    await deps.refreshFileTree();
    return { resultPath: proposal.path, report: [
      `Exported ${proposal.slides} native slide(s) to ${proposal.path}.`,
      `Theme: ${proposal.native.theme}. Required fonts: ${proposal.native.fonts.latin}, ${proposal.native.fonts.cjk}.`,
      "Tell the author: fonts are not embedded; recipient fonts and PowerPoint layout may differ. Browser preflight does not verify Office rendering.",
      backup ? `Previous file backed up to ${backup}.` : "",
    ].filter(Boolean).join("\n") };
  }
  // Applied here rather than in the tool for the same reason `illustrate`
  // is: the work needs something the tool loop does not have. There it was
  // the author's money; here it is a DOM — the page has to be laid out by
  // a real browser before anything can be measured (lib/pptx).
  const { exportHtmlToPptx } = await import("../pptx");
  const outcome = await exportHtmlToPptx(proposal.sourcePath, proposal.path);
  // The deck is written with the raw byte writer, which the file tree knows
  // nothing about — without this the new file is invisible until something
  // else refreshes.
  await deps.refreshFileTree();
  return {
    resultPath: outcome.path,
    report: [
      `Exported ${outcome.slides} slide(s) to ${outcome.path}.`,
      outcome.degraded.length
        ? `These did not carry across faithfully — tell the author:\n- ${outcome.degraded.join("\n- ")}`
        : "",
      // Two lists, two kinds of fact: the one above is what the conversion
      // *measured* and degraded; this one is what the source said before
      // anything was rendered — the ::before bullets the harvester never
      // saw. Only both together are the whole account.
      formatLintFindings(proposal.lint),
    ].filter(Boolean).join("\n"),
  };
}

export async function applyDocx(
  proposal: Extract<Proposal, { kind: "docx" }>,
  deps: ProposalApplyDeps,
): Promise<ApplyOutcome> {
  // Same reason as the pptx case: the work needs something the tool loop
  // does not have — here it is a 1 MB library that must stay out of the
  // startup bundle, and a binary write.
  const { exportMarkdownToDocx } = await import("../docx");
  // Measured around the conversion alone — the card reports how long *this*
  // took, and the author's decision time is not part of that.
  const startedAt = performance.now();
  const outcome = await exportMarkdownToDocx(proposal.sourcePath, proposal.format, proposal.path);
  const ms = Math.round(performance.now() - startedAt);
  // Written with the raw byte writer, which the file tree knows nothing
  // about — without this the new file is invisible until something else
  // refreshes.
  await deps.refreshFileTree();
  return {
    resultPath: outcome.path,
    exportSummary: {
      path: outcome.path,
      blocks: outcome.blocks,
      ms,
      // 「默认格式（手稿）」/「预设：公文（改了 2 项）」。默认那一套要带上它
      // 的名字——「默认格式」四个字不说是哪一套；点名的预设名字已经在里面了，
      // 再挂一句「内置 · 未改动」只是噪音（设计稿 05f 屏 1k）。
      formatLine: proposal.originLabel
        + (proposal.originKind === "default" && proposal.originNote ? `（${proposal.originNote}）` : "")
        + (proposal.changed?.length ? `（改了 ${proposal.changed.length} 项）` : ""),
      degraded: outcome.degraded,
    },
    report: [
      // The card's origin line is deliberately short — the preset name and
      // the override count sit beside it as a note and a chip. The model
      // has neither, so the sentence it gets says all three.
      `Exported ${outcome.blocks} block(s) to ${outcome.path}, laid out by ${proposal.originLabel}`
        + (proposal.originNote ? ` (${proposal.originNote})` : "")
        + (proposal.changed?.length
          ? `, with ${proposal.changed.length} field(s) changed just for this run: `
            + proposal.changed.map((c) => `${c.label} ${c.from} → ${c.to}`).join("; ")
          : "")
        + ".",
      outcome.degraded.length
        ? `These fell back to a simpler form — state them plainly to the author, they are facts rather than errors:\n- ${outcome.degraded.join("\n- ")}`
        : "Nothing degraded.",
      // Naming it here is the only way the assistant knows not to promise a
      // preview that matches the author's screen.
      proposal.missingFonts.length
        ? `NOTE: ${proposal.missingFonts.join("、")} is not installed on this machine. The file is still correct — it will render properly wherever the font exists — but the author's own preview will substitute it.`
        : "",
    ].filter(Boolean).join("\n"),
  };
}

export async function applyXlsx(
  proposal: Extract<Proposal, { kind: "xlsx" }>,
  deps: ProposalApplyDeps,
): Promise<ApplyOutcome> {
  // Unlike the two above, nothing is converted here: the workbook was built
  // when the card was raised, so this step only turns the approved grid
  // into bytes (lib/xlsx/write.ts) and puts them on disk.
  const { writeWorkbook } = await import("../xlsx");
  await writeWorkbook(proposal.sheets, proposal.path);
  // Written with the raw byte writer, which the file tree knows nothing
  // about — without this the new file is invisible until something else
  // refreshes.
  await deps.refreshFileTree();
  const cells = proposal.summaries.reduce(
    (acc, s) => ({
      numbers: acc.numbers + s.numbers,
      dates: acc.dates + s.dates,
      formulas: acc.formulas + s.formulas,
    }),
    { numbers: 0, dates: 0, formulas: 0 },
  );
  return {
    resultPath: proposal.path,
    report: [
      `Exported ${proposal.summaries.length} sheet(s) to ${proposal.path}: ${proposal.summaries
        .map((s) => `"${s.name}" ${s.rows}×${s.cols}`)
        .join(", ")}.`,
      `Typed cells: ${cells.numbers} number(s), ${cells.dates} date(s), ${cells.formulas} formula(s). Everything else is text.`,
      proposal.skipped.length
        ? `These are in the document but not in the workbook — a worksheet has nowhere to put them. State them plainly to the author:\n- ${proposal.skipped.join("\n- ")}`
        : "",
      // Without this the assistant promises a total the author will not see
      // until they open the file in a real spreadsheet app.
      cells.formulas > 0
        ? "NOTE: formulas are written without a cached result, so Excel and LibreOffice compute them on open; a preview that only reads stored values may show those cells blank until then."
        : "",
    ].filter(Boolean).join("\n"),
  };
}
