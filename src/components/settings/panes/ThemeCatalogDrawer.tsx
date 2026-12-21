/**
 * Online theme catalog drawer (`设置 → 外观 → 主题库…`).
 *
 * Fetches `themes/index.json` only when opened or when the author explicitly
 * presses 检查更新. Downloaded CSS files are integrity-checked and written to
 * `appDataDir/themes/`; after install / update / remove the registry reloads
 * immediately so the Appearance grids and active window repaint in place.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ExternalLink, RefreshCw, X } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  CATALOG_GITHUB_URL,
  ThemeCatalogError,
  checkCatalogUpdates,
  fetchThemeCatalog,
  inspectCatalogStates,
  installCatalogTheme,
  removeCatalogTheme,
  type CatalogItemState,
  type CatalogTheme,
  type CatalogUpdateSummary,
  type ThemeCatalogErrorCode,
} from "../../../lib/theme/catalog";
import { displayThemeName } from "../../../lib/theme/registry";
import { useAppStore } from "../../../stores/appStore";
import { useThemeStore } from "../../../stores/themeStore";
import { SegmentedControl } from "../../common/SegmentedControl";
import hub from "./ProvidersModels.module.css";
import s from "./ThemeCatalogDrawer.module.css";

export type CatalogFilter = "all" | "ui-light" | "ui-dark" | "markdown";

interface Props {
  initialFilter: CatalogFilter;
  initialSummary?: CatalogUpdateSummary | null;
  onSummaryChange?: (summary: CatalogUpdateSummary) => void;
  onClose: () => void;
}

type DrawerTrace =
  | { kind: "info"; text: string; useTheme?: CatalogTheme }
  | { kind: "error"; text: string };

function errorTextKey(code: ThemeCatalogErrorCode): string {
  switch (code) {
    case "integrity": return "systemSettings.appearance.catalog.errIntegrity";
    case "invalid": return "systemSettings.appearance.catalog.errInvalid";
    case "disk": return "systemSettings.appearance.catalog.errDisk";
    case "privacy": return "systemSettings.appearance.catalog.errPrivacy";
    default: return "systemSettings.appearance.catalog.errNetwork";
  }
}

export function ThemeCatalogDrawer({ initialFilter, initialSummary, onSummaryChange, onClose }: Props) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith("zh");

  const themeLight = useAppStore((st) => st.themeLight);
  const themeDark = useAppStore((st) => st.themeDark);
  const markdownTheme = useAppStore((st) => st.markdownTheme);
  const setThemeFor = useAppStore((st) => st.setThemeFor);
  const setMarkdownTheme = useAppStore((st) => st.setMarkdownTheme);
  const uiEntries = useThemeStore((st) => st.ui);
  const mdEntries = useThemeStore((st) => st.markdown);
  const reloadThemes = useThemeStore((st) => st.reload);

  const [filter, setFilter] = useState<CatalogFilter>(initialFilter);
  const [items, setItems] = useState<CatalogTheme[]>(initialSummary?.catalog.themes ?? []);
  const [states, setStates] = useState<Record<string, CatalogItemState>>(initialSummary?.states ?? {});
  const [loading, setLoading] = useState(!initialSummary);
  const [checking, setChecking] = useState(false);
  const [loadError, setLoadError] = useState<ThemeCatalogErrorCode | null>(null);
  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({});
  const [updatingAll, setUpdatingAll] = useState(false);
  const [itemErrors, setItemErrors] = useState<Record<string, ThemeCatalogErrorCode>>({});
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [confirmOverwriteId, setConfirmOverwriteId] = useState<string | null>(null);
  const [trace, setTrace] = useState<DrawerTrace | null>(null);

  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const itemsRef = useRef(items);
  itemsRef.current = items;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const summarize = useCallback((list: CatalogTheme[], nextStates: Record<string, CatalogItemState>): CatalogUpdateSummary => {
    let updateCount = 0;
    let modifiedCount = 0;
    let installedCount = 0;
    for (const item of list) {
      const st = nextStates[item.id]?.status;
      if (st === "update") updateCount++;
      else if (st === "modified") modifiedCount++;
      if (st && st !== "available") installedCount++;
    }
    return {
      catalog: { schemaVersion: 1, themes: list },
      states: nextStates,
      updateCount,
      modifiedCount,
      installedCount,
    };
  }, []);

  const toErrorCode = (e: unknown): ThemeCatalogErrorCode =>
    e instanceof ThemeCatalogError ? e.code : "network";

  const loadInitial = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const catalog = await fetchThemeCatalog();
      const nextStates = await inspectCatalogStates(catalog.themes);
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setItems(catalog.themes);
      setStates(nextStates);
      onSummaryChange?.(summarize(catalog.themes, nextStates));
    } catch (e) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setLoadError(toErrorCode(e));
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) setLoading(false);
    }
  }, [onSummaryChange, summarize]);

  useEffect(() => {
    if (initialSummary) {
      const seq = ++loadSeqRef.current;
      // Re-inspect local disk state in case files changed since the last check.
      void inspectCatalogStates(initialSummary.catalog.themes).then((nextStates) => {
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        setStates(nextStates);
        onSummaryChange?.(summarize(initialSummary.catalog.themes, nextStates));
      });
      return;
    }
    void loadInitial();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleCheckUpdates = async () => {
    if (checking) return;
    const seq = ++loadSeqRef.current;
    setConfirmRemoveId(null);
    setConfirmOverwriteId(null);
    setChecking(true);
    setLoadError(null);
    try {
      const summary = await checkCatalogUpdates();
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setItems(summary.catalog.themes);
      setStates(summary.states);
      onSummaryChange?.(summary);
      if (summary.updateCount > 0 && summary.modifiedCount > 0) {
        setTrace({
          kind: "info",
          text: t("systemSettings.appearance.catalog.updatesAndModified", {
            updates: summary.updateCount,
            modified: summary.modifiedCount,
          }),
        });
      } else if (summary.updateCount > 0) {
        setTrace({
          kind: "info",
          text: t("systemSettings.appearance.catalog.updatesFound", { count: summary.updateCount }),
        });
      } else if (summary.modifiedCount > 0) {
        setTrace({
          kind: "info",
          text: t("systemSettings.appearance.catalog.modifiedOnly", { count: summary.modifiedCount }),
        });
      } else {
        setTrace({ kind: "info", text: t("systemSettings.appearance.catalog.upToDate") });
      }
    } catch (e) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      const code = toErrorCode(e);
      if (itemsRef.current.length === 0) setLoadError(code);
      else setTrace({ kind: "error", text: t(errorTextKey(code)) });
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) setChecking(false);
    }
  };

  const refreshStatesAndRegistry = async (list?: CatalogTheme[]) => {
    const targetList = list ?? itemsRef.current;
    await reloadThemes(isZh);
    const nextStates = await inspectCatalogStates(targetList);
    if (!mountedRef.current) return;
    setStates(nextStates);
    onSummaryChange?.(summarize(targetList, nextStates));
  };

  const isThemeActive = (item: CatalogTheme): boolean => {
    if (item.kind === "ui") {
      return item.scheme === "dark" ? themeDark === item.id : themeLight === item.id;
    }
    if (item.kind === "markdown") return markdownTheme === item.id;
    return false;
  };

  const applyTheme = (item: CatalogTheme) => {
    if (item.kind === "ui" && item.scheme) setThemeFor(item.scheme, item.id);
    else if (item.kind === "markdown") setMarkdownTheme(item.id);
  };

  const fallbackLabel = (item: CatalogTheme): string => {
    if (item.kind === "ui") {
      return t(item.scheme === "dark" ? "systemSettings.appearance.builtinNight" : "systemSettings.appearance.builtinPaper");
    }
    const base = mdEntries.find((e) => e.source === "builtin" && e.id === "manuscript");
    return base ? displayThemeName(base, isZh) : "Manuscript";
  };

  const baseNameOf = (extendsId: string): string => {
    const mdHit = mdEntries.find((e) => e.source === "builtin" && e.id === extendsId);
    if (mdHit) return displayThemeName(mdHit, isZh);
    const uiHit = uiEntries.find((e) => e.source === "builtin" && e.id === extendsId);
    if (uiHit) return displayThemeName(uiHit, isZh);
    return extendsId;
  };

  const pairNameOf = (pairId: string): string => {
    const match = items.find((i) => i.id === pairId);
    return match ? match.name : pairId;
  };

  const isProjectOverridden = (item: CatalogTheme): boolean =>
    item.kind === "markdown" && mdEntries.some((e) => e.source === "project" && e.id === item.id);

  const handleInstall = async (item: CatalogTheme, isUpdate: boolean) => {
    setBusyIds((m) => ({ ...m, [item.id]: true }));
    setItemErrors((m) => {
      const next = { ...m };
      delete next[item.id];
      return next;
    });
    setConfirmOverwriteId(null);
    try {
      await installCatalogTheme(item);
      await refreshStatesAndRegistry();
      if (!mountedRef.current) return;
      setTrace({
        kind: "info",
        text: t(isUpdate ? "systemSettings.appearance.catalog.traceUpdated" : "systemSettings.appearance.catalog.traceInstalled", {
          name: item.name,
        }),
        useTheme: isThemeActive(item) ? undefined : item,
      });
    } catch (e) {
      if (!mountedRef.current) return;
      const code = toErrorCode(e);
      setItemErrors((m) => ({ ...m, [item.id]: code }));
      setTrace({ kind: "error", text: t(errorTextKey(code)) });
    } finally {
      if (mountedRef.current) setBusyIds((m) => ({ ...m, [item.id]: false }));
    }
  };

  const handleRemove = async (item: CatalogTheme) => {
    setBusyIds((m) => ({ ...m, [item.id]: true }));
    setItemErrors((m) => {
      const next = { ...m };
      delete next[item.id];
      return next;
    });
    setConfirmRemoveId(null);
    try {
      await removeCatalogTheme(item.id);
      await refreshStatesAndRegistry();
      if (!mountedRef.current) return;
      setTrace({
        kind: "info",
        text: t("systemSettings.appearance.catalog.traceRemoved", { name: item.name }),
      });
    } catch (e) {
      if (!mountedRef.current) return;
      const code = toErrorCode(e);
      setItemErrors((m) => ({ ...m, [item.id]: code }));
      setTrace({ kind: "error", text: t(errorTextKey(code)) });
    } finally {
      if (mountedRef.current) setBusyIds((m) => ({ ...m, [item.id]: false }));
    }
  };

  const cleanUpdates = useMemo(
    () => items.filter((item) => states[item.id]?.status === "update"),
    [items, states],
  );

  const installedCount = useMemo(
    () => items.filter((item) => states[item.id] && states[item.id].status !== "available").length,
    [items, states],
  );

  const anyBusy = useMemo(
    () => updatingAll || Object.values(busyIds).some(Boolean),
    [updatingAll, busyIds],
  );

  const handleUpdateAll = async () => {
    if (updatingAll || cleanUpdates.length === 0) return;
    setConfirmRemoveId(null);
    setConfirmOverwriteId(null);
    setUpdatingAll(true);
    let updated = 0;
    try {
      for (const item of cleanUpdates) {
        if (mountedRef.current) setBusyIds((m) => ({ ...m, [item.id]: true }));
        try {
          await installCatalogTheme(item);
          updated++;
        } catch (e) {
          if (mountedRef.current) setItemErrors((m) => ({ ...m, [item.id]: toErrorCode(e) }));
        } finally {
          if (mountedRef.current) setBusyIds((m) => ({ ...m, [item.id]: false }));
        }
      }
      await refreshStatesAndRegistry();
      if (!mountedRef.current) return;
      setTrace({
        kind: updated > 0 ? "info" : "error",
        text: updated > 0
          ? t("systemSettings.appearance.catalog.traceUpdatedBatch", { count: updated })
          : t("systemSettings.appearance.catalog.errNetwork"),
      });
    } finally {
      if (mountedRef.current) setUpdatingAll(false);
    }
  };

  const filtered = useMemo(() => {
    if (filter === "ui-light") return items.filter((i) => i.kind === "ui" && i.scheme === "light");
    if (filter === "ui-dark") return items.filter((i) => i.kind === "ui" && i.scheme === "dark");
    if (filter === "markdown") return items.filter((i) => i.kind === "markdown");
    return items;
  }, [filter, items]);

  const filterOptions: { value: CatalogFilter; label: string }[] = [
    { value: "all", label: t("systemSettings.appearance.catalog.filterAll") },
    { value: "ui-light", label: t("systemSettings.appearance.catalog.filterLight") },
    { value: "ui-dark", label: t("systemSettings.appearance.catalog.filterDark") },
    { value: "markdown", label: t("systemSettings.appearance.catalog.filterMarkdown") },
  ];

  const openGithub = () => {
    openUrl(CATALOG_GITHUB_URL).catch(() => { /* best-effort */ });
  };

  return (
    <div
      className={`${hub.drawer} ${s.drawer}`}
      role="dialog"
      aria-label={t("systemSettings.appearance.catalog.drawerTitle")}
    >
      <div className={hub.drawerHead}>
        <div style={{ minWidth: 0 }}>
          <div className={hub.drawerTitle}>{t("systemSettings.appearance.catalog.drawerTitle")}</div>
          <div className={hub.drawerSub}>
            {items.length > 0
              ? t("systemSettings.appearance.catalog.drawerSub", { total: items.length, installed: installedCount })
              : t("systemSettings.appearance.catalog.drawerSubInitial")}
          </div>
        </div>
        <span className={hub.footSpacer} />
        <div className={s.headActions}>
          <button
            type="button"
            className={s.headBtn}
            onClick={() => void handleCheckUpdates()}
            disabled={checking || loading || anyBusy}
          >
            <RefreshCw size={12} className={checking ? s.spin : undefined} />
            <span>{t(checking ? "systemSettings.appearance.catalog.checking" : "systemSettings.appearance.catalog.checkUpdates")}</span>
          </button>
          <button
            type="button"
            className={s.headBtn}
            onClick={openGithub}
            title={CATALOG_GITHUB_URL}
          >
            <span>{t("systemSettings.appearance.catalog.githubLink")}</span>
            <ExternalLink size={11} />
          </button>
          <button
            type="button"
            className={hub.iconBtn}
            onClick={onClose}
            title={t("systemSettings.appearance.catalog.close")}
            aria-label={t("systemSettings.appearance.catalog.close")}
          >
            <X size={16} />
          </button>
        </div>
      </div>

      <div className={s.toolbar}>
        <SegmentedControl
          size="sm"
          ariaLabel={t("systemSettings.appearance.catalog.filterLabel")}
          value={filter}
          options={filterOptions}
          onChange={setFilter}
        />
        {cleanUpdates.length > 0 && (
          <button
            type="button"
            className={`${s.actionBtn} ${s.actionAccent}`}
            onClick={() => void handleUpdateAll()}
            disabled={anyBusy}
          >
            {updatingAll
              ? t("systemSettings.appearance.catalog.updatingAll")
              : t("systemSettings.appearance.catalog.updateAll", { count: cleanUpdates.length })}
          </button>
        )}
      </div>

      <div className={s.body}>
        {loading ? (
          <div className={s.stateBox}>{t("systemSettings.appearance.catalog.loadingList")}</div>
        ) : loadError ? (
          <div className={`${s.stateBox} ${s.stateError}`}>
            <div>{t(errorTextKey(loadError))}</div>
            <div className={s.stateActions}>
              <button type="button" className={`${s.actionBtn} ${s.actionAccent}`} onClick={() => void loadInitial()}>
                {t("systemSettings.appearance.catalog.retry")}
              </button>
              <button type="button" className={s.footerLink} onClick={openGithub}>
                {t("systemSettings.appearance.catalog.manualDownload")}
              </button>
            </div>
          </div>
        ) : filtered.length === 0 ? (
          <div className={s.stateBox}>{t("systemSettings.appearance.catalog.emptyFilter")}</div>
        ) : (
          <div className={s.grid}>
            {filtered.map((item) => {
              const st = states[item.id] ?? { status: "available" as const };
              const active = isThemeActive(item);
              const busy = !!busyIds[item.id] || updatingAll;
              const itemErr = itemErrors[item.id];
              const confirmingRemove = confirmRemoveId === item.id;
              const confirmingOverwrite = confirmOverwriteId === item.id;
              const schemeTag = item.kind === "ui"
                ? t(item.scheme === "dark" ? "systemSettings.appearance.schemeDark" : "systemSettings.appearance.schemeLight")
                : t("systemSettings.appearance.nowMd");
              const overridden = isProjectOverridden(item);

              const statusText = st.status === "installed"
                ? (active ? t("systemSettings.appearance.catalog.inUse") : t("systemSettings.appearance.catalog.statusInstalled"))
                : st.status === "update"
                  ? (st.installedVersion && st.installedVersion !== item.version
                      ? t("systemSettings.appearance.catalog.statusUpdateFrom", { from: st.installedVersion, to: item.version })
                      : t("systemSettings.appearance.catalog.statusUpdate"))
                  : st.status === "modified"
                    ? t("systemSettings.appearance.catalog.statusModified")
                    : "";

              const statusCls = st.status === "update"
                ? s.statusUpdate
                : st.status === "modified"
                  ? s.statusModified
                  : st.status === "installed"
                    ? s.statusOk
                    : "";

              return (
                <div key={item.id} className={`${s.card} ${active ? s.cardActive : ""}`}>
                  {item.kind === "ui" && item.preview ? (
                    <div
                      className={s.swatch}
                      style={{ background: item.preview.bg, borderColor: item.preview.border }}
                      aria-hidden
                    >
                      <div className={s.swatchSide} style={{ background: item.preview.bg, borderRightColor: item.preview.border }}>
                        <div className={s.swatchAccent} style={{ background: item.preview.accent }} />
                        <div className={s.swatchBar} style={{ background: item.preview.text }} />
                        <div className={`${s.swatchBar} ${s.swatchBarShort}`} style={{ background: item.preview.text }} />
                      </div>
                      <div className={s.swatchMain} style={{ background: item.preview.surface }}>
                        <div className={s.swatchTitle} style={{ color: item.preview.text }}>
                          {isZh ? "第三章 · 渡口" : "Chapter Three"}
                        </div>
                        <div className={s.swatchLine} style={{ background: item.preview.text }} />
                        <div className={`${s.swatchLine} ${s.swatchLineMid}`} style={{ background: item.preview.text }} />
                        <div className={`${s.swatchLine} ${s.swatchLineShort}`} style={{ background: item.preview.accent }} />
                      </div>
                      <div className={s.swatchRail} style={{ background: item.preview.bg, borderLeftColor: item.preview.border }}>
                        <div className={s.swatchBar} style={{ background: item.preview.text }} />
                        <div className={`${s.swatchBar} ${s.swatchBarShort}`} style={{ background: item.preview.text }} />
                      </div>
                    </div>
                  ) : (
                    <div className={s.mdPreview} aria-hidden>
                      <div className={s.mdPreviewHead}>
                        <span className={s.mdPreviewHeading}>{item.name}</span>
                        <span className={s.mdPreviewBase}>
                          {t("systemSettings.appearance.catalog.extendsBase", { base: baseNameOf(item.extends) })}
                        </span>
                      </div>
                      <div className={s.mdPreviewLines}>
                        <div className={s.mdPreviewLineAccent} />
                        <div className={s.mdPreviewLine} style={{ width: "92%" }} />
                        <div className={s.mdPreviewLine} style={{ width: "74%" }} />
                      </div>
                    </div>
                  )}

                  <div className={s.nameRow}>
                    <span className={s.name} title={item.name}>{item.name}</span>
                    <span className={s.metaTag}>{schemeTag} · v{item.version}</span>
                  </div>
                  <div className={s.desc}>{isZh ? item.desc.zh : item.desc.en}</div>
                  {(item.pair || overridden) && (
                    <div className={s.subMeta}>
                      {[
                        item.pair ? t("systemSettings.appearance.catalog.pairHint", { name: pairNameOf(item.pair) }) : "",
                        overridden ? t("systemSettings.appearance.catalog.projectOverride") : "",
                      ].filter(Boolean).join(" · ")}
                    </div>
                  )}
                  {itemErr && <div className={s.errorLine} role="alert">{t(errorTextKey(itemErr))}</div>}

                  {confirmingRemove ? (
                    <div className={s.confirmBox}>
                      <div className={s.confirmText}>
                        {t("systemSettings.appearance.catalog.confirmRemoveActive", { fallback: fallbackLabel(item) })}
                      </div>
                      <div className={s.confirmActions}>
                        <button
                          type="button"
                          className={`${s.actionBtn} ${s.actionDanger}`}
                          onClick={() => void handleRemove(item)}
                          disabled={busy}
                        >
                          {t("systemSettings.appearance.catalog.remove")}
                        </button>
                        <button type="button" className={s.actionBtn} onClick={() => setConfirmRemoveId(null)}>
                          {t("systemSettings.appearance.catalog.cancel")}
                        </button>
                      </div>
                    </div>
                  ) : confirmingOverwrite ? (
                    <div className={s.confirmBox}>
                      <div className={s.confirmText}>{t("systemSettings.appearance.catalog.confirmOverwriteHint")}</div>
                      <div className={s.confirmActions}>
                        <button
                          type="button"
                          className={`${s.actionBtn} ${s.actionAccent}`}
                          onClick={() => void handleInstall(item, true)}
                          disabled={busy}
                        >
                          {t("systemSettings.appearance.catalog.confirmOverwrite")}
                        </button>
                        <button type="button" className={s.actionBtn} onClick={() => setConfirmOverwriteId(null)}>
                          {t("systemSettings.appearance.catalog.cancel")}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className={s.cardFoot}>
                      <span className={`${s.status} ${statusCls}`}>{statusText}</span>
                      <div className={s.actions}>
                        {st.status === "available" && (
                          <button
                            type="button"
                            className={`${s.actionBtn} ${s.actionAccent}`}
                            onClick={() => void handleInstall(item, false)}
                            disabled={busy}
                          >
                            {busy
                              ? t("systemSettings.appearance.catalog.downloading")
                              : itemErr
                                ? t("systemSettings.appearance.catalog.retry")
                                : t("systemSettings.appearance.catalog.download")}
                          </button>
                        )}
                        {st.status === "installed" && (
                          <>
                            {!active && (
                              <button
                                type="button"
                                className={`${s.actionBtn} ${s.actionAccent}`}
                                onClick={() => applyTheme(item)}
                                disabled={busy}
                              >
                                {t("systemSettings.appearance.catalog.use")}
                              </button>
                            )}
                            <button
                              type="button"
                              className={`${s.actionBtn} ${s.actionDanger}`}
                              onClick={() => (active ? setConfirmRemoveId(item.id) : void handleRemove(item))}
                              disabled={busy}
                            >
                              {t("systemSettings.appearance.catalog.remove")}
                            </button>
                          </>
                        )}
                        {st.status === "update" && (
                          <>
                            <button
                              type="button"
                              className={`${s.actionBtn} ${s.actionAccent}`}
                              onClick={() => void handleInstall(item, true)}
                              disabled={busy}
                            >
                              {busy
                                ? t("systemSettings.appearance.catalog.downloading")
                                : t("systemSettings.appearance.catalog.update")}
                            </button>
                            {!active && (
                              <button
                                type="button"
                                className={s.actionBtn}
                                onClick={() => applyTheme(item)}
                                disabled={busy}
                              >
                                {t("systemSettings.appearance.catalog.use")}
                              </button>
                            )}
                            <button
                              type="button"
                              className={`${s.actionBtn} ${s.actionDanger}`}
                              onClick={() => (active ? setConfirmRemoveId(item.id) : void handleRemove(item))}
                              disabled={busy}
                            >
                              {t("systemSettings.appearance.catalog.remove")}
                            </button>
                          </>
                        )}
                        {st.status === "modified" && (
                          <>
                            <button
                              type="button"
                              className={`${s.actionBtn} ${s.actionAccent}`}
                              onClick={() => setConfirmOverwriteId(item.id)}
                              disabled={busy}
                            >
                              {t("systemSettings.appearance.catalog.overwrite")}
                            </button>
                            {!active && (
                              <button
                                type="button"
                                className={s.actionBtn}
                                onClick={() => applyTheme(item)}
                                disabled={busy}
                              >
                                {t("systemSettings.appearance.catalog.use")}
                              </button>
                            )}
                            <button
                              type="button"
                              className={`${s.actionBtn} ${s.actionDanger}`}
                              onClick={() => (active ? setConfirmRemoveId(item.id) : void handleRemove(item))}
                              disabled={busy}
                            >
                              {t("systemSettings.appearance.catalog.remove")}
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {trace && (
        <div className={`${s.footer} ${trace.kind === "error" ? s.footerError : ""}`}>
          <span>{trace.text}</span>
          {trace.kind === "info" && trace.useTheme && (
            <button
              type="button"
              className={s.footerLink}
              onClick={() => {
                applyTheme(trace.useTheme!);
                setTrace(null);
              }}
            >
              {t("systemSettings.appearance.catalog.traceUseNow")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
