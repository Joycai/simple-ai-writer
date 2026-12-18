/**
 * Create / edit / convert-to-facet form (设计稿 03a · 屏 16 「特征编辑 · 基础
 * 单元的全部字段」).
 *
 * One modal, three entries:
 *   file === null            → create a new facet file
 *   file is an existing facet → edit it (frontmatter pre-filled)
 *   file is a plain attachment → convert it (defaults + body preserved)
 *
 * Single column, in the mockup's field order — 名称 / 注入方式 / 触发词 /
 * 状态组 · 优先级 / 正文 / 关联配图. The 注入方式 radio rows carry their own one-line
 * explanation, which is what retired the old left-hand 检索行为 card; the
 * facet *list* that used to live here is the entry detail's 特征 column now
 * (屏 15), so the modal only ever edits the one facet it was opened on.
 */

import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { X, Sparkles, EyeOff, HelpCircle, AlertCircle, ChevronRight, Trash2 } from "lucide-react";
import {
  categoryTypeName,
  facetFileName,
  parseFacetMeta,
  readEntityFile,
  saveEditedFacetWithImages,
  type FacetImageDraft,
  type FacetMeta,
  type LoreEntity,
} from "../../lib/lore";
import { readFile } from "../../lib/fs/fileio";
import { publishLoreChanges } from "../../lib/lore/stateGroups";
import { categoryFacetSlots, findFacetSlot, findCategory, slotLabel } from "../../lib/profile";
import { parseFrontmatter } from "../../lib/fs/markdown";
import { estimateTextTokens } from "../../lib/ai/tokenEstimate";
import { useProjectStore } from "../../stores/projectStore";
import { useLoreStore } from "../../stores/loreStore";
import { MarkdownTextarea } from "../common/MarkdownTextarea";
import { MarkdownPreview } from "../common/MarkdownPreview";
import { ModalShell } from "../common/ModalShell";
import { ConfirmDialog } from "../common/ConfirmDialog";
import { showToast } from "../common/Toast";
import { Select } from "../common/Select";
import { defaultStateGroup } from "../../lib/lore/stateGroups";
import { authoredGroupId, stateGroupChoices, type LoreStateGroup } from "../../lib/lore/model";
import { useImeGuard } from "../../lib/ime";
import { CategorySlotsModal } from "./CategorySlotsModal";
import { FacetImageEditor, type FacetImageSelection } from "./FacetImageEditor";
import { FacetAiAssistantModal } from "./ai/FacetAiAssistantModal";
import styles from "./FacetEditModal.module.css";

interface Props {
  entity: LoreEntity;
  /** Shared gallery thumbnail cache, keyed by the image's absolute path. */
  imageDataUrls: Record<string, string>;
  /** null → create; existing facet file → edit; plain attachment → convert. */
  file: string | null;
  /**
   * Slot to start on — set when the form was opened from a slot's ＋ or from a
   * gap row (屏 19/20), so the author lands with that 面 already chosen and its
   * defaults prefilled.
   */
  initialSlot?: string | null;
  onClose: () => void;
  /**
   * Fires after a successful save (with the saved/created file name), before
   * the modal closes — the read mode uses it to flash the edited section
   * (设计稿 03c 屏 1d). Cancel/close never fires it.
   */
  onSaved?: (file: string) => void;
}

/** Which fields a slot's defaults filled, for the 预填 badges (屏 21). */
type Prefilled = { mode: boolean; keys: boolean; group: boolean; priority: boolean };
const NO_PREFILL: Prefilled = { mode: false, keys: false, group: false, priority: false };

/** The three injection modes, in the mockup's order, with their explanations. */
const MODES: FacetMeta["mode"][] = ["auto", "always", "manual"];

