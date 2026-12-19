import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, Cpu, Gauge, RefreshCw, Shield, ShieldAlert, Sparkles } from "lucide-react";
import {
  formatExternalUsage,
  formatQuotaPercent,
  formatQuotaReset,
  lowestQuotaFraction,
} from "../../lib/extagent/format";
import { getExternalAgent } from "../../lib/extagent/registry";
import type { ExternalAccountQuota, ExternalAgentId } from "../../lib/extagent/types";
import { useImeGuard } from "../../lib/ime";
import { useActiveChat, useAgentStore } from "../../stores/agentStore";
import { useProjectStore } from "../../stores/projectStore";
import { ModalShell, useModalClose } from "../common/ModalShell";
import { usePopoverDismiss } from "./usePopoverDismiss";
import styles from "./ExternalAgentPicker.module.css";

interface Props {
  agentId: ExternalAgentId;
  chatKey: string;
  disabled?: boolean;
}

const EFFORT_KEYS: Readonly<Record<string, string>> = {
  none: "acp.effortNone",
  minimal: "acp.effortMinimal",
  low: "acp.effortLow",
  medium: "acp.effortMedium",
  high: "acp.effortHigh",
  xhigh: "acp.effortXhigh",
};

const MODE_LABEL_KEYS: Readonly<Record<string, string>> = {
  default: "acp.modeDefault",
  plan: "acp.modePlan",
  "accept-edits": "acp.modeAcceptEdits",
  auto: "acp.modeAuto",
  "on-request": "acp.modeOnRequest",
  "read-only": "acp.modeReadOnly",
  untrusted: "acp.modeUntrusted",
  never: "acp.modeNever",
};

const MODE_DESC_KEYS: Readonly<Record<string, string>> = {
  default: "acp.modeDefaultDesc",
  plan: "acp.modePlanDesc",
  "accept-edits": "acp.modeAcceptEditsDesc",
  auto: "acp.modeAutoDesc",
  "on-request": "acp.modeOnRequestDesc",
  "read-only": "acp.modeReadOnlyDesc",
  untrusted: "acp.modeUntrustedDesc",
  never: "acp.modeNeverDesc",
};

/**
 * Driver-agnostic model, effort/thinking, execution-mode, and quota switcher
 * for conversations handed to an external subagent.
 */
