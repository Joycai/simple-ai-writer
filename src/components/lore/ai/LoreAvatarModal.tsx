import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronRight, ImageIcon, LoaderCircle, Sparkles, X, ZoomIn } from "lucide-react";
import type { AvatarBatch, AvatarCount, AvatarDraftSettings, LoreAvatarDraft } from "../../../lib/lore/avatarDraft";
import {
  applyLoreAvatarCandidate,
  AvatarInstructionTooLong,
  generateLoreAvatarBatch,
  listLoreAvatarModels,
  previewLoreAvatarSources,
  readLoreAvatarDraft,
  subscribeLoreAvatarDraft,
  updateLoreAvatarDraft,
} from "../../../lib/lore/avatarGeneration";
import { useAiStore } from "../../../stores/aiStore";
import { useAppStore } from "../../../stores/appStore";
import { useTerms } from "../../../stores/projectStore";
import { ImageLightbox } from "../../common/ImageLightbox";
import { ModalShell, useModalClose } from "../../common/ModalShell";
import { Select } from "../../common/Select";
import { useImageThumbnails } from "../useImageDataUrl";
import styles from "./LoreAvatarModal.module.css";

const COUNTS: AvatarCount[] = [1, 2, 3, 4];
const SHORTCUTS = ["portrait", "fullBody", "icon"] as const;
type SourcePreview = Awaited<ReturnType<typeof previewLoreAvatarSources>>;

interface Props {
  projectPath: string;
  entryDir: string;
  entryName: string;
  categoryLabel: string;
  onApplied: () => void;
  onClose: () => void;
}

export function LoreAvatarModal(props: Props) {
  const escapeRequest = useRef<(() => void) | null>(null);
  return (
    <ModalShell
      overlayClassName={styles.overlay}
      onClose={props.onClose}
      closeOnBackdrop={false}
      onEscape={() => escapeRequest.current?.()}
    >
      <AvatarPanel {...props} escapeRequest={escapeRequest} />
    </ModalShell>
  );
}