export function FacetEditModal({ entity, imageDataUrls, file, initialSlot = null, onClose, onSaved }: Props) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith("zh");
  const { projectPath } = useProjectStore();
  const refreshEntity = useLoreStore((s) => s.refreshEntity);
  const shellCloseRef = useRef<(() => void) | null>(null);
  const requestClose = () => (shellCloseRef.current ?? onClose)();

  const [title, setTitle] = useState("");
  const [keys, setKeys] = useState<string[]>([]);
  const [keyInput, setKeyInput] = useState("");
  const [group, setGroup] = useState("");
  const [priority, setPriority] = useState(0);
  const [mode, setMode] = useState<FacetMeta["mode"]>("auto");
  const [hidden, setHidden] = useState(false);
  const [hiddenNote, setHiddenNote] = useState("");
  const [showHiddenHelp, setShowHiddenHelp] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [narrowTab, setNarrowTab] = useState<"prose" | "settings">("prose");
  const [body, setBody] = useState("");
  const [imageSelections, setImageSelections] = useState<FacetImageSelection[]>([]);
  const [bodyView, setBodyView] = useState<"editor" | "preview">("editor");
  const [loaded, setLoaded] = useState(file === null);
  const [busyAction, setBusyAction] = useState<"save" | "delete" | null>(null);
  const busy = busyAction !== null;
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showSlots, setShowSlots] = useState(false);
  const [showAi, setShowAi] = useState(false);

  const [groupEdits, setGroupEdits] = useState<Record<string, LoreStateGroup>>({});
  const [definitions] = useState(() => entity.stateGroups ?? []);
  const openedContent = useRef<string | null>(null);
  const knownIds = [...new Set([...stateGroupChoices(definitions), ...(group ? [group] : [])])];
  const definition = (id: string) => Object.prototype.hasOwnProperty.call(groupEdits, id) ? groupEdits[id]
    : definitions.find((g) => g.id === id) ?? defaultStateGroup(id);
  const activeGroup = group ? definition(group) : null;
  const editGroup = (patch: Partial<Pick<LoreStateGroup, "name" | "description">>) => {
    if (activeGroup) setGroupEdits({ ...groupEdits, [group]: { ...activeGroup, ...patch } });
  };

  // ── 归属槽位 (屏 21) ────────────────────────────────────────────────────
  // Active categories always offer slot creation, including an empty schema.
  // Unknown stored ids remain intact and display as unclassified.
  const slots = categoryFacetSlots(entity.category);
  const typeName = categoryTypeName(entity.category, isZh);
  const [slot, setSlot] = useState<string | null>(initialSlot);
  const [prefilled, setPrefilled] = useState<Prefilled>(NO_PREFILL);

  /**
   * Apply a slot's defaults to the form — creation only.
   *
   * Two rules, both from the mockup's own wording («只在新建时预填，保存后归你»):
   * a field the author has already filled is never overwritten, and a value that
   * *was* prefilled and is still untouched follows the slot when the choice
   * changes (otherwise switching 装扮 → 往事 would leave the outfit group behind
   * on a facet that no longer belongs to it). Editing an existing facet only
   * re-classifies: its metadata is the author's, however it got there.
   */
  const pickSlot = (next: string | null) => {
    setSlot(next);
    if (file) return; // editing: classification only, never a re-prefill
    const defaults = next ? findFacetSlot(entity.category, next)?.defaults : undefined;
    const filled: Prefilled = { ...NO_PREFILL };
    if (prefilled.mode || mode === "auto") {
      setMode(defaults?.mode ?? "auto");
      filled.mode = !!defaults?.mode;
    }
    if (prefilled.keys || keys.length === 0) {
      setKeys([...(defaults?.keys ?? [])]);
      filled.keys = !!defaults?.keys?.length;
    }
    if (prefilled.group || group.trim() === "") {
      setGroup(authoredGroupId(defaults?.group ?? "", definitions));
      filled.group = !!defaults?.group;
    }
    if (prefilled.priority || priority === 0) {
      setPriority(defaults?.priority ?? 0);
      filled.priority = defaults?.priority !== undefined;
    }
    setPrefilled(filled);
  };

  /** The author touching a prefilled field makes it theirs — the badge goes. */
  const own = (field: keyof Prefilled) =>
    setPrefilled((p) => (p[field] ? { ...p, [field]: false } : p));

  const initialSnapshot = useRef<string | null>(null);
  useEffect(() => {
    setTitle("");
    setKeys([]);
    setKeyInput("");
    setGroup("");
    setGroupEdits({});
    setPriority(0);
    setMode("auto");
    setHidden(false);
    setHiddenNote("");
    setShowHiddenHelp(false);
    setAdvancedOpen(false);
    setBody("");
    setImageSelections([]);
    setError(null);
    initialSnapshot.current = null;
    if (!file) {
      // Fresh create: land on the slot the ＋ came from, defaults and all.
      // Applied straight from the schema rather than through `pickSlot`, which
      // reads the *current* form state — the resets above are still queued here,
      // so it would compare against the previous facet's values.
      const defaults = initialSlot
        ? findFacetSlot(entity.category, initialSlot)?.defaults
        : undefined;
      setSlot(initialSlot);
      if (defaults?.mode) setMode(defaults.mode);
      if (defaults?.keys?.length) setKeys([...defaults.keys]);
      if (defaults?.group) setGroup(authoredGroupId(defaults.group, definitions));
      if (defaults?.priority !== undefined) setPriority(defaults.priority);
      setAdvancedOpen(Boolean(defaults?.group) || (defaults?.priority !== undefined && defaults.priority !== 0));
      setPrefilled({
        mode: !!defaults?.mode,
        keys: !!defaults?.keys?.length,
        group: !!defaults?.group,
        priority: defaults?.priority !== undefined,
      });
      setLoaded(true);
      return;
    }
    setSlot(null);
    setPrefilled(NO_PREFILL);
    setLoaded(false);
    readEntityFile(entity.dirPath, file)
      .then((raw) => {
        openedContent.current = raw;
        const meta = parseFacetMeta(raw, file);
        if (meta) {
          setSlot(meta.slot);
          setTitle(meta.title);
          setKeys(meta.keys);
          const hasGroup = !!(meta.group && definitions.some((g) => g.id === meta.group));
          setGroup(hasGroup ? meta.group! : "");
          setPriority(meta.priority);
          setAdvancedOpen(hasGroup || meta.priority !== 0);
          setMode(meta.mode);
          setHidden(!!meta.hidden);
          setHiddenNote(meta.hiddenNote ?? "");
          const modelImageIds = new Set(meta.modelImageIds);
          setImageSelections((meta.imageIds ?? []).map((id) => ({ kind: "id", id, sendToModel: modelImageIds.has(id) })));
        } else {
          // Convert flow: seed the title from the filename.
          setTitle(file.replace(/\.md$/, ""));
        }
        setBody(parseFrontmatter(raw).content);
      })
      .catch(() => setError(t("lore.facet.loadError", { defaultValue: "读取文件失败" })))
      .finally(() => setLoaded(true));
  }, [entity.category, entity.dirPath, file, initialSlot, t]);

  const keyIme = useImeGuard();
  const addKey = () => {
    const v = keyInput.trim();
    if (v && !keys.includes(v)) { setKeys([...keys, v]); own("keys"); }
    setKeyInput("");
  };

  // Dirty tracking: snapshot the form once it's loaded, then compare. A close
  // gesture only prompts when the current form differs from that baseline.
  const snapshot = JSON.stringify({
    title, slot, keys, group, activeGroup, priority, mode, hidden, hiddenNote, body, imageSelections,
  });
  useEffect(() => {
    if (loaded && initialSnapshot.current === null) initialSnapshot.current = snapshot;
  }, [loaded, snapshot]);
  const dirty = loaded && initialSnapshot.current !== null && initialSnapshot.current !== snapshot;

  const canSave = loaded && !busy && title.trim().length > 0 &&
    (!activeGroup || !!(activeGroup.name.trim() && activeGroup.description.trim()));

  const anyPrefilled = prefilled.mode || prefilled.keys || prefilled.group || prefilled.priority;
  const slotName = slot
    ? (() => {
        const found = slots.find((sl) => sl.id === slot);
        return found ? slotLabel(found, isZh) : slot;
      })()
    : "";
  const prefillLabel = t("lore.slot.prefilled", { defaultValue: "预填" });

  const handleSave = async () => {
    if (!canSave || !projectPath) return;
    setBusyAction("save");
    setError(null);
    let savedFile: string;
    try {
      const meta: FacetMeta = {
        title: title.trim(),
        slot,
        keys: keys.map((k) => k.trim()).filter(Boolean),
        group: group.trim() || null,
        priority: Number.isFinite(priority) ? priority : 0,
        mode,
        ...(hidden ? { hidden: true, ...(hiddenNote.trim() ? { hiddenNote: hiddenNote.trim() } : {}) } : {}),
      };
      savedFile = file ?? await facetFileName(entity.dirPath, meta.title);
      const nextGroup = activeGroup && { ...activeGroup, name: activeGroup.name.trim(), description: activeGroup.description.trim() };
      const images = await Promise.all(imageSelections.map(async (item): Promise<FacetImageDraft> =>
        item.kind === "upload"
          ? { kind: "upload", requestedName: item.file.name, bytes: new Uint8Array(await item.file.arrayBuffer()), sendToModel: item.sendToModel }
          : item));
      await saveEditedFacetWithImages(entity.dirPath, savedFile, file ? openedContent.current : null,
        meta, body, nextGroup, definitions.find((g) => g.id === group), images);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusyAction(null);
      return;
    }
    // The facet and gallery are already saved. A failed rescan must not retry
    // their writes from the original upload drafts.
    try {
      await refreshEntity(projectPath, entity);
    } catch (e) {
      console.warn("[FacetEditModal] Saved facet could not refresh", e);
      showToast(t("lore.facetImages.savedRefreshFailed"), "info");
    }
    onSaved?.(savedFile);
    requestClose();
  };

  const executeDelete = async () => {
    if (!file || busy || !projectPath) return;
    setConfirmDeleteOpen(false);
    setBusyAction("delete");
    setError(null);
    try {
      const expected = await readFile(`${entity.dirPath}/${file}`);
      await publishLoreChanges(entity.dirPath, [{ file, expected, content: null, remove: true }]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusyAction(null);
      return;
    }
    try {
      await refreshEntity(projectPath, entity);
    } catch (e) {
      console.warn("[FacetEditModal] Deleted facet could not refresh", e);
      showToast(t("lore.facetImages.savedRefreshFailed"), "info");
    }
    requestClose();
  };

  const modeLabel = (m: FacetMeta["mode"]) =>
    m === "auto"
      ? t("lore.facet.modeAutoShort", { defaultValue: "自动" })
      : m === "always"
        ? t("lore.facet.modeAlwaysShort", { defaultValue: "常驻" })
        : t("lore.facet.modeManualShort", { defaultValue: "手动" });
  const modeHint = (m: FacetMeta["mode"]) =>
    m === "auto"
      ? t("lore.facet.modeAutoHint", { defaultValue: "主条目命中 + 出现任一触发词" })
      : m === "always"
        ? t("lore.facet.modeAlwaysHint", { defaultValue: "主条目命中即注入" })
        : t("lore.facet.modeManualHint", { defaultValue: "仅在对话中手动引用时注入" });

  const hiddenModeCallout =
    mode === "always"
      ? t("lore.facet.hiddenModeAlways")
      : mode === "manual"
        ? t("lore.facet.hiddenModeManual")
        : t("lore.facet.hiddenModeAuto");

  const hiddenTemplates = [
    { label: t("lore.facet.hiddenTplConfidant"), val: t("lore.facet.hiddenTplConfidantVal") },
    { label: t("lore.facet.hiddenTplEvidence"), val: t("lore.facet.hiddenTplEvidenceVal") },
    { label: t("lore.facet.hiddenTplForeshadow"), val: t("lore.facet.hiddenTplForeshadowVal") },
  ];

  return (
    <>
    <ModalShell overlayClassName={styles.overlay} onClose={onClose} isDirty={dirty} closeOnBackdrop={false} closeOnEscape={!busy} closeRef={shellCloseRef}>
      <div className={styles.panel}>
        <div className={styles.header}>
          <span className={styles.headerTitle}>
            {file
              ? t("lore.facet.editTitle", { defaultValue: "编辑特征" })
              : t("lore.facet.createTitle", { defaultValue: "新建特征" })}
          </span>
          <span className={styles.headerFile}>{file ?? `${entity.id}/*.md`}</span>
          {hidden && (
            <span className={styles.hiddenHeaderTag}>
              <EyeOff size={10} />
              {t("lore.facet.hiddenBadge")}
            </span>
          )}
          <span className={styles.spacer} />
          <div className={styles.narrowTabs}>
            <button
              type="button"
              className={`${styles.narrowTab} ${narrowTab === "prose" ? styles.narrowTabActive : ""}`}
              onClick={() => setNarrowTab("prose")}
            >
              {t("lore.facet.narrowProse", { defaultValue: "正文" })}
            </button>
            <button
              type="button"
              className={`${styles.narrowTab} ${narrowTab === "settings" ? styles.narrowTabActive : ""}`}
              onClick={() => setNarrowTab("settings")}
            >
              {t("lore.facet.narrowSettings", { defaultValue: "设置与配图" })}
            </button>
          </div>
          <button className={styles.closeBtn} onClick={requestClose} disabled={busy} title={t("common.close", { defaultValue: "关闭" })}>
            <X size={14} />
          </button>
        </div>

        <div className={styles.dualBody} inert={busy} aria-busy={busy}>
          {/* ── Left: Writing-first prose pane ── */}
          <div className={`${styles.prosePane} ${narrowTab !== "prose" ? styles.narrowHide : ""}`}>
            <div>
              <label className={styles.label}>
                {t("lore.facet.fieldTitle", { defaultValue: "名称" })}
              </label>
              <input
                className={styles.titleInput}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={t("lore.facet.titlePlaceholder", { defaultValue: "如：战甲形象" })}
                autoFocus
              />
            </div>

            <div className={styles.bodyBlock}>
              <div className={styles.bodyHead}>
                <label className={styles.label}>
                  {t("lore.facet.fieldBody", { defaultValue: "正文" })}
                </label>
                <div className={styles.viewToggle}>
                  {(["editor", "preview"] as const).map((v) => (
                    <button
                      key={v}
                      type="button"
                      className={`${styles.viewBtn} ${bodyView === v ? styles.viewBtnActive : ""}`}
                      onClick={() => setBodyView(v)}
                    >
                      {t(`editor.viewMode.${v}`)}
                    </button>
                  ))}
                </div>
              </div>
              {bodyView === "editor" ? (
                <MarkdownTextarea
                  className={styles.bodyTextarea}
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  spellCheck={false}
                  placeholder={t("lore.facet.bodyPlaceholder", { defaultValue: "这一特征的具体内容…" })}
                />
              ) : body.trim() ? (
                // basePath: facet files live in the entity folder, so relative
                // image links resolve against it.
                <MarkdownPreview source={body} basePath={entity.dirPath} className={styles.bodyPreview} />
              ) : (
                <div className={`${styles.bodyPreview} ${styles.bodyPreviewEmpty}`}>
                  {t("lore.facet.previewEmpty", { defaultValue: "暂无内容" })}
                </div>
              )}
              <div className={styles.bodyCount}>
                {body.length} {isZh ? "字" : "ch"} ≈ {formatTokens(estimateTextTokens(body))} tokens
              </div>
            </div>
          </div>

          {/* ── Right: Scrollable inspector rail ── */}
          <div className={`${styles.metaPane} ${narrowTab !== "settings" ? styles.narrowHide : ""}`}>
            {/* 归属槽位 (屏 21) */}
            {(slots.length > 0 || findCategory(entity.category)) && (
              <div className={styles.section}>
                <div className={styles.label}>
                  {t("lore.slot.field", { defaultValue: "归属槽位" })}
                  <span className={styles.labelOptional}>
                    {typeName
                      ? t("lore.slot.fieldHint", {
                          type: typeName,
                          defaultValue: `来自类型 ${typeName} · 只影响归类与默认值`,
                        })
                      : t("lore.slot.fieldHintNoType", { defaultValue: "只影响归类与默认值" })}
                  </span>
                </div>
                <div className={styles.slotChips}>
                  <button
                    type="button"
                    className={`${styles.slotChip} ${!slot || !findFacetSlot(entity.category, slot) ? styles.slotChipActive : ""} ${styles.slotChipNone}`}
                    onClick={() => pickSlot(null)}
                    aria-pressed={!slot || !findFacetSlot(entity.category, slot)}
                  >
                    {t("lore.slot.none", { defaultValue: "不归类" })}
                  </button>
                  {findCategory(entity.category) && <button type="button" className={styles.slotChip} onClick={() => setShowSlots(true)}>{t("lore.slotEditor.add")}</button>}
                  {slots.map((sl) => (
                    <button
                      key={sl.id}
                      type="button"
                      className={`${styles.slotChip} ${slot === sl.id ? styles.slotChipActive : ""}`}
                      onClick={() => pickSlot(sl.id)}
                      aria-pressed={slot === sl.id}
                      title={(isZh ? sl.hintZh : sl.hintEn) ?? undefined}
                    >
                      {slotLabel(sl, isZh)}
                    </button>
                  ))}
                </div>
                {anyPrefilled && (
                  <div className={styles.prefillNote}>
                    {t("lore.slot.prefillNote", {
                      slot: slotName,
                      defaultValue: `「${slotName}」的默认值已预填到下方。只在新建时预填，保存后归你，改动不会回写类型。`,
                    })}
                  </div>
                )}
              </div>
            )}

            {/* 触发与注入 */}
            <div className={styles.section}>
              <div className={styles.sectionHead}>
                <span className={styles.sectionTitle}>{t("lore.facet.sectionTrigger", { defaultValue: "触发与注入" })}</span>
              </div>
              <div className={styles.fieldGap}>
                <div className={styles.label}>
                  {t("lore.facet.fieldMode", { defaultValue: "注入方式" })}
                  {prefilled.mode && <span className={styles.prefillBadge}>{prefillLabel}</span>}
                </div>
                <div className={styles.modeRows}>
                  {MODES.map((m) => (
                    <button
                      key={m}
                      type="button"
                      className={`${styles.modeRow} ${mode === m ? styles.modeRowActive : ""}`}
                      onClick={() => { setMode(m); own("mode"); }}
                      aria-pressed={mode === m}
                    >
                      <span className={styles.radio} />
                      <span className={styles.modeName}>{modeLabel(m)}</span>
                      <span className={styles.modeHint}>{modeHint(m)}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label className={styles.label}>
                  {t("lore.facet.fieldKeys", { defaultValue: "触发词" })}
                  {prefilled.keys && <span className={styles.prefillBadge}>{prefillLabel}</span>}
                </label>
                <div className={styles.chips}>
                  {keys.map((k, i) => (
                    <span key={`${k}-${i}`} className={`${styles.chipTag} ${prefilled.keys ? styles.chipTagPrefilled : ""}`}>
                      {k}
                      <button
                        type="button"
                        className={styles.chipRemove}
                        onClick={() => { setKeys(keys.filter((_, x) => x !== i)); own("keys"); }}
                        title={t("lore.facet.removeKey", { defaultValue: "移除" })}
                      >
                        <X size={10} />
                      </button>
                    </span>
                  ))}
                  <input
                    className={styles.chipAddInput}
                    value={keyInput}
                    onChange={(e) => setKeyInput(e.target.value)}
                    {...keyIme.imeProps}
                    onKeyDown={(e) => {
                      if (keyIme.isComposing(e)) return;
                      if (e.key === "Enter") { e.preventDefault(); addKey(); }
                    }}
                    onBlur={addKey}
                    placeholder={t("lore.facet.addKeyEnter", { defaultValue: "输入后回车…" })}
                  />
                </div>
                {mode === "auto" && !group && keys.length === 0 && (
                  <div className={styles.hintWarn}>
                    {t("lore.facet.keysEmptyWarn", { defaultValue: "自动模式下没有关键词，此特征永远不会被自动注入" })}
                  </div>
                )}
              </div>
            </div>

            {/* 隐藏信息 + 保密条件 + ? / ! */}
            <div className={styles.section}>
              <div className={styles.sectionHead}>
                <span className={styles.sectionTitle}>{t("lore.facet.sectionHidden")}</span>
                <button
                  type="button"
                  className={`${styles.helpBtn} ${showHiddenHelp ? styles.helpBtnActive : ""}`}
                  onClick={() => setShowHiddenHelp((v) => !v)}
                  aria-expanded={showHiddenHelp}
                  aria-label={t("lore.facet.hiddenHelpLabel")}
                  title={t("lore.facet.hiddenHelpLabel")}
                >
                  <HelpCircle size={12} />
                </button>
              </div>

              {showHiddenHelp && (
                <div className={styles.helpBox}>
                  <div className={styles.helpTitle}>{t("lore.facet.hiddenHelpTitle")}</div>
                  <ul className={styles.helpList}>
                    <li>{t("lore.facet.hiddenHelpWriting")}</li>
                    <li>{t("lore.facet.hiddenHelpSelf")}</li>
                    <li>{t("lore.facet.hiddenHelpOthers")}</li>
                  </ul>
                </div>
              )}

              <button
                type="button"
                role="switch"
                aria-checked={hidden}
                className={`${styles.hiddenSwitchRow} ${hidden ? styles.hiddenSwitchRowActive : ""}`}
                onClick={() => setHidden((v) => !v)}
              >
                <EyeOff size={14} className={styles.hiddenIcon} />
                <span className={styles.hiddenSwitchLabel}>{t("lore.facet.hiddenToggle")}</span>
                <span className={`${styles.toggleTrack} ${hidden ? styles.toggleTrackOn : ""}`} aria-hidden="true">
                  <span className={styles.toggleThumb} />
                </span>
              </button>

              {hidden && (
                <div className={styles.hiddenBody}>
                  <div>
                    <label className={styles.label}>
                      {t("lore.facet.hiddenNoteLabel")}
                      <span className={styles.labelOptional}>{t("lore.facet.hiddenNoteRec")}</span>
                    </label>
                    <textarea
                      className={styles.hiddenNoteInput}
                      rows={2}
                      value={hiddenNote}
                      onChange={(e) => setHiddenNote(e.target.value)}
                      placeholder={t("lore.facet.hiddenNotePlaceholder")}
                    />
                    <div className={styles.tplRow}>
                      {hiddenTemplates.map((tpl) => (
                        <button
                          key={tpl.label}
                          type="button"
                          className={styles.tplBtn}
                          onClick={() => setHiddenNote(tpl.val)}
                        >
                          {tpl.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className={styles.callout}>
                    <AlertCircle size={13} className={styles.calloutIcon} />
                    <span>{hiddenModeCallout}</span>
                  </div>

                  {imageSelections.length > 0 && (
                    <div className={styles.calloutSoft}>
                      <AlertCircle size={12} className={styles.calloutIcon} />
                      <span>{t("lore.facet.hiddenImageWarn")}</span>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* 关联图片 */}
            <div className={styles.section}>
              <FacetImageEditor
                key={`${entity.dirPath}/${file ?? ""}`}
                images={entity.images}
                thumbnails={imageDataUrls}
                selections={imageSelections}
                setSelections={setImageSelections}
                disabled={!loaded || busy}
              />
            </div>

            {/* 状态组与优先级（折叠收起） */}
            <div className={styles.advancedDetails}>
              <button
                type="button"
                className={styles.advancedSummary}
                aria-expanded={advancedOpen}
                onClick={() => setAdvancedOpen((v) => !v)}
              >
                <ChevronRight
                  size={12}
                  className={`${styles.advancedChevron} ${advancedOpen ? styles.advancedChevronOpen : ""}`}
                />
                <span>{t("lore.facet.sectionAdvanced", { defaultValue: "状态组与优先级" })}</span>
                {(activeGroup || priority !== 0) && (
                  <span className={styles.advancedMeta}>
                    {[activeGroup?.name, priority !== 0 ? `#${priority}` : ""].filter(Boolean).join(" · ")}
                  </span>
                )}
              </button>
              {advancedOpen && <div className={styles.advancedBody}>
                <div className={styles.fieldRow}>
                  <div className={styles.fieldGrow}>
                    <label className={styles.label}>
                      {t("lore.facet.fieldGroup", { defaultValue: "状态组" })}
                      <span className={styles.labelOptional}>
                        {t("lore.facet.optional", { defaultValue: "可选" })}
                      </span>
                      {prefilled.group && <span className={styles.prefillBadge}>{prefillLabel}</span>}
                    </label>
                    <Select
                      className={styles.input}
                      ariaLabel={t("lore.facet.fieldGroup")}
                      value={group ? `id:${group}` : ""}
                      options={[
                        { value: "", label: t("lore.stateGroups.none") },
                        ...knownIds.map((id) => ({ value: `id:${id}`, label: definition(id).name || t("lore.stateGroups.create") })),
                        { value: "create", label: t("lore.stateGroups.create") },
                      ]}
                      onChange={(value) => {
                        if (value === "create") {
                          const id = crypto.randomUUID();
                          setGroupEdits({ ...groupEdits, [id]: { id, name: "", description: "" } });
                          setGroup(id);
                        } else {
                          setGroup(value.slice(3));
                        }
                        own("group");
                      }}
                    />
                  </div>
                  <div className={styles.fieldNarrow}>
                    <label className={styles.label}>
                      {t("lore.facet.fieldPriority", { defaultValue: "优先级" })}
                      {prefilled.priority && <span className={styles.prefillBadge}>{prefillLabel}</span>}
                    </label>
                    <input
                      className={styles.input}
                      type="number"
                      value={priority}
                      onChange={(e) => { setPriority(Number(e.target.value)); own("priority"); }}
                    />
                  </div>
                </div>

                {activeGroup && (
                  <div className={styles.fieldGrow}>
                    <label className={styles.label} htmlFor="state-group-name">{t("lore.stateGroups.name")}</label>
                    <input className={styles.input} id="state-group-name" value={activeGroup.name} onChange={(e) => editGroup({ name: e.target.value })} />
                    <label className={styles.label} htmlFor="state-group-description">{t("lore.stateGroups.description")}</label>
                    <input className={styles.input} id="state-group-description" value={activeGroup.description} onChange={(e) => editGroup({ description: e.target.value })} />
                  </div>
                )}
              </div>}
            </div>
          </div>
        </div>

        {error && <div className={`${styles.error} ${styles.errorBar}`} role="alert">{error}</div>}

        <div className={styles.footer}>
          {file && (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnDanger}`}
              onClick={() => setConfirmDeleteOpen(true)}
              disabled={!loaded || busy}
              title={t("lore.facet.delete", { defaultValue: "删除特征" })}
            >
              <Trash2 size={12} strokeWidth={1.8} />
              {t("lore.facet.delete", { defaultValue: "删除特征" })}
            </button>
          )}
          <button
            type="button"
            className={styles.aiLink}
            onClick={() => setShowAi(true)}
            disabled={!loaded || busy}
            title={t("lore.facet.ai.open", { defaultValue: "AI 助手" })}
          >
            <Sparkles size={11} strokeWidth={2} />
            {t("lore.facet.ai.linkLabel", { defaultValue: "AI 助手 · 就这个特征提问或改写" })}
          </button>
          <span className={styles.spacer} />
          <button type="button" className={styles.btn} onClick={requestClose} disabled={busy}>
            {t("common.cancel", { defaultValue: "取消" })}
          </button>
          {/* btnPrimary 只带覆盖色，基础皮在 btn 上 (与其他模态一致) */}
          <button type="button" className={`${styles.btn} ${styles.btnPrimary}`} onClick={handleSave} disabled={!canSave}>
            {busyAction === "save"
              ? t("lore.facet.saving", { defaultValue: "保存中…" })
              : t("lore.facet.saveFacet", { defaultValue: "保存特征" })}
          </button>
        </div>
      </div>
      {showSlots && <CategorySlotsModal categoryId={entity.category} addSlot onClose={() => setShowSlots(false)} onSaved={(_category, id) => { if (id) pickSlot(id); }} />}
    </ModalShell>

    {showAi && (
      <FacetAiAssistantModal
        entity={entity}
        facetTitle={title}
        facetKeys={keys}
        facetBody={body}
        onApply={(patch) => {
          if (patch.body !== undefined) setBody(patch.body);
          if (patch.keys) setKeys(patch.keys);
        }}
        onClose={() => setShowAi(false)}
      />
    )}
    {confirmDeleteOpen && (
      <ConfirmDialog
        title={t("lore.facet.delete", { defaultValue: "删除特征" })}
        message={t("lore.facet.deleteConfirm", {
          title: title.trim() || file || "",
          defaultValue: `删除特征「${title.trim() || file || ""}」？文件将从磁盘移除。`,
        })}
        confirmLabel={t("common.delete", { defaultValue: "删除" })}
        danger
        onConfirm={() => void executeDelete()}
        onClose={() => setConfirmDeleteOpen(false)}
      />
    )}
    </>
  );
}

/** 1,240 / 1.2k — the mockup's own two shapes for the counter. */
function formatTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}
