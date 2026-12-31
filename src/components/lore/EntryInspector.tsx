import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUpRight, FolderOpen, ExternalLink, FileText, Trash2, Check, Layers, EyeOff } from "lucide-react";
import {
  type CategoryId,
  type FacetBlock,
  type LoreEntity,
  type LoreFacet,
  buildFacetBlocks,
  assignableCategories,
  inScope,
  facetSections,
  slotCoverage,
} from "../../lib/lore";
import { categoryLabel, slotLabel } from "../../lib/profile";
import { useProjectStore } from "../../stores/projectStore";
import { useLoreStore } from "../../stores/loreStore";
import { publishLoreChanges } from "../../lib/lore/stateGroups";
import { readFile } from "../../lib/fs/fileio";
import cs from "./collections/collections.module.css";
import { FacetImageThumbnails } from "./FacetImageLinks";
import { Select } from "../common/Select";
import styles from "./LoreDetail.module.css";

interface EntryInspectorProps {
  entry: {
    entity: LoreEntity;
    refresh: () => Promise<void>;
    contentLoaded: boolean;
    contentLoadFailed: boolean;
    dCategory: string;
    setDCategory: React.Dispatch<React.SetStateAction<string>>;
    coverage: ReturnType<typeof slotCoverage>;
  };
  actions: {
    busy: boolean;
    setBusy: React.Dispatch<React.SetStateAction<boolean>>;
    openInEditor: () => void;
    reveal: () => Promise<void>;
    requestDiscard: (action: () => void) => void;
    openDetail: (dirPath: string | null, editing?: boolean) => void;
    setShowSplit: React.Dispatch<React.SetStateAction<boolean>>;
  };
  facets: {
    facetRows: React.RefObject<Map<string, HTMLDivElement>>;
    setFacetModal: React.Dispatch<React.SetStateAction<{ file: string | null; slot?: string | null; } | null>>;
    openFileInEditor: (filename: string) => void;
    imageDataUrls: Record<string, string>;
    setPreviewIndex: React.Dispatch<React.SetStateAction<number | null>>;
    sections: ReturnType<typeof facetSections>;
  };
  groups: {
    cols: string[];
    setAssignAnchor: React.Dispatch<React.SetStateAction<{ x: number; y: number; } | null>>;
    collections: string[];
    collectionCounts: Map<string, number>;
    fileIntoCollections: ReturnType<typeof useProjectStore.getState>["fileIntoCollections"];
    scope: ReturnType<typeof useLoreStore.getState>["scope"];
    setShowGroups: React.Dispatch<React.SetStateAction<boolean>>;
  };
  view: {
    compact: boolean;
    resolvedCitations: { target: string; resolved: LoreEntity; }[];
  };
}

