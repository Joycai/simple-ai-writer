import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertCircle, ChevronRight, EyeOff, HelpCircle, Search, X } from "lucide-react";
import { facetKey } from "../../lib/context/loreSelect";
import { indexCategories } from "../../lib/lore/categories";
import { collectionViews, entityCollections, UNGROUPED, ungroupedCount } from "../../lib/lore/collections";
import { baseName, isSamePath, pathKey } from "../../lib/paths";
import { categoryLabel } from "../../lib/profile/model";
import { bindingSelection, matchesBindingFilter } from "../../lib/roleplay/bindingPicker";
import { useLoreStore } from "../../stores/loreStore";
import { useProjectStore, useTerms } from "../../stores/projectStore";
import { Select } from "../common/Select";
import styles from "./RoleBindings.module.css";

export function RoleBindings({ primary, isNarrator = false, bound, onChange }: {
  primary: string | null;
  isNarrator?: boolean;
  bound: string[];
  onChange: (paths: string[]) => void;
}) {
  const { t, i18n } = useTranslation();
  const index = useLoreStore(s => s.index);
  const declared = useProjectStore(s => s.collections);
  useProjectStore(s => s.workspace); // Category display names follow the active packs.
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("");
  const [collection, setCollection] = useState("");
  const [onlyBound, setOnlyBound] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [showHiddenHelp, setShowHiddenHelp] = useState(false);

  const entries = useMemo(() => Object.values(index).flat().sort((a, b) => a.name.localeCompare(b.name)), [index]);
  const anyHidden = useMemo(() => entries.some(e => e.facets?.some(f => f.hidden)), [entries]);
  const selected = useMemo(() => bindingSelection(bound, entries), [bound, entries]);
  const categories = indexCategories(index).filter(c => index[c.id]?.length);
  const categoryNames = new Map(categories.map(c => [c.id, categoryLabel(c, i18n.language.startsWith("zh"))]));
  const collections = useMemo(() => collectionViews(index, declared), [index, declared]);
  const unfiled = useMemo(() => ungroupedCount(index), [index]);
  const q = query.trim().toLowerCase();
  const visible = entries.filter(e => (!onlyBound || selected.boundDirs.has(e.dirPath))
    && matchesBindingFilter(e, category, collection, q));
  const terms = useTerms();
  const searchLabel = t("roleplay.bindPicker.search", { entries: terms.entries });

  function toggle(raw: string) {
    const hit = selected.byKey.get(pathKey(raw));
    onChange(hit ? bound.filter(pin => !hit.paths.includes(pin)) : [...bound, raw]);
  }

  return (
    <section className={styles.picker} aria-label={t("roleplay.composer.bound")}>
      <div className={styles.heading}>
        <div className={styles.headingLeft}>
          <h3>{t("roleplay.composer.bound")}</h3>
          <button
            type="button"
            className={`${styles.helpBtn} ${showHiddenHelp ? styles.helpBtnActive : ""}`}
            onClick={() => setShowHiddenHelp(v => !v)}
            aria-expanded={showHiddenHelp}
            aria-label={t("roleplay.bindPicker.hiddenHelpLabel")}
            title={t("roleplay.bindPicker.hiddenHelpLabel")}
          >
            <HelpCircle size={12} />
          </button>
        </div>
        <span>{t("roleplay.composer.boundCount", { n: selected.byKey.size, tok: selected.tokens.toLocaleString(i18n.language) })}</span>
      </div>
      {((!isNarrator && anyHidden) || showHiddenHelp) && (
        <div className={styles.hiddenBanner}>
          <AlertCircle size={13} className={styles.hiddenBannerIcon} />
          <div className={styles.hiddenBannerBody}>
            <div>
              {isNarrator ? t("lore.facet.hiddenHelpTitle") : t("roleplay.bindPicker.hiddenBanner")}
            </div>
            {showHiddenHelp && (
              <ul className={styles.hiddenHelpList}>
                <li>{t("lore.facet.hiddenHelpWriting")}</li>
                <li>{t("lore.facet.hiddenHelpSelf")}</li>
                <li>{t("lore.facet.hiddenHelpOthers")}</li>
              </ul>
            )}
          </div>
        </div>
      )}
      <label className={styles.search}>
        <Search size={15} aria-hidden />
        <input type="search" value={query} aria-label={searchLabel} placeholder={searchLabel} onChange={e => setQuery(e.target.value)} />
      </label>
      <div className={styles.filters}>
        <Select value={collection} onChange={setCollection} ariaLabel={t("lore.collections.eyebrow")}
          className={styles.select} searchable searchPlaceholder={t("ai.consistency.workspace.searchCollections")}
          noResultsText={t("ai.panel.loreSearchEmpty")}
          options={[{ value: "", label: t("roleplay.bindPicker.allCollections") },
            ...collections.map(c => ({ value: c.name, label: c.name + " · " + c.count })),
            ...(unfiled ? [{ value: UNGROUPED, label: t("lore.collections.ungrouped") + " · " + unfiled }] : [])]} />
        <Select value={category} onChange={setCategory} ariaLabel={t("roleplay.bindPicker.allCategories")}
          className={styles.select} options={[{ value: "", label: t("roleplay.bindPicker.allCategories") },
            ...categories.map(c => ({ value: c.id, label: categoryNames.get(c.id) + " · " + index[c.id].length }))]} />
        <label className={styles.onlyBound}><input type="checkbox" checked={onlyBound} onChange={e => setOnlyBound(e.target.checked)} />
          {t("roleplay.bindPicker.onlyBound")}</label>
      </div>
      {bound.length > 0 && <details className={styles.selected}>
        <summary>{t("roleplay.bindPicker.selected", { n: selected.byKey.size })}</summary>
        <div className={styles.chips}>{Array.from(selected.byKey, ([key, pin]) => {
          const label = pin.entity ? pin.entity.name + " · " + (pin.facet?.title ?? t("roleplay.composer.whole"))
            : baseName(pin.paths[0]) + " · " + t("roleplay.band.deleted");
          return <button key={key} type="button" title={pin.paths[0]} aria-label={t("roleplay.bindPicker.unbind", { name: label })}
            onClick={() => onChange(bound.filter(raw => !pin.paths.includes(raw)))}>
            {label}<X size={12} aria-hidden />
          </button>;
        })}</div>
      </details>}
      <div className={styles.list}>
        {visible.map(e => {
          const facets = e.facets ?? [];
          const resident = primary != null && isSamePath(primary, e.dirPath);
          const core = selected.byKey.has(pathKey(e.dirPath));
          const count = facets.filter(f => selected.byKey.has(pathKey(facetKey(e.dirPath, f.file)))).length + Number(core && !resident);
          const expanded = open === e.dirPath;
          return <div key={e.dirPath} className={styles.entry}>
            <button type="button" className={styles.row} aria-expanded={expanded}
              onClick={() => setOpen(expanded ? null : e.dirPath)}>
              <ChevronRight size={15} className={expanded ? styles.expanded : undefined} aria-hidden />
              <span className={styles.identity}><strong>{e.name}</strong><small>{[categoryNames.get(e.category), ...entityCollections(e)].filter(Boolean).join(" · ")}</small></span>
              {resident && <small>{t("roleplay.composer.refResident")}</small>}
              <span className={styles.count}>{count}/{facets.length + Number(!resident)}</span>
            </button>
            {expanded && <div className={styles.parts}>
              <label className={styles.part}>
                <input type="checkbox" checked={core || resident} disabled={resident} onChange={() => toggle(e.dirPath)} />
                <span><strong>{t("roleplay.composer.core")}</strong><small>{resident ? t("roleplay.composer.primaryResident") : e.summary}</small></span>
              </label>
              {!resident && <button type="button" className={styles.whole} onClick={() => toggle(e.dirPath)}>
                {core ? t("roleplay.composer.unpickWhole") : t("roleplay.composer.pickWhole")}
              </button>}
              {facets.map(f => {
                const pin = facetKey(e.dirPath, f.file);
                const checked = selected.byKey.has(pathKey(pin));
                return <label className={styles.part} key={f.file}>
                  <input type="checkbox" checked={checked} onChange={() => toggle(pin)} />
                  <span>
                    <strong>
                      {[f.slot, f.title].filter(Boolean).join(" · ")}
                      {f.hidden && (
                        <span className={styles.hiddenChip}>
                          <EyeOff size={10} />
                          {t("roleplay.bindPicker.hiddenBadge")}
                          {!isNarrator && (
                            <>
                              {" · "}
                              {resident
                                ? t("roleplay.bindPicker.hiddenSelf")
                                : checked
                                  ? t("roleplay.bindPicker.hiddenBound")
                                  : t("roleplay.bindPicker.hiddenIsolated")}
                            </>
                          )}
                        </span>
                      )}
                    </strong>
                    <small>{f.keys.join(" / ")}</small>
                  </span>
                  <small className={styles.count}>{Math.max(1, f.charCount)} tok</small>
                </label>;
              })}
            </div>}
          </div>;
        })}
        {!visible.length && <div className={styles.empty}>
          {entries.length ? t("roleplay.bindPicker.noMatch", { entries: terms.entries }) : t("roleplay.composer.noEntities")}
          {entries.length > 0 && <button type="button" onClick={() => {
            setCategory(""); setCollection(""); setQuery(""); setOnlyBound(false);
          }}>{t("roleplay.bindPicker.clearFilters")}</button>}
        </div>}
      </div>
    </section>
  );
}
