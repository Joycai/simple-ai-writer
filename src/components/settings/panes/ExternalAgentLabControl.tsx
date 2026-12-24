import { useState } from "react";
import { useTranslation } from "react-i18next";
import { appDataDir } from "@tauri-apps/api/path";
import { listExternalAgents } from "../../../lib/extagent/registry";
import type { ExternalAgentDriver } from "../../../lib/extagent/types";
import { useImeGuard } from "../../../lib/ime";
import { useAgentStore } from "../../../stores/agentStore";
import { useProjectStore } from "../../../stores/projectStore";
import styles from "./Lab.module.css";

/**
 * 实验室 → 外部子代理配置区：遍历 `lib/extagent/registry` 中注册的所有驱动，
 * 为每个代理渲染独立的路径、自动查找、测试连接与沙箱开关。
 */
export function ExternalAgentLabControl() {
  const agents = listExternalAgents();
  return (
    <div className={styles.extAgentStack}>
      {agents.map((driver) => (
        <AgentCard key={driver.meta.id} driver={driver} />
      ))}
    </div>
  );
}

const DEFAULT_MODE_LABEL_KEYS: Readonly<Record<string, string>> = {
  default: "acp.modeDefault",
  plan: "acp.modePlan",
  "accept-edits": "acp.modeAcceptEdits",
  auto: "acp.modeAuto",
  "on-request": "acp.modeOnRequest",
  "read-only": "acp.modeReadOnly",
  untrusted: "acp.modeUntrusted",
  never: "acp.modeNever",
};

