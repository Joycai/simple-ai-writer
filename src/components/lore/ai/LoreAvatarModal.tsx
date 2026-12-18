import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronRight, ImageIcon, LoaderCircle, Sparkles, Wand2, X, ZoomIn } from "lucide-react";
import { chatModels } from "../../../lib/ai/configDb";
import { isGroupSelection, resolveModelSelection } from "../../../lib/ai/modelGroups";
import { modelGroupOptions } from "../../ai/modelSelectionOptions";
import { imageOutputSpec, validateImageSelection, type ImageParamSelection } from "../../../lib/ai/imageDialects";
import { isComfyUiEnabled } from "../../../lib/comfy/flag";
import type { LoreEntity } from "../../../lib/lore";
import { categoryLabel, findCategory } from "../../../lib/profile";
import type { AvatarBatch, AvatarCount, AvatarDraftSettings, LoreAvatarDraft } from "../../../lib/lore/avatarDraft";
import {
  applyLoreAvatarCandidate,
  AvatarInstructionTooLong,
  generateLoreAvatarBatch,
  listLoreAvatarModels,
  readLoreAvatarDraft,
  subscribeLoreAvatarDraft,
  updateLoreAvatarDraft,
} from "../../../lib/lore/avatarGeneration";
import {
  applyLoreGalleryCandidate,
  calibrateLoreGallery,
  draftLoreGalleryPrompt,
  galleryOutputSelection,
  generateLoreGalleryBatch,
  listLoreGalleryModels,
  readLoreGalleryDraft,
  subscribeLoreGalleryDraft,
  updateLoreGalleryDraft,
  type GalleryBatch,
  type GalleryDraftSettings,
} from "../../../lib/lore/galleryGeneration";
import { useAiStore } from "../../../stores/aiStore";
import { useAppStore } from "../../../stores/appStore";
import { useTerms } from "../../../stores/projectStore";
import { ImageLightbox } from "../../common/ImageLightbox";
import { ModalShell, useModalClose } from "../../common/ModalShell";
import { Select } from "../../common/Select";
import { useImageThumbnails } from "../useImageDataUrl";
import galleryStyles from "../../ai/ImageGenModal.module.css";
import { GalleryOutputFields } from "./GalleryOutputFields";
import { LoreImageSourceFields } from "./LoreImageSourceFields";
import styles from "./LoreAvatarModal.module.css";

const COUNTS: AvatarCount[] = [1, 2, 3, 4];
const SHORTCUTS = ["portrait", "fullBody", "icon"] as const;

type GalleryDraft = Awaited<ReturnType<typeof readLoreGalleryDraft>>;
type PanelForm = AvatarDraftSettings & Partial<Omit<GalleryDraftSettings, keyof AvatarDraftSettings>>;
type FormPatch = Partial<GalleryDraftSettings>;

function mergeFormPatch<T extends Partial<PanelForm>>(current: T, patch: FormPatch): T {
  return {
    ...current,
    ...patch,
    ...(patch.edits && { edits: { ...current.edits, ...patch.edits } }),
    ...(patch.descriptions && { descriptions: { ...current.descriptions, ...patch.descriptions } }),
  };
}

interface Props {
  mode: "avatar" | "gallery";
  projectPath: string;
  entity: LoreEntity;
  onSaved: (result: { avatarChanged: boolean }) => void;
  onClose: () => void;
}

export function LoreImageGenerationModal(props: Props) {
  const escapeRequest = useRef<(() => void) | null>(null);
  return (
    <ModalShell
      overlayClassName={styles.overlay}
      onClose={props.onClose}
      closeOnBackdrop={false}
      onEscape={() => escapeRequest.current?.()}
    >
      <ImageGenerationPanel key={`${props.projectPath}:${props.entity.dirPath}:${props.mode}`}
        {...props} escapeRequest={escapeRequest} />
    </ModalShell>
  );
}