function AvatarPanel({
  projectPath, entryDir, entryName, categoryLabel, onApplied, escapeRequest,
}: Props & { escapeRequest: RefObject<(() => void) | null> }) {
  const { t } = useTranslation();
  const terms = useTerms();
  const close = useModalClose();
  const openSettings = useAppStore((store) => store.openSettings);
  const models = useAiStore((store) => store.models);
  const providers = useAiStore((store) => store.providers);
  const preferredModelId = useAiStore((store) => store.imageModelId);
  const settings = useMemo(() => ({ models, providers, preferredModelId }), [models, providers, preferredModelId]);
  const options = useMemo(() => listLoreAvatarModels(settings), [settings]);
  const target = useMemo(() => ({ projectPath, entryDir }), [projectPath, entryDir]);
  const titleId = useId();
  const instructionId = useId();
  const countId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  const [draft, setDraft] = useState<LoreAvatarDraft | null>(null);
  const [form, setForm] = useState<AvatarDraftSettings | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [error, setError] = useState<"generateFailed" | "applyFailed" | "instructionTooLong" | null>(null);
  const [starting, setStarting] = useState(false);
  const [applying, setApplying] = useState(false);
  const [loadVersion, setLoadVersion] = useState(0);
  const [sourcePreview, setSourcePreview] = useState<SourcePreview | null>(null);
  const [sourceFailed, setSourceFailed] = useState(false);
  const [zoomPath, setZoomPath] = useState<string | null>(null);
  const writeVersion = useRef(0);
  const pendingWrite = useRef<Promise<boolean>>(Promise.resolve(true));
  const unsavedPatch = useRef<Partial<AvatarDraftSettings>>({});
  const formRef = useRef<AvatarDraftSettings | null>(null);
  const isMounted = useRef(false);

  const modelId = form?.modelId ?? (options.find((model) => model.id === preferredModelId) ?? options[0])?.id ?? null;
  const hasModel = options.some((model) => model.id === modelId);
  const batches = draft?.batches ?? [];
  const candidates = batches.flatMap((batch) => batch.candidates);
  const thumbnails = useImageThumbnails(candidates.map((candidate) => candidate.path), 640);
  const referenceThumbnails = useImageThumbnails(sourcePreview?.references.map((reference) => reference.path) ?? [], 96);
  const activeBatch = batches.find((batch) => batch.status === "running");
  const generating = starting || Boolean(activeBatch) || (Boolean(draft?.busy) && !applying);
  const working = generating || applying;
  const inputsLocked = !form || applying || (starting && !activeBatch);
  const draftReady = form !== null;

  useEffect(() => {
    isMounted.current = true;
    const opener = document.activeElement;
    closeRef.current?.focus();
    return () => {
      isMounted.current = false;
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);

  useEffect(() => {
    let alive = true;
    let reading = false;
    let queued = false;
    async function readQueuedChanges() {
      reading = true;
      while (alive && queued) {
        queued = false;
        try {
          const next = await readLoreAvatarDraft(target);
          if (!alive) return;
          setDraft(next);
          setLoadFailed(false);
          formRef.current = { ...next.settings, ...unsavedPatch.current };
          setForm(formRef.current);
        } catch (cause) {
          if (!alive) return;
          console.warn("[LoreAvatarModal] draft read failed", cause);
          setLoadFailed(true);
        }
      }
      reading = false;
    }
    const reload = () => {
      queued = true;
      if (!reading) void readQueuedChanges();
    };
    const unsubscribe = subscribeLoreAvatarDraft(target, reload);
    window.addEventListener("focus", reload);
    const timer = window.setInterval(() => {
      if (document.hasFocus()) reload();
    }, 3000);
    reload();
    return () => {
      alive = false;
      unsubscribe();
      window.removeEventListener("focus", reload);
      window.clearInterval(timer);
    };
  }, [target, loadVersion]);

  useEffect(() => {
    if (!draftReady) return;
    let alive = true;
    setSourcePreview(null);
    setSourceFailed(false);
    void previewLoreAvatarSources(target, modelId, settings).then((next) => {
      if (alive) setSourcePreview(next);
    }).catch((cause) => {
      if (!alive) return;
      console.warn("[LoreAvatarModal] source preview failed", cause);
      setSourceFailed(true);
    });
    return () => { alive = false; };
  }, [target, modelId, settings, draftReady]);

  function persist(patch: Partial<AvatarDraftSettings>): Promise<boolean> {
    if (!formRef.current) return Promise.resolve(false);
    const next = { ...formRef.current, ...patch };
    formRef.current = next;
    setForm(next);
    const revision = ++writeVersion.current;
    // Retry unsaved fields without replacing other windows' saved settings.
    unsavedPatch.current = { ...unsavedPatch.current, ...patch };
    const write = updateLoreAvatarDraft(target, unsavedPatch.current).then((saved) => {
      if (revision === writeVersion.current) {
        unsavedPatch.current = {};
        formRef.current = saved;
        if (isMounted.current) {
          setForm(saved);
          setSaveFailed(false);
        }
      }
      return true;
    }).catch((cause) => {
      if (isMounted.current && revision === writeVersion.current) setSaveFailed(true);
      console.warn("[LoreAvatarModal] draft write failed", cause);
      return false;
    });
    pendingWrite.current = write;
    return write;
  }

  async function flushDraft(): Promise<boolean> {
    let retried = false;
    for (;;) {
      const write = pendingWrite.current;
      const saved = await write;
      if (write !== pendingWrite.current) continue;
      if (saved || retried) return saved;
      retried = true;
      void persist({});
    }
  }

  async function requestClose() {
    if (applying || !await flushDraft()) return;
    if (isMounted.current) close?.();
  }
  escapeRequest.current = () => { void requestClose(); };

  async function generate() {
    if (!formRef.current || !modelId || !hasModel || working) return;
    const { instruction, count } = formRef.current;
    setStarting(true);
    setError(null);
    try {
      if (!await flushDraft()) return;
      if (formRef.current.modelId === null) {
        formRef.current = { ...formRef.current, modelId };
        setForm(formRef.current);
      }
      await generateLoreAvatarBatch(target, settings, { modelId, instruction, count });
    } catch (cause) {
      console.warn("[LoreAvatarModal] generation failed", cause);
      if (isMounted.current) setError(cause instanceof AvatarInstructionTooLong ? "instructionTooLong" : "generateFailed");
    } finally {
      if (isMounted.current) setStarting(false);
    }
  }

  async function apply() {
    if (!formRef.current?.selectedId || working) return;
    const selectedId = formRef.current.selectedId;
    setApplying(true);
    setError(null);
    try {
      if (!await flushDraft()) return;
      await applyLoreAvatarCandidate(target, selectedId);
      if (isMounted.current) {
        onApplied();
        close?.();
      }
    } catch (cause) {
      console.warn("[LoreAvatarModal] apply failed", cause);
      if (isMounted.current) setError("applyFailed");
    } finally {
      if (isMounted.current) setApplying(false);
    }
  }

  // Select owns its portal keys. Keep the dialog's ordinary Tab stops wrapped
  // without intercepting keyboard interaction inside a portaled control.
  function handleDialogKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Tab" || event.defaultPrevented || zoomPath || !panelRef.current?.contains(event.target as Node)) return;
    const stops = [...panelRef.current.querySelectorAll<HTMLElement>(
      "button:not(:disabled), summary, textarea:not(:disabled), input:not(:disabled):checked",
    )].filter((element) => element.getClientRects().length);
    const last = stops[stops.length - 1];
    const edge = event.shiftKey ? stops[0] : last;
    if (event.target !== edge) return;
    event.preventDefault();
    (event.shiftKey ? last : stops[0])?.focus();
  }

  const referenceLabels = {
    supported: t("lore.avatarGen.referencesSupported"),
    "text-only": t("lore.avatarGen.referencesTextOnly"),
    unknown: t("lore.avatarGen.referencesUnknown"),
  };
  const pictureCount = candidates.length;
  const settingsForm = form ?? { instruction: "", count: 1, selectedId: null };
  const selected = batches.flatMap((batch, batchIndex) => batch.candidates.map((candidate, imageIndex) => ({
    candidate,
    batchNumber: batches.length - batchIndex,
    imageNumber: imageIndex + 1,
  }))).find((item) => item.candidate.id === settingsForm.selectedId);

  function batchStatus(batch: AvatarBatch) {
    switch (batch.status) {
      case "running": return t("lore.avatarGen.batchRunning", { count: batch.requested });
      case "failed": return t(batch.issue === "storage" ? "lore.avatarGen.batchStorageFailed" : "lore.avatarGen.batchFailed");
      case "partial": return t(batch.issue === "storage" ? "lore.avatarGen.batchStorageFailed" : "lore.avatarGen.batchPartial", { count: batch.missing });
      case "interrupted": return t("lore.avatarGen.batchInterrupted");
      case "complete": return null;
    }
  }

  function shortcutText(value: string): string {
    const current = settingsForm.instruction.trimEnd();
    return current ? `${current}\n${value}` : value;
  }

  return (
    <div
      ref={panelRef}
      className={styles.panel}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      onKeyDown={handleDialogKey}
    >
      <header className={styles.header}>
        <div className={styles.heading}>
          <div className={styles.eyebrow}>
            <Sparkles size={13} aria-hidden="true" />
            <span>{terms.kb}</span><span className={styles.crumbDivider}>/</span><span>{categoryLabel}</span>
          </div>
          <h2 id={titleId}>{t("lore.avatarGen.title")} <span>· {entryName}</span></h2>
          <p>{t("lore.avatarGen.scope", { entry: terms.entry })}</p>
        </div>
        <button ref={closeRef} type="button" className={styles.closeButton} aria-label={t("lore.avatarGen.close")}
          disabled={applying} onClick={() => void requestClose()}>
          <X size={19} />
        </button>
      </header>

      <div className={styles.body}>
        <section className={styles.controls} aria-label={t("lore.avatarGen.controls")}>
          <div className={styles.field}>
            <div className={styles.label}>{t("lore.avatarGen.model")}</div>
            <Select
              className={styles.modelSelect}
              value={modelId ?? ""}
              options={options.map((model) => ({ value: model.id, label: `${model.name} · ${referenceLabels[model.referenceStatus]}` }))}
              onChange={(value) => void persist({ modelId: value })}
              ariaLabel={t("lore.avatarGen.model")}
              placeholder={t("lore.avatarGen.chooseModel")}
              disabled={inputsLocked || !options.length}
              searchable={options.length > 8}
            />
            {!options.length && (
              <button type="button" className={styles.settingsButton} onClick={async () => {
                if (!await flushDraft()) return;
                close?.();
                openSettings("providers-models");
              }}>
                {t("lore.avatarGen.configureModel")}
              </button>
            )}
          </div>

          <details className={styles.sources}>
            <summary>
              <ChevronRight size={15} aria-hidden="true" />
              <span>{t("lore.avatarGen.sources")}</span>
              {sourcePreview && (
                <span className={styles.sourceCount}>
                  {t("lore.avatarGen.sourceCounts", {
                    textCount: sourcePreview.sources.texts.length,
                    imageCount: sourcePreview.references.length,
                  })}
                </span>
              )}
            </summary>
            <div className={styles.sourceContent}>
              {sourceFailed ? <p role="status">{t("lore.avatarGen.sourcesFailed")}</p>
                : !sourcePreview ? <p>{t("lore.avatarGen.loadingSources")}</p>
                : <>
                  <ul className={styles.sourceList}>
                    {sourcePreview.sources.texts.map((source) => (
                      <li key={source.file}>{source.title}<small>{source.file}</small></li>
                    ))}
                  </ul>
                  {sourcePreview.references.length > 0 && (
                    <ul className={styles.sourceList}>
                      {sourcePreview.references.map((reference) => (
                        <li key={reference.path}>
                          {referenceThumbnails[reference.path] && <img alt="" src={referenceThumbnails[reference.path]} />}
                          <span>{reference.file}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  {sourcePreview.sources.images.length > sourcePreview.references.length && (
                    <p>{t(sourcePreview.referenceStatus === "supported"
                      ? "lore.avatarGen.referenceLimit" : "lore.avatarGen.referenceSkip")}</p>
                  )}
                </>}
            </div>
          </details>

          <div className={styles.field}>
            <div className={styles.labelRow}>
              <label className={styles.label} htmlFor={instructionId}>{t("lore.avatarGen.instruction")}</label>
              <small>{t("lore.avatarGen.optional")}</small>
              <small className={styles.characterCount}>{t("lore.avatarGen.characterCount", { count: [...settingsForm.instruction].length })}</small>
            </div>
            <textarea
              id={instructionId}
              rows={4}
              value={settingsForm.instruction}
              placeholder={t("lore.avatarGen.placeholder")}
              disabled={inputsLocked}
              onChange={(event) => void persist({ instruction: event.target.value })}
            />
            <div className={styles.chips}>
              {SHORTCUTS.map((shortcut) => {
                const label = t(`lore.avatarGen.${shortcut}`);
                const next = shortcutText(label);
                return <button type="button" key={shortcut} disabled={inputsLocked}
                  onClick={() => void persist({ instruction: next })}>{label}</button>;
              })}
            </div>
          </div>

          <fieldset className={styles.countField} disabled={inputsLocked}>
            <legend className={styles.label}>{t("lore.avatarGen.count")}</legend>
            <div className={styles.segmented}>
              {COUNTS.map((count) => (
                <label key={count}>
                  <input type="radio" name={countId} checked={count === settingsForm.count}
                    onChange={() => void persist({ count })} />
                  <span>{count}</span>
                </label>
              ))}
            </div>
          </fieldset>

          <div className={styles.generateArea}>
            <button type="button" className={styles.generate} disabled={!form || loadFailed || !hasModel || working}
              onClick={() => void generate()}>
              {generating ? <LoaderCircle size={16} className={styles.spinner} /> : <Sparkles size={16} />}
              {generating ? t("lore.avatarGen.generating")
                : t(batches.length ? "lore.avatarGen.generateMore" : "lore.avatarGen.generate", { count: settingsForm.count })}
            </button>
          </div>
        </section>

        <section className={styles.results} aria-label={t("lore.avatarGen.results")}>
          <div className={styles.resultsHeader}>
            <h3>{t("lore.avatarGen.results")}</h3>
            <span aria-live="polite">{t("lore.avatarGen.resultCount", { batches: batches.length, images: pictureCount })}</span>
          </div>

          {loadFailed && (
            <div className={styles.message} role="alert">
              {t("lore.avatarGen.draftReadFailed")}
              <button type="button" className={styles.settingsButton} onClick={() => setLoadVersion((version) => version + 1)}>
                {t("lore.avatarGen.retry")}
              </button>
            </div>
          )}
          {error && <p className={styles.message} role="alert">{t(`lore.avatarGen.${error}`)}</p>}
          {!batches.length && !loadFailed && (
            <div className={styles.empty}>
              {generating || !draft ? <LoaderCircle size={27} className={styles.spinner} /> : <ImageIcon size={30} strokeWidth={1.25} />}
              <span>{t(generating ? "lore.avatarGen.generating" : draft ? "lore.avatarGen.empty" : "lore.avatarGen.loadingDraft")}</span>
            </div>
          )}
          {batches.map((batch, batchIndex) => {
            const batchNumber = batches.length - batchIndex;
            const status = batchStatus(batch);
            return (
              <div className={styles.batch} key={batch.id}>
                <div className={styles.batchHead}>
                  <h4>{t("lore.avatarGen.batch", { number: batchNumber, count: batch.candidates.length })}</h4>
                </div>
                {status && <p className={styles.batchStatus} role="status">{status}</p>}
                <div className={styles.grid}>
                  {batch.candidates.map((candidate, imageIndex) => {
                    const label = t("lore.avatarGen.candidate", { number: imageIndex + 1 });
                    const isSelected = candidate.id === settingsForm.selectedId;
                    const src = thumbnails[candidate.path];
                    return (
                      <div key={candidate.id} className={styles.candidate}>
                        <div className={styles.candidateImage}>
                          <button type="button" className={styles.tile} aria-pressed={isSelected}
                            aria-label={t("lore.avatarGen.candidateInBatch", { batch: batchNumber, number: imageIndex + 1 })}
                            disabled={applying} onClick={() => void persist({ selectedId: candidate.id })}>
                            {src ? <img alt="" src={src} /> : <ImageIcon size={24} strokeWidth={1.25} aria-hidden="true" />}
                            {isSelected && <span className={styles.selectedMark}><Check size={15} /></span>}
                          </button>
                          <button type="button" className={styles.zoom} aria-label={t("lore.avatarGen.preview", { batch: batchNumber, number: imageIndex + 1 })}
                            disabled={applying} onClick={() => setZoomPath(candidate.path)}>
                            <ZoomIn size={15} />
                          </button>
                        </div>
                        <div className={styles.caption}>
                          <span>{label}</span>{isSelected && <strong>{t("lore.avatarGen.selected")}</strong>}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </section>
      </div>

      <footer className={styles.footer}>
        <div className={styles.footerDetails}>
          {saveFailed
            ? <span role="alert">{t("lore.avatarGen.draftWriteFailed")}</span>
            : selected ? <>
              {thumbnails[selected.candidate.path] && <img alt="" src={thumbnails[selected.candidate.path]} />}
              <span>{t("lore.avatarGen.selectedSummary", { batch: selected.batchNumber, number: selected.imageNumber })}</span>
            </> : <span>{t("lore.avatarGen.draftKept")}</span>}
        </div>
        <div className={styles.footerActions}>
          <button type="button" className={styles.later} onClick={() => void requestClose()} disabled={applying}>
            {t("lore.avatarGen.later")}
          </button>
          <button type="button" className={styles.apply} onClick={() => void apply()} disabled={!selected || working || loadFailed}>
            {applying ? <LoaderCircle size={16} className={styles.spinner} /> : <Check size={16} />}
            {t("lore.avatarGen.apply")}
          </button>
        </div>
      </footer>
      {zoomPath && <ImageLightbox path={zoomPath} onClose={() => setZoomPath(null)} />}
    </div>
  );
}
