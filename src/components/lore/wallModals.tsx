import { SchemaMergePanel } from "./SchemaMergePanel";
import type { SchemaChoices } from "../../lib/profile/transferSchema";
import { useState, useRef } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle } from "lucide-react";
import { useTerms } from "../../stores/projectStore";
import { type CategoryId, type ConflictStrategy, type StagedLoreImport } from "../../lib/lore";
import { categoryLabel, defaultCategoryId, findCategory, loreCategories } from "../../lib/profile";
import { useImeGuard } from "../../lib/ime";
import { NewEntryTabs, type NewEntryMode } from "./ai/NewEntryTabs";
import { ModalShell } from "../common/ModalShell";
import styles from "./LoreWall.module.css";
import { categoryColor } from "./catColor";

export function NewEntryModal({
  initialCategory,
  onClose,
  onModeChange,
  onCreate,
}: {
  initialCategory: CategoryId;
  onClose: () => void;
  onModeChange: (mode: NewEntryMode) => void;
  onCreate: (category: CategoryId, name: string) => Promise<void>;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith("zh");
  const [category, setCategory] = useState<CategoryId>(() =>
    findCategory(initialCategory) ? initialCategory : defaultCategoryId(),
  );
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const ime = useImeGuard();
  const shellCloseRef = useRef<(() => void) | null>(null);
  const requestClose = () => (shellCloseRef.current ?? onClose)();

  const handleSubmit = async () => {
    if (!name.trim() || saving) return;
    setSaving(true);
    try {
      await onCreate(category, name);
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalShell overlayClassName={styles.modalBackdrop} onClose={onClose} isDirty={name.trim().length > 0} closeOnBackdrop={false} closeRef={shellCloseRef}>
      <div className={styles.modal}>
        <div className={styles.modalHeader}>
          <div className={styles.modalEyebrow}>{isZh ? "新建条目" : "NEW ENTRY"}</div>
          <div className={styles.modalTitle}>{t("lore.panel.newEntry")}</div>
        </div>

        <div className={styles.modalBody}>
          <NewEntryTabs value="manual" onChange={onModeChange} />
          <label className={styles.modalLabel}>{isZh ? "分类" : "Category"}</label>
          <div className={styles.modalCats}>
            {loreCategories().map((cat) => (
              <span
                key={cat.id}
                className={`${styles.chip} ${category === cat.id ? styles.chipActive : ""}`}
                onClick={() => setCategory(cat.id)}
              >
                <span className={styles.chipDot} style={{ background: categoryColor(cat.id) }} />
                {categoryLabel(cat, isZh)}
              </span>
            ))}
          </div>

          <label className={styles.modalLabel}>{isZh ? "名称" : "Name"}</label>
          <input
            className={styles.modalInput}
            placeholder={t("lore.form.namePlaceholder", { defaultValue: isZh ? "条目名称" : "Entry name" })}
            value={name}
            onChange={(e) => setName(e.target.value)}
            {...ime.imeProps}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !ime.isComposing(e)) void handleSubmit();
            }}
            autoFocus
          />
        </div>

        <div className={styles.modalActions}>
          <button className={styles.btnSecondary} onClick={requestClose}>
            {t("lore.form.cancel", { defaultValue: isZh ? "取消" : "Cancel" })}
          </button>
          <button
            className={styles.btnPrimary}
            onClick={handleSubmit}
            disabled={!name.trim() || saving}
          >
            {saving
              ? t("lore.form.creating", { defaultValue: isZh ? "创建中…" : "Creating…" })
              : t("lore.form.create", { defaultValue: isZh ? "创建" : "Create" })}
          </button>
        </div>
      </div>
    </ModalShell>
  );
}

export function LoreImportModal({
  staged,
  onCancel,
  onApply,
}: {
  staged: StagedLoreImport;
  onCancel: () => void;
  onApply: (strategy: ConflictStrategy, choices: SchemaChoices) => Promise<void>;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith("zh");
  const terms = useTerms();
  const [choices, setChoices] = useState<SchemaChoices>({});
  const [strategy, setStrategy] = useState<ConflictStrategy>("skip");
  const [applying, setApplying] = useState(false);
  const shellCloseRef = useRef<(() => void) | null>(null);
  const requestClose = () => (shellCloseRef.current ?? onCancel)();

  const conflicts = staged.entities.filter((e) => e.conflicts);
  const strategies: { value: ConflictStrategy; label: string }[] = [
    { value: "skip", label: t("lore.transfer.strategySkip") },
    { value: "overwrite", label: t("lore.transfer.strategyOverwrite") },
    { value: "keepBoth", label: t("lore.transfer.strategyKeepBoth") },
  ];

  const handleApply = async () => {
    if (applying) return;
    setApplying(true);
    try {
      await onApply(strategy, choices);
    } finally {
      setApplying(false);
    }
  };

  return (
    <ModalShell overlayClassName={styles.modalBackdrop} onClose={onCancel} closeOnBackdrop={false} closeOnEscape={!applying} closeRef={shellCloseRef}>
      <div className={styles.modal}>
        <div className={styles.modalHeader}>
          <div className={styles.modalEyebrow}>{isZh ? `导入${terms.kb}` : "IMPORT"}</div>
          <div className={styles.modalTitle}>{t("lore.transfer.import")}</div>
        </div>

        <div className={styles.modalBody}>
          <div style={{ font: "400 12.5px/1.7 var(--font-sans)", color: "var(--color-text-secondary)" }}>
            {t("lore.transfer.stagedSummary", { count: staged.entities.length })}
            {staged.manifest?.profileId && (
              <> · {t("lore.transfer.sourceProfile", { profile: staged.manifest.profileId })}</>
            )}
          </div>

          {staged.schema && <SchemaMergePanel {...staged.schema} choices={choices} onChange={setChoices} disabled={applying} />}
          {conflicts.length > 0 && (
            <>
              <div style={{
                display: "flex", alignItems: "center", gap: 6, marginTop: 10,
                font: "500 12px/1.5 var(--font-sans)", color: "var(--color-amber, #b45309)",
              }}>
                <AlertTriangle size={13} />
                {t("lore.transfer.conflictCount", { count: conflicts.length })}
              </div>
              <div style={{ font: "400 12px/1.6 var(--font-sans)", color: "var(--color-text-muted)", marginTop: 4 }}>
                {conflicts.slice(0, 8).map((e) => e.name).join("、")}
                {conflicts.length > 8 && ` …(+${conflicts.length - 8})`}
              </div>

              <label className={styles.modalLabel}>{t("lore.transfer.strategyLabel")}</label>
              <div className={styles.modalCats}>
                {strategies.map((s) => (
                  <span
                    key={s.value}
                    className={`${styles.chip} ${strategy === s.value ? styles.chipActive : ""}`}
                    onClick={() => setStrategy(s.value)}
                  >
                    {s.label}
                  </span>
                ))}
              </div>
              {strategy === "overwrite" && (
                <div style={{ font: "400 12px/1.6 var(--font-sans)", color: "var(--color-text-muted)", marginTop: 6 }}>
                  {t("lore.transfer.strategyOverwriteHint")}
                </div>
              )}
            </>
          )}
        </div>

        <div className={styles.modalActions}>
          <button className={styles.btnSecondary} onClick={requestClose} disabled={applying}>
            {t("lore.form.cancel", { defaultValue: isZh ? "取消" : "Cancel" })}
          </button>
          <button className={styles.btnPrimary} onClick={handleApply} disabled={applying}>
            {applying ? t("lore.transfer.importing") : t("lore.transfer.importConfirm")}
          </button>
        </div>
      </div>
    </ModalShell>
  );
}