export function ExternalAgentPicker({ agentId, chatKey, disabled = false }: Props) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith("zh");
  const driver = getExternalAgent(agentId);
  const agentName = driver.meta.displayName;
  const projectPath = useProjectStore((s) => s.projectPath);
  const externalConfig = useActiveChat((c) => c.externalConfig);
  const externalConfigLoading = useActiveChat((c) => Boolean(c.externalConfigLoading));
  const externalConfigError = useActiveChat((c) => c.externalConfigError ?? null);
  const externalUsage = useActiveChat((c) => c.externalUsage);
  const externalModelId = useActiveChat((c) => c.externalModelId);
  const externalThoughtLevel = useActiveChat((c) => c.externalThoughtLevel);
  const externalModeId = useActiveChat((c) => c.externalModeId);
  const setExternalConfig = useAgentStore((s) => s.setExternalConfig);
  const refreshExternalConfig = useAgentStore((s) => s.refreshExternalConfig);

  const [open, setOpen] = useState<"none" | "model" | "effort" | "mode" | "quota">("none");
  const [pendingMode, setPendingMode] = useState<{ value: string; name: string } | null>(null);
  const [quota, setQuota] = useState<ExternalAccountQuota | null>(() => driver.getCachedQuota());
  const [quotaLoading, setQuotaLoading] = useState(false);
  const [quotaError, setQuotaError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const modeTriggerRef = useRef<HTMLButtonElement>(null);
  const autoQuotaTried = useRef(false);
  const quotaReqIdRef = useRef(0);
  const mountedRef = useRef(true);
  const close = useCallback(() => setOpen("none"), []);
  usePopoverDismiss(open !== "none", close, rootRef);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadQuota = useCallback(
    async (force: boolean) => {
      if (!projectPath || !driver.meta.supportsQuota) return;
      const reqId = ++quotaReqIdRef.current;
      setQuotaLoading(true);
      setQuotaError(null);
      try {
        const res = await driver.fetchQuota(projectPath, force);
        if (mountedRef.current && quotaReqIdRef.current === reqId) setQuota(res);
      } catch (err) {
        if (mountedRef.current && quotaReqIdRef.current === reqId) {
          const msg = driver.isAuthError(err)
            ? t("acp.authRequired", { command: driver.meta.loginCommand })
            : err instanceof Error
              ? err.message
              : String(err);
          setQuotaError(msg);
        }
      } finally {
        if (mountedRef.current && quotaReqIdRef.current === reqId) setQuotaLoading(false);
      }
    },
    [driver, projectPath, t],
  );

  useEffect(() => {
    quotaReqIdRef.current += 1;
    autoQuotaTried.current = false;
    setQuota(driver.getCachedQuota());
    setQuotaLoading(false);
    setQuotaError(null);
  }, [driver, projectPath]);

  useEffect(() => {
    if (!driver.meta.supportsQuota || autoQuotaTried.current || quota || !projectPath) return;
    autoQuotaTried.current = true;
    void loadQuota(false);
  }, [driver.meta.supportsQuota, loadQuota, projectPath, quota]);

  useEffect(() => {
    setOpen("none");
    setPendingMode(null);
  }, [agentId, chatKey, disabled]);

  const controls = useMemo(
    () =>
      externalConfig ?? {
        models: [],
        currentModel: null,
        thoughtLevels: [],
        currentThoughtLevel: null,
        modes: [],
        currentMode: null,
        effortKeyLabel: undefined,
      },
    [externalConfig],
  );
  const modelGroups = useMemo(
    () => driver.meta.groupModels(controls.models),
    [controls.models, driver.meta],
  );

  const activeModelId = externalModelId ?? controls.currentModel;
  const activeModelName =
    controls.models.find((m) => m.value === activeModelId)?.name ??
    activeModelId ??
    agentName;

  const effortLabel = (value: string, fallback: string) => {
    const key = EFFORT_KEYS[value.toLowerCase()];
    return key ? t(key) : fallback;
  };
  const activeEffortValue = externalThoughtLevel ?? controls.currentThoughtLevel;
  const activeEffortObj = controls.thoughtLevels.find((l) => l.value === activeEffortValue);
  const activeEffortLabel = activeEffortObj
    ? effortLabel(activeEffortObj.value, activeEffortObj.name)
    : activeEffortValue
      ? effortLabel(activeEffortValue, activeEffortValue)
      : null;

  const modeLabel = (value: string, fallback: string) => {
    const key = MODE_LABEL_KEYS[value.toLowerCase()];
    return key ? t(key) : fallback;
  };
  const modeDesc = (value: string, fallback?: string) => {
    const key = MODE_DESC_KEYS[value.toLowerCase()];
    return key ? t(key) : fallback ?? "";
  };
  const activeModeValue = externalModeId ?? controls.currentMode ?? driver.meta.defaultModeId;
  const activeModeObj = controls.modes.find((m) => m.value === activeModeValue);
  const activeModeLabel = activeModeObj
    ? modeLabel(activeModeObj.value, activeModeObj.name)
    : modeLabel(activeModeValue, activeModeValue);
  const elevated = driver.meta.isElevatedMode(activeModeValue);

  const usageText =
    externalUsage && externalUsage.size > 0
      ? formatExternalUsage(externalUsage.used, externalUsage.size)
      : null;

  const activeQuotaGroup = useMemo(
    () => driver.meta.pickRelevantQuotaGroup(quota, activeModelId),
    [activeModelId, driver.meta, quota],
  );
  const activeQuotaMin = lowestQuotaFraction(activeQuotaGroup);
  const quotaLow = activeQuotaMin !== null && activeQuotaMin <= 0.15;
  const quotaPillText =
    activeQuotaMin !== null
      ? t("acp.quotaPill", { percent: formatQuotaPercent(activeQuotaMin) })
      : quotaLoading
        ? t("acp.quotaLoading")
        : t("acp.quotaPillEmpty");

  const modelPillText =
    controls.models.length === 0 && externalConfigLoading
      ? t("acp.modelsLoading")
      : activeModelName;

  const formatWindowLabel = (windowId: string, fallback: string) => {
    const w = windowId.toLowerCase();
    if (w === "5h") return t("acp.quotaWindow5h");
    if (w === "weekly") return t("acp.quotaWindowWeekly");
    return fallback;
  };

  return (
    <div className={styles.root} ref={rootRef}>
      <button
        type="button"
        className={`${styles.pill} ${open === "model" ? styles.pillActive : ""}`}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open === "model"}
        title={t("acp.modelPickerTitle", { agent: agentName })}
        onClick={() => setOpen((cur) => (cur === "model" ? "none" : "model"))}
      >
        <Cpu size={13} strokeWidth={1.8} className={styles.pillIcon} aria-hidden />
        <span className={styles.pillModel}>{modelPillText}</span>
        <ChevronDown size={11} strokeWidth={2} className={styles.pillIcon} aria-hidden />
      </button>

      {controls.thoughtLevels.length > 0 && (
        <>
          <span className={styles.divider} aria-hidden />
          <button
            type="button"
            className={`${styles.pill} ${open === "effort" ? styles.pillActive : ""}`}
            disabled={disabled}
            aria-haspopup="dialog"
            aria-expanded={open === "effort"}
            title={t("acp.effortPickerTitle")}
            onClick={() => setOpen((cur) => (cur === "effort" ? "none" : "effort"))}
          >
            <Sparkles size={12} strokeWidth={1.8} className={styles.pillIcon} aria-hidden />
            <span className={styles.pillEffort}>
              {activeEffortLabel
                ? t("acp.effortPill", { level: activeEffortLabel })
                : t("acp.effortTitle")}
            </span>
          </button>
        </>
      )}

      {controls.modes.length > 0 && (
        <>
          <span className={styles.divider} aria-hidden />
          <button
            ref={modeTriggerRef}
            type="button"
            className={`${styles.pill} ${elevated ? styles.pillElevated : ""} ${open === "mode" ? styles.pillActive : ""}`}
            disabled={disabled}
            aria-haspopup="listbox"
            aria-expanded={open === "mode"}
            title={t("acp.modePickerTitle", { agent: agentName })}
            onClick={() => setOpen((cur) => (cur === "mode" ? "none" : "mode"))}
          >
            {elevated ? (
              <ShieldAlert size={12} strokeWidth={1.8} className={styles.pillIcon} aria-hidden />
            ) : (
              <Shield size={12} strokeWidth={1.8} className={styles.pillIcon} aria-hidden />
            )}
            <span className={styles.pillEffort}>{activeModeLabel}</span>
          </button>
        </>
      )}

      {driver.meta.supportsQuota && (
        <>
          <span className={styles.divider} aria-hidden />
          <button
            type="button"
            className={`${styles.pill} ${quotaLow ? styles.pillLowQuota : ""} ${open === "quota" ? styles.pillActive : ""}`}
            aria-haspopup="dialog"
            aria-expanded={open === "quota"}
            title={t("acp.quotaTooltip", { agent: agentName })}
            onClick={() => {
              setOpen((cur) => {
                const next = cur === "quota" ? "none" : "quota";
                if (next === "quota" && !quota && !quotaLoading) {
                  void loadQuota(false);
                }
                return next;
              });
            }}
          >
            <Gauge size={12} strokeWidth={1.8} className={styles.pillIcon} aria-hidden />
            <span className={styles.pillEffort}>{quotaPillText}</span>
          </button>
        </>
      )}

      {usageText && (
        <span className={styles.usage} title={t("acp.usageTooltip", { agent: agentName })}>
          {usageText}
        </span>
      )}

      {open === "model" && (
        <div
          className={`${styles.popover} ${styles.modelPopover}`}
          role={modelGroups.length > 0 ? "listbox" : "dialog"}
          aria-label={t("acp.modelsHeading", { agent: agentName })}
        >
          <div className={styles.popoverHead}>
            <span className={styles.popoverTitle}>{t("acp.modelsHeading", { agent: agentName })}</span>
            <span className={styles.popoverSource}>{t("acp.modelsSource", { agent: agentName })}</span>
          </div>
          {modelGroups.length === 0 ? (
            <div className={styles.empty}>
              <div>
                {externalConfigLoading
                  ? t("acp.modelsLoading")
                  : externalConfigError ?? t("acp.modelsEmpty")}
              </div>
              {!externalConfigLoading && (
                <button
                  type="button"
                  className={styles.inlineBtn}
                  onClick={() => void refreshExternalConfig(chatKey)}
                >
                  <RefreshCw size={11} strokeWidth={2} aria-hidden />
                  <span>{externalConfigError ? t("acp.retry") : t("acp.modelsLoadAction")}</span>
                </button>
              )}
            </div>
          ) : (
            <div className={styles.modelList}>
              {modelGroups.map((group) => (
                <div key={group.label}>
                  <div className={styles.groupLabel}>{group.label}</div>
                  {group.items.map((item) => {
                    const selected = item.value === activeModelId;
                    return (
                      <button
                        key={item.value}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        className={`${styles.modelRow} ${selected ? styles.modelRowSelected : ""}`}
                        onClick={() => {
                          setOpen("none");
                          void setExternalConfig("model", item.value, chatKey);
                        }}
                      >
                        <span className={styles.modelNameWrap}>
                          <span className={styles.checkSlot} aria-hidden>
                            {selected && <Check size={12} strokeWidth={2.4} />}
                          </span>
                          <span className={styles.modelName}>{item.name}</span>
                        </span>
                        <span className={styles.modelId}>{item.value}</span>
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          )}
          <div className={styles.popoverFoot}>{t("acp.switchNote")}</div>
        </div>
      )}

      {open === "effort" && controls.thoughtLevels.length > 0 && (
        <div className={`${styles.popover} ${styles.effortPopover}`} role="dialog" aria-label={t("acp.effortTitle")}>
          <div className={styles.effortHead}>
            <span className={styles.popoverTitle}>{t("acp.effortTitle")}</span>
            <span className={styles.effortKey}>{controls.effortKeyLabel ?? "thought_level"}</span>
          </div>
          <div
            className={
              controls.thoughtLevels.length > 4
                ? `${styles.segGroup} ${styles.segGroupWrap}`
                : styles.segGroup
            }
            style={
              controls.thoughtLevels.length <= 4
                ? { gridTemplateColumns: `repeat(${controls.thoughtLevels.length}, minmax(0, 1fr))` }
                : undefined
            }
          >
            {controls.thoughtLevels.map((lvl) => {
              const selected = lvl.value === activeEffortValue;
              return (
                <button
                  key={lvl.value}
                  type="button"
                  aria-pressed={selected}
                  className={`${styles.segBtn} ${selected ? styles.segBtnSelected : ""}`}
                  onClick={() => {
                    setOpen("none");
                    void setExternalConfig("thought_level", lvl.value, chatKey);
                  }}
                >
                  {effortLabel(lvl.value, lvl.name)}
                </button>
              );
            })}
          </div>
          <div className={styles.effortNote}>{t("acp.effortNote", { agent: agentName })}</div>
        </div>
      )}

      {open === "mode" && controls.modes.length > 0 && (
        <div className={`${styles.popover} ${styles.modePopover}`} role="listbox" aria-label={t("acp.modeTitle")}>
          <div className={styles.popoverHead}>
            <span className={styles.popoverTitle}>{t("acp.modeTitle")}</span>
            <span className={styles.effortKey}>mode</span>
          </div>
          <div className={styles.modeList}>
            {controls.modes.map((mode) => {
              const selected = mode.value === activeModeValue;
              const isRisky = driver.meta.isElevatedMode(mode.value);
              const label = modeLabel(mode.value, mode.name);
              const desc = modeDesc(mode.value, mode.description);
              return (
                <button
                  key={mode.value}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`${styles.modeRow} ${selected ? styles.modelRowSelected : ""}`}
                  onClick={() => {
                    setOpen("none");
                    if (selected) return;
                    if (isRisky) {
                      setPendingMode({ value: mode.value, name: label });
                    } else {
                      void setExternalConfig("mode", mode.value, chatKey);
                    }
                  }}
                >
                  <span className={styles.checkSlot} aria-hidden>
                    {selected && <Check size={12} strokeWidth={2.4} />}
                  </span>
                  <span className={styles.modeText}>
                    <span className={styles.modeNameRow}>
                      <span className={styles.modeName}>{label}</span>
                      {isRisky && <span className={styles.riskTag}>{t("acp.modeNeedsConfirm")}</span>}
                    </span>
                    {desc && <span className={styles.modeDesc}>{desc}</span>}
                  </span>
                </button>
              );
            })}
          </div>
          <div className={styles.popoverFoot}>{t("acp.modeNote")}</div>
        </div>
      )}

      {open === "quota" && driver.meta.supportsQuota && (
        <div className={`${styles.popover} ${styles.quotaPopover}`} role="dialog" aria-label={t("acp.quotaTitle", { agent: agentName })}>
          <div className={styles.popoverHead}>
            <span className={styles.popoverTitle}>{t("acp.quotaTitle", { agent: agentName })}</span>
            <button
              type="button"
              className={styles.refreshBtn}
              disabled={quotaLoading}
              title={t("acp.quotaRefresh")}
              aria-label={t("acp.quotaRefresh")}
              onClick={() => void loadQuota(true)}
            >
              <RefreshCw
                size={12}
                strokeWidth={2}
                className={quotaLoading ? styles.spin : undefined}
                aria-hidden
              />
            </button>
          </div>
          {quotaError && !quota ? (
            <div className={styles.empty}>
              <div className={styles.errorText}>{quotaError}</div>
              <button
                type="button"
                className={styles.inlineBtn}
                disabled={quotaLoading}
                onClick={() => void loadQuota(true)}
              >
                <RefreshCw size={11} strokeWidth={2} aria-hidden />
                <span>{t("acp.retry")}</span>
              </button>
            </div>
          ) : !quota ? (
            <div className={styles.empty}>{t("acp.quotaLoading")}</div>
          ) : (
            <div className={styles.quotaList}>
              {quotaError && <div className={styles.quotaInlineError}>{quotaError}</div>}
              {quota.groups.map((group) => (
                <div key={group.name} className={styles.quotaGroup}>
                  <div className={styles.groupLabel}>{group.name}</div>
                  {group.buckets.map((bucket) => {
                    const pct = formatQuotaPercent(bucket.remainingFraction);
                    const reset = formatQuotaReset(bucket.resetTime, isZh);
                    const low = bucket.remainingFraction <= 0.15;
                    return (
                      <div key={bucket.id} className={styles.quotaRow}>
                        <div className={styles.quotaRowHead}>
                          <span className={styles.quotaLabel}>
                            {formatWindowLabel(bucket.window, bucket.name)}
                          </span>
                          <span className={`${styles.quotaPct} ${low ? styles.quotaPctLow : ""}`}>
                            {pct}
                          </span>
                        </div>
                        <div className={styles.quotaTrack} aria-hidden>
                          <div
                            className={`${styles.quotaFill} ${low ? styles.quotaFillLow : ""}`}
                            style={{ width: `${Math.round(bucket.remainingFraction * 100)}%` }}
                          />
                        </div>
                        {reset && (
                          <div className={styles.quotaReset}>
                            {t("acp.quotaResetIn", { time: reset })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          )}
          <div className={styles.popoverFoot}>
            {quota
              ? `${t("acp.quotaUpdatedAt", {
                  time: new Date(quota.fetchedAt).toLocaleTimeString([], {
                    hour: "2-digit",
                    minute: "2-digit",
                  }),
                })} · ${t("acp.quotaNote", { agent: agentName })}`
              : t("acp.quotaNote", { agent: agentName })}
          </div>
        </div>
      )}

      {pendingMode && (
        <ModalShell
          overlayClassName={styles.overlay}
          onClose={() => {
            setPendingMode(null);
            modeTriggerRef.current?.focus();
          }}
        >
          <ModeConfirmation
            agentName={agentName}
            mode={pendingMode}
            onConfirm={() => {
              void setExternalConfig("mode", pendingMode.value, chatKey);
            }}
          />
        </ModalShell>
      )}
    </div>
  );
}

function ModeConfirmation({
  agentName,
  mode,
  onConfirm,
}: {
  agentName: string;
  mode: { value: string; name: string };
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  const close = useModalClose();
  const ime = useImeGuard();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const acceptRef = useRef<HTMLButtonElement>(null);
  const committed = useRef(false);
  const titleId = useId();
  const detailId = useId();

  useEffect(() => {
    cancelRef.current?.focus();
  }, []);

  const detailKey =
    mode.value === "auto"
      ? "acp.modeConfirmAuto"
      : mode.value === "accept-edits"
        ? "acp.modeConfirmAcceptEdits"
        : mode.value === "never"
          ? "acp.modeConfirmNever"
          : "acp.modeConfirmGeneric";

  return (
    <div
      className={styles.confirmation}
      role="alertdialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={detailId}
      {...ime.imeProps}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          if (!ime.isComposing(event)) {
            event.preventDefault();
            close?.();
          }
          return;
        }
        if (event.key !== "Tab") return;
        event.preventDefault();
        if (document.activeElement === cancelRef.current) {
          acceptRef.current?.focus();
        } else {
          cancelRef.current?.focus();
        }
      }}
    >
      <ShieldAlert className={styles.confirmIcon} size={22} aria-hidden="true" />
      <h2 id={titleId}>{t("acp.modeConfirmTitle", { mode: mode.name })}</h2>
      <div id={detailId} className={styles.details}>
        <p>{t(detailKey, { agent: agentName })}</p>
        <p className={styles.trust}>{t("acp.modeConfirmTrust", { agent: agentName })}</p>
        <p>{t("acp.modeConfirmLifetime")}</p>
      </div>
      <div className={styles.actions}>
        <button ref={cancelRef} type="button" className={styles.cancel} onClick={() => close?.()}>
          {t("common.cancel")}
        </button>
        <button
          ref={acceptRef}
          type="button"
          className={styles.accept}
          onClick={() => {
            if (committed.current) return;
            committed.current = true;
            onConfirm();
            close?.();
          }}
        >
          {t("acp.modeConfirmEnable", { mode: mode.name })}
        </button>
      </div>
    </div>
  );
}
