import { useState } from "react";
import { ChevronDown } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ConnPair } from "../../lib/ai/conn";
import { MAX_DRAFTS } from "../../lib/ai/drafts";
import { GenerateDialog } from "./GenerateDialog";
import styles from "./AiPanel.module.css";

export function ParallelWritingPicker({ candidates, selected, disabled, onChange }: {
  candidates: readonly ConnPair[];
  selected: readonly string[] | null;
  disabled: boolean;
  onChange: (ids: string[] | null) => void;
}) {
  const { t } = useTranslation();
  const [pending, setPending] = useState<string[] | null>(null);
  const [query, setQuery] = useState("");
  const candidateIds = new Set(candidates.map(({ model }) => model.id));
  const checked = (pending ?? []).filter(id => candidateIds.has(id));
  const selectionUnavailable = !!selected?.some(id => !candidateIds.has(id));
  const names = (selected ?? []).flatMap(id => {
    const candidate = candidates.find(({ model }) => model.id === id);
    return candidate ? [candidate.model.name || candidate.model.modelId] : [];
  });
  const queryText = query.trim().toLowerCase();
  const matches = candidates.filter(({ model, provider }) =>
    `${model.name} ${model.modelId} ${provider.name}`.toLowerCase().includes(queryText));

  function finish(ids: string[] | null) {
    if (disabled) return;
    onChange(ids);
    setPending(null);
  }

  return (
    <section className={styles.section} aria-label={t("ai.panel.parallel.models")}>
      <div className={styles.generateHeader}>
        <span className={styles.sectionLabel}>{t("ai.panel.parallel.models")}</span>
        {selected && <span className={styles.sectionMeta}>{t("ai.panel.parallel.selectedCount", { n: selected.length })}</span>}
      </div>
      <button
        type="button"
        className={styles.writingModelTrigger}
        aria-haspopup="dialog"
        disabled={disabled}
        onClick={() => { setQuery(""); setPending(selected ? [...selected] : []); }}
      >
        <span>{selected ? names.join(" · ") || t("ai.panel.parallel.unavailable") : t("ai.modelPicker.followGlobal")}</span>
        <span>{t("ai.panel.parallel.choose")} <ChevronDown size={14} aria-hidden /></span>
      </button>
      {selectionUnavailable ? <p className={styles.errorLine} role="status">{t("ai.panel.parallel.reselect")}</p>
        : <p className={styles.hintLine}>{selected && selected.length > 1
          ? t("ai.panel.parallel.requestHint", { count: selected.length })
          : t("ai.panel.parallel.pickHint")}</p>}
      {pending && (
        <GenerateDialog title={t("ai.panel.parallel.choose")} onClose={() => setPending(null)}>
          <input
            type="search"
            className={styles.searchInput}
            aria-label={t("ai.panel.parallel.search")}
            placeholder={t("ai.panel.parallel.search")}
            value={query}
            onChange={event => setQuery(event.target.value)}
          />
          <div className={styles.writingModelList}>
            {matches.map(({ model, provider }) => {
              const isChecked = checked.includes(model.id);
              return (
                <label key={model.id} className={styles.writingModelChoice}>
                  <input
                    type="checkbox"
                    checked={isChecked}
                    disabled={!isChecked && checked.length >= MAX_DRAFTS}
                    onChange={() => setPending(isChecked ? checked.filter(id => id !== model.id) : [...checked, model.id])}
                  />
                  <span>
                    <strong>{model.name || model.modelId}</strong>
                    <small>{provider.name} · {model.modelId}</small>
                  </span>
                </label>
              );
            })}
            {!matches.length && <p className={styles.hintLine}>{t("ai.panel.parallel.noMatches")}</p>}
          </div>
          <div className={styles.writingModelActions}>
            <button type="button" className={styles.btnSecondary} disabled={disabled} onClick={() => finish(null)}>
              {t("ai.modelPicker.followGlobal")}
            </button>
            <small className={styles.sectionMeta}>{t("ai.panel.parallel.selectionLimit", { n: checked.length, max: MAX_DRAFTS })}</small>
            <button type="button" className={styles.btnPrimary} disabled={disabled || !checked.length} onClick={() => finish(checked)}>
              {t("ai.panel.parallel.done")}
            </button>
          </div>
        </GenerateDialog>
      )}
    </section>
  );
}
