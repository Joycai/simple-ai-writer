import { useState } from "react";
import { useTranslation } from "react-i18next";
import { appDataDir } from "@tauri-apps/api/path";
import { detectAgy, shutdownAcp, testAgy } from "../../../lib/acp/client";
import { getAgyPath, isAcpSandbox, setAcpSandbox, setAgyPath } from "../../../lib/acp/flag";
import { useImeGuard } from "../../../lib/ime";
import { useProjectStore } from "../../../stores/projectStore";
import styles from "./Lab.module.css";

/**
 * 实验室 → 外部子代理（agy）下的配置项：可执行文件路径、自动查找、测试连接、沙箱开关。
 * 路径或沙箱改变时关闭现有子进程，下次发送按新配置重启。
 */
export function AcpLabControl() {
  const { t } = useTranslation();
  const projectPath = useProjectStore((s) => s.projectPath);
  const [pathDraft, setPathDraft] = useState(() => getAgyPath());
  const [sandboxOn, setSandboxOn] = useState(() => isAcpSandbox());
  const [detecting, setDetecting] = useState(false);
  const [detected, setDetected] = useState<string[] | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const ime = useImeGuard();

  const commitPath = (next: string) => {
    const trimmed = next.trim();
    const prev = getAgyPath();
    setPathDraft(trimmed);
    if (trimmed !== prev) {
      setAgyPath(trimmed);
      setTestResult(null);
      void shutdownAcp();
    }
  };

  const handleDetect = async () => {
    setDetecting(true);
    setTestResult(null);
    try {
      const found = await detectAgy();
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
      setTestResult({ ok: false, text: t("systemSettings.lab.acpPathRequired") });
      return;
    }
    commitPath(exe);
    setTesting(true);
    setTestResult(null);
    try {
      const cwd = projectPath || (await appDataDir());
      const info = await testAgy(exe, cwd);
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
        <span className={styles.allowTitle}>{t("systemSettings.lab.acpPathLabel")}</span>
      </div>
      <div className={styles.allowAdd}>
        <input
          className={styles.allowInput}
          value={pathDraft}
          placeholder={t("systemSettings.lab.acpPathPlaceholder")}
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
        <button type="button" className={styles.allowAddBtn} disabled={detecting} onClick={() => { void handleDetect(); }}>
          {t("systemSettings.lab.acpDetect")}
        </button>
        <button type="button" className={styles.allowAddBtn} disabled={testing || !pathDraft.trim()} onClick={() => { void handleTest(); }}>
          {t("systemSettings.lab.acpTest")}
        </button>
      </div>

      {detected && detected.length === 0 && (
        <div className={styles.allowDesc}>{t("systemSettings.lab.acpDetectNone")}</div>
      )}
      {detected && detected.length > 1 && (
        <div className={styles.allowChips} role="group" aria-label={t("systemSettings.lab.acpDetectPick")}>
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
        <div className={testResult.ok ? styles.allowDesc : styles.allowError}>{testResult.text}</div>
      )}

      <div className={styles.sub}>
        <label className={styles.subCheck}>
          <input
            type="checkbox"
            checked={sandboxOn}
            onChange={(e) => {
              const next = e.target.checked;
              setSandboxOn(next);
              setAcpSandbox(next);
              void shutdownAcp();
            }}
          />
          <span>{t("systemSettings.lab.acpSandboxLabel")}</span>
        </label>
        <div className={styles.subHint}>{t("systemSettings.lab.acpSandboxHint")}</div>
      </div>

      <div className={styles.allowFoot}>
        <div>{t("systemSettings.lab.acpLoginHint")}</div>
        <div>{t("systemSettings.lab.acpQuotaHint")}</div>
      </div>
    </div>
  );
}
