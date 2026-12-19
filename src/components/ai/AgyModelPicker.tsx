import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, Cpu, Sparkles } from "lucide-react";
import { extractAcpControls, formatAcpUsage, groupAgyModels } from "../../lib/acp/configOptions";
import { useActiveChat, useAgentStore } from "../../stores/agentStore";
import { usePopoverDismiss } from "./usePopoverDismiss";
import styles from "./AgyModelPicker.module.css";

interface Props {
  chatKey: string;
  disabled?: boolean;
}

const EFFORT_KEYS: Readonly<Record<string, string>> = {
  low: "acp.effortLow",
  medium: "acp.effortMedium",
  high: "acp.effortHigh",
  xhigh: "acp.effortXhigh",
};

/**
 * Model and thinking-level switcher for conversations handed to `agy acp`.
 * Driven entirely by the session's `configOptions` (or cached last options).
 */
export function AgyModelPicker({ chatKey, disabled = false }: Props) {
  const { t } = useTranslation();
  const externalConfig = useActiveChat((c) => c.externalConfig);
  const externalUsage = useActiveChat((c) => c.externalUsage);
  const externalModelId = useActiveChat((c) => c.externalModelId);
  const externalThoughtLevel = useActiveChat((c) => c.externalThoughtLevel);
  const setExternalConfig = useAgentStore((s) => s.setExternalConfig);

  const [open, setOpen] = useState<"none" | "model" | "effort">("none");
  const rootRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen("none"), []);
  usePopoverDismiss(open !== "none", close, rootRef);

  useEffect(() => {
    setOpen("none");
  }, [chatKey, disabled]);

  const controls = useMemo(() => extractAcpControls(externalConfig), [externalConfig]);
  const modelGroups = useMemo(() => groupAgyModels(controls.models), [controls.models]);

  const activeModelId = externalModelId ?? controls.currentModel;
  const activeModelName =
    controls.models.find((m) => m.value === activeModelId)?.name ??
    activeModelId ??
    "agy";

  const activeEffortValue = externalThoughtLevel ?? controls.currentThoughtLevel;
  const effortLabel = (value: string, fallback: string) => {
    const key = EFFORT_KEYS[value.toLowerCase()];
    return key ? t(key) : fallback;
  };
  const activeEffortObj = controls.thoughtLevels.find((l) => l.value === activeEffortValue);
  const activeEffortLabel = activeEffortObj
    ? effortLabel(activeEffortObj.value, activeEffortObj.name)
    : activeEffortValue
      ? effortLabel(activeEffortValue, activeEffortValue)
      : null;

  const usageText =
    externalUsage && externalUsage.size > 0
      ? formatAcpUsage(externalUsage.used, externalUsage.size)
      : null;

  return (
    <div className={styles.root} ref={rootRef}>
      <button
        type="button"
        className={`${styles.pill} ${open === "model" ? styles.pillActive : ""}`}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open === "model"}
        title={t("acp.modelPickerTitle")}
        onClick={() => setOpen((cur) => (cur === "model" ? "none" : "model"))}
      >
        <Cpu size={13} strokeWidth={1.8} className={styles.pillIcon} aria-hidden />
        <span className={styles.pillModel}>{activeModelName}</span>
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

      {usageText && (
        <span className={styles.usage} title={t("acp.usageTooltip")}>
          {usageText}
        </span>
      )}

      {open === "model" && (
        <div className={`${styles.popover} ${styles.modelPopover}`} role="listbox" aria-label={t("acp.modelsHeading")}>
          <div className={styles.popoverHead}>
            <span className={styles.popoverTitle}>{t("acp.modelsHeading")}</span>
            <span className={styles.popoverSource}>{t("acp.modelsSource")}</span>
          </div>
          {modelGroups.length === 0 ? (
            <div className={styles.empty}>{t("acp.modelsEmpty")}</div>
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
            <span className={styles.effortKey}>thought_level</span>
          </div>
          <div
            className={styles.segGroup}
            style={{ gridTemplateColumns: `repeat(${controls.thoughtLevels.length}, minmax(0, 1fr))` }}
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
          <div className={styles.effortNote}>{t("acp.effortNote")}</div>
        </div>
      )}
    </div>
  );
}
