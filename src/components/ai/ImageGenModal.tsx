import { withImageFamily } from "../../lib/ai/imageFamily";
/**
 * Generate a picture, for whatever is being illustrated.
 *
 * Two models, two steps, both visible to the author: a text model drafts the
 * prompt from the subject's own writing (editable before anything is spent),
 * and the image model renders it. Results can then be talked to — each edit is
 * another round in the session store's chain.
 *
 * Everything specific to *what* is being illustrated lives in the
 * `ImageGenTarget` this is handed: where the source material comes from, what
 * existing pictures to stay consistent with, and where a kept image is filed.
 * See lib/image/target.ts.
 */

import { useEffect, useMemo, useState, useRef } from "react";
import { useTranslation } from "react-i18next";
import { X, Sparkles, Image as ImageIcon, Wand2, UserRound } from "lucide-react";
import { ModalShell } from "../common/ModalShell";
import { Combobox } from "../common/Combobox";
import { canSeeImages, chatModels, conversationalModels, imageCostFor } from "../../lib/ai/configDb";
import { effectiveImageRoute } from "../../lib/ai/imageRoute";
import { imageDialect, imageOutputSpec, imageSelection, validateImageSelection, ImageOutputValidationError, type ImageSizingMode } from "../../lib/ai/imageDialects";
import { imageToDataUrl } from "../../lib/fs/images";
import { imageForModel } from "../../lib/image/normalize";
import {
  generateImagePrompt,
  imageRequestParams,
  imageSelectedSpec,
  specToPrompt,
} from "../../lib/image";
import { connOptions, resolveConn } from "../../lib/ai/conn";
import { isGroupSelection, resolveModelSelection } from "../../lib/ai/modelGroups";
import { modelGroupOptions } from "./modelSelectionOptions";
import { resolveVisionConn } from "../../lib/agent/subagentModel";
import { isComfyUiEnabled } from "../../lib/comfy/flag";
import {
  buildImageChecklist, reviewImageAgainstChecklist, runCalibration,
} from "../../lib/image/calibrate";
import { loadApiKey } from "../../lib/keyStore";
import { recordGeneration } from "../../lib/image/session";
import type { ImageGenTarget } from "../../lib/image/target";
import { useAiStore } from "../../stores/aiStore";
import { useImageStore, type RunContext } from "../../stores/imageStore";
import { useProjectStore } from "../../stores/projectStore";
import { useImageThumbnails } from "../lore/useImageDataUrl";
import { useImeGuard } from "../../lib/ime";
import i18n from "../../i18n";
/* Shell + fields both live in this component's own module now — the lore
   modals keep LoreImproveModal.module.css to themselves. The two import names
   survive so the many existing className references stay untouched. */
import { RunStatusLine, useRunClock } from "../lore/ai/LoreRunProgress";
import { ModelPicker } from "../lore/ai/ModelPicker";
import { Select } from "../common/Select";
import styles from "./ImageGenModal.module.css";
import gen from "./ImageGenModal.module.css";
import { providerFor } from "../../lib/ai/routes";

interface Props {
  target: ImageGenTarget;
  onClose: () => void;
}

/** Cap on images per run — the spend ceiling the author can't fat-finger past. */
const MAX_COUNT = 4;

/** Suggestions for the size box when the model declares no sizes of its own. */
const COMMON_SIZES = ["1024x1024", "1024x1536", "1536x1024", "2048x2048"];