function AgentCard({ driver }: { driver: ExternalAgentDriver }) {
  const { t } = useTranslation();
  const projectPath = useProjectStore((s) => s.projectPath);
  const [pathDraft, setPathDraft] = useState(() => driver.getExePath());
  const [sandboxOn, setSandboxOn] = useState(() => driver.isSandbox());
  const [defaultMode, setDefaultMode] = useState(() => driver.getDefaultMode());
  const [detecting, setDetecting] = useState(false);
  const [detected, setDetected] = useState<string[] | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const ime = useImeGuard();
  const name = driver.meta.displayName;

  const commitPath = (next: string) => {
    const trimmed = next.trim();
    const prev = driver.getExePath();
    setPathDraft(trimmed);
    if (trimmed !== prev) {
      driver.setExePath(trimmed);
      setTestResult(null);
      void driver.shutdown();
    }
  };

  const handleDetect = async () => {
    setDetecting(true);
    setTestResult(null);
    try {
      const found = await driver.detect();
      setDetected(found);
      if (found.length === 1) {
        commitPath(found[0]);
      }
    } catch (err) {
      setDetected([]);
      setTestResult({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setDetecting(false);
    }
  };

  const handleTest = async () => {
    const exe = pathDraft.trim();
    if (!exe) {
      setTestResult({
        ok: false,
        text: t("systemSettings.lab.acpPathRequired", { agent: name }),
      });
      return;
    }
    commitPath(exe);
    setTesting(true);
    setTestResult(null);
    try {
      const cwd = projectPath || (await appDataDir());
      const info = await driver.test(exe, cwd);
      const label = info.version ? `${info.name} ${info.version}` : info.name;
      setTestResult({ ok: true, text: t("systemSettings.lab.acpTestOk", { server: label }) });
    } catch (err) {
      setTestResult({
        ok: false,
        text: t("systemSettings.lab.acpTestFail", {
          error: err instanceof Error ? err.message : String(err),
        }),
      });
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className={styles.allow}>
      <div className={styles.allowHead}>
        <span className={styles.allowTitle}>
          {t("systemSettings.lab.acpPathLabel", { agent: name })}
        </span>
      </div>
      <div className={styles.allowAdd}>
        <input
          className={styles.allowInput}
          value={pathDraft}
          placeholder={t(driver.meta.pathPlaceholderKey)}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          onChange={(e) => setPathDraft(e.target.value)}
          onBlur={() => commitPath(pathDraft)}
          {...ime.imeProps}
          onKeyDown={(e) => {
            if (ime.isComposing(e)) return;
            if (e.key === "Enter") {
              e.preventDefault();
              commitPath(pathDraft);
            }
          }}
        />
        <button
          type="button"
          className={styles.allowAddBtn}
          disabled={detecting}
          onClick={() => { void handleDetect(); }}
        >
          {t("systemSettings.lab.acpDetect")}
        </button>
        <button
          type="button"
          className={styles.allowAddBtn}
          disabled={testing || !pathDraft.trim()}
          onClick={() => { void handleTest(); }}
        >
          {t("systemSettings.lab.acpTest")}
        </button>
      </div>

      {detected && detected.length === 0 && (
        <div className={styles.allowDesc}>
          {t("systemSettings.lab.acpDetectNone", { agent: name })}
        </div>
      )}
      {detected && detected.length > 1 && (
        <div
          className={styles.allowChips}
          role="group"
          aria-label={t("systemSettings.lab.acpDetectPick", { agent: name })}
        >
          {detected.map((cand) => (
            <button
              key={cand}
              type="button"
              className={styles.allowSuggestBtn}
              onClick={() => {
                commitPath(cand);
                setDetected(null);
              }}
            >
              {cand}
            </button>
          ))}
        </div>
      )}

      {testResult && (
        <div className={testResult.ok ? styles.allowDesc : styles.allowError}>
          {testResult.text}
        </div>
      )}

      {driver.meta.supportsSandboxToggle && (
        <div className={styles.sub}>
          <label className={styles.subCheck}>
            <input
              type="checkbox"
              checked={sandboxOn}
              onChange={(e) => {
                const next = e.target.checked;
                setSandboxOn(next);
                driver.setSandbox(next);
                setDefaultMode(driver.getDefaultMode());
                useAgentStore.getState().syncExternalAgentDefaults(driver.meta.id);
                void driver.shutdown();
              }}
            />
            <span>{t("systemSettings.lab.acpSandboxLabel")}</span>
          </label>
          <div className={styles.subHint}>
            {t("systemSettings.lab.acpSandboxHint", { agent: name })}
          </div>
        </div>
      )}

      {driver.meta.defaultModeChoices.length > 0 && (
        <div className={styles.sub}>
          <div className={styles.subSelectRow}>
            <label
              htmlFor={`ext-default-mode-${driver.meta.id}`}
              className={styles.subSelectLabel}
            >
              {t("systemSettings.lab.acpDefaultModeLabel")}
            </label>
            <select
              id={`ext-default-mode-${driver.meta.id}`}
              className={styles.subSelect}
              value={defaultMode}
              onChange={(e) => {
                const next = e.target.value;
                driver.setDefaultMode(next);
                setDefaultMode(driver.getDefaultMode());
                useAgentStore.getState().syncExternalAgentDefaults(driver.meta.id);
                void driver.shutdown();
              }}
            >
              {driver.meta.defaultModeChoices.map((opt) => {
                const needsSandbox =
                  driver.meta.supportsSandboxToggle &&
                  driver.meta.isElevatedMode(opt.value) &&
                  !sandboxOn;
                const labelKey = DEFAULT_MODE_LABEL_KEYS[opt.value.toLowerCase()];
                const label = labelKey ? t(labelKey) : opt.name;
                return (
                  <option key={opt.value} value={opt.value} disabled={needsSandbox}>
                    {needsSandbox
                      ? `${label} (${t("systemSettings.lab.acpDefaultModeSandboxRequired")})`
                      : label}
                  </option>
                );
              })}
            </select>
          </div>
          <div className={styles.subHint}>
            {t("systemSettings.lab.acpDefaultModeHint")}
          </div>
        </div>
      )}

      <div className={styles.allowFoot}>
        <div>
          {t("systemSettings.lab.acpLoginHint", { command: driver.meta.loginCommand })}
        </div>
        <div>{t("systemSettings.lab.acpQuotaHint", { agent: name })}</div>
      </div>
    </div>
  );
}