export function EntryInspector({
  entry: { entity, refresh, contentLoaded, contentLoadFailed, dCategory, setDCategory, coverage },
  actions: { busy, setBusy, openInEditor, reveal, requestDiscard, openDetail, setShowSplit },
  facets: { facetRows, setFacetModal, openFileInEditor, imageDataUrls, setPreviewIndex, sections },
  groups: { cols, setAssignAnchor, collections, collectionCounts, fileIntoCollections, scope,
    setShowGroups },
  view: { compact, resolvedCitations },
}: EntryInspectorProps) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith("zh");
  const handleDeleteFacet = async (file: string, title: string) => {
    if (busy) return;
    if (!window.confirm(t("lore.facet.deleteConfirm", { title, defaultValue: `删除特征「${title}」？文件将从磁盘移除。` }))) return;
    setBusy(true);
    try {
      const expected = await readFile(`${entity.dirPath}/${file}`);
      await publishLoreChanges(entity.dirPath, [{ file, expected, content: null, remove: true }]);
      await refresh();
    } catch (e) {
      // Surface instead of leaving an unhandled rejection — the card staying
      // put after a confirmed delete needs an explanation.
      window.alert(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  // Facet cards + leftover plain attachments (non-facet, non-reserved mds).
  const facetFileSet = new Set(entity.facets.map((f) => f.file));
  const attachments = entity.mdFiles
    .filter((f) => f !== "index.md" && f !== "images.md" && !facetFileSet.has(f))
    .sort((a, b) => a.localeCompare(b));

  // 屏 15 lays the 特征 column out as loose rows with the mutual-exclusion
  // groups boxed together, so the flat facet list is folded into blocks: a
  // group takes the position of its first member and collects the rest,
  // highest priority first (only one of them ever injects).
  const facetBlocks = useMemo(() => buildFacetBlocks(entity.facets), [entity.facets]);

  const modeLabel = (mode: LoreFacet["mode"]) =>
    mode === "auto"
      ? t("lore.facet.modeAutoShort", { defaultValue: "自动" })
      : mode === "always"
        ? t("lore.facet.modeAlwaysShort", { defaultValue: "常驻" })
        : t("lore.facet.modeManualShort", { defaultValue: "手动" });
  const modeTitle = (mode: LoreFacet["mode"]) =>
    mode === "auto"
      ? t("lore.facet.modeAutoHint", { defaultValue: "主条目命中 + 出现任一触发词" })
      : mode === "always"
        ? t("lore.facet.modeAlwaysHint", { defaultValue: "主条目命中即注入" })
        : t("lore.facet.modeManualHint", { defaultValue: "仅在对话中手动引用时注入" });
  const MODE_CLASS: Record<LoreFacet["mode"], string> = {
    auto: styles.facetModeAuto,
    always: styles.facetModeAlways,
    manual: styles.facetModeManual,
  };

  /** Rows for one block list — plain facets and dashed exclusion boxes (屏 15). */
  const renderBlocks = (blocks: FacetBlock[]) =>
    blocks.map((block) =>
      block.kind === "facet"
        ? renderFacetRow(block.facet, false)
        : (
          <div key={`g:${block.group}`} className={styles.groupBox}>
            <div className={styles.groupHead}>
              <span className={styles.groupName}>
                {t("lore.facet.groupBoxHead", { group: entity.stateGroups?.find((g) => g.id === block.group)?.name ?? block.group, defaultValue: `状态组 · ${block.group}` })}
              </span>
              <span className={styles.groupHint}>
                {entity.stateGroups?.find((g) => g.id === block.group)?.description || t("lore.facet.groupBoxHint")}
              </span>
            </div>
            <div className={styles.groupRows}>
              {block.facets.map((f) => renderFacetRow(f, true))}
            </div>
          </div>
        ),
    );

  /** One facet row (屏 15). `inGroup` swaps the metric for 优先级 N · 字数. */
  const renderFacetRow = (f: LoreFacet, inGroup: boolean) => (
    <div
      key={f.file}
      className={`${styles.facetRow} ${f.mode === "always" ? styles.facetRowAlways : ""} ${f.mode === "manual" ? styles.facetRowManual : ""}`}
      ref={(row) => {
        if (row) facetRows.current.set(f.file, row);
        else facetRows.current.delete(f.file);
      }}
      tabIndex={-1}
      onClick={() => setFacetModal({ file: f.file })}
      title={t("lore.facet.editTitle", { defaultValue: "编辑特征" })}
    >
      <div className={styles.facetRowHead}>
        <span className={styles.facetTitle}>{f.title}</span>
        {f.hidden && (
          <span className={styles.facetHiddenBadge} title={t("lore.facet.hiddenBadge", { defaultValue: "隐藏信息" })}>
            <EyeOff size={10} strokeWidth={2} />
            {t("lore.facet.hiddenBadge", { defaultValue: "隐藏信息" })}
          </span>
        )}
        <span className={`${styles.facetMode} ${MODE_CLASS[f.mode]}`} title={modeTitle(f.mode)}>
          {modeLabel(f.mode)}
        </span>
        {f.mode === "manual" && (
          <span className={styles.facetNote}>
            {t("lore.facet.manualNote", { defaultValue: "仅在手动引用时注入" })}
          </span>
        )}
        <span className={styles.spacer} />
        <span className={styles.facetChars}>
          {inGroup
            ? t("lore.facet.priorityChars", {
                priority: f.priority,
                chars: f.charCount.toLocaleString("en-US"),
                defaultValue: `优先级 ${f.priority} · ${f.charCount} 字`,
              })
            : t("lore.facet.chars", {
                chars: f.charCount.toLocaleString("en-US"),
                defaultValue: `${f.charCount} 字`,
              })}
        </span>
        <div className={styles.facetActions} onClick={(ev) => ev.stopPropagation()}>
          <button
            className={styles.iconBtn}
            onClick={() => openFileInEditor(f.file)}
            disabled={busy}
            title={t("lore.detail.openInEditor", { defaultValue: "在编辑器中打开" })}
          >
            <ExternalLink size={11} strokeWidth={1.8} />
          </button>
          <button
            className={styles.iconBtn}
            onClick={() => handleDeleteFacet(f.file, f.title)}
            disabled={busy}
            title={t("lore.facet.delete", { defaultValue: "删除特征" })}
          >
            <Trash2 size={11} strokeWidth={1.8} />
          </button>
        </div>
      </div>
      {f.hidden && f.hiddenNote && (
        <div className={styles.facetHiddenNote}>
          {t("lore.read.hiddenNotePrefix", { defaultValue: "保密条件：" })} {f.hiddenNote}
        </div>
      )}
      {f.keys.length > 0 ? (
        <div className={styles.facetKeys}>
          <span className={styles.facetKeysLabel}>
            {t("lore.facet.fieldKeys", { defaultValue: "触发词" })}
          </span>
          {f.keys.map((k) => (
            <span key={k} className={styles.facetKey}>{k}</span>
          ))}
        </div>
      ) : f.mode === "auto" && !f.group ? (
        <div className={styles.facetWarn}>
          {t("lore.facet.keysEmptyWarn", { defaultValue: "自动模式下没有关键词，此特征永远不会被自动注入" })}
        </div>
      ) : null}
      <FacetImageThumbnails
        entity={entity}
        facet={f}
        thumbnails={imageDataUrls}
        onPreview={(image) => setPreviewIndex(entity.images.indexOf(image))}
      />
    </div>
  );
  return (
    <>
      <aside
        className={`${styles.inspector} ${compact ? styles.inspectorFloating : ""} with-scrollbar`}
        aria-label={t("lore.detail.inspector", { defaultValue: "条目分类、集合与特征" })}
      >
        <div className={styles.inspectorBlock}>
          <span className={styles.inspectorLabel}>
            {t("lore.detail.fieldCategory", { defaultValue: isZh ? "所属分类" : "Category" })}
          </span>
          <Select
            className={styles.eSelect}
            value={dCategory}
            disabled={!contentLoaded || contentLoadFailed}
            onChange={(v) => setDCategory(v as CategoryId)}
            options={assignableCategories(entity.category).map((c) => ({
              value: c.id,
              label: categoryLabel(c, isZh),
            }))}
          />
          {coverage.missing.length > 0 && (
            <div className={styles.coverageNote}>
              {t("lore.slot.coverage", {
                total: coverage.total,
                covered: coverage.covered,
                defaultValue: `建议 ${coverage.total} 面已有 ${coverage.covered}`,
              })} · {t("lore.slot.coverageMissing", {
                names: coverage.missing.map((sl) => slotLabel(sl, isZh)).join(" · "),
                defaultValue: `缺：${coverage.missing.map((sl) => slotLabel(sl, isZh)).join(" · ")}`,
              })}
            </div>
          )}
        </div>

        <div className={styles.inspectorBlock}>
          <div className={styles.inspectorHead}>
            <span className={styles.inspectorLabel}>
              {cols.length > 0
                ? t("lore.collections.detail.label", { n: cols.length })
                : t("lore.collections.detail.labelEmpty")}
            </span>
            <button
              type="button"
              className={cs.detailChange}
              onClick={(ev) => {
                const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
                setAssignAnchor({ x: r.left - 180, y: r.bottom + 4 });
              }}
            >
              {t("lore.collections.detail.change")}
            </button>
          </div>
          {collections.length > 0 ? (
            <div className={styles.togglePillWrap}>
              {collections.map((name) => {
                const active = cols.includes(name);
                const count = collectionCounts.get(name) ?? 0;
                return (
                  <button
                    key={name}
                    type="button"
                    aria-pressed={active}
                    className={`${styles.togglePill} ${active ? styles.togglePillActive : ""}`}
                    onClick={() => void fileIntoCollections([entity], active ? [] : [name], active ? [name] : [])}
                    title={`${name} (${count})`}
                  >
                    {active && <Check size={11} strokeWidth={2.2} />}
                    <span>{name}</span>
                  </button>
                );
              })}
            </div>
          ) : (
            <span className={cs.detailNone}>{t("lore.collections.detail.none")}</span>
          )}
          {scope !== null && !inScope(entity, scope) && (
            <div className={cs.detailFence}>
              <span className={cs.detailFenceZh}>{t("lore.collections.scope.detailNote")}</span>
            </div>
          )}
        </div>

        <div className={styles.inspectorBlock}>
          <div className={styles.inspectorHead}>
            <span className={styles.inspectorLabel}>
              {t("lore.facet.section", { defaultValue: "结构化特征" })} · {entity.facets.length}
            </span>
            <div className={styles.inspectorMiniActions}>
              <button
                type="button"
                className={styles.linkAction}
                disabled={busy}
                onClick={() => setShowGroups(true)}
              >
                {t("lore.stateGroups.manage")}
              </button>
              <button
                type="button"
                className={styles.linkActionAccent}
                onClick={() => setFacetModal({ file: null })}
                disabled={busy}
              >
                + {t("lore.facet.new", { defaultValue: "新建" })}
              </button>
            </div>
          </div>

          {entity.facets.length === 0 && !sections.some((x) => x.missing) ? (
            <div className={styles.facetsEmpty}>
              {t("lore.facet.empty", { defaultValue: "暂无特征 — 拆成独立特征，写作时按需注入" })}
            </div>
          ) : sections.length === 0 ? (
            <div className={styles.facetList}>{renderBlocks(facetBlocks)}</div>
          ) : (
            <div className={styles.facetList}>
              {sections.map((section) => {
                const slotId = section.slot?.id ?? null;
                const label = section.slot
                  ? slotLabel(section.slot, isZh)
                  : t("lore.slot.unclassified", { defaultValue: "未归类" });
                if (section.slot && section.facets.length === 0 && section.missing) {
                  return (
                    <div key={`s:${slotId}`} className={styles.slotGap}>
                      <span className={styles.slotGapName}>{label}</span>
                      <span className={styles.spacer} />
                      <button
                        type="button"
                        className={styles.slotGapAdd}
                        onClick={() => setFacetModal({ file: null, slot: slotId })}
                        disabled={busy}
                      >
                        + {t("lore.slot.fillFacet", { defaultValue: "补上" })}
                      </button>
                    </div>
                  );
                }
                if (section.slot && section.facets.length === 0) return null;
                return (
                  <div key={`s:${slotId ?? "none"}`} className={styles.slotSection}>
                    <div className={`${styles.slotHead} ${section.slot ? "" : styles.slotHeadLoose}`}>
                      <span className={styles.slotName}>{label}</span>
                      <span className={styles.slotCount}>{section.facets.length}</span>
                      <span className={styles.slotRule} />
                      {section.slot && (
                        <button
                          type="button"
                          className={styles.slotAdd}
                          onClick={() => setFacetModal({ file: null, slot: slotId })}
                          disabled={busy}
                          title={t("lore.slot.addToSlot", { slot: label, defaultValue: `新增「${label}」特征` })}
                        >
                          ＋
                        </button>
                      )}
                    </div>
                    {renderBlocks(buildFacetBlocks(section.facets))}
                  </div>
                );
              })}
            </div>
          )}

          {attachments.length > 0 && (
            <div className={styles.attachmentsBlock}>
              <div className={styles.filesHead}>
                {t("lore.facet.attachments", { defaultValue: "附件（不参与注入）" })}
              </div>
              <div className={styles.fileList}>
                {attachments.map((f) => (
                  <div key={f} className={styles.attachmentRow}>
                    <button
                      type="button"
                      className={styles.fileItem}
                      onClick={() => openFileInEditor(f)}
                      title={t("lore.detail.openInEditor", { defaultValue: "在编辑器中打开" })}
                    >
                      <FileText size={11} strokeWidth={1.8} />
                      <span className={styles.fileName}>{f}</span>
                    </button>
                    <button
                      type="button"
                      className={styles.convertBtn}
                      onClick={() => setFacetModal({ file: f })}
                      disabled={busy}
                    >
                      <Layers size={10} strokeWidth={1.8} />
                      {t("lore.facet.convert", { defaultValue: "转为特征" })}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {resolvedCitations.length > 0 && (
          <div className={styles.inspectorBlock}>
            <span className={styles.inspectorLabel}>
              {t("lore.detail.citations", { defaultValue: "引用条目" })} · {resolvedCitations.length}
            </span>
            <div className={styles.citationList}>
              {resolvedCitations.map(({ target, resolved }) => (
                <button
                  key={target}
                  type="button"
                  className={styles.citationBtn}
                  onClick={() => resolved && requestDiscard(() => openDetail(resolved.dirPath))}
                >
                  <span>{resolved?.name ?? target}</span>
                  <ArrowUpRight size={12} strokeWidth={1.8} />
                </button>
              ))}
            </div>
          </div>
        )}

        <div className={styles.inspectorBlock}>
          <div className={styles.inspectorActionRow}>
            <button type="button" className={styles.actionBtn} onClick={() => setShowSplit(true)}>
              <span>{t("lore.detail.splitEntry", { defaultValue: "拆分条目" })}</span>
            </button>
            <button type="button" className={styles.actionBtn} onClick={openInEditor}>
              <ExternalLink size={12} strokeWidth={1.8} />
              <span>{t("lore.detail.openInEditor", { defaultValue: "源码" })}</span>
            </button>
            <button type="button" className={styles.actionBtn} onClick={() => void reveal()}>
              <FolderOpen size={12} strokeWidth={1.8} />
            </button>
          </div>
        </div>
      </aside>
    </>
  );
}
