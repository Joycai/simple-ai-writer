import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertCircle, ChevronRight, EyeOff, FolderPlus, HelpCircle, Info, RotateCcw, Search, UserCheck, X } from "lucide-react";
import { indexCategories } from "../../lib/lore/categories";
import { collectionViews, entityCollections, inScope, UNGROUPED, ungroupedCount } from "../../lib/lore/collections";
import type { LoreEntity, LoreFacet } from "../../lib/lore/model";
import { baseName, isSamePath, pathKey } from "../../lib/paths";
import { categoryLabel } from "../../lib/profile/model";
import { matchesBindingFilter } from "../../lib/roleplay/bindingPicker";
import {
  addPoolEntriesBatch, countLiveFacetOverrides, hasPoolOverrides, resetPoolEntryOverrides,
  setPoolCore, setPoolEntry, setPoolFacetVisibility,
} from "../../lib/roleplay/knowledge";
import type {
  AuthorPersona, CoreVisibility, FacetVisibility, KnowledgePoolEntry, RoleKnowledgeConfig,
} from "../../lib/roleplay/model";
import { useLoreStore } from "../../stores/loreStore";
import { useProjectStore, useTerms } from "../../stores/projectStore";
import { Select } from "../common/Select";
import styles from "./RoleKnowledgePicker.module.css";

function facetModeTag(facet: LoreFacet, t: ReturnType<typeof useTranslation>["t"]): string {
  if (facet.mode === "always") return t("roleplay.knowledge.modeAlways", { defaultValue: "总是" });
  if (facet.mode === "manual") return t("roleplay.knowledge.modeManual", { defaultValue: "仅手动" });
  return facet.keys.length > 0
    ? t("roleplay.knowledge.modeAutoKeys", { defaultValue: "自动·关键词" })
    : t("roleplay.knowledge.modeAuto", { defaultValue: "自动" });
}

export function FacetVisibilityRow({
  facet,
  visibility,
  isPrimary,
  onChange,
}: {
  facet: LoreFacet;
  visibility: FacetVisibility;
  isPrimary?: boolean;
  onChange: (next: FacetVisibility) => void;
}) {
  const { t } = useTranslation();
  const options: { value: FacetVisibility; label: string }[] = [
    { value: "default", label: t("roleplay.knowledge.visDefault", { defaultValue: "默认" }) },
    { value: "resident", label: t("roleplay.knowledge.visResident", { defaultValue: "常驻" }) },
    { value: "hidden", label: t("roleplay.knowledge.visHidden", { defaultValue: "隐藏" }) },
  ];
  const hiddenHint = facet.hidden
    ? isPrimary
      ? t("roleplay.bindPicker.hiddenSelf", { defaultValue: "本人秘密" })
      : visibility === "resident"
        ? t("roleplay.bindPicker.hiddenBound", { defaultValue: "知情人放行" })
        : t("roleplay.bindPicker.hiddenIsolated", { defaultValue: "已隔离" })
    : null;

  return (
    <div className={`${styles.facetRow} ${visibility === "hidden" ? styles.facetRowHidden : ""}`}>
      <div className={styles.facetMeta}>
        <div className={styles.facetTitleLine}>
          <strong>{[facet.slot, facet.title].filter(Boolean).join(" · ")}</strong>
          <span className={styles.ruleBadge}>{facetModeTag(facet, t)}</span>
          {facet.hidden && (
            <span className={styles.hiddenChip}>
              <EyeOff size={10} />
              {t("roleplay.bindPicker.hiddenBadge", { defaultValue: "隐藏" })}
              {hiddenHint ? ` · ${hiddenHint}` : ""}
            </span>
          )}
          <span className={styles.facetTok}>{Math.max(1, facet.charCount)} tok</span>
        </div>
        {facet.keys.length > 0 && (
          <small className={styles.facetKeys}>{facet.keys.join(" / ")}</small>
        )}
      </div>
      <div className={styles.seg} role="group" aria-label={facet.title}>
        {options.map((opt) => (
          <button
            key={opt.value}
            type="button"
            className={`${styles.segBtn} ${visibility === opt.value ? styles[`seg_${opt.value}`] : ""}`}
            aria-pressed={visibility === opt.value}
            onClick={() => onChange(opt.value)}
          >
            {opt.label}
          </button>
        ))}
      </div>
    </div>
  );
}

