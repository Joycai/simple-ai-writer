/**
 * Model Catalog Drawer (`设置 → 渠道与模型 → 模型配置库…`).
 *
 * Two tabs:
 * - Installed: lists all bundled built-in and user-installed `<appDataDir>/models/*.json`
 *   packs, highlights overrides and validation problems, and offers open-folder /
 *   reload / export-template / restore-built-in actions.
 * - Online Catalog: fetches `models/index.json` only when opened or when the author
 *   presses Check Updates. Downloaded packs pass size + SHA-256 + schema validation
 *   and refresh the live registry immediately.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { ChevronDown, ChevronRight, Download, ExternalLink, FolderOpen, RefreshCw, X } from "lucide-react";
import {
  MODEL_CATALOG_GITHUB_URL,
  ModelCatalogError,
  checkModelCatalogUpdates,
  currentModelRegistry,
  ensureModelsDir,
  exportModelPackTemplate,
  fetchModelCatalog,
  inspectModelCatalogStates,
  installCatalogModelPack,
  modelRegistryVersion,
  reloadUserModelPacks,
  removeCatalogModelPack,
  subscribeModelRegistry,
  type CatalogModelPack,
  type ModelCatalogErrorCode,
  type ModelCatalogItemState,
  type ModelConfigReasonCode,
  type ModelPackSummary,
} from "../../../lib/ai/modelCatalog";
import { writeFile } from "../../../lib/fs/fileio";
import { joinPath } from "../../../lib/paths";
import { SegmentedControl } from "../../common/SegmentedControl";
import hub from "./ProvidersModels.module.css";
import s from "./ModelCatalogDrawer.module.css";

type CatalogTab = "installed" | "online";

type DrawerTrace =
  | { kind: "info"; text: string }
  | { kind: "error"; text: string };

interface Props {
  onClose: () => void;
}

function errorTextKey(code: ModelCatalogErrorCode): string {
  switch (code) {
    case "integrity": return "aiConfig.modelCatalog.errIntegrity";
    case "invalid": return "aiConfig.modelCatalog.errInvalid";
    case "disk": return "aiConfig.modelCatalog.errDisk";
    case "privacy": return "aiConfig.modelCatalog.errPrivacy";
    default: return "aiConfig.modelCatalog.errNetwork";
  }
}

const REASON_KEY: Record<ModelConfigReasonCode, string> = {
  "file-read-error": "aiConfig.modelCatalog.reasons.file-read-error",
  "invalid-json": "aiConfig.modelCatalog.reasons.invalid-json",
  "unsupported-schema": "aiConfig.modelCatalog.reasons.unsupported-schema",
  "missing-pack-meta": "aiConfig.modelCatalog.reasons.missing-pack-meta",
  "invalid-pack-id": "aiConfig.modelCatalog.reasons.invalid-pack-id",
  "missing-models": "aiConfig.modelCatalog.reasons.missing-models",
  "invalid-model-entry": "aiConfig.modelCatalog.reasons.invalid-model-entry",
  "duplicate-model-id": "aiConfig.modelCatalog.reasons.duplicate-model-id",
  "invalid-field": "aiConfig.modelCatalog.reasons.invalid-field",
  "invalid-enum": "aiConfig.modelCatalog.reasons.invalid-enum",
  "invalid-limit": "aiConfig.modelCatalog.reasons.invalid-limit",
  "empty-match": "aiConfig.modelCatalog.reasons.empty-match",
};

export function ModelCatalogDrawer({ onClose }: Props) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith("zh");

  useSyncExternalStore(subscribeModelRegistry, modelRegistryVersion);
  const registry = currentModelRegistry();

  const [tab, setTab] = useState<CatalogTab>("installed");
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [reloading, setReloading] = useState(false);

  const [items, setItems] = useState<CatalogModelPack[]>([]);
  const [states, setStates] = useState<Record<string, ModelCatalogItemState>>({});
  const [onlineLoaded, setOnlineLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [checking, setChecking] = useState(false);
  const [loadError, setLoadError] = useState<ModelCatalogErrorCode | null>(null);
  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({});
  const [updatingAll, setUpdatingAll] = useState(false);
  const [itemErrors, setItemErrors] = useState<Record<string, ModelCatalogErrorCode>>({});
  const [confirmRemoveKey, setConfirmRemoveKey] = useState<string | null>(null);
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

  const toErrorCode = (e: unknown): ModelCatalogErrorCode =>
    e instanceof ModelCatalogError ? e.code : "network";

  const builtinPacks = useMemo(() => registry.packs.filter((p) => p.source === "builtin"), [registry.packs]);
  const userPacks = useMemo(() => registry.packs.filter((p) => p.source === "user"), [registry.packs]);
  const totalModels = useMemo(() => registry.presets.length, [registry.presets.length]);

  const loadOnlineInitial = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const catalog = await fetchModelCatalog();
      const nextStates = await inspectModelCatalogStates(catalog.packs);
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setItems(catalog.packs);
      setStates(nextStates);
      setOnlineLoaded(true);
    } catch (e) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setLoadError(toErrorCode(e));
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) setLoading(false);
    }
  }, []);

  const handleTabChange = (next: CatalogTab) => {
    setTab(next);
    setConfirmRemoveKey(null);
    setConfirmOverwriteId(null);
    if (next === "online" && !onlineLoaded && !loading) {
      void loadOnlineInitial();
    }
  };

  const refreshOnlineStates = async (list?: CatalogModelPack[]) => {
    const targetList = list ?? itemsRef.current;
    if (!targetList.length) return;
    const nextStates = await inspectModelCatalogStates(targetList);
    if (!mountedRef.current) return;
    setStates(nextStates);
  };

  const handleOpenFolder = async () => {
    try {
      const dir = await ensureModelsDir();
      await revealItemInDir(dir);
    } catch (e) {
      if (!mountedRef.current) return;
      setTrace({ kind: "error", text: e instanceof Error ? e.message : String(e) });
    }
  };

  const handleReload = async () => {
    if (reloading) return;
    setReloading(true);
    try {
      const next = await reloadUserModelPacks();
      if (onlineLoaded) await refreshOnlineStates();
      if (!mountedRef.current) return;
      const bCount = next.packs.filter((p) => p.source === "builtin").length;
      const uCount = next.packs.filter((p) => p.source === "user").length;
      setTrace({ kind: "info", text: t("aiConfig.modelCatalog.traceReloaded", { builtin: bCount, user: uCount }) });
    } catch (e) {
      if (!mountedRef.current) return;
      setTrace({ kind: "error", text: e instanceof Error ? e.message : String(e) });
    } finally {
      if (mountedRef.current) setReloading(false);
    }
  };

  const handleExportTemplate = async (packId?: string) => {
    try {
      const dir = await ensureModelsDir();
      const suggested = packId ? `${packId}.json` : "custom-models.json";
      const target = await saveDialog({
        defaultPath: joinPath(dir, suggested),
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (!target) return;
      await writeFile(target, exportModelPackTemplate(packId));
      await reloadUserModelPacks();
      if (onlineLoaded) await refreshOnlineStates();
      if (!mountedRef.current) return;
      setTrace({ kind: "info", text: t("aiConfig.modelCatalog.traceExported", { path: target }) });
    } catch (e) {
      if (!mountedRef.current) return;
      setTrace({ kind: "error", text: e instanceof Error ? e.message : String(e) });
    }
  };

  const handleCheckUpdates = async () => {
    if (checking) return;
    const seq = ++loadSeqRef.current;
    setConfirmRemoveKey(null);
    setConfirmOverwriteId(null);
    setChecking(true);
    setLoadError(null);
    try {
      const summary = await checkModelCatalogUpdates();
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setItems(summary.catalog.packs);
      setStates(summary.states);
      setOnlineLoaded(true);
      if (summary.updateCount > 0 && summary.modifiedCount > 0) {
        setTrace({
          kind: "info",
          text: t("aiConfig.modelCatalog.traceUpdatesAndModified", {
            updates: summary.updateCount,
            modified: summary.modifiedCount,
          }),
        });
      } else if (summary.updateCount > 0) {
        setTrace({
          kind: "info",
          text: t("aiConfig.modelCatalog.traceUpdatesFound", { count: summary.updateCount }),
        });
      } else if (summary.modifiedCount > 0) {
        setTrace({
          kind: "info",
          text: t("aiConfig.modelCatalog.traceModifiedOnly", { count: summary.modifiedCount }),
        });
      } else {
        setTrace({ kind: "info", text: t("aiConfig.modelCatalog.traceUpToDate") });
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

  const handleInstall = async (item: CatalogModelPack, isUpdate: boolean) => {
    setBusyIds((m) => ({ ...m, [item.id]: true }));
    setItemErrors((m) => {
      const next = { ...m };
      delete next[item.id];
      return next;
    });
    setConfirmOverwriteId(null);
    try {
      await installCatalogModelPack(item);
      await refreshOnlineStates();
      if (!mountedRef.current) return;
      setTrace({
        kind: "info",
        text: t(isUpdate ? "aiConfig.modelCatalog.traceUpdated" : "aiConfig.modelCatalog.traceInstalled", {
          name: item.name,
        }),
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

  const handleRemove = async (id: string, name: string, fileName?: string, restore = false) => {
    setBusyIds((m) => ({ ...m, [id]: true }));
    setItemErrors((m) => {
      const next = { ...m };
      delete next[id];
      return next;
    });
    setConfirmRemoveKey(null);
    try {
      await removeCatalogModelPack(id, fileName);
      if (onlineLoaded) await refreshOnlineStates();
      if (!mountedRef.current) return;
      setTrace({
        kind: "info",
        text: t(restore ? "aiConfig.modelCatalog.traceRestored" : "aiConfig.modelCatalog.traceRemoved", { name }),
      });
    } catch (e) {
      if (!mountedRef.current) return;
      const code = toErrorCode(e);
      setItemErrors((m) => ({ ...m, [id]: code }));
      setTrace({ kind: "error", text: t(errorTextKey(code)) });
    } finally {
      if (mountedRef.current) setBusyIds((m) => ({ ...m, [id]: false }));
    }
  };

  const cleanUpdates = useMemo(
    () => items.filter((item) => states[item.id]?.status === "update"),
    [items, states],
  );

  const handleUpdateAll = async () => {
    if (updatingAll || cleanUpdates.length === 0) return;
    setUpdatingAll(true);
    let updated = 0;
    let lastError: ModelCatalogErrorCode | null = null;
    try {
      for (const item of cleanUpdates) {
        if (!mountedRef.current) break;
        setBusyIds((m) => ({ ...m, [item.id]: true }));
        try {
          await installCatalogModelPack(item);
          updated++;
        } catch (e) {
          const code = toErrorCode(e);
          lastError = code;
          if (mountedRef.current) setItemErrors((m) => ({ ...m, [item.id]: code }));
          if (code === "privacy") break;
        } finally {
          if (mountedRef.current) setBusyIds((m) => ({ ...m, [item.id]: false }));
        }
      }
      await refreshOnlineStates();
      if (!mountedRef.current) return;
      setTrace({
        kind: updated > 0 ? "info" : "error",
        text: updated > 0
          ? t("aiConfig.modelCatalog.traceUpdatedBatch", { count: updated })
          : t(errorTextKey(lastError ?? "network")),
      });
    } finally {
      if (mountedRef.current) setUpdatingAll(false);
    }
  };

  const renderPackCard = (pack: ModelPackSummary) => {
    const key = `${pack.source}:${pack.fileName}`;
    const expanded = !!expandedIds[key];
    const isUser = pack.source === "user";
    const isRestore = isUser && (pack.overridesBuiltin || registry.builtinPackIds.has(pack.id));
    const confirmingRemove = confirmRemoveKey === key;
    const busy = !!busyIds[pack.id];
    const desc = pack.desc ? (isZh ? pack.desc.zh : pack.desc.en) : undefined;

    return (
      <div
        key={key}
        className={`${s.card} ${pack.supersededByUser ? s.cardSuperseded : ""} ${pack.failed ? s.cardError : ""}`}
      >
        <div className={s.nameRow}>
          <span className={s.name} title={pack.name}>{pack.name}</span>
          {pack.version && <span className={s.metaTag}>v{pack.version}</span>}
          <span className={s.spacer} />
          <div className={s.badges}>
            <span className={`${s.badge} ${isUser ? s.badgeAccent : ""}`}>
              {t(isUser ? "aiConfig.modelCatalog.badgeUser" : "aiConfig.modelCatalog.badgeBuiltin")}
            </span>
            {pack.overridesBuiltin && (
              <span className={`${s.badge} ${s.badgeWarm}`}>{t("aiConfig.modelCatalog.badgeOverrides")}</span>
            )}
            {pack.supersededByUser && (
              <span className={s.badge}>{t("aiConfig.modelCatalog.badgeSuperseded")}</span>
            )}
          </div>
        </div>
        {desc && <div className={s.desc}>{desc}</div>}
        <div className={s.subMeta}>
          {[
            pack.vendor,
            pack.family,
            pack.fileName,
            !pack.failed ? t("aiConfig.modelCatalog.modelCount", { count: pack.modelCount }) : "",
            pack.fallbackCount > 0 ? t("aiConfig.modelCatalog.fallbackCount", { count: pack.fallbackCount }) : "",
            pack.checkedAt ? t("aiConfig.modelCatalog.checkedAt", { date: pack.checkedAt }) : "",
          ].filter(Boolean).join(" · ")}
        </div>
        {expanded && pack.modelIds.length > 0 && (
          <div className={s.modelIdList}>
            {pack.modelIds.map((id) => (
              <span key={id} className={s.modelIdChip}>{id}</span>
            ))}
          </div>
        )}
        {confirmingRemove ? (
          <div className={s.confirmBox}>
            <div className={s.confirmText}>
              {t(isRestore ? "aiConfig.modelCatalog.confirmRestore" : "aiConfig.modelCatalog.confirmRemove", {
                file: pack.fileName,
              })}
            </div>
            <div className={s.confirmActions}>
              <button
                type="button"
                className={`${s.actionBtn} ${s.actionDanger}`}
                onClick={() => void handleRemove(pack.id, pack.name, pack.fileName, isRestore)}
                disabled={busy}
              >
                {t(isRestore ? "aiConfig.modelCatalog.restoreBuiltin" : "aiConfig.modelCatalog.remove")}
              </button>
              <button type="button" className={s.actionBtn} onClick={() => setConfirmRemoveKey(null)}>
                {t("aiConfig.modelCatalog.cancel")}
              </button>
            </div>
          </div>
        ) : (
          <div className={s.cardFoot}>
            <div className={s.actions}>
              {pack.modelIds.length > 0 && (
                <button
                  type="button"
                  className={s.linkBtn}
                  onClick={() => setExpandedIds((m) => ({ ...m, [key]: !expanded }))}
                >
                  {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  {t(expanded ? "aiConfig.modelCatalog.hideModels" : "aiConfig.modelCatalog.showModels")}
                </button>
              )}
            </div>
            <div className={s.actions}>
              {!isUser && !pack.failed && (
                <button
                  type="button"
                  className={s.actionBtn}
                  onClick={() => void handleExportTemplate(pack.id)}
                  disabled={busy}
                >
                  {t("aiConfig.modelCatalog.exportTemplate")}
                </button>
              )}
              {isUser && (
                <button
                  type="button"
                  className={`${s.actionBtn} ${s.actionDanger}`}
                  onClick={() => setConfirmRemoveKey(key)}
                  disabled={busy}
                >
                  {t(isRestore ? "aiConfig.modelCatalog.restoreBuiltin" : "aiConfig.modelCatalog.remove")}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    );
  };

  const tabOptions: { value: CatalogTab; label: string }[] = [
    { value: "installed", label: t("aiConfig.modelCatalog.tabInstalled") },
    { value: "online", label: t("aiConfig.modelCatalog.tabOnline") },
  ];

  const statusMeta = (st: ModelCatalogItemState["status"]): { text: string; cls: string } => {
    switch (st) {
      case "builtin-current":
        return { text: t("aiConfig.modelCatalog.statusBuiltinCurrent"), cls: s.statusOk };
      case "installed":
        return { text: t("aiConfig.modelCatalog.statusInstalled"), cls: s.statusOk };
      case "update":
        return { text: t("aiConfig.modelCatalog.statusUpdate"), cls: s.statusUpdate };
      case "modified":
        return { text: t("aiConfig.modelCatalog.statusModified"), cls: s.statusModified };
      default:
        return { text: t("aiConfig.modelCatalog.statusAvailable"), cls: "" };
    }
  };

  const openGithub = () => {
    openUrl(MODEL_CATALOG_GITHUB_URL).catch(() => { /* best-effort */ });
  };

  return (
    <div className={`${hub.drawer} ${s.drawer}`} role="dialog" aria-label={t("aiConfig.modelCatalog.drawerTitle")}>
      <div className={hub.drawerHead}>
        <div style={{ minWidth: 0 }}>
          <div className={hub.drawerTitle}>{t("aiConfig.modelCatalog.drawerTitle")}</div>
          <div className={hub.drawerSub}>
            {t("aiConfig.modelCatalog.drawerSub", {
              builtin: builtinPacks.length,
              user: userPacks.length,
              models: totalModels,
            })}
            {registry.problems.length > 0 && ` · ${t("aiConfig.modelCatalog.drawerSubProblems", { count: registry.problems.length })}`}
          </div>
        </div>
        <div className={s.headActions}>
          <button type="button" className={s.headBtn} onClick={openGithub}>
            <ExternalLink size={12} />
            {t("aiConfig.modelCatalog.viewOnGithub")}
          </button>
          <button type="button" className={hub.iconBtn} onClick={onClose} aria-label={t("common.close")}>
            <X size={16} />
          </button>
        </div>
      </div>

      <div className={s.toolbar}>
        <SegmentedControl
          value={tab}
          options={tabOptions}
          onChange={handleTabChange}
          ariaLabel={t("aiConfig.modelCatalog.drawerTitle")}
        />
        <div className={s.toolbarActions}>
          {tab === "installed" ? (
            <>
              <button type="button" className={s.headBtn} onClick={() => void handleOpenFolder()}>
                <FolderOpen size={12} />
                {t("aiConfig.modelCatalog.openFolder")}
              </button>
              <button type="button" className={s.headBtn} onClick={() => void handleExportTemplate()}>
                <Download size={12} />
                {t("aiConfig.modelCatalog.exportTemplate")}
              </button>
              <button type="button" className={s.headBtn} onClick={() => void handleReload()} disabled={reloading}>
                <RefreshCw size={12} className={reloading ? s.spin : undefined} />
                {t("aiConfig.modelCatalog.reload")}
              </button>
            </>
          ) : (
            <>
              {cleanUpdates.length > 0 && (
                <button
                  type="button"
                  className={`${s.actionBtn} ${s.actionAccent}`}
                  onClick={() => void handleUpdateAll()}
                  disabled={updatingAll || checking}
                >
                  {updatingAll
                    ? t("aiConfig.modelCatalog.updatingAll")
                    : t("aiConfig.modelCatalog.updateAll", { count: cleanUpdates.length })}
                </button>
              )}
              <button
                type="button"
                className={s.headBtn}
                onClick={() => void handleCheckUpdates()}
                disabled={checking || updatingAll}
              >
                <RefreshCw size={12} className={checking ? s.spin : undefined} />
                {checking ? t("aiConfig.modelCatalog.checking") : t("aiConfig.modelCatalog.checkUpdates")}
              </button>
            </>
          )}
        </div>
      </div>

      <div className={s.body}>
        {tab === "installed" ? (
          <>
            {registry.problems.length > 0 && (
              <div className={s.problemsCard} role="alert">
                <div className={s.problemsTitle}>
                  {t("aiConfig.modelCatalog.problemsTitle", { count: registry.problems.length })}
                </div>
                {registry.problems.map((p, idx) => (
                  <div key={`${p.fileName}:${p.code}:${idx}`} className={s.problemRow}>
                    {[
                      p.fileName,
                      p.modelId,
                      p.field,
                      t(REASON_KEY[p.code]),
                      p.detail,
                    ].filter(Boolean).join(" · ")}
                  </div>
                ))}
              </div>
            )}
            <div className={s.list}>
              {userPacks.map(renderPackCard)}
              {builtinPacks.map(renderPackCard)}
            </div>
          </>
        ) : loading ? (
          <div className={s.stateBox}>{t("aiConfig.modelCatalog.loading")}</div>
        ) : loadError ? (
          <div className={`${s.stateBox} ${s.stateError}`}>
            <div>{t(errorTextKey(loadError))}</div>
            <button type="button" className={s.headBtn} onClick={() => void handleCheckUpdates()}>
              {t("aiConfig.modelCatalog.retry")}
            </button>
          </div>
        ) : items.length === 0 ? (
          <div className={s.stateBox}>{t("aiConfig.modelCatalog.emptyOnline")}</div>
        ) : (
          <div className={s.list}>
            {items.map((item) => {
              const st = states[item.id] ?? { status: "available" as const };
              const meta = statusMeta(st.status);
              const busy = !!busyIds[item.id] || updatingAll;
              const itemErr = itemErrors[item.id];
              const confirmingOverwrite = confirmOverwriteId === item.id;
              const key = `online:${item.id}`;
              const confirmingRemove = confirmRemoveKey === key;
              const isBuiltin = registry.builtinPackIds.has(item.id);
              const desc = item.desc ? (isZh ? item.desc.zh : item.desc.en) : undefined;

              return (
                <div key={item.id} className={s.card}>
                  <div className={s.nameRow}>
                    <span className={s.name} title={item.name}>{item.name}</span>
                    <span className={s.metaTag}>v{item.version}</span>
                    <span className={s.spacer} />
                    <span className={s.metaTag}>{item.vendor}</span>
                  </div>
                  {desc && <div className={s.desc}>{desc}</div>}
                  <div className={s.subMeta}>
                    {[
                      item.family,
                      item.file,
                      t("aiConfig.modelCatalog.modelCount", { count: item.modelCount }),
                      item.checkedAt ? t("aiConfig.modelCatalog.checkedAt", { date: item.checkedAt }) : "",
                    ].filter(Boolean).join(" · ")}
                  </div>
                  {itemErr && <div className={s.errorLine} role="alert">{t(errorTextKey(itemErr))}</div>}

                  {confirmingOverwrite ? (
                    <div className={s.confirmBox}>
                      <div className={s.confirmText}>{t("aiConfig.modelCatalog.confirmOverwriteHint")}</div>
                      <div className={s.confirmActions}>
                        <button
                          type="button"
                          className={`${s.actionBtn} ${s.actionAccent}`}
                          onClick={() => void handleInstall(item, true)}
                          disabled={busy}
                        >
                          {t("aiConfig.modelCatalog.confirmOverwrite")}
                        </button>
                        <button type="button" className={s.actionBtn} onClick={() => setConfirmOverwriteId(null)}>
                          {t("aiConfig.modelCatalog.cancel")}
                        </button>
                      </div>
                    </div>
                  ) : confirmingRemove ? (
                    <div className={s.confirmBox}>
                      <div className={s.confirmText}>
                        {t(isBuiltin ? "aiConfig.modelCatalog.confirmRestore" : "aiConfig.modelCatalog.confirmRemove", {
                          file: item.file,
                        })}
                      </div>
                      <div className={s.confirmActions}>
                        <button
                          type="button"
                          className={`${s.actionBtn} ${s.actionDanger}`}
                          onClick={() => void handleRemove(item.id, item.name, item.file, isBuiltin)}
                          disabled={busy}
                        >
                          {t(isBuiltin ? "aiConfig.modelCatalog.restoreBuiltin" : "aiConfig.modelCatalog.remove")}
                        </button>
                        <button type="button" className={s.actionBtn} onClick={() => setConfirmRemoveKey(null)}>
                          {t("aiConfig.modelCatalog.cancel")}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className={s.cardFoot}>
                      <span className={`${s.status} ${meta.cls}`}>{meta.text}</span>
                      <div className={s.actions}>
                        {st.status === "available" && (
                          <button
                            type="button"
                            className={`${s.actionBtn} ${s.actionAccent}`}
                            onClick={() => void handleInstall(item, false)}
                            disabled={busy}
                          >
                            {busy
                              ? t("aiConfig.modelCatalog.installing")
                              : itemErr
                                ? t("aiConfig.modelCatalog.retry")
                                : t("aiConfig.modelCatalog.install")}
                          </button>
                        )}
                        {st.status === "update" && (
                          <>
                            <button
                              type="button"
                              className={`${s.actionBtn} ${s.actionAccent}`}
                              onClick={() => void handleInstall(item, true)}
                              disabled={busy}
                            >
                              {busy ? t("aiConfig.modelCatalog.installing") : t("aiConfig.modelCatalog.update")}
                            </button>
                            {st.localSha256 && (
                              <button
                                type="button"
                                className={`${s.actionBtn} ${s.actionDanger}`}
                                onClick={() => setConfirmRemoveKey(key)}
                                disabled={busy}
                              >
                                {t(isBuiltin ? "aiConfig.modelCatalog.restoreBuiltin" : "aiConfig.modelCatalog.remove")}
                              </button>
                            )}
                          </>
                        )}
                        {st.status === "installed" && (
                          <button
                            type="button"
                            className={`${s.actionBtn} ${s.actionDanger}`}
                            onClick={() => setConfirmRemoveKey(key)}
                            disabled={busy}
                          >
                            {t(isBuiltin ? "aiConfig.modelCatalog.restoreBuiltin" : "aiConfig.modelCatalog.remove")}
                          </button>
                        )}
                        {st.status === "modified" && (
                          <>
                            <button
                              type="button"
                              className={`${s.actionBtn} ${s.actionAccent}`}
                              onClick={() => setConfirmOverwriteId(item.id)}
                              disabled={busy}
                            >
                              {t("aiConfig.modelCatalog.confirmOverwrite")}
                            </button>
                            <button
                              type="button"
                              className={`${s.actionBtn} ${s.actionDanger}`}
                              onClick={() => setConfirmRemoveKey(key)}
                              disabled={busy}
                            >
                              {t(isBuiltin ? "aiConfig.modelCatalog.restoreBuiltin" : "aiConfig.modelCatalog.remove")}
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
        <div className={`${s.footer} ${trace.kind === "error" ? s.footerError : ""}`} role="status">
          <span>{trace.text}</span>
        </div>
      )}
    </div>
  );
}
