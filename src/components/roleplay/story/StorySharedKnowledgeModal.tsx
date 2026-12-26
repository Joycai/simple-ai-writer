import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { BookOpen, Check, ChevronRight, Search, X } from "lucide-react";
import type { LoreEntity } from "../../../lib/lore/model";
import { indexCategories } from "../../../lib/lore/categories";
import { categoryLabel } from "../../../lib/profile/model";
import { isSamePath, pathKey } from "../../../lib/paths";
import type { CoreVisibility, FacetVisibility, KnowledgePoolEntry } from "../../../lib/roleplay/model";
import type { StorySharedKnowledge } from "../../../lib/roleplay/story/model";
import { useLoreStore } from "../../../stores/loreStore";
import { useProjectStore } from "../../../stores/projectStore";
import { ModalShell } from "../../common/ModalShell";
import { FacetVisibilityRow } from "../RoleKnowledgePicker";
import styles from "./StorySharedKnowledgeModal.module.css";

export function StorySharedKnowledgeModal({
  initial,
  onSave,
  onClose,
}: {
  initial: StorySharedKnowledge;
  onSave: (next: StorySharedKnowledge) => Promise<void>;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const loreIndex = useLoreStore((s) => s.index);
  const workspace = useProjectStore((s) => s.workspace);
  const isZh = i18n.language.startsWith("zh");
  const categoryNames = useMemo(
    () => new Map(indexCategories(loreIndex).map((c) => [c.id, categoryLabel(c, isZh)])),
    [loreIndex, workspace, isZh],
  );

  const [premise, setPremise] = useState(initial.premise);
  const [notes, setNotes] = useState(initial.notes);
  const [pool, setPool] = useState<KnowledgePoolEntry[]>(() => initial.pool.map((e) => ({
    ...e,
    ...(e.facets ? { facets: { ...e.facets } } : {}),
  })));
  const [query, setQuery] = useState("");
  const [onlySelected, setOnlySelected] = useState(false);
  const [expandedDir, setExpandedDir] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const entries = useMemo(
    () => Object.values(loreIndex).flat().sort((a, b) => a.name.localeCompare(b.name)),
    [loreIndex],
  );
  const poolByKey = useMemo(() => {
    const map = new Map<string, KnowledgePoolEntry>();
    for (const item of pool) map.set(pathKey(item.dirPath), item);
    return map;
  }, [pool]);

  const byKey = useMemo(
    () => new Map(entries.map((e) => [pathKey(e.dirPath), e] as const)),
    [entries],
  );
  const staleEntries = useMemo(
    () => pool.filter((item) => !byKey.has(pathKey(item.dirPath))),
    [pool, byKey],
  );

  const visibleEntries = useMemo(() => {
    const q = query.trim().toLowerCase();
    return entries.filter((e) => {
      const inPool = poolByKey.has(pathKey(e.dirPath));
      if (onlySelected && !inPool) return false;
      if (!q) return true;
      return (
        e.name.toLowerCase().includes(q)
        || e.summary.toLowerCase().includes(q)
        || e.aliases.some((a) => a.toLowerCase().includes(q))
      );
    });
  }, [entries, poolByKey, onlySelected, query]);

  const dirty =
    premise !== initial.premise
    || notes !== initial.notes
    || JSON.stringify(pool) !== JSON.stringify(initial.pool);

  const togglePool = (dirPath: string) => {
    const exists = pool.some((e) => isSamePath(e.dirPath, dirPath));
    if (exists) {
      setPool((prev) => prev.filter((e) => !isSamePath(e.dirPath, dirPath)));
    } else {
      setPool((prev) => [...prev, { dirPath, core: "default" }]);
    }
  };

  const setCore = (dirPath: string, core: CoreVisibility) => {
    setPool((prev) => prev.map((e) => (isSamePath(e.dirPath, dirPath) ? { ...e, core } : e)));
  };

  const setFacet = (dirPath: string, facetFile: string, vis: FacetVisibility) => {
    setPool((prev) => prev.map((e) => {
      if (!isSamePath(e.dirPath, dirPath)) return e;
      const next = { ...(e.facets ?? {}) };
      if (vis === "default") delete next[facetFile];
      else next[facetFile] = vis;
      return Object.keys(next).length ? { ...e, facets: next } : { dirPath: e.dirPath, core: e.core };
    }));
  };

  const submit = async () => {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      await onSave({ premise: premise.trim(), notes: notes.trim(), pool });
      onClose();
    } catch (e) {
      setError(String(e));
      setSaving(false);
    }
  };

  const requestClose = () => {
    if (saving) return;
    if (dirty && !window.confirm(t("common.unsavedConfirm"))) return;
    onClose();
  };

  return (
    <ModalShell
      overlayClassName={styles.overlay}
      onClose={onClose}
      isDirty={dirty}
      closeOnBackdrop={!saving}
      closeOnEscape={!saving}
      focusScopeLabel={t("roleplay.story.shared.title", { defaultValue: "故事公共背景与知识" })}
    >
      <section className={styles.panel}>
        <header className={styles.head}>
          <BookOpen size={16} />
          <div className={styles.headText}>
            <h2 className={styles.title}>
              {t("roleplay.story.shared.title", { defaultValue: "故事公共背景与知识" })}
            </h2>
            <p className={styles.sub}>
              {t("roleplay.story.shared.sub", {
                defaultValue: "故事内所有 AI 角色都能看到这些只读公共前提；角色个人隐藏覆写仍优先生效。",
              })}
            </p>
          </div>
          <button
            type="button"
            className={styles.iconBtn}
            onClick={requestClose}
            disabled={saving}
            aria-label={t("common.close")}
          >
            <X size={15} />
          </button>
        </header>

        <div className={styles.body} inert={saving || undefined}>
          <div className={styles.field}>
            <label className={styles.label} htmlFor="story-shared-premise">
              {t("roleplay.story.shared.premiseLabel", { defaultValue: "故事公共背景介绍" })}
            </label>
            <textarea
              id="story-shared-premise"
              className={styles.textarea}
              rows={3}
              value={premise}
              disabled={saving}
              onChange={(e) => setPremise(e.target.value)}
              placeholder={t("roleplay.story.shared.premisePlaceholder", {
                defaultValue: "所有参演角色都知晓的时代、地点、基本局势与开端前提…",
              })}
            />
          </div>

          <div className={styles.field}>
            <label className={styles.label} htmlFor="story-shared-notes">
              {t("roleplay.story.shared.notesLabel", { defaultValue: "公共规则与公开备忘" })}
            </label>
            <textarea
              id="story-shared-notes"
              className={styles.textarea}
              rows={2}
              value={notes}
              disabled={saving}
              onChange={(e) => setNotes(e.target.value)}
              placeholder={t("roleplay.story.shared.notesPlaceholder", {
                defaultValue: "例如：江湖礼俗、共同约定的暗号或世界运行准则…",
              })}
            />
          </div>

          <div className={styles.field}>
            <div className={styles.poolHead}>
              <span className={styles.label}>
                {t("roleplay.story.shared.poolLabel", {
                  n: pool.length,
                  defaultValue: `公共知识池（${pool.length}）`,
                })}
              </span>
              {staleEntries.length > 0 && (
                <button
                  type="button"
                  disabled={saving}
                  className={styles.clearStaleBtn}
                  onClick={() => setPool((prev) => prev.filter((item) => byKey.has(pathKey(item.dirPath))))}
                >
                  {t("roleplay.knowledge.staleSummary", { n: staleEntries.length })} · {t("roleplay.story.shared.clearStale", { defaultValue: "清理失效项" })}
                </button>
              )}
              <label className={styles.onlyToggle}>
                <input
                  type="checkbox"
                  checked={onlySelected}
                  disabled={saving}
                  onChange={(e) => setOnlySelected(e.target.checked)}
                />
                {t("roleplay.story.shared.onlySelected", { defaultValue: "只看已选" })}
              </label>
            </div>

            <div className={styles.searchRow}>
              <Search size={13} />
              <input
                type="search"
                className={styles.searchInput}
                value={query}
                disabled={saving}
                onChange={(e) => setQuery(e.target.value)}
                aria-label={t("roleplay.story.shared.searchLore", { defaultValue: "搜索知识库条目…" })}
                placeholder={t("roleplay.story.shared.searchLore", { defaultValue: "搜索知识库条目…" })}
              />
            </div>

            <div className={styles.list}>
              {visibleEntries.length === 0 ? (
                <div className={styles.empty}>
                  {t("roleplay.story.shared.noLore", { defaultValue: "没有符合条件的知识库条目。" })}
                </div>
              ) : (
                visibleEntries.map((entity: LoreEntity) => {
                  const item = poolByKey.get(pathKey(entity.dirPath));
                  const checked = Boolean(item);
                  const expanded = checked && expandedDir === entity.dirPath;
                  return (
                    <div key={entity.dirPath} className={styles.entry}>
                      <div className={styles.entryRow}>
                        <button
                          type="button"
                          disabled={saving}
                          className={`${styles.checkBtn} ${checked ? styles.checkBtnOn : ""}`}
                          aria-pressed={checked}
                          onClick={() => togglePool(entity.dirPath)}
                          aria-label={entity.name}
                        >
                          {checked && <Check size={11} />}
                        </button>
                        <button
                          type="button"
                          disabled={saving || !checked}
                          className={styles.entryMain}
                          onClick={() => setExpandedDir(expanded ? null : entity.dirPath)}
                          aria-expanded={checked ? expanded : undefined}
                        >
                          <ChevronRight
                            size={13}
                            className={expanded ? styles.caretOpen : styles.caret}
                          />
                          <span className={styles.entryName}>{entity.name}</span>
                          <span className={styles.entryCat}>
                            {categoryNames.get(entity.category) ?? entity.category}
                          </span>
                          {item?.core === "resident" && (
                            <span className={styles.resBadge}>
                              {t("roleplay.knowledge.visResident", { defaultValue: "常驻" })}
                            </span>
                          )}
                        </button>
                      </div>
                      {expanded && item && (
                        <div className={styles.entryDetails}>
                          <div className={styles.coreBar}>
                            <span>{t("roleplay.composer.core")}</span>
                            <div className={styles.seg} role="group" aria-label={t("roleplay.composer.core")}>
                              {(["default", "resident"] as const).map((mode) => (
                                <button
                                  key={mode}
                                  type="button"
                                  disabled={saving}
                                  aria-pressed={item.core === mode}
                                  className={`${styles.segBtn} ${item.core === mode ? styles.segBtnOn : ""}`}
                                  onClick={() => setCore(entity.dirPath, mode)}
                                >
                                  {mode === "resident"
                                    ? t("roleplay.knowledge.visResident", { defaultValue: "常驻" })
                                    : t("roleplay.knowledge.coreOnDemand", { defaultValue: "按需" })}
                                </button>
                              ))}
                            </div>
                          </div>
                          {(entity.facets ?? []).map((f) => (
                            <FacetVisibilityRow
                              key={f.file}
                              facet={f}
                              visibility={item.facets?.[f.file] ?? "default"}
                              onChange={(vis) => setFacet(entity.dirPath, f.file, vis)}
                            />
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {error && <p className={styles.error} role="alert">{error}</p>}
        </div>

        <footer className={styles.foot}>
          <button type="button" className={styles.ghostBtn} onClick={requestClose} disabled={saving}>
            {t("common.cancel")}
          </button>
          <button type="button" className={styles.primaryBtn} onClick={() => void submit()} disabled={saving}>
            {t("common.save")}
          </button>
        </footer>
      </section>
    </ModalShell>
  );
}