function ImageGenerationPanel({
  mode, projectPath, entity, onSaved, escapeRequest,
}: Props & { escapeRequest: RefObject<(() => void) | null> }) {
  const gallery = mode === "gallery";
  const { t, i18n } = useTranslation();
  const terms = useTerms();
  const close = useModalClose();
  const openSettings = useAppStore((store) => store.openSettings);
  const category = findCategory(entity.category);
  const subjectKind = category ? categoryLabel(category, i18n.language.startsWith("zh")) : entity.category;
  const models = useAiStore((store) => store.models);
  const modelGroups = useAiStore((store) => store.modelGroups);
  const providers = useAiStore((store) => store.providers);
  const preferredModelId = useAiStore((store) => store.imageModelId);
  const activeModelId = useAiStore((store) => store.activeModelId);
  const subAgents = useAiStore((store) => store.subAgents);
  const settings = useMemo(() => ({ models, modelGroups, providers, preferredModelId }), [models, modelGroups, providers, preferredModelId]);
  const galleryOptions = useMemo(() => gallery ? listLoreGalleryModels(settings) : [], [gallery, settings]);
  const options = useMemo(() => gallery ? galleryOptions : listLoreAvatarModels(settings), [gallery, galleryOptions, settings]);
  const imageCandidates = useMemo(() => models.filter((model) => options.some((option) => option.id === model.id)), [models, options]);
  const textModels = useMemo(() => gallery ? chatModels(models).filter(model => model.enabled) : [], [gallery, models]);
  const entryDir = entity.dirPath;
  const target = useMemo(() => ({ projectPath, entryDir }), [projectPath, entryDir]);
  const titleId = useId();
  const instructionId = useId();
  const countId = useId();
  const editId = useId();
  const descriptionId = useId();
  const promptId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  const promptDetailsRef = useRef<HTMLDetailsElement>(null);

  const [draft, setDraft] = useState<LoreAvatarDraft | GalleryDraft | null>(null);
  const [form, setForm] = useState<PanelForm | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [error, setError] = useState<"generateFailed" | "applyFailed" | "instructionTooLong" | "promptFailed" | "calibrationFailed" | null>(null);
  const [building, setBuilding] = useState(false);
  const [calibrating, setCalibrating] = useState(false);
  const [calibrationRounds, setCalibrationRounds] = useState(3);
  const [confirmReplacement, setConfirmReplacement] = useState(false);
  const [notice, setNotice] = useState(false);
  const calibrationAbort = useRef<AbortController | null>(null);
  const [starting, setStarting] = useState(false);
  const [applying, setApplying] = useState(false);
  const [loadVersion, setLoadVersion] = useState(0);
  const [zoomPath, setZoomPath] = useState<string | null>(null);
  const writeVersion = useRef(0);
  const pendingWrite = useRef<Promise<boolean>>(Promise.resolve(true));
  const unsavedPatch = useRef<FormPatch>({});
  const formRef = useRef<PanelForm | null>(null);
  const isMounted = useRef(false);

  const modelId = form?.modelId
    ?? (isGroupSelection(preferredModelId) || resolveModelSelection(preferredModelId, imageCandidates, modelGroups).length
      ? preferredModelId : options[0]?.id) ?? null;
  const selectedImageModels = resolveModelSelection(modelId, imageCandidates, modelGroups);
  const selectedImageModel = selectedImageModels[0];
  const hasModel = !!selectedImageModel;
  const galleryModel = galleryOptions.find(option => option.id === selectedImageModel?.id);
  const groupCannotEdit = isGroupSelection(modelId)
    && !selectedImageModels.some(model => galleryOptions.some(option => option.id === model.id && option.canEdit));
  const promptModelId = form?.promptModelId
    ?? (isGroupSelection(activeModelId) || resolveModelSelection(activeModelId, textModels, modelGroups).length
      ? activeModelId : textModels[0]?.id) ?? null;
  const hasPromptModel = resolveModelSelection(promptModelId, textModels, modelGroups).length > 0;
  const batches: GalleryBatch[] = draft?.batches ?? [];
  const candidates = batches.flatMap((batch) => batch.candidates);
  const thumbnails = useImageThumbnails(candidates.map((candidate) => candidate.path), 640);
  const activeBatch = batches.find((batch) => batch.status === "running");
  const generating = starting || calibrating || Boolean(activeBatch) || (Boolean(draft?.busy) && !applying);
  const working = generating || applying || building;
  const inputsLocked = !form || applying || building || (starting && !activeBatch) || calibrating;
  const maxCount = galleryModel?.maxCount ?? 4;
  const effectiveCount = Math.min(form?.count ?? 1, maxCount);
  const output = galleryOutputSelection(galleryModel?.model.caps, form?.output ?? {});
  const outputError = galleryModel && validateImageSelection(galleryModel.model.caps, output);

  useEffect(() => {
    isMounted.current = true;
    const opener = document.activeElement;
    closeRef.current?.focus();
    return () => {
      isMounted.current = false;
      calibrationAbort.current?.abort();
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
          const revision = writeVersion.current;
          const next = await (gallery ? readLoreGalleryDraft(target) : readLoreAvatarDraft(target));
          if (!alive) return;
          setDraft(next);
          setLoadFailed(false);
          if (revision === writeVersion.current) {
            formRef.current = mergeFormPatch<PanelForm>(next.settings, unsavedPatch.current);
            setForm(formRef.current);
          }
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
    const unsubscribe = (gallery ? subscribeLoreGalleryDraft : subscribeLoreAvatarDraft)(target, reload);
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
  }, [target, loadVersion, gallery]);

  function persist(patch: FormPatch): Promise<boolean> {
    if (!formRef.current) return Promise.resolve(false);
    const next = mergeFormPatch(formRef.current, patch);
    formRef.current = next;
    setForm(next);
    const revision = ++writeVersion.current;
    // Retry unsaved fields without replacing other windows' saved settings.
    unsavedPatch.current = mergeFormPatch(unsavedPatch.current, patch);
    const write = (gallery ? updateLoreGalleryDraft : updateLoreAvatarDraft)(target, unsavedPatch.current).then((saved) => {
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
    if (applying || building || !await flushDraft()) return;
    if (isMounted.current) {
      calibrationAbort.current?.abort();
      close?.();
    }
  }
  escapeRequest.current = () => { void requestClose(); };

  async function generate(edit?: { candidateId: string; instruction: string }) {
    if (!formRef.current || !modelId || !hasModel || working || outputError) return;
    const { instruction, count } = formRef.current;
    setStarting(true);
    setError(null);
    setNotice(false);
    setConfirmReplacement(false);
    try {
      if (!await flushDraft()) return;
      if (gallery) {
        await generateLoreGalleryBatch(target, settings, { modelId }, edit);
      } else {
        await generateLoreAvatarBatch(target, settings, { modelId, instruction, count });
      }
    } catch (cause) {
      console.warn("[LoreImageGenerationModal] generation failed", cause);
      if (isMounted.current) setError(cause instanceof AvatarInstructionTooLong ? "instructionTooLong" : "generateFailed");
    } finally {
      if (isMounted.current) setStarting(false);
    }
  }

  async function buildPrompt() {
    if (!formRef.current || !promptModelId || !hasPromptModel || working) return;
    const current = formRef.current;
    setBuilding(true);
    setError(null);
    try {
      if (!await flushDraft()) return;
      const spec = await draftLoreGalleryPrompt(target, settings, {
        promptModelId, instruction: current.instruction, facetFiles: current.facetFiles ?? [],
        language: i18n.language, subjectKind,
      });
      const aspect = imageOutputSpec(galleryModel?.model.caps).aspects.includes(spec.aspect) ? spec.aspect : undefined;
      const patch = {
        promptModelId, prompt: spec.prompt, style: spec.style, negative: spec.negative, note: spec.note,
        ...(aspect && output.sizingMode !== "exact" ? { output: { ...current.output, sizingMode: "ratio" as const, aspect } } : {}),
      };
      if (!isMounted.current) return;
      if (promptDetailsRef.current) promptDetailsRef.current.open = true;
      await persist(patch);
    } catch (cause) {
      console.warn("[LoreImageGenerationModal] prompt draft failed", cause);
      if (isMounted.current) setError("promptFailed");
    } finally {
      if (isMounted.current) setBuilding(false);
    }
  }

  async function calibrate() {
    if (calibrating) {
      calibrationAbort.current?.abort();
      return;
    }
    if (!modelId || !hasModel || !promptModelId || !hasPromptModel || working || outputError) return;
    const controller = new AbortController();
    calibrationAbort.current = controller;
    setCalibrating(true);
    setError(null);
    try {
      if (!await persist({ modelId }) || controller.signal.aborted) return;
      await calibrateLoreGallery(target, settings, {
        promptModelId, language: i18n.language, subjectKind, activeModelId, subAgents,
        maxRounds: calibrationRounds, signal: controller.signal,
      });
    } catch (cause) {
      if (!controller.signal.aborted && isMounted.current) setError("calibrationFailed");
      if (!controller.signal.aborted) console.warn("[LoreImageGenerationModal] calibration failed", cause);
    } finally {
      calibrationAbort.current = null;
      if (isMounted.current) setCalibrating(false);
    }
  }

  async function apply(asAvatar: boolean) {
    if (!formRef.current?.selectedId || working) return;
    const selectedId = formRef.current.selectedId;
    if (asAvatar && entity.avatarPath && !confirmReplacement) {
      setConfirmReplacement(true);
      return;
    }
    setApplying(true);
    setError(null);
    setNotice(false);
    try {
      if (!await flushDraft()) return;
      if (gallery) {
        const result = await applyLoreGalleryCandidate(target, selectedId, {
          asAvatar, description: formRef.current.descriptions?.[selectedId], language: i18n.language,
          models, modelGroups, providers, activeModelId, subAgents, onDescriptionSaved: () => onSaved({ avatarChanged: false }),
        });
        onSaved({ avatarChanged: result.avatarChanged });
        if (isMounted.current) {
          if (result.avatarChanged) close?.();
          else setNotice(true);
        }
      } else {
        await applyLoreAvatarCandidate(target, selectedId);
        onSaved({ avatarChanged: true });
        if (isMounted.current) close?.();
      }
    } catch (cause) {
      console.warn("[LoreImageGenerationModal] save failed", cause);
      if (isMounted.current) {
        setError("applyFailed");
        // A combined save may have written the gallery file before avatar
        // replacement failed. Refresh the entry so the gallery reflects it.
        if (gallery && asAvatar) onSaved({ avatarChanged: false });
      }
    } finally {
      if (isMounted.current) {
        setApplying(false);
        setConfirmReplacement(false);
      }
    }
  }

  // Select owns its portal keys. Keep the dialog's ordinary Tab stops wrapped
  // without intercepting keyboard interaction inside a portaled control.
  function handleDialogKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Tab" || event.defaultPrevented || zoomPath || !panelRef.current?.contains(event.target as Node)) return;
    const stops = [...panelRef.current.querySelectorAll<HTMLElement>(
      "button:not(:disabled), summary, textarea:not(:disabled), input:not(:disabled):not([type=radio]), input:not(:disabled):checked",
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
  const located = batches.flatMap((batch, batchIndex) => batch.candidates.map((candidate, imageIndex) => ({
    candidate,
    batchNumber: batches.length - batchIndex,
    imageNumber: imageIndex + 1,
  })));
  const selected = located.find((item) => item.candidate.id === settingsForm.selectedId);
  const savedToGallery = Boolean(selected?.candidate.savedFile);
  const editInstruction = selected ? form?.edits?.[selected.candidate.id] ?? "" : "";
  const description = selected ? form?.descriptions?.[selected.candidate.id] ?? "" : "";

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

  function changeOutput(next: Partial<ImageParamSelection>) {
    void persist({ output: { ...form?.output, ...next } });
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
            <span>{terms.kb}</span><span className={styles.crumbDivider}>/</span><span>{subjectKind}</span>
          </div>
          <h2 id={titleId}>{t(gallery ? "lore.imageGen.galleryTitle" : "lore.avatarGen.title")} <span>· {entity.name}</span></h2>
          <p>{t(gallery ? "lore.imageGen.galleryScope" : "lore.avatarGen.scope", { entry: terms.entry })}</p>
        </div>
        <button ref={closeRef} type="button" className={styles.closeButton} aria-label={t("lore.avatarGen.close")}
          disabled={applying || building} onClick={() => void requestClose()}>
          <X size={19} />
        </button>
      </header>

      <div className={styles.body}>
        <section className={styles.controls} aria-label={t("lore.avatarGen.controls")}>
          <div className={styles.controlFields}>
            <div className={styles.field}>
              <div className={styles.label}>{t("lore.avatarGen.model")}</div>
              <Select
                className={styles.modelSelect}
                value={modelId ?? ""}
                options={[
                  ...modelGroupOptions(modelGroups, imageCandidates, t),
                  ...options.map((model) => ({ value: model.id, label: `${model.name} · ${referenceLabels[model.referenceStatus]}` })),
                ]}
                onChange={(value) => void persist(gallery ? { modelId: value, output: {} } : { modelId: value })}
                ariaLabel={t("lore.avatarGen.model")}
                placeholder={t(isGroupSelection(modelId) ? "ai.modelPicker.modelGroupUnavailable" : "lore.avatarGen.chooseModel")}
                disabled={inputsLocked || !options.length}
                searchable={options.length > 8}
              />
              {!options.length && (
                <button type="button" className={styles.settingsButton} disabled={working} onClick={async () => {
                  if (working || !await flushDraft()) return;
                  close?.();
                  openSettings("providers-models");
                }}>
                  {t("lore.avatarGen.configureModel")}
                </button>
              )}
            </div>

            <LoreImageSourceFields target={target} modelId={modelId} settings={settings} gallery={gallery}
              ready={form !== null} disabled={inputsLocked} entity={entity}
              facetFiles={form?.facetFiles} referenceFiles={form?.referenceFiles}
              onFacets={files => void persist({ facetFiles: files })}
              onReferences={files => void persist({ referenceFiles: files })} />

            <div className={styles.field}>
              <div className={styles.labelRow}>
                <label className={styles.label} htmlFor={instructionId}>{t(gallery ? "lore.imageGen.directionLabel" : "lore.avatarGen.instruction")}</label>
                <small>{t("lore.avatarGen.optional")}</small>
                {!gallery && <small className={styles.characterCount}>{t("lore.avatarGen.characterCount", { count: [...settingsForm.instruction].length })}</small>}
                {gallery && <button type="button" className={`${styles.later} ${styles.buildPrompt}`}
                  onClick={() => void buildPrompt()} disabled={!form || working || !hasPromptModel}>
                  {building ? <LoaderCircle size={14} className={styles.spinner} /> : <Wand2 size={14} />}
                  {t(building ? "lore.imageGen.building" : "lore.imageGen.buildPrompt")}
                </button>}
              </div>
              <textarea
                id={instructionId}
                rows={4}
                value={settingsForm.instruction}
                placeholder={t(gallery ? "lore.imageGen.directionPlaceholder" : "lore.avatarGen.placeholder")}
                disabled={inputsLocked}
                onChange={(event) => void persist({ instruction: event.target.value })}
              />
              {gallery ? (
                <details className={styles.sources} ref={promptDetailsRef} open={form?.prompt ? true : undefined}>
                  <summary><ChevronRight size={15} aria-hidden="true" /><span>{t("lore.imageGen.editPrompt")}</span></summary>
                  <div className={`${styles.sourceContent} ${styles.promptContent}`}>
                    <div className={styles.field}>
                      <span className={styles.label}>{t("lore.imageGen.promptModelLabel")}</span>
                      <Select className={styles.modelSelect} value={promptModelId ?? ""}
                        options={[
                          ...modelGroupOptions(modelGroups, textModels, t),
                          ...textModels.map(model => ({ value: model.id, label: model.name })),
                        ]}
                        placeholder={isGroupSelection(promptModelId) ? t("ai.modelPicker.modelGroupUnavailable") : undefined}
                        ariaLabel={t("lore.imageGen.promptModelLabel")} disabled={inputsLocked || !textModels.length}
                        onChange={(value) => void persist({ promptModelId: value })} searchable={textModels.length > 8} />
                    </div>
                    <label htmlFor={promptId} className={styles.label}>{t("lore.imageGen.promptLabel")}</label>
                    <textarea id={promptId} value={form?.prompt ?? ""} rows={3} disabled={inputsLocked}
                      placeholder={t("lore.imageGen.promptPlaceholder")}
                      onChange={event => void persist({ prompt: event.target.value })} />
                  </div>
                </details>
              ) : (
                <div className={styles.chips}>
                  {SHORTCUTS.map((shortcut) => {
                    const label = t(`lore.avatarGen.${shortcut}`);
                    return <button type="button" key={shortcut} disabled={inputsLocked}
                      onClick={() => void persist({ instruction: shortcutText(label) })}>{label}</button>;
                  })}
                </div>
              )}
            </div>

            {gallery && (
              <GalleryOutputFields caps={galleryModel?.model.caps} output={output} outputError={outputError || undefined}
                style={form?.style ?? ""} negative={form?.negative ?? ""} disabled={inputsLocked || !hasModel}
                onOutput={changeOutput} onStyle={value => void persist({ style: value })} onNegative={value => void persist({ negative: value })}
                calibration={isComfyUiEnabled() ? {
                  active: calibrating, rounds: calibrationRounds, onRounds: setCalibrationRounds, run: () => void calibrate(),
                  disabled: working || Boolean(outputError) || !hasModel || !hasPromptModel,
                } : undefined} />
            )}
          </div>

          <div className={styles.generateArea}>
            <fieldset className={styles.countField} disabled={inputsLocked}>
              <legend className={styles.label}>{t("lore.avatarGen.count")}</legend>
              <div className={styles.segmented}>
                {COUNTS.map((count) => (
                  <label key={count}>
                    <input type="radio" name={countId} checked={count === effectiveCount}
                      disabled={count > maxCount} onChange={() => void persist({ count })} />
                    <span>{count}</span>
                  </label>
                ))}
              </div>
            </fieldset>

            <button type="button" className={styles.generate} disabled={!form || loadFailed || !hasModel || working || Boolean(outputError)}
              onClick={() => void generate()}>
              {generating ? <LoaderCircle size={16} className={styles.spinner} /> : <Sparkles size={16} />}
              {generating ? t("lore.avatarGen.generating")
                : t(batches.length ? "lore.avatarGen.generateMore" : "lore.avatarGen.generate", { count: effectiveCount })}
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
              {t(gallery ? "lore.imageGen.galleryDraftReadFailed" : "lore.avatarGen.draftReadFailed")}
              <button type="button" className={styles.settingsButton} onClick={() => setLoadVersion((version) => version + 1)}>
                {t("lore.avatarGen.retry")}
              </button>
            </div>
          )}
          {error && <p className={styles.message} role="alert">{
            gallery && (error === "applyFailed" || error === "promptFailed" || error === "calibrationFailed")
              ? t(`lore.imageGen.${error}`) : t(`lore.avatarGen.${error}`)
          }</p>}
          {!batches.length && !loadFailed && (
            <div className={styles.empty}>
              {generating || !draft ? <LoaderCircle size={27} className={styles.spinner} /> : <ImageIcon size={30} strokeWidth={1.25} />}
              <span>{t(generating ? "lore.avatarGen.generating" : draft ? (gallery ? "lore.imageGen.galleryEmpty" : "lore.avatarGen.empty") : "lore.avatarGen.loadingDraft")}</span>
            </div>
          )}
          {batches.map((batch, batchIndex) => {
            const batchNumber = batches.length - batchIndex;
            const status = batchStatus(batch);
            const origin = batch.origin && located.find(item => item.candidate.id === batch.origin?.candidateId);
            return (
              <div className={styles.batch} key={batch.id}>
                <div className={styles.batchHead}>
                  <h4>{t("lore.avatarGen.batch", { number: batchNumber, count: batch.candidates.length })}</h4>
                </div>
                {status && <p className={styles.batchStatus} role="status">{status}</p>}
                {batch.origin && (
                  <div className={styles.origin}>
                    {origin && thumbnails[origin.candidate.path] && <img alt="" src={thumbnails[origin.candidate.path]} />}
                    <div>
                      <strong>{t(batch.origin.degraded ? "lore.imageGen.regenerateFromInstructions" : "lore.imageGen.editFromImage")}</strong>
                      <p>{batch.origin.instruction}</p>
                    </div>
                  </div>
                )}
                {batch.review && <p className={styles.batchStatus}>{t("lore.imageGen.reviewScore", {
                  pass: batch.review.passCount, total: batch.review.total,
                })}</p>}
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
                            disabled={applying} onClick={() => {
                              setNotice(false);
                              setConfirmReplacement(false);
                              setError(null);
                              void persist({ selectedId: candidate.id });
                            }}>
                            {src ? <img alt="" src={src} /> : <ImageIcon size={24} strokeWidth={1.25} aria-hidden="true" />}
                            {isSelected && <span className={styles.selectedMark}><Check size={15} /></span>}
                          </button>
                          <button type="button" className={styles.zoom} aria-label={t("lore.avatarGen.preview", { batch: batchNumber, number: imageIndex + 1 })}
                            disabled={applying} onClick={() => setZoomPath(candidate.path)}>
                            <ZoomIn size={15} />
                          </button>
                        </div>
                        <div className={styles.caption}>
                          <span>{candidate.layer ? `${label} · ${candidate.layer}` : label}</span>
                          {candidate.savedFile ? <strong>{t("lore.imageGen.savedToGallery")}</strong> : isSelected && <strong>{t("lore.avatarGen.selected")}</strong>}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
          {gallery && selected && (
            <section className={styles.selection} aria-label={t("lore.imageGen.selectedImage")}>
              <div className={styles.origin}>
                {thumbnails[selected.candidate.path] && <img alt="" src={thumbnails[selected.candidate.path]} />}
                <strong>{t("lore.avatarGen.selectedSummary", { batch: selected.batchNumber, number: selected.imageNumber })}</strong>
              </div>
              <label className={styles.label} htmlFor={editId}>{t("lore.imageGen.continueEditing")}</label>
              <div className={styles.editRow}>
                <input id={editId} className={galleryStyles.input} value={editInstruction}
                  placeholder={t("lore.imageGen.editPlaceholder")} disabled={working || !hasModel || groupCannotEdit}
                  onChange={event => void persist({ edits: { [selected.candidate.id]: event.target.value } })} />
                <button type="button" className={styles.later} disabled={working || !hasModel || groupCannotEdit || !editInstruction.trim() || Boolean(outputError)}
                  onClick={() => void generate({ candidateId: selected.candidate.id, instruction: editInstruction.trim() })}>
                  {t(isGroupSelection(modelId) || galleryModel?.canEdit ? "lore.imageGen.editFromImage" : "lore.imageGen.regenerateFromInstructions")}
                </button>
              </div>
              {groupCannotEdit && <p className={styles.message}>{t("lore.imageGen.modelGroupNoEditor")}</p>}
              {!savedToGallery && (
                <label className={styles.field} htmlFor={descriptionId}>
                  <span className={styles.label}>{t("lore.imageGen.noteLabel")}</span>
                  <input id={descriptionId} className={galleryStyles.input} value={description}
                    placeholder={t("lore.imageGen.noteAutoPlaceholder")} disabled={applying}
                    onChange={event => void persist({ descriptions: { [selected.candidate.id]: event.target.value } })} />
                </label>
              )}
            </section>
          )}
        </section>
      </div>

      <footer className={styles.footer}>
        <div className={styles.footerDetails}>
          {saveFailed
            ? <span role="alert">{t("lore.avatarGen.draftWriteFailed")}</span>
            : confirmReplacement ? <span role="status">{t("lore.imageGen.confirmAvatarReplacement")}</span>
            : notice ? <span role="status">{t("lore.imageGen.savedToGallery")}</span>
            : selected ? <>
              {thumbnails[selected.candidate.path] && <img alt="" src={thumbnails[selected.candidate.path]} />}
              <span>{t("lore.avatarGen.selectedSummary", { batch: selected.batchNumber, number: selected.imageNumber })}</span>
            </> : <span>{t("lore.avatarGen.draftKept")}</span>}
        </div>
        <div className={styles.footerActions}>
          {confirmReplacement ? (
            <>
              <button type="button" className={styles.later} onClick={() => setConfirmReplacement(false)} disabled={applying}>
                {t("common.cancel")}
              </button>
              <button type="button" className={styles.apply} onClick={() => void apply(true)} disabled={working || !selected}>
                {t("lore.imageGen.replaceAvatar")}
              </button>
            </>
          ) : (
            <>
              <button type="button" className={styles.later} onClick={() => void requestClose()} disabled={applying || building}>
                {t("lore.avatarGen.later")}
              </button>
              {gallery && <button type="button" className={styles.later} onClick={() => void apply(true)}
                disabled={!selected || working || loadFailed}>
                {t(savedToGallery ? "lore.avatarGen.apply" : "lore.imageGen.saveAsAvatar")}
              </button>}
              <button type="button" className={styles.apply} onClick={() => void apply(!gallery)}
                disabled={!selected || working || loadFailed || savedToGallery}>
                {applying ? <LoaderCircle size={16} className={styles.spinner} /> : <Check size={16} />}
                {t(gallery
                  ? (savedToGallery ? "lore.imageGen.savedToGallery" : "lore.imageGen.saveToGallery")
                  : (entity.avatarPath ? "lore.imageGen.replaceAvatar" : "lore.avatarGen.apply"))}
              </button>
            </>
          )}
        </div>
      </footer>
      {zoomPath && <ImageLightbox path={zoomPath} onClose={() => setZoomPath(null)} />}
    </div>
  );
}