export function RoleKnowledgePicker({
  primary,
  knowledge,
  onChange,
  currentPersona,
}: {
  primary: string | null;
  knowledge: RoleKnowledgeConfig;
  onChange: (next: RoleKnowledgeConfig) => void;
  currentPersona?: AuthorPersona | null;
}) {
  const { t, i18n } = useTranslation();
  const index = useLoreStore((s) => s.index);
  const declared = useProjectStore((s) => s.collections);
  useProjectStore((s) => s.workspace);
  const terms = useTerms();

  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("");
  const [collection, setCollection] = useState("");
  const [onlyPooled, setOnlyPooled] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [showHelp, setShowHelp] = useState(false);

  const allEntries = useMemo(
    () => Object.values(index).flat().sort((a, b) => a.name.localeCompare(b.name)),
    [index],
  );
  const primaryEntry = useMemo(
    () => (primary ? allEntries.find((e) => isSamePath(e.dirPath, primary)) : undefined),
    [allEntries, primary],
  );
  const nonPrimaryEntries = useMemo(
    () => allEntries.filter((e) => !primary || !isSamePath(e.dirPath, primary)),
    [allEntries, primary],
  );
  const byKey = useMemo(
    () => new Map(allEntries.map((e) => [pathKey(e.dirPath), e] as const)),
    [allEntries],
  );

  const displayedPool = useMemo(
    () => (knowledge.mode === "restricted" ? knowledge.pool : knowledge.pool.filter(hasPoolOverrides)),
    [knowledge.mode, knowledge.pool],
  );
  const displayedPoolByKey = useMemo(() => {
    const map = new Map<string, KnowledgePoolEntry>();
    for (const item of displayedPool) {
      map.set(pathKey(item.dirPath), item);
    }
    return map;
  }, [displayedPool]);
  const poolByKey = useMemo(() => {
    const map = new Map<string, KnowledgePoolEntry>();
    for (const item of knowledge.pool) {
      map.set(pathKey(item.dirPath), item);
    }
    return map;
  }, [knowledge.pool]);

  const residentTokens = useMemo(() => {
    let tok = 0;
    if (primaryEntry && knowledge.primaryFacets) {
      for (const [file, vis] of Object.entries(knowledge.primaryFacets)) {
        if (vis !== "resident") continue;
        const facet = primaryEntry.facets.find((f) => f.file === file);
        tok += Math.max(1, facet?.charCount ?? 200);
      }
    }
    for (const item of knowledge.pool) {
      const entity = byKey.get(pathKey(item.dirPath));
      if (!entity) continue;
      if (item.core === "resident") tok += Math.max(1, entity.summary.length + 400);
      if (item.facets) {
        for (const [file, vis] of Object.entries(item.facets)) {
          if (vis !== "resident") continue;
          const facet = entity.facets.find((f) => f.file === file);
          tok += Math.max(1, facet?.charCount ?? 200);
        }
      }
    }
    return tok;
  }, [primaryEntry, knowledge, byKey]);

  const temporaryPersonaEntity = useMemo(() => {
    if (knowledge.mode !== "restricted" || currentPersona?.mode !== "lore" || !currentPersona.dirPath) return null;
    const entity = byKey.get(pathKey(currentPersona.dirPath));
    if (!entity) return null;
    if (primary && isSamePath(entity.dirPath, primary)) return null;
    if (poolByKey.has(pathKey(entity.dirPath))) return null;
    return entity;
  }, [knowledge.mode, currentPersona, byKey, primary, poolByKey]);

  const categories = indexCategories(index).filter((c) => index[c.id]?.length);
  const categoryNames = new Map(categories.map((c) => [c.id, categoryLabel(c, i18n.language.startsWith("zh"))]));
  const collections = useMemo(() => collectionViews(index, declared), [index, declared]);
  const unfiled = useMemo(() => ungroupedCount(index), [index]);

  const q = query.trim().toLowerCase();
  const visible = nonPrimaryEntries.filter((e) =>
    (!onlyPooled || displayedPoolByKey.has(pathKey(e.dirPath)))
    && matchesBindingFilter(e, category, collection, q),
  );

  const batchCollectionOptions = useMemo(() => {
    const opts: { value: string; label: string }[] = [];
    for (const col of collections) {
      const addable = nonPrimaryEntries.filter(
        (e) => inScope(e, [col.name]) && !poolByKey.has(pathKey(e.dirPath)),
      ).length;
      if (addable > 0) {
        opts.push({
          value: col.name,
          label: `${col.name} (+${addable})`,
        });
      }
    }
    if (unfiled > 0) {
      const addable = nonPrimaryEntries.filter(
        (e) => inScope(e, [UNGROUPED]) && !poolByKey.has(pathKey(e.dirPath)),
      ).length;
      if (addable > 0) {
        opts.push({
          value: UNGROUPED,
          label: `${t("lore.collections.ungrouped")} (+${addable})`,
        });
      }
    }
    return opts;
  }, [collections, unfiled, nonPrimaryEntries, poolByKey, t]);

  const handleBatchAddCollection = (colName: string) => {
    if (!colName) return;
    const dirs = nonPrimaryEntries
      .filter((e) => inScope(e, [colName]))
      .map((e) => e.dirPath);
    onChange(addPoolEntriesBatch(knowledge, dirs, primary));
  };

  const stalePoolCount = displayedPool.filter((item) => !byKey.has(pathKey(item.dirPath))).length;
  const searchLabel = t("roleplay.bindPicker.search", { entries: terms.entries });

  return (
    <section className={styles.picker} aria-label={t("roleplay.knowledge.title", { defaultValue: "知识范围" })}>
      <div className={styles.heading}>
        <div className={styles.headingLeft}>
          <h3>{t("roleplay.knowledge.title", { defaultValue: "知识范围" })}</h3>
          <button
            type="button"
            className={`${styles.helpBtn} ${showHelp ? styles.helpBtnActive : ""}`}
            onClick={() => setShowHelp((v) => !v)}
            aria-expanded={showHelp}
            aria-label={t("roleplay.knowledge.helpLabel", { defaultValue: "查看知识范围与可见度规则" })}
            title={t("roleplay.knowledge.helpLabel", { defaultValue: "查看知识范围与可见度规则" })}
          >
            <HelpCircle size={12} />
          </button>
        </div>
        <span>
          {knowledge.mode === "restricted"
            ? t("roleplay.knowledge.countRestricted", {
                n: displayedPool.length,
                tok: residentTokens.toLocaleString(i18n.language),
                defaultValue: `池内 ${displayedPool.length} 条 · 常驻约 ${residentTokens.toLocaleString(i18n.language)} tok`,
              })
            : t("roleplay.knowledge.countAll", {
                n: displayedPool.length,
                tok: residentTokens.toLocaleString(i18n.language),
                defaultValue: `不限范围 · 自定义 ${displayedPool.length} 条 · 常驻约 ${residentTokens.toLocaleString(i18n.language)} tok`,
              })}
        </span>
      </div>

      <div className={styles.modeGrid} role="group" aria-label={t("roleplay.knowledge.modeLabel", { defaultValue: "范围模式" })}>
        <button
          type="button"
          className={`${styles.modeCard} ${knowledge.mode === "restricted" ? styles.modeCardActive : ""}`}
          aria-pressed={knowledge.mode === "restricted"}
          onClick={() => onChange({ ...knowledge, mode: "restricted" })}
        >
          <strong>{t("roleplay.knowledge.modeRestricted", { defaultValue: "仅限知识池" })}</strong>
          <small>
            {t("roleplay.knowledge.modeRestrictedDesc", {
              defaultValue: "角色只能检索和查询池内条目（加上当前对话者）；池外内容完全不可见。",
            })}
          </small>
        </button>
        <button
          type="button"
          className={`${styles.modeCard} ${knowledge.mode === "all" ? styles.modeCardActive : ""}`}
          aria-pressed={knowledge.mode === "all"}
          onClick={() => onChange({ ...knowledge, mode: "all" })}
        >
          <strong>{t("roleplay.knowledge.modeAll", { defaultValue: "不限范围" })}</strong>
          <small>
            {t("roleplay.knowledge.modeAllDesc", {
              defaultValue: "跟随项目取材范围按需命中全库；仍可在下方展开条目单独设为常驻或隐藏。",
            })}
          </small>
        </button>
      </div>

      <div className={styles.guideBanner}>
        <Info size={13} className={styles.guideIcon} />
        <div className={styles.guideBody}>
          <div>
            {t("roleplay.knowledge.guideSummary", {
              defaultValue:
                "主角条目会自动常驻并排除在此列表外；其自身特征请在「扮演设置」中调整。玩家若以知识库条目身份对话且不在池内，会自动以「默认」规则临时入池。",
            })}
          </div>
          {showHelp && (
            <ul className={styles.guideList}>
              <li>
                {t("roleplay.knowledge.guideHelpCore", {
                  defaultValue: "主条目（index.md）：「按需」在对话提到名称或别名时注入；「常驻」直接驻留上下文且不占每轮检索预算。",
                })}
              </li>
              <li>
                {t("roleplay.knowledge.guideHelpFacet", {
                  defaultValue: "特征：「默认」按条目自身规则触发（他人隐藏信息默认隔离）；「常驻」始终驻留并解锁隐藏信息；「隐藏」无论如何都不会被该角色看见。",
                })}
              </li>
              <li>
                {t("roleplay.knowledge.guideHelpTools", {
                  defaultValue: "「仅限知识池」同时约束自动检索与角色工具（列表 / 读取条目 / 读取配图），适合剧透隔离与角色认知边界。",
                })}
              </li>
            </ul>
          )}
        </div>
      </div>

      {temporaryPersonaEntity && (
        <div className={styles.tempPersonaBanner}>
          <UserCheck size={13} />
          <span>
            {t("roleplay.knowledge.tempPersonaNotice", {
              name: temporaryPersonaEntity.name,
              defaultValue: `当前对话者临时入池：「${temporaryPersonaEntity.name}」（主条目按需 · 特征默认，切换身份后自动移出）`,
            })}
          </span>
        </div>
      )}

      {primaryEntry && (
        <div className={styles.primaryNote}>
          {t("roleplay.knowledge.primaryExcluded", {
            name: primaryEntry.name,
            defaultValue: `主角条目「${primaryEntry.name}」已作为扮演主体，不能重复放入知识池。`,
          })}
        </div>
      )}

      <label className={styles.search}>
        <Search size={15} aria-hidden />
        <input
          type="search"
          value={query}
          aria-label={searchLabel}
          placeholder={searchLabel}
          onChange={(e) => setQuery(e.target.value)}
        />
      </label>

      <div className={styles.filters}>
        <Select
          value={collection}
          onChange={setCollection}
          ariaLabel={t("lore.collections.eyebrow")}
          className={styles.select}
          searchable
          searchPlaceholder={t("ai.consistency.workspace.searchCollections")}
          noResultsText={t("ai.panel.loreSearchEmpty")}
          options={[
            { value: "", label: t("roleplay.bindPicker.allCollections") },
            ...collections.map((c) => ({ value: c.name, label: `${c.name} · ${c.count}` })),
            ...(unfiled ? [{ value: UNGROUPED, label: `${t("lore.collections.ungrouped")} · ${unfiled}` }] : []),
          ]}
        />
        <Select
          value={category}
          onChange={setCategory}
          ariaLabel={t("roleplay.bindPicker.allCategories")}
          className={styles.select}
          options={[
            { value: "", label: t("roleplay.bindPicker.allCategories") },
            ...categories.map((c) => ({ value: c.id, label: `${categoryNames.get(c.id)} · ${index[c.id].length}` })),
          ]}
        />
        {knowledge.mode === "restricted" && batchCollectionOptions.length > 0 && (
          <div className={styles.batchWrap}>
            <FolderPlus size={13} aria-hidden />
            <Select
              value=""
              onChange={handleBatchAddCollection}
              ariaLabel={t("roleplay.knowledge.batchAddCollection", { defaultValue: "按集合批量加入" })}
              className={styles.batchSelect}
              placeholder={t("roleplay.knowledge.batchAddCollection", { defaultValue: "按集合批量加入" })}
              options={batchCollectionOptions}
            />
          </div>
        )}
        <label className={styles.onlyBound}>
          <input type="checkbox" checked={onlyPooled} onChange={(e) => setOnlyPooled(e.target.checked)} />
          {knowledge.mode === "restricted"
            ? t("roleplay.knowledge.onlyPooled", { defaultValue: "只看池内" })
            : t("roleplay.knowledge.onlyConfigured", { defaultValue: "只看已配置" })}
        </label>
      </div>

      {displayedPool.length > 0 && (
        <details className={styles.selected}>
          <summary>
            {knowledge.mode === "restricted"
              ? t("roleplay.knowledge.poolSummary", { n: displayedPool.length, defaultValue: `已入池条目（${displayedPool.length}）` })
              : t("roleplay.knowledge.customSummary", { n: displayedPool.length, defaultValue: `已自定义条目（${displayedPool.length}）` })}
            {stalePoolCount > 0 ? ` · ${t("roleplay.knowledge.staleSummary", { n: stalePoolCount, defaultValue: `${stalePoolCount} 条已失效` })}` : ""}
          </summary>
          <div className={styles.chips}>
            {displayedPool.map((item) => {
              const entity = byKey.get(pathKey(item.dirPath));
              const { resident: resCount, hidden: hidCount } = entity
                ? countLiveFacetOverrides(entity.facets, item.facets)
                : {
                    resident: Object.values(item.facets ?? {}).filter((v) => v === "resident").length,
                    hidden: Object.values(item.facets ?? {}).filter((v) => v === "hidden").length,
                  };
              const tags: string[] = [];
              if (item.core === "resident") tags.push(t("roleplay.knowledge.coreResidentShort", { defaultValue: "主条目常驻" }));
              if (resCount > 0) tags.push(t("roleplay.knowledge.facetResidentCount", { n: resCount, defaultValue: `${resCount} 常驻` }));
              if (hidCount > 0) tags.push(t("roleplay.knowledge.facetHiddenCount", { n: hidCount, defaultValue: `${hidCount} 隐藏` }));
              const label = entity
                ? `${entity.name}${tags.length ? `（${tags.join(" · ")}）` : ""}`
                : `${baseName(item.dirPath)} · ${t("roleplay.band.deleted")}`;
              return (
                <button
                  key={item.dirPath}
                  type="button"
                  title={item.dirPath}
                  aria-label={t("roleplay.knowledge.removeFromPool", { name: label, defaultValue: `移出知识池：${label}` })}
                  onClick={() => onChange(
                    knowledge.mode === "restricted"
                      ? setPoolEntry(knowledge, item.dirPath, false, primary)
                      : resetPoolEntryOverrides(knowledge, item.dirPath, primary),
                  )}
                >
                  {label}
                  <X size={12} aria-hidden />
                </button>
              );
            })}
          </div>
        </details>
      )}

      <div className={styles.list}>
        {visible.map((e: LoreEntity) => {
          const facets = e.facets ?? [];
          const poolEntry = poolByKey.get(pathKey(e.dirPath));
          const inPool = !!poolEntry;
          const expanded = open === e.dirPath;
          const coreMode: CoreVisibility = poolEntry?.core ?? "default";
          const { resident: resCount, hidden: hidCount } = countLiveFacetOverrides(facets, poolEntry?.facets);
          const hasOverrides = inPool && (coreMode === "resident" || Object.keys(poolEntry.facets ?? {}).length > 0);
          const coreOptions: { value: CoreVisibility; label: string }[] = [
            { value: "default", label: t("roleplay.knowledge.coreOnDemand", { defaultValue: "按需" }) },
            { value: "resident", label: t("roleplay.knowledge.visResident", { defaultValue: "常驻" }) },
          ];

          return (
            <div key={e.dirPath} className={`${styles.entry} ${!inPool && knowledge.mode === "restricted" ? styles.entryDim : ""}`}>
              <div className={styles.rowWrap}>
                {knowledge.mode === "restricted" && (
                  <label className={styles.poolCheck} title={t("roleplay.knowledge.togglePool", { defaultValue: "加入或移出知识池" })}>
                    <input
                      type="checkbox"
                      checked={inPool}
                      aria-label={t("roleplay.knowledge.togglePoolFor", { name: e.name, defaultValue: `切换「${e.name}」是否在知识池中` })}
                      onChange={(ev) => onChange(setPoolEntry(knowledge, e.dirPath, ev.target.checked, primary))}
                    />
                  </label>
                )}
                <button
                  type="button"
                  className={styles.row}
                  aria-expanded={expanded}
                  onClick={() => setOpen(expanded ? null : e.dirPath)}
                >
                  <ChevronRight size={15} className={expanded ? styles.expanded : undefined} aria-hidden />
                  <span className={styles.identity}>
                    <strong>{e.name}</strong>
                    <small>{[categoryNames.get(e.category), ...entityCollections(e)].filter(Boolean).join(" · ")}</small>
                  </span>
                  <span className={styles.badges}>
                    {coreMode === "resident" && (
                      <span className={`${styles.badge} ${styles.badgeResident}`}>
                        {t("roleplay.knowledge.coreResidentShort", { defaultValue: "主条目常驻" })}
                      </span>
                    )}
                    {resCount > 0 && (
                      <span className={`${styles.badge} ${styles.badgeResident}`}>
                        {t("roleplay.knowledge.facetResidentCount", { n: resCount, defaultValue: `${resCount} 常驻` })}
                      </span>
                    )}
                    {hidCount > 0 && (
                      <span className={`${styles.badge} ${styles.badgeHidden}`}>
                        {t("roleplay.knowledge.facetHiddenCount", { n: hidCount, defaultValue: `${hidCount} 隐藏` })}
                      </span>
                    )}
                  </span>
                  <span className={styles.count}>
                    {facets.length > 0
                      ? t("roleplay.knowledge.facetCount", { n: facets.length, defaultValue: `${facets.length} 特征` })
                      : t("roleplay.knowledge.coreOnly", { defaultValue: "仅主条目" })}
                  </span>
                </button>
              </div>

              {expanded && (
                <div className={styles.parts}>
                  {!inPool && knowledge.mode === "restricted" ? (
                    <div className={styles.notInPoolBox}>
                      <AlertCircle size={13} />
                      <span>
                        {t("roleplay.knowledge.notInPoolHint", {
                          defaultValue: "该条目尚未加入知识池，当前角色无法检索或读取它。加入后可配置主条目与特征可见度。",
                        })}
                      </span>
                      <button
                        type="button"
                        className={styles.joinBtn}
                        onClick={() => onChange(setPoolEntry(knowledge, e.dirPath, true, primary))}
                      >
                        {t("roleplay.knowledge.addToPool", { defaultValue: "加入知识池" })}
                      </button>
                    </div>
                  ) : (
                    <>
                      <div className={styles.coreRow}>
                        <div className={styles.facetMeta}>
                          <div className={styles.facetTitleLine}>
                            <strong>{t("roleplay.composer.core")}</strong>
                            <span className={styles.ruleBadge}>
                              {coreMode === "resident"
                                ? t("roleplay.knowledge.coreAlwaysIn", { defaultValue: "始终在上下文" })
                                : t("roleplay.knowledge.coreMatchIn", { defaultValue: "提到名称/别名时注入" })}
                            </span>
                          </div>
                          {e.summary && <small className={styles.facetKeys}>{e.summary}</small>}
                        </div>
                        <div className={styles.seg} role="group" aria-label={t("roleplay.composer.core")}>
                          {coreOptions.map((opt) => (
                            <button
                              key={opt.value}
                              type="button"
                              className={`${styles.segBtn} ${coreMode === opt.value ? styles[`seg_${opt.value}`] : ""}`}
                              aria-pressed={coreMode === opt.value}
                              onClick={() => onChange(setPoolCore(knowledge, e.dirPath, opt.value, primary))}
                            >
                              {opt.label}
                            </button>
                          ))}
                        </div>
                      </div>

                      {facets.map((f) => (
                        <FacetVisibilityRow
                          key={f.file}
                          facet={f}
                          visibility={poolEntry?.facets?.[f.file] ?? "default"}
                          onChange={(vis) => onChange(setPoolFacetVisibility(knowledge, e.dirPath, f.file, vis, primary))}
                        />
                      ))}

                      {hasOverrides && (
                        <div className={styles.partsFoot}>
                          <button
                            type="button"
                            className={styles.resetBtn}
                            onClick={() => onChange(resetPoolEntryOverrides(knowledge, e.dirPath, primary))}
                          >
                            <RotateCcw size={11} />
                            {t("roleplay.knowledge.resetEntry", { defaultValue: "恢复为按需 / 默认" })}
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          );
        })}

        {!visible.length && (
          <div className={styles.empty}>
            {nonPrimaryEntries.length
              ? t("roleplay.bindPicker.noMatch", { entries: terms.entries })
              : t("roleplay.knowledge.noOtherEntries", { entries: terms.entries, defaultValue: `没有其他可选${terms.entries}。` })}
            {nonPrimaryEntries.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setCategory("");
                  setCollection("");
                  setQuery("");
                  setOnlyPooled(false);
                }}
              >
                {t("roleplay.bindPicker.clearFilters")}
              </button>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