export function ImageGenModal({ target, onClose }: Props) {
  const { t } = useTranslation();
  const projectPath = useProjectStore((s) => s.projectPath);
  const { models, modelGroups, providers, activeModelId, imageModelId, setImageModel, subAgents } = useAiStore();

  const imageModels = useMemo(() => conversationalModels(models).filter((m) => m.type === "image"), [models]);
  // Fall back to the first configured image model rather than leaving the
  // select empty: with exactly one image model — the common case — the author
  // should never have to choose it.
  const effectiveImageModelId = imageModelId ?? imageModels[0]?.id ?? "";
  const storedImageModel = isGroupSelection(effectiveImageModelId)
    ? resolveModelSelection(effectiveImageModelId, imageModels, modelGroups, (model) => !!providerFor(model, providers))[0]
    : imageModels.find((m) => m.id === effectiveImageModelId);
  const imageModel = useMemo(() => storedImageModel ? withImageFamily(storedImageModel) : null, [storedImageModel]);
  const imageProvider = imageModel ? providerFor(imageModel, providers) ?? null : null;
  /**
   * The chat-completions route carries no n/size/aspect fields (see
   * lib/ai/image.ts). Saying so beats offering controls that quietly do
   * nothing — the count select in particular, where picking 4 used to bill
   * for one picture and explain nothing.
   */
  const streamPreview = useImageStore(s => s.preview);
  const chatRoute = !!imageModel && !!imageProvider
    && effectiveImageRoute(imageProvider.apiStandard, imageModel.caps) === "chat";
  const singleResultRoute = chatRoute || ["responses", "midjourney"].includes(imageModel?.caps?.route ?? "")
    || imageModel?.caps?.options?.seedreamMode === "layers";
  /**
   * ComfyUI is the one route with a real negative-prompt field, and the one
   * where folding the negative into the prompt would *hurt*: SD attracts what
   * it reads, so "Avoid: watermark" in the positive invites watermarks. The
   * negative therefore travels separately there and stays folded elsewhere.
   */
  const comfyRoute = imageModel?.caps?.route === "comfyui";
  /**
   * The model's declared parameter dialect (lib/ai/imageDialects). With one,
   * the framing controls come from the dialect's own vocabulary — its aspect
   * list, resolution tiers and quality tiers. Exact sizing is a separate
   * mode so its pixel dimensions never compete with ratio/tier choices.
   */
  const dialectSpec = imageDialect(comfyRoute ? undefined : imageModel?.caps?.dialect);
  const outputSpec = imageOutputSpec(imageModel?.caps);

  // Which model drafts the prompt. Separate from the image model and from the
  // app-wide active model: the author may want a strong writer here without
  // changing what the rest of the app uses, so this stays local to the run.
  const textModels = useMemo(
    () => chatModels(models).filter((m) => m.type === "text" || canSeeImages(m)),
    [models],
  );
  const [promptModelId, setPromptModelId] = useState(
    () => activeModelId ?? textModels[0]?.id ?? "",
  );
  const promptModelOptions = [
    ...modelGroupOptions(modelGroups, textModels, t),
    ...textModels.map((m) => ({ value: m.id, label: m.name })),
  ];

  const [direction, setDirection] = useState("");
  const [prompt, setPrompt] = useState("");
  const [style, setStyle] = useState("");
  const [negative, setNegative] = useState("");
  const [aspect, setAspect] = useState<string>("3:4");
  const [count, setCount] = useState(1);
  /**
   * Exact pixel dimensions. In ratio mode this field stays inactive.
   * Models with native ratio/tier parameters do not expose exact sizing.
   */
  const [size, setSize] = useState("");
  /** Resolution tier from the dialect's list ("" = the dialect default). */
  const [sizingMode, setSizingMode] = useState<ImageSizingMode>("ratio");
  const [resolution, setResolution] = useState("");
  /** Quality tier from the dialect's list ("" = send nothing). */
  const [quality, setQuality] = useState("");

  const aspectChoices: readonly string[] = outputSpec.aspects;
  // Keep the selections legal when the author switches to a model whose
  // dialect speaks a different vocabulary mid-session.
  const outputSignature = JSON.stringify(imageModel?.caps ?? {});
  useEffect(() => {
    const spec = imageOutputSpec(imageModel?.caps);
    const selected = imageSelection(imageModel?.caps, {});
    setSizingMode(spec.modes.includes(selected.sizingMode!) ? selected.sizingMode! : spec.modes[0]);
    setResolution(selected.resolution ?? spec.resolutions[0] ?? "");
    setQuality(selected.quality && spec.qualities.includes(selected.quality) ? selected.quality : "");
    setAspect(selected.aspect && spec.aspects.includes(selected.aspect) ? selected.aspect : "");
    setSize(selected.size ?? "1024x1024");
    // Reset on model identity as well as capabilities: two models can share a dialect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [imageModel?.id, outputSignature]);
  /** One line saying what the picture shows — alt text, and the gallery
   *  description where the target keeps one. */
  const [note, setNote] = useState("");

  const [building, setBuilding] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);

  // 人设校准循环 (lib/image/calibrate)。跟着 ComfyUI 的 Beta 伞走——机制本身
  // 与路由无关，但免费重试的成本结构是本地出图才有的。
  const calibrateAvailable = isComfyUiEnabled();
  const [calibrating, setCalibrating] = useState(false);
  const [calibrateRounds, setCalibrateRounds] = useState(3);
  const [calibrateStatus, setCalibrateStatus] = useState<string | null>(null);

  // The edit chain lives in its own store: it outlives individual renders,
  // survives branching back to an earlier round, and is what PR4's agent tools
  // will drive instead of this component.
  const {
    turns, running, modelAttempts, begin, generate, edit, end, goTo, choose, annotateTurn,
    currentTurn: getCurrentTurn, currentImagePath, instructionChain,
  } = useImageStore();
  const storeError = useImageStore((s) => s.error);
  const currentTurn = getCurrentTurn();
  const generating = running;
  // 出图计时 (设计稿 03a 屏 18: 生成中 · 9s) — 独立于提示词起草。
  const genElapsed = useRunClock(generating);
  /** The pending edit instruction — the conversational half of the modal. */
  const [editDraft, setEditDraft] = useState("");
  // Thumbnails for the picker grid, not full resolution — see
  // useImageThumbnails. Choosing a candidate saves from its file path, never
  // from this downscaled preview.
  const candidateUrls = useImageThumbnails(currentTurn?.candidates ?? []);

  useEffect(() => () => abort.current?.abort(), []);

  // One session per open modal. Starting it here also sweeps scratch files a
  // previous run left behind, so a crash mid-session cleans itself up on the
  // next open rather than accumulating.
  useEffect(() => {
    void begin(projectPath ?? "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Close, dropping the session's scratch files. */
  const handleClose = () => {
    abort.current?.abort();
    void end(projectPath ?? "");
    onClose();
  };
  const shellCloseRef = useRef<(() => void) | null>(null);
  const requestClose = () => (shellCloseRef.current ?? handleClose)();

  const busy = building || generating || saving || calibrating;
  /** What this run will actually ask for — the chat route only ever returns one. */
  const effectiveCount = singleResultRoute ? 1 : count;
  // 带上作者选的规格：按尺寸 / 质量分档的组，不带规格会估成 $0，而卡上一个
  // 假的 0 比没有估价更糟。估和记共用 `priceSpec`，口径只有一份。
  const outputSelection = { sizingMode, aspect, resolution, quality, size };
  let outputError = validateImageSelection(imageModel?.caps, outputSelection);
  let resolvedSize: string | undefined;
  if (!outputError) {
    try { resolvedSize = imageRequestParams(imageModel?.caps, outputSelection).size; }
    catch (e) { if (e instanceof ImageOutputValidationError) outputError = e.code; else throw e; }
  }
  const estimateSpec = imageSelectedSpec(imageModel?.caps, outputSelection);
  const estimatedCost = imageModel ? imageCostFor(imageModel, effectiveCount, undefined, estimateSpec) : 0;

  const handleBuildPrompt = async () => {
    const resolved = resolveConn(textModels, providers, promptModelId, modelGroups);
    if (!resolved.ok) { setError(resolved.error); return; }
    const ctrl = new AbortController();
    abort.current = ctrl;
    setBuilding(true);
    setError(null);
    try {
      const apiKey = (await loadApiKey(resolved.provider.id)) ?? "";
      const spec = await generateImagePrompt({
        subject: target.subject,
        subjectKind: target.subjectKind,
        material: await target.material(),
        instruction: direction,
        references: target.references,
        // Prompts go out in the UI language: every current backend handles
        // Chinese, and an author who wants to hand-tune the text should not
        // have to do it in a language they did not choose.
        promptLanguage: i18n.language.startsWith("zh") ? "zh" : "en",
        language: i18n.language,
        // The model's whole configuration, as every other request here takes
        // it — the platform and the relay upstream included, which decide
        // whether the structured task may force its tool at all.
        ...connOptions({ ...resolved, apiKey }),
        signal: ctrl.signal,
      });
      setPrompt(spec.prompt);
      setStyle(spec.style);
      setNegative(spec.negative);
      setAspect(spec.aspect);
      // Kept for alt text / the gallery description — the one line that says
      // what the picture is, in the author's language.
      setNote(spec.note);
    } catch (e) {
      if ((e as Error).name !== "AbortError") setError(e instanceof Error ? e.message : String(e));
    } finally {
      abort.current = null;
      setBuilding(false);
    }
  };

  /** Everything a store run needs from the current form + model selection. */
  const runContext = async (ctrl: AbortController): Promise<RunContext | null> => {
    if (!imageModel || !imageProvider) return null;
    const selection = resolveConn(imageModels, providers, effectiveImageModelId, modelGroups);
    if (!selection.ok) throw new Error(selection.error);
    const provider = imageProvider;
    return {
      projectPath: projectPath ?? "",
      model: imageModel,
      provider,
      apiKey: selection.modelGroup ? "" : (await loadApiKey(provider.id)) ?? "",
      modelGroup: selection.modelGroup,
      n: effectiveCount,
      // Raw choices — the store resolves them per call (an edit and a
      // generation resolve differently on several dialects).
      sizingMode,
      aspect,
      resolution,
      quality,
      size,
      ...(comfyRoute && negative.trim() ? { negative: negative.trim() } : {}),
      ...(!comfyRoute && negative.trim() ? { negativeInPrompt: true } : {}),
      signal: ctrl.signal,
    };
  };

  // ComfyUI: the negative rides RunContext into its own wire field, and the
  // style joins without the "Style:" label prose SD would read literally.
  // Everywhere else the flattened spec is the request. Shared by 生成 and the
  // calibration loop, whose base prompt must be exactly what 生成 would send.
  const builtPrompt = () =>
    comfyRoute
      ? [prompt, style].map((s) => s.trim()).filter(Boolean).join("\n")
      : specToPrompt({ prompt, style, negative, aspect: sizingMode === "ratio" ? aspect : "", note: "" });

  const handleGenerate = async () => {
    if (!imageModel || !prompt.trim()) return;
    const ctrl = new AbortController();
    abort.current = ctrl;
    setError(null);
    try {
      const ctx = await runContext(ctrl);
      if (!ctx) { setError(t("ai.errors.noModel")); return; }
      await generate(ctx, builtPrompt());
    } catch (e) {
      // `runContext` awaits the keyring, which can reject before the store is
      // ever reached — without this the button looks dead and the only trace
      // is an unhandled rejection in the console.
      if ((e as Error).name !== "AbortError") setError(e instanceof Error ? e.message : String(e));
    } finally {
      abort.current = null;
    }
  };

  const editIme = useImeGuard();
  /** Send one edit instruction against the candidate currently on screen. */
  const handleEdit = async () => {
    if (!imageModel || !editDraft.trim() || !currentTurn) return;
    const ctrl = new AbortController();
    abort.current = ctrl;
    const instruction = editDraft.trim();
    setError(null);
    try {
      const ctx = await runContext(ctrl);
      if (!ctx) { setError(t("ai.errors.noModel")); return; }
      setEditDraft("");
      await edit(ctx, instruction);
    } catch (e) {
      // Same as handleGenerate: everything before `edit()` can still throw.
      if ((e as Error).name !== "AbortError") setError(e instanceof Error ? e.message : String(e));
    } finally {
      abort.current = null;
    }
  };

  /**
   * The calibration loop: checklist from the subject's material (once), then
   * generate → vision review → revise, until every criterion passes or the
   * round cap hits — at which point the best round wins, not the last one.
   * Each round is an ordinary turn in the session tree, so the author can
   * branch from any of them afterwards exactly like manual rounds.
   */
  const handleCalibrate = async () => {
    if (!imageModel || !prompt.trim()) return;
    const ctrl = new AbortController();
    abort.current = ctrl;
    setCalibrating(true);
    setError(null);
    setCalibrateStatus(null);
    try {
      // The reviewer: the vision subagent when usable, else a multimodal
      // active model — resolveVisionConn is the one answer to "who reads
      // images here", same as the gallery's AI 描述.
      const vision = await resolveVisionConn(models, providers, activeModelId, subAgents, loadApiKey, modelGroups);
      if ("error" in vision) { setError(vision.error); return; }
      const visionConn = connOptions(vision);

      // The checklist builder: the same model that drafts prompts here.
      const resolved = resolveConn(textModels, providers, promptModelId, modelGroups);
      if (!resolved.ok) { setError(resolved.error); return; }
      const checklistKey = (await loadApiKey(resolved.provider.id)) ?? "";

      setCalibrateStatus(t("lore.imageGen.calibrateChecklist"));
      const checklist = await buildImageChecklist({
        ...connOptions({ ...resolved, apiKey: checklistKey }),
        subject: target.subject,
        subjectKind: target.subjectKind,
        material: await target.material(),
        language: i18n.language,
        signal: ctrl.signal,
      });

      const ctx = await runContext(ctrl);
      if (!ctx) { setError(t("ai.errors.noModel")); return; }
      ctx.modelGroupCursor = { index: 0 };

      // Round → turn id, for jumping to the best round when the loop ends.
      const roundTurnIds: string[] = [];
      const run = await runCalibration({
        basePrompt: builtPrompt(),
        maxRounds: calibrateRounds,
        signal: ctrl.signal,
        generate: async (p, i) => {
          setCalibrateStatus(t("lore.imageGen.calibrateGenerating", { round: i + 1, total: calibrateRounds }));
          // Round 1 also appends when a chain already exists — calibration
          // continues the author's session, it doesn't wipe it.
          await generate(ctx, p, { append: i > 0 || turns.length > 0 });
          const store = useImageStore.getState();
          if (store.error) return null;
          const path = store.currentImagePath();
          if (path && store.currentId) roundTurnIds.push(store.currentId);
          return path;
        },
        review: async (image, p) => {
          setCalibrateStatus(t("lore.imageGen.calibrateReviewing", { total: calibrateRounds }));
          const { dataUrl } = await imageForModel(image);
          return reviewImageAgainstChecklist({
            ...visionConn,
            dataUrl,
            checklist,
            prompt: p,
            language: i18n.language,
            signal: ctrl.signal,
          });
        },
        onRound: (r) => {
          const turnId = roundTurnIds[r.round];
          if (turnId) {
            annotateTurn(turnId, {
              passCount: r.passCount,
              total: r.total,
              failed: r.review.results.filter((x) => !x.pass).map((x) => x.criterion),
            });
          }
        },
      });

      if (run.bestIndex >= 0 && roundTurnIds[run.rounds[run.bestIndex].round]) {
        goTo(roundTurnIds[run.rounds[run.bestIndex].round]);
      }
      const best = run.bestIndex >= 0 ? run.rounds[run.bestIndex] : null;
      setCalibrateStatus(
        run.passed
          ? t("lore.imageGen.calibrateDone", { rounds: run.rounds.length })
          : best
            ? t("lore.imageGen.calibrateBest", { pass: best.passCount, total: best.total, rounds: run.rounds.length })
            : null,
      );
    } catch (e) {
      if ((e as Error).name !== "AbortError") setError(e instanceof Error ? e.message : String(e));
    } finally {
      abort.current = null;
      setCalibrating(false);
    }
  };

  const handleSave = async (alt: boolean) => {
    const sourcePath = currentImagePath();
    if (!sourcePath || !currentTurn) return;
    setSaving(true);
    setError(null);
    try {
      // Read back from scratch rather than holding the bytes in state — see
      // lib/image/session.ts for why candidates live on disk.
      //
      // `imageToDataUrl` and NOT `imageForModel`, even though the line above
      // this one uses the latter: these bytes are about to be *written to
      // disk* as the author's kept picture, and a re-encode here would be
      // permanent damage to it rather than a transport detail. The dataUrl
      // rides along for targets that show the saved image to a model, and must
      // describe the same pixels that landed on disk.
      const { dataUrl, bytes, ext } = await imageToDataUrl(sourcePath);
      const input = { bytes, ext, dataUrl, note };
      const savedPath = await (alt ? target.altSave!.run(input) : target.save.run(input));

      // Log how this picture came about, so the chain survives the session.
      const chain = instructionChain(currentTurn.id);
      // Awaited, not fire-and-forget: the record file is a read-modify-write,
      // and two overlapping saves would otherwise lose one of the entries.
      await recordGeneration(projectPath ?? "", {
        path: savedPath,
        prompt: chain.prompt,
        edits: chain.edits,
        model: currentTurn.groupResponse?.modelId ?? imageModel?.modelId ?? "",
        // The size that actually went to the wire — a dialect computes it, so
        // the empty size box must not record as "no size".
        size: currentTurn.groupResponse ? currentTurn.groupResponse.size : imageModel
          ? imageRequestParams(imageModel.caps, { aspect, resolution, quality, size, sizingMode }).size
          : size.trim() || undefined,
        aspect: currentTurn.groupResponse?.aspect ?? aspect,
        ...(currentTurn.degraded ? { degraded: true } : {}),
        createdAt: Date.now(),
        costUsd: currentTurn.groupResponse?.estimatedCost ?? (imageModel ? imageCostFor(imageModel, 1, undefined, estimateSpec) : 0),
      });

      // Saving does not end the session: the usual next move is to keep
      // editing from the same picture, and dropping the chain here would throw
      // away every earlier round the author might branch back to. The alt
      // action is the exception — an avatar replaces rather than accumulates.
      if (alt && target.altSave?.closeAfter) requestClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    // Closing throws away the whole round — the scratch files AND the money
    // already spent on them — so a stray backdrop click must not do it. Every
    // other editing modal in the app already guards this way; this is the one
    // where an accidental close has a price tag.
    <ModalShell
      overlayClassName={styles.overlay}
      onClose={handleClose}
      isDirty={turns.length > 0 || busy}
      confirmMessage={t("lore.imageGen.discardConfirm")}
      closeOnBackdrop={false}
      closeRef={shellCloseRef}
    >
      {/* 760: footer 要放下「出图模型」选择器 + 关闭 + 最多三枚保存/生成按钮 */}
      <div className={styles.panel} style={{ maxWidth: 760 }}>
        <div className={styles.header}>
          <div className={styles.headerLeft}>
            <div className={styles.headerAvatarPlaceholder}><ImageIcon size={16} strokeWidth={1.5} /></div>
            <div>
              <div className={styles.headerName}>{t("lore.imageGen.title")}</div>
              <div className={styles.headerSub}>{target.subject}</div>
            </div>
          </div>
          {/* 提示词模型留在 header（设计稿 03a 屏 18 未画它，但哪一个在起草提示词
              必须可见）；出图模型挪去 footer 的动作条 (设计稿 v4)。 */}
          <div className={gen.modelPickers}>
            <label className={gen.modelPicker}>
              <span className={gen.modelPickerLabel}>{t("lore.imageGen.promptModelLabel")}</span>
              <Select
                className={styles.modelSelect}
                value={promptModelId}
                onChange={(v) => setPromptModelId(v)}
                disabled={busy || promptModelOptions.length === 0}
                options={promptModelOptions}
                placeholder={isGroupSelection(promptModelId) ? t("ai.modelPicker.modelGroupUnavailable") : undefined}
                ariaLabel={t("lore.imageGen.promptModelLabel")}
              />
            </label>
          </div>
          <button className={styles.closeBtn} onClick={requestClose}><X size={16} /></button>
        </div>

        <div className={styles.body}>
          {imageModels.length === 0 ? (
            <div className={styles.error}>{t("lore.imageGen.noImageModel")}</div>
          ) : (
            <>
              <div className={styles.section}>
                <label className={styles.label}>{t("lore.imageGen.directionLabel")}</label>
                <textarea
                  className={styles.textarea}
                  rows={2}
                  placeholder={t("lore.imageGen.directionPlaceholder")}
                  value={direction}
                  onChange={(e) => setDirection(e.target.value)}
                  disabled={busy}
                />
                {target.references.length > 0 && (
                  <div className={gen.hint}>
                    {t("lore.imageGen.referenceHint", { count: target.references.length })}
                  </div>
                )}
              </div>

              {/* Whatever extra controls this target has — the lore target
                  offers its facets, since that is where the visual specifics
                  live. */}
              {target.extras}

              <div className={styles.section}>
                <div className={gen.labelRow}>
                  <label className={styles.label}>{t("lore.imageGen.promptLabel")}</label>
                  <button className={gen.draftBtn} onClick={handleBuildPrompt} disabled={busy}>
                    <Wand2 size={11} strokeWidth={1.8} />
                    {building ? t("lore.imageGen.building") : t("lore.imageGen.buildPrompt")}
                  </button>
                </div>
                <textarea
                  className={styles.textarea}
                  rows={5}
                  placeholder={t("lore.imageGen.promptPlaceholder")}
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  disabled={busy}
                />
              </div>

              <div className={gen.fieldRow}>
                <div className={gen.field}>
                  <label className={styles.label}>{t("lore.imageGen.styleLabel")}</label>
                  <input className={gen.input} value={style} onChange={(e) => setStyle(e.target.value)} disabled={busy} />
                </div>
                <div className={gen.field}>
                  <label className={styles.label}>{t("lore.imageGen.negativeLabel")}</label>
                  <input className={gen.input} value={negative} onChange={(e) => setNegative(e.target.value)} disabled={busy} />
                </div>
              </div>

              <div className={gen.fieldRow}>
                <div className={gen.fieldNarrow}>
                  <label className={styles.label}>{t("imageOutput.modes")}</label>
                  <Select className={gen.selectInput} value={sizingMode} disabled={busy}
                    onChange={(v) => setSizingMode(v as ImageSizingMode)}
                    options={outputSpec.modes.map((v) => ({ value: v, label: t(`imageOutput.${v}`) }))}
                    ariaLabel={t("imageOutput.modes")} />
                </div>
                {sizingMode === "ratio" && <div className={gen.fieldNarrow}>
                  <label className={styles.label}>{t("lore.imageGen.aspectLabel")}</label>
                  <Select className={gen.selectInput} value={aspect} disabled={busy}
                    onChange={(v) => setAspect(v)}
                    options={[{ value: "", label: t("imageOutput.default") }, ...aspectChoices.map((a) => ({ value: a, label: a }))]}
                    ariaLabel={t("lore.imageGen.aspectLabel")} />
                </div>}
                {/* With a dialect the resolution/quality tiers replace the
                    free-text size box: the dialect computes the exact wire
                    value, so offering both would invite contradictions. */}
                {sizingMode === "ratio" && (dialectSpec || outputSpec.resolutions.some(Boolean)) && (
                  <div className={gen.fieldNarrow}>
                    <label className={styles.label}>{t("lore.imageGen.resolutionLabel")}</label>
                    <Select className={gen.selectInput} value={resolution} disabled={busy}
                      onChange={(v) => setResolution(v)}
                      options={[...new Set(["", ...outputSpec.resolutions])].map((r) => ({
                        value: r,
                        label: r || t("lore.imageGen.tierDefault"),
                      }))}
                      ariaLabel={t("lore.imageGen.resolutionLabel")} />
                  </div>
                )}
                {outputSpec.qualities.length > 0 && (
                  <div className={gen.fieldNarrow}>
                    <label className={styles.label}>{t("lore.imageGen.qualityLabel")}</label>
                    <Select className={gen.selectInput} value={quality} disabled={busy}
                      onChange={(v) => setQuality(v)}
                      options={[
                        { value: "", label: t("lore.imageGen.tierDefault") },
                        ...outputSpec.qualities.map((q) => ({
                          value: q,
                          label: t(`lore.imageGen.quality_${q}`, { defaultValue: q }),
                        })),
                      ]}
                      ariaLabel={t("lore.imageGen.qualityLabel")} />
                  </div>
                )}
                <div className={gen.fieldNarrow}>
                  <label className={styles.label}>{t("lore.imageGen.countLabel")}</label>
                  <Select className={gen.selectInput} value={String(effectiveCount)} disabled={busy || singleResultRoute}
                    onChange={(v) => setCount(parseInt(v, 10))}
                    options={Array.from({ length: MAX_COUNT }, (_, i) => ({
                      value: String(i + 1),
                      label: String(i + 1),
                    }))}
                    ariaLabel={t("lore.imageGen.countLabel")} />
                </div>
                {sizingMode === "exact" && (
                  <div className={gen.field}>
                    <label className={styles.label}>{t("imageOutput.exact")}</label>
                    {/* A combobox, not a select: the accepted sizes differ per
                        model and per relay, so the common ones are suggestions
                        rather than the only options. */}
                    <Combobox
                      className={gen.input}
                      suggestions={imageModel?.caps?.sizes ?? COMMON_SIZES}
                      placeholder={t("lore.imageGen.sizePlaceholder")}
                      value={size}
                      onChange={setSize}
                      disabled={busy}
                    />
                  </div>
                )}
                {sizingMode === "ratio" && resolvedSize && <div className={gen.costHint}>{resolvedSize}</div>}
                {estimatedCost > 0 && (
                  <div className={gen.costHint}>{t("lore.imageGen.costHint", { cost: estimatedCost.toFixed(3) })}</div>
                )}
              </div>

              {outputError && <div role="alert" className={gen.hintInline}>{t(`imageOutput.errors.${outputError}`)}</div>}

              {/* 图库描述 (设计稿 03a 屏 18): 保存时写入的那一行文字，供纯文本模型阅读 */}
              <div className={styles.section}>
                <label className={styles.label}>
                  {t("lore.imageGen.noteLabel", { defaultValue: "图库描述" })}
                  <span className={gen.hintInline}> · {t("lore.imageGen.noteHint", { defaultValue: "保存时作为图片描述写入，供纯文本模型阅读" })}</span>
                </label>
                <input
                  className={gen.input}
                  placeholder={t("lore.imageGen.notePlaceholder", { defaultValue: "一句话说明这张图画的是什么…" })}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  disabled={busy}
                />
              </div>

              {/* 人设校准：生成 → vision 评审 → 修正重试。清单由主题资料提炼，
                  每轮都是会话树里的普通一轮，到上限时跳到最佳轮。 */}
              {calibrateAvailable && (
                <div className={styles.section}>
                  <label className={styles.label}>
                    {t("lore.imageGen.calibrateLabel")}
                    <span className={gen.hintInline}> · {t("lore.imageGen.calibrateHint")}</span>
                  </label>
                  <div className={gen.editRow}>
                    <Select
                      className={gen.selectInput}
                      value={String(calibrateRounds)}
                      disabled={busy}
                      onChange={(v) => setCalibrateRounds(parseInt(v, 10))}
                      options={[2, 3, 4, 5].map((n) => ({
                        value: String(n),
                        label: t("lore.imageGen.calibrateRounds", { count: n }),
                      }))}
                      ariaLabel={t("lore.imageGen.calibrateLabel")}
                    />
                    <button
                      className={styles.btnSecondary}
                      onClick={calibrating ? () => abort.current?.abort() : handleCalibrate}
                      disabled={!calibrating && (busy || !!outputError || !imageModel || !prompt.trim())}
                    >
                      {calibrating ? t("lore.imageGen.calibrateStop") : t("lore.imageGen.calibrateBtn")}
                    </button>
                  </div>
                  {calibrateStatus && <div className={gen.hint}>{calibrateStatus}</div>}
                </div>
              )}

              {chatRoute && <div className={gen.hint}>{t("lore.imageGen.chatRouteLimits")}</div>}

              {(error || storeError) && <div className={styles.error}>{error ?? storeError}</div>}

              {/* 出图中的占位卡 (设计稿 03a 屏 18): 斜纹底 + 转圈 + 生成中 · Ns */}
              {generating && (
                <div className={gen.genPlaceholder}>
                  <RunStatusLine
                    state="running"
                    label={t("lore.imageGen.generatingShort", { defaultValue: "生成中" })}
                    elapsedSec={genElapsed}
                    model={modelAttempts[modelAttempts.length - 1]?.modelName}
                  />
                </div>
              )}

              {modelAttempts.length > 0 && (
                <details>
                  <summary className={gen.hint}>{t("ai.modelPicker.modelGroupImageAttempts", { group: modelAttempts[0].groupName })}</summary>
                  <ol className={gen.hint}>
                    {modelAttempts.map((attempt) => (
                      <li key={attempt.position}>
                        {t(`ai.modelPicker.modelGroupImageAttempt.${attempt.state}`, { model: attempt.modelName })}
                        {attempt.reason && <span> · {attempt.reason}</span>}
                      </li>
                    ))}
                  </ol>
                </details>
              )}

              {generating && streamPreview && (
                <div className={gen.grid}><div className={gen.thumb}><img src={streamPreview} alt={t("aiConfig.models.imageStream")} /></div></div>
              )}
              {currentTurn && (
                <div className={styles.section}>
                  <label className={styles.label}>{t("lore.imageGen.resultsLabel")}</label>
                  {currentTurn.groupResponse && <p className={gen.hint}>{t("ai.modelPicker.modelGroupImageResult", { model: currentTurn.groupResponse.modelName })}</p>}
                  <div className={gen.grid}>
                    {currentTurn.candidates.map((path, i) => (
                      <button
                        key={path}
                        className={`${gen.thumb} ${i === currentTurn.chosen ? gen.thumbActive : ""}`}
                        onClick={() => choose(currentTurn.id, i)}
                        disabled={saving || generating}
                      >
                        {candidateUrls[path] && <img src={candidateUrls[path]} alt="" />}
                      </button>
                    ))}
                  </div>

                  {/* A regeneration standing in for an edit does not resemble
                      its parent — say so, or it reads as the model ignoring
                      the instruction. */}
                  {currentTurn.degraded && (
                    <div className={gen.degraded}>{t("lore.imageGen.degradedNote")}</div>
                  )}

                  {/* Calibration verdict for this round: the score, and which
                      criteria failed — in the checklist's own words. */}
                  {currentTurn.review && (
                    <div className={gen.hint}>
                      {t("lore.imageGen.reviewScore", {
                        pass: currentTurn.review.passCount,
                        total: currentTurn.review.total,
                      })}
                      {currentTurn.review.failed.length > 0 &&
                        ` · ${t("lore.imageGen.reviewFailed")}：${currentTurn.review.failed.join("；")}`}
                    </div>
                  )}

                  <div className={gen.hint}>{t("lore.imageGen.resultsHint")}</div>

                  {currentTurn.text && (
                    <div className={gen.revised}>
                      <span className={gen.revisedLabel}>{t("lore.imageGen.revisedNote")}</span>
                      {currentTurn.text}
                    </div>
                  )}

                  {/* The conversational half: keep talking to the picture. */}
                  <div className={gen.editRow}>
                    <input
                      className={gen.input}
                      placeholder={t("lore.imageGen.editPlaceholder")}
                      value={editDraft}
                      onChange={(e) => setEditDraft(e.target.value)}
                      {...editIme.imeProps}
                      onKeyDown={(e) => { if (e.key === "Enter" && !editIme.isComposing(e)) void handleEdit(); }}
                      disabled={busy}
                    />
                    <button
                      className={styles.btnSecondary}
                      onClick={handleEdit}
                      disabled={busy || !!outputError || !editDraft.trim()}
                    >
                      <Wand2 size={13} strokeWidth={1.8} />
                      {generating ? t("lore.imageGen.editing") : t("lore.imageGen.editBtn")}
                    </button>
                  </div>
                  {imageModel?.caps?.edit === false && (
                    <div className={gen.hint}>{t("lore.imageGen.noEditSupport")}</div>
                  )}

                  {/* Round history. Clicking an earlier round is how an author
                      abandons a branch and tries a different direction from a
                      picture they preferred. */}
                  {turns.length > 1 && (
                    <div className={gen.turns}>
                      {turns.map((turn, i) => (
                        <button
                          key={turn.id}
                          className={`${gen.turnChip} ${turn.id === currentTurn.id ? gen.turnChipOn : ""}`}
                          onClick={() => goTo(turn.id)}
                          disabled={generating}
                          title={turn.instruction}
                        >
                          {i === 0
                            ? t("lore.imageGen.turnRoot")
                            : `${i}. ${turn.instruction.slice(0, 14)}${turn.instruction.length > 14 ? "…" : ""}`}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        <div className={styles.footer}>
          <div className={styles.footerLeft}>
            <ModelPicker
              label={t("lore.imageGen.modelLabel")}
              models={imageModels}
              purpose="image"
              providers={providers}
              value={effectiveImageModelId}
              onChange={(v) => setImageModel(v)}
              disabled={busy || imageModels.length === 0}
            />
            <button className={styles.btnSecondary} onClick={requestClose}>{t("lore.imageGen.close")}</button>
          </div>
          <div className={styles.footerRight}>
            {currentTurn && (
              <>
                {target.altSave && (
                  <button className={styles.btnSecondary} onClick={() => handleSave(true)} disabled={busy}>
                    <UserRound size={13} strokeWidth={1.8} />
                    {target.altSave.label}
                  </button>
                )}
                <button className={styles.btnSecondary} onClick={() => handleSave(false)} disabled={busy}>
                  {saving ? t("lore.imageGen.saving") : target.save.label}
                </button>
              </>
            )}
            <button
              className={styles.btnPrimary}
              onClick={handleGenerate}
              disabled={busy || !!outputError || !imageModel || !prompt.trim()}
            >
              <Sparkles size={13} strokeWidth={1.8} />
              {generating
                ? t("lore.imageGen.generating")
                : currentTurn ? t("lore.imageGen.regenerate") : t("lore.imageGen.generate")}
            </button>
          </div>
        </div>
      </div>
    </ModalShell>
  );
}
