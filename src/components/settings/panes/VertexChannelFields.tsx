import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { isVertexInteractionsLocation, type VertexCredentialPreview, type VertexSelection } from "../../../lib/ai/vertexServiceAccount";
import { VERTEX_EXPRESS_PROBE_MODEL } from "../../../lib/ai/vertexExpress";
import styles from "../settingsCommon.module.css";
import v from "./VertexChannelFields.module.css";

const ROOT = "aiConfig.providers.vertex";
const MODES = ["express", "oauth"] as const;
const REGIONS = ["global", "us", "eu", "us-central1"];

export function VertexCredentialMode({ express, disabled, onChange }: {
  express: boolean;
  disabled: boolean;
  onChange: (express: boolean) => void;
}) {
  const { t } = useTranslation();
  const group = useId();
  return (
    <>
      <fieldset className={v.modeGroup} disabled={disabled}>
        <legend className={styles.label}>{t(`${ROOT}.mode`)}</legend>
        <div className={v.modeCards}>
          {MODES.map((mode) => (
            <label key={mode} className={v.modeCard}>
              <input type="radio" name={group} checked={express === (mode === "express")}
                onChange={() => onChange(mode === "express")} />
              <span>
                <strong>{t(`${ROOT}.${mode}Title`)}</strong>
                <span className={v.modeDescription}>{t(`${ROOT}.${mode}Description`)}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      <table className={v.compare} aria-label={t(`${ROOT}.compare`)}>
        <thead><tr><td /><th scope="col">{t(`${ROOT}.expressTitle`)}</th><th scope="col">{t(`${ROOT}.oauthTitle`)}</th></tr></thead>
        <tbody>
          <tr><th scope="row">{t(`${ROOT}.auth`)}</th><td><code>x-goog-api-key</code></td><td><code>Authorization: Bearer</code></td></tr>
          <tr><th scope="row">{t(`${ROOT}.requires`)}</th><td>{t(`${ROOT}.expressFields`)}</td><td>{t(`${ROOT}.oauthFields`)}</td></tr>
          <tr><th scope="row">{t("aiConfig.providers.routesLabel")}</th><td>GenerateContent</td><td>GenerateContent · Interactions</td></tr>
        </tbody>
      </table>
    </>
  );
}

export function VertexExpressKey({ value, saved, disabled, onChange }: {
  value: string;
  saved: boolean;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const { t } = useTranslation();
  const [show, setShow] = useState(false);
  const inputId = useId();
  return (
    <div className={styles.fieldGroup}>
      <label className={styles.label} htmlFor={inputId}>{t("aiConfig.providers.apiKeyLabel")}</label>
      <div className={styles.keyRow}>
        <input id={inputId} className={`${styles.input} ${v.mono}`} type={show ? "text" : "password"}
          autoComplete="off" spellCheck={false} placeholder="AQ.…" value={value} disabled={disabled}
          onChange={(event) => onChange(event.target.value)} />
        <button type="button" className={styles.btnSecondary} disabled={!value} aria-pressed={show}
          onClick={() => setShow(!show)}>
          {t(`${ROOT}.${show ? "hideKey" : "showKey"}`)}
        </button>
      </div>
      <div className={styles.hint}>{t(`${ROOT}.${saved ? "expressSaved" : "expressStorage"}`)}</div>
      {/^\s*AIza/.test(value) && <div className={v.warning} role="status">{t(`${ROOT}.aiStudioKey`)}</div>}
      <div className={styles.hint}>{t(`${ROOT}.expressLimits`)}</div>
      <div className={styles.hint}>{t(`${ROOT}.expressProbeHint`, { model: VERTEX_EXPRESS_PROBE_MODEL })}</div>
    </div>
  );
}

export function VertexServiceAccountFields({ selection, saved, project, location, disabled, onProjectChange, onLocationChange, onPick, onImport, onError }: {
  selection?: VertexSelection;
  saved: VertexCredentialPreview | null;
  project: string;
  location: string;
  disabled: boolean;
  onProjectChange: (value: string) => void;
  onLocationChange: (value: string) => void;
  onPick: () => void;
  onImport: (json: string | File) => void;
  onError: (message: string) => void;
}) {
  const { t } = useTranslation();
  const [dragging, setDragging] = useState(false);
  const preview = selection?.preview ?? saved;
  const crossProject = !!preview?.projectId && !!project.trim() && project.trim() !== preview.projectId;
  return (
    <div className={v.account}>
      <div className={v.fields}>
        <div className={styles.fieldGroup}>
          <span className={styles.label}>{t(`${ROOT}.credentialLabel`)}</span>
          <div className={v.drop} data-dragging={dragging}
            onDragOver={(event) => {
              if (!event.dataTransfer.types.includes("Files")) return;
              event.preventDefault();
              event.stopPropagation();
              event.dataTransfer.dropEffect = disabled ? "none" : "copy";
              if (!disabled) setDragging(true);
            }}
            onDragLeave={(event) => {
              if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false);
            }}
            onDrop={(event) => {
              if (!event.dataTransfer.types.includes("Files")) return;
              event.preventDefault();
              event.stopPropagation();
              setDragging(false);
              if (disabled) return;
              const files = event.dataTransfer.files;
              if (files.length !== 1) onError(t(`${ROOT}.oneJsonFile`));
              else onImport(files[0]);
            }}>
            <span>{t(`${ROOT}.dropJson`)}</span>
            <button type="button" className={styles.btnSecondary} onClick={onPick} disabled={disabled}>
              {t(`${ROOT}.${preview ? "replace" : "import"}`)}
            </button>
          </div>
          <details className={v.paste}>
            <summary>{t(`${ROOT}.pasteJson`)}</summary>
            <textarea className={`${styles.input} ${v.mono}`} aria-label={t(`${ROOT}.pasteJson`)}
              placeholder={t(`${ROOT}.pasteHint`)} autoComplete="off" spellCheck={false}
              disabled={disabled} value="" onChange={() => {}}
              onPaste={(event) => {
                event.preventDefault();
                onImport(event.clipboardData.getData("text/plain"));
              }} />
          </details>
        </div>
        <label className={styles.fieldGroup}>
          <span className={styles.label}>{t(`${ROOT}.project`)}</span>
          <input className={`${styles.input} ${v.mono}`} value={project} disabled={disabled}
            onChange={(event) => onProjectChange(event.target.value)} />
          <span className={styles.hint}>{t(`${ROOT}.projectHint`)}</span>
        </label>
        {crossProject && <div className={v.warning} role="status">{t(`${ROOT}.crossProject`, { project: preview.projectId })}</div>}
        <label className={styles.fieldGroup}>
          <span className={styles.label}>{t(`${ROOT}.location`)}</span>
          <input className={`${styles.input} ${v.mono}`} value={location} placeholder="global" disabled={disabled}
            onChange={(event) => onLocationChange(event.target.value)} />
        </label>
        <div className={v.regions} role="group" aria-label={t(`${ROOT}.popularRegions`)}>
          {REGIONS.map((region) => (
            <button key={region} type="button" className={styles.btnSecondary} aria-pressed={location.trim() === region}
              disabled={disabled} onClick={() => onLocationChange(region)}>{region}</button>
          ))}
        </div>
        <div className={styles.hint}>{location.trim() && !isVertexInteractionsLocation(location.trim())
          ? t(`${ROOT}.interactionsLocationUnsupported`, { location: location.trim() })
          : t(`${ROOT}.locationHint`)}</div>
      </div>
      <div className={v.preview} aria-live="polite">
        <strong>{t(`${ROOT}.preview`)}</strong>
        <div className={styles.hint}>{t(`${ROOT}.${selection ? "selected" : saved ? "configured" : "missingCredential"}`)}</div>
        {preview && <dl>
          <dt>client_email</dt><dd>{preview.clientEmail || "—"}</dd>
          <dt>project_id</dt><dd>{preview.projectId || "—"}</dd>
          <dt>private_key_id</dt><dd>{preview.maskedKeyId || "—"}</dd>
          <dt>private_key</dt><dd>{t(`${ROOT}.privateKeyPresent`, { bytes: preview.privateKeyBytes })}</dd>
        </dl>}
      </div>
    </div>
  );
}
