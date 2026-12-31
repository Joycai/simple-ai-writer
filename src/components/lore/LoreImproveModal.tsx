import { useReviewSlot } from "./useReviewSlot";
import { draftFacet, improvementPrompt } from "../../lib/lore/reviewFacet";
import { resolveLoreModel } from "../../lib/lore/reviewRequest";
import { selectedModelGroup } from "../../lib/ai/modelGroups";
import { canSeeImages } from "../../lib/ai/configDb";
import { useState, useRef, useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { X, Sparkles, RotateCw, AlertTriangle } from "lucide-react";
import { useAiStore } from "../../stores/aiStore";
import { useProjectFiles, useProjectStore } from "../../stores/projectStore";
import { useLoreStore } from "../../stores/loreStore";
import {
  readEntityFile, writeEntityFile, saveFacetFile, parseFacetMeta, createFacetFile,
  withSlotDefaults,
  type LoreEntity, type FacetMeta,
} from "../../lib/lore";

type FacetMode = FacetMeta["mode"];
import { parseFrontmatter } from "../../lib/fs/markdown";
import { categoryLabel, findCategory } from "../../lib/profile";
import {
  collectAttachmentContext, stripCodeFence,
  type AttachedItem,
} from "../../lib/lore/aiTask";
import { runLoreAgentTask } from "../../lib/agent/run";
import { LORE_IMPROVE_PRESET } from "../../lib/agent/presets";
import { appendAgentEventTo, type AgentEvent } from "../../lib/agent/events";
import { AgentLog } from "../ai/AgentLog";
import {
  LoreRunSteps, RunStatusLine, ThinkingPanel, estimateRunTokens, useRunClock, useRunTelemetry,
  type RunStep,
} from "./ai/LoreRunProgress";
import { ModelPicker } from "./ai/ModelPicker";
import { useImageDataUrl } from "./useImageDataUrl";
import { MarkdownTextarea } from "../common/MarkdownTextarea";
import { ModalShell } from "../common/ModalShell";
import { AttachmentTextarea } from "./ai/AttachmentTextarea";
import { loadApiKey } from "../../lib/keyStore";
import { Select } from "../common/Select";
import styles from "./LoreImproveModal.module.css";

interface Props {
  entity: LoreEntity;
  onClose: () => void;
}

export function LoreImproveModal({ entity, onClose }: Props) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith("zh");
  const { projectPath } = useProjectStore();
  const shellCloseRef = useRef<(() => void) | null>(null);
  const requestClose = () => (shellCloseRef.current ?? onClose)();
  const { models, modelGroups, providers, activeModelId } = useAiStore();
  // 本次任务使用的模型 — 默认跟随全局设置，改动不写回全局 (设计稿 v4)。
  const [modelId, setModelId] = useState(activeModelId ?? "");
  const { index, refreshEntities } = useLoreStore();
  const avatarUrl = useImageDataUrl(entity.avatarPath);

  // Write target (设计稿 03a 屏 09 · 写入目标): "__index__" = the entity's index.md,
  // "__new__" = draft a brand-new facet (设计稿 03a 屏 17), else a facet filename.
  const INDEX = "__index__";
  const NEW = "__new__";
  const [target, setTarget] = useState<string>(INDEX);
  const isFacet = target !== INDEX && target !== NEW;
  const isNewFacet = target === NEW;
  const facetSourceRef = useRef<string | undefined>(undefined);
  const facetMetaRef = useRef<FacetMeta | null>(null);

  const [currentContent, setCurrentContent] = useState("");
  const [instruction, setInstruction] = useState("");
  // Result phase: false = highlighted read-only preview, true = raw textarea.
  const [editRaw, setEditRaw] = useState(false);
  const [attached, setAttached] = useState<AttachedItem[]>([]);
  // An `@` pick still reading into the attachments: generating now would leave it out.
  const [reading, setReading] = useState(false);
  const projectFiles = useProjectFiles();
  const [phase, setPhase] = useState<"input" | "generating" | "result">("input");
  const [output, setOutput] = useState("");
  const [agentLog, setAgentLog] = useState<AgentEvent[]>([]);
  // 新特征草稿的元字段 (只在 target === NEW 时使用)。
  const [draftTitle, setDraftTitle] = useState("");
  const [draftKeysText, setDraftKeysText] = useState("");
  const [draftMode, setDraftMode] = useState<FacetMode>("auto");
  // Which slot of the category's type schema the drafted facet fills. No control
  // for it yet (设计稿 03a 屏 21, plan phase 4) — the model picks it from the
  // checklist and it rides through to the file.
  const [draftSlot, setDraftSlot] = useState<string | null>(null);
  const [structReasoning, setStructReasoning] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const review = useReviewSlot();
  const elapsedSec = useRunClock(phase === "generating");
  const { usageTokens, onEvent: onRunEvent, reset: resetTelemetry } = useRunTelemetry();

  // Load the current target's content: the whole index.md, or a facet's body
  // (frontmatter stripped) with its meta stashed for a later frontmatter-safe
  // save. A new facet has no file yet — the pane starts empty.
  useEffect(() => {
    if (isNewFacet) {
      facetSourceRef.current = undefined;
      facetMetaRef.current = null;
      setCurrentContent("");
      return;
    }
    const file = isFacet ? target : "index.md";
    readEntityFile(entity.dirPath, file)
      .then((raw) => {
        if (isFacet) {
          facetSourceRef.current = raw;
          facetMetaRef.current = parseFacetMeta(raw, file);
          setCurrentContent(parseFrontmatter(raw).content);
        } else {
          facetSourceRef.current = undefined;
          facetMetaRef.current = null;
          setCurrentContent(raw);
        }
      })
      .catch(() => setCurrentContent(""));
  }, [entity.dirPath, target, isFacet, isNewFacet]);

  const facetTitle = entity.facets.find((f) => f.file === target)?.title ?? target;
  const otherEntities = Object.values(index).flat().filter((e) => e.id !== entity.id);

  // 状态行左侧的对照标签: `index.md · 对照` / `<facet 文件> · 对照` / `新特征 · 草稿`。
  const targetFileLabel = isNewFacet
    ? t("lore.improve.targetNewShort", { defaultValue: "新特征" })
    : isFacet ? target : "index.md";

  // 新特征起草的语义步骤 (设计稿 03a 屏 17)。
  const newFacetSteps: RunStep[] = [
    {
      label: t("lore.improve.stepCompare", { defaultValue: "读取条目，比对现有特征" }),
      status: "done",
      meta: `${entity.facets.length} ${t("lore.improve.facetsRead", { defaultValue: "特征已读" })}`,
    },
    { label: t("lore.improve.stepDraft", { defaultValue: "起草特征 · 生成触发词与注入方式" }), status: "active" },
    { label: t("lore.improve.stepConfirm", { defaultValue: "交给你确认后写入条目目录" }), status: "pending" },
  ];

  // Added-line detection for the before/after view: a trimmed output line the
  // current content doesn't contain reads as new. Line containment, not a real
  // diff — good enough to tint additions green (设计稿 03a diff 语汇).
  const diff = useMemo(() => {
    const cur = new Set(currentContent.split("\n").map((l) => l.trim()).filter(Boolean));
    const lines = output.split("\n");
    const added = lines.map((l) => l.trim().length > 0 && !cur.has(l.trim()));
    return { lines, added, count: added.filter(Boolean).length };
  }, [output, currentContent]);

  // ── Generate ───────────────────────────────────────────────────────────────
  const handleGenerate = async () => {
    const resolved = resolveLoreModel(models, providers, modelId, modelGroups, attached);
    if (!resolved.ok) { setError(resolved.error); return; }
    const run = review.begin();
    if (!run) return;
    setError(null);
    setOutput("");
    setAgentLog([]);
    setStructReasoning("");
    resetTelemetry();
    setPhase("generating");

    try {
      const supportsImages = canSeeImages(resolved.model);
      const context = await collectAttachmentContext(attached, supportsImages);
      if (isNewFacet) {
        const request = { resolved, projectPath, signal: run.signal, onReasoning: run.guard<string>(setStructReasoning) };
        const draft = await draftFacet(request, entity, instruction, supportsImages, context);
        if (!run.current()) return;
        setDraftSlot(draft.slot);
        setDraftTitle(draft.title);
        setDraftKeysText(draft.keys);
        setDraftMode(draft.mode);
        setOutput(draft.body);
        setPhase("result");
        return;
      }

      const apiKey = (await loadApiKey(resolved.provider.id)) ?? "";
      run.signal.throwIfAborted();
      await runLoreAgentTask({
        ...resolved,
        apiKey,
        preset: LORE_IMPROVE_PRESET,
        ...improvementPrompt(entity, instruction, isFacet, facetTitle, currentContent, supportsImages, context),
        projectPath: projectPath ?? "",
        loreIndex: index,
        loreScope: useLoreStore.getState().scope,
        signal: run.signal,
        onText: run.guard<string>(setOutput),
        onEvent: (e) => {
          if (!run.current()) return;
          onRunEvent(e); // elapsed/token telemetry for the status line
          setAgentLog((prev) => appendAgentEventTo(prev, e));
        },
      });
      if (run.current()) setPhase("result");
    } catch (e) {
      if (!run.current()) return;
      if ((e as Error).name !== "AbortError") {
        setError(e instanceof Error ? e.message : String(e));
      }
      setPhase(output ? "result" : "input");
    } finally {
      run.release();
    }
  };

  // ── Apply ──────────────────────────────────────────────────────────────────
  const handleApply = async () => {
    if (!review.inProject()) return;
    if (!projectPath || !output.trim()) return;
    setSaving(true);
    try {
      const body = stripCodeFence(output);
      if (isNewFacet) {
        const keys = draftKeysText.split(/[,，\n]/).map((k) => k.trim()).filter(Boolean);
        // `withSlotDefaults` fills only what is still neutral, so the group and
        // priority a slot suggests land here while the mode the model chose (and
        // the author may have changed in the form) is kept.
        await createFacetFile(entity.dirPath, withSlotDefaults({
          title: draftTitle.trim() || t("lore.facet.ai.untitled", { defaultValue: "未命名特征" }),
          slot: draftSlot,
          keys,
          group: null,
          priority: 0,
          mode: draftMode,
        }, entity.category, entity.stateGroups), body);
        await refreshEntities(projectPath, [entity], review.inProject);
        if (review.inProject()) requestClose();
        return;
      }
      if (isFacet) {
        // Preserve the facet's frontmatter; only its body is regenerated.
        const meta = facetMetaRef.current ?? (() => {
          const f = entity.facets.find((x) => x.file === target);
          return f
            ? {
                title: f.title,
                keys: f.keys,
                group: f.group,
                priority: f.priority,
                mode: f.mode,
                ...(f.hidden ? { hidden: true, ...(f.hiddenNote ? { hiddenNote: f.hiddenNote } : {}) } : {}),
              }
            : null;
        })();
        if (!meta) { setError(t("lore.improve.facetMetaError", { defaultValue: "无法读取该特征的元数据" })); setSaving(false); return; }
        await saveFacetFile(entity.dirPath, target, meta, body, facetSourceRef.current);
      } else {
        await writeEntityFile(entity.dirPath, "index.md", body);
      }
      // 两条路都只写条目文件夹里的文件（新建特征 / 改写正文），条目不搬家。
      await refreshEntities(projectPath, [entity], review.inProject);
      if (review.inProject()) requestClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const multimodalModels = models.filter((m) => m.type === "text" || canSeeImages(m));

  // Unsaved once the user has typed an instruction, attached refs, or generated.
  const dirty = phase !== "input" || instruction.trim().length > 0 || attached.length > 0;

  return (
    <ModalShell overlayClassName={styles.overlay} onClose={onClose} onClosing={review.close} isDirty={dirty} closeOnBackdrop={false} closeRef={shellCloseRef}>
      <div className={`${styles.panel} ${styles.panelWide}`}>

        {/* ── Header: 头像 + 「名 · 改写」 + 斜体元数据 ── */}
        <div className={styles.header}>
          <div className={styles.headerLeft}>
            {avatarUrl
              ? <img src={avatarUrl} className={styles.headerAvatar} alt={entity.name} />
              : <div className={styles.headerAvatarPlaceholder}>{entity.name.charAt(0)}</div>}
            <div>
              <div className={styles.headerName}>
                {entity.name} · {t("lore.improve.title", { defaultValue: "更新条目" })}
              </div>
              <div className={styles.headerSub}>
                {[
                  (() => { const c = findCategory(entity.category); return c ? categoryLabel(c, isZh) : entity.category; })(),
                  entity.aliases.slice(0, 3).join(" · "),
                  entity.summary,
                ].filter(Boolean).join(" · ")}
              </div>
            </div>
          </div>
          <button className={styles.closeBtn} onClick={requestClose}><X size={14} /></button>
        </div>

        {/* ── Body: 左 GOAL 栏 + 右对照区 ── */}
        <div className={styles.improveCols}>

          <div className={styles.goalRail}>
            {/* 写入目标 (设计稿 03a 屏 09): 主条目 / 各特征 / + 生成新特征 */}
            <div>
              <div className={styles.label} style={{ marginBottom: 10 }}>
                {t("lore.improve.targetLabel", { defaultValue: "写入目标" })}
              </div>
              <div className={styles.goalList}>
                <button
                  className={`${styles.targetItem} ${target === INDEX ? styles.targetItemActive : ""}`}
                  disabled={phase === "generating"}
                  onClick={() => { setTarget(INDEX); setOutput(""); setPhase("input"); }}
                >
                  {t("lore.improve.targetIndex", { defaultValue: "主条目 · 概要（index.md）" })}
                </button>
                {entity.facets.map((f) => (
                  <button
                    key={f.file}
                    className={`${styles.targetItem} ${target === f.file ? styles.targetItemActive : ""}`}
                    disabled={phase === "generating"}
                    onClick={() => { setTarget(f.file); setOutput(""); setPhase("input"); }}
                  >
                    ◈ {f.title}
                  </button>
                ))}
                <button
                  className={`${styles.targetItem} ${styles.targetItemNew} ${isNewFacet ? styles.targetItemActive : ""}`}
                  disabled={phase === "generating"}
                  onClick={() => { setTarget(NEW); setOutput(""); setPhase("input"); }}
                >
                  + {t("lore.improve.targetNew", { defaultValue: "生成新特征" })}
                </button>
              </div>
            </div>

            <div className={styles.goalHint}>
              {isNewFacet
                ? t("lore.improve.scopeHintNew", {
                    defaultValue: "起草一条新特征：触发词与注入方式一并生成，入库前可改。",
                  })
                : t("lore.improve.scopeHint", {
                    defaultValue: "只改选中的一个文件；其余特征与配图不动。",
                  })}
            </div>
          </div>

          <div className={styles.improveMain}>
            <div className={styles.improveMainScroll}>

              <div className={styles.diffHead}>
                <span className={styles.diffHeadLabel}>
                  {targetFileLabel} · {isNewFacet
                    ? t("lore.improve.draftHead", { defaultValue: "草稿" })
                    : t("lore.improve.compareHead", { defaultValue: "对照" })}
                </span>
                {phase === "generating" && (
                  <RunStatusLine state="running" elapsedSec={elapsedSec}
                    model={(selectedModelGroup(modelId, modelGroups)?.name ?? models.find((m) => m.id === modelId)?.name)} />
                )}
                {phase === "result" && (
                  <RunStatusLine
                    state="done"
                    elapsedSec={elapsedSec}
                    tokens={usageTokens ?? (isNewFacet ? estimateRunTokens(output, structReasoning) : null)}
                  />
                )}
                <span style={{ flex: 1 }} />
                {phase === "result" && (
                  <button className={styles.diffToggle} onClick={handleGenerate} disabled={!modelId || reading}>
                    ⟳ {t("lore.improve.regenerate")}
                  </button>
                )}
              </div>

              {/* Instruction */}
              <div className={styles.section}>
                <label className={styles.label}>
                  {t("lore.improve.instructionLabel")}
                  <span className={styles.hint}> · {t("lore.improve.atHint")}</span>
                </label>
                <AttachmentTextarea
                  instruction={instruction}
                  onInstructionChange={setInstruction}
                  attached={attached}
                  onAttachedChange={setAttached}
                  onReadingChange={setReading}
                  entities={otherEntities}
                  projectFiles={projectFiles}
                  disabled={phase === "generating"}
                  rows={3}
                  placeholder={t("lore.improve.instructionPlaceholder")}
                  textareaClassName={styles.textarea}
                />
              </div>

              {/* Error */}
              {error && (
                <div className={styles.error}>
                  <AlertTriangle size={13} style={{ flexShrink: 0 }} />
                  {error}
                </div>
              )}

              {/* Execution log (tool consultations, rounds) — agent flows only */}
              {agentLog.length > 0 && (phase === "generating" || phase === "result") && (
                <div className={styles.section}>
                  <AgentLog log={agentLog} isRunning={phase === "generating"} />
                </div>
              )}

              {/* 新特征: 步骤列 + 思考过程 + 草稿条 (设计稿 03a 屏 17) */}
              {isNewFacet && phase === "generating" && (
                <>
                  <LoreRunSteps steps={newFacetSteps} />
                  <ThinkingPanel text={structReasoning} running />
                </>
              )}
              {isNewFacet && phase === "result" && (
                <>
                  <ThinkingPanel text={structReasoning} running={false} />
                  <div className={styles.draftStrip}>
                    <span className={styles.draftStripMark}>◈</span>
                    <input
                      className={styles.draftTitleInput}
                      value={draftTitle}
                      onChange={(e) => setDraftTitle(e.target.value)}
                      placeholder={t("lore.facet.titlePlaceholder", { defaultValue: "如：战甲形象" })}
                    />
                    <Select
                      className={`${styles.modelSelect} ${styles.draftModeSelect}`}
                      value={draftMode}
                      onChange={(v) => setDraftMode(v as FacetMode)}
                      options={[
                        { value: "auto", label: t("lore.facet.modeAutoShort", { defaultValue: "自动" }) },
                        { value: "always", label: t("lore.facet.modeAlwaysShort", { defaultValue: "常驻" }) },
                        { value: "manual", label: t("lore.facet.modeManualShort", { defaultValue: "手动" }) },
                      ]}
                      ariaLabel={t("lore.facet.fieldMode", { defaultValue: "注入方式" })}
                    />
                  </div>
                  <div className={styles.section}>
                    <label className={styles.label}>
                      {t("lore.facet.fieldKeys", { defaultValue: "触发词" })}
                      <span className={styles.hint}> · {t("lore.improve.keysHint", { defaultValue: "逗号分隔" })}</span>
                    </label>
                    <input
                      className={styles.draftKeysInput}
                      value={draftKeysText}
                      onChange={(e) => setDraftKeysText(e.target.value)}
                    />
                  </div>
                </>
              )}

              {/* 新特征正文 — 没有旧文可对照，单栏编辑 */}
              {isNewFacet ? (
                (phase === "generating" || phase === "result") && (
                  <div className={styles.section}>
                    <label className={styles.label}>{t("lore.facet.fieldBody", { defaultValue: "正文" })}</label>
                    <MarkdownTextarea
                      className={`${styles.textarea} ${styles.outputArea}`}
                      value={output}
                      onChange={(e) => setOutput(e.target.value)}
                      rows={12}
                      readOnly={phase === "generating"}
                      spellCheck={false}
                    />
                  </div>
                )
              ) : (
              <div className={styles.diffGrid}>
                <div className={styles.diffPane}>
                  <div className={styles.paneHead}>
                    <span className={styles.paneLabel}>{isZh ? "现有" : "current"}</span>
                    <span style={{ flex: 1 }} />
                    <span className={styles.paneMeta}>
                      {t("lore.improve.charCount", { count: currentContent.length })}
                    </span>
                  </div>
                  <pre className={styles.diffPre}>{currentContent || "(empty)"}</pre>
                </div>
                <div className={`${styles.diffPane} ${styles.diffPaneAfter}`}>
                  <div className={styles.paneHead}>
                    <span className={`${styles.paneLabel} ${styles.paneLabelAccent}`}>
                      {isZh ? "建议 · draft" : "suggested · draft"}
                    </span>
                    <span style={{ flex: 1 }} />
                    {phase === "result" && diff.count > 0 && (
                      <span className={styles.paneMetaAdd}>+ {diff.count} {isZh ? "行" : "lines"}</span>
                    )}
                    {phase === "result" && (
                      <button className={styles.diffToggle} onClick={() => setEditRaw((v) => !v)}>
                        {editRaw
                          ? (isZh ? "预览" : "Preview")
                          : (isZh ? "编辑" : "Edit")}
                      </button>
                    )}
                  </div>
                  {phase === "result" && !editRaw ? (
                    <pre className={`${styles.diffPre} ${styles.diffPreAfter}`}>
                      {diff.lines.map((l, i) => (
                        <span key={i} className={diff.added[i] ? styles.addedLine : undefined}>
                          {l}
                          {"\n"}
                        </span>
                      ))}
                    </pre>
                  ) : (phase === "generating" || phase === "result") ? (
                    <MarkdownTextarea
                      className={`${styles.textarea} ${styles.outputArea}`}
                      value={output}
                      onChange={(e) => setOutput(e.target.value)}
                      rows={12}
                      readOnly={phase === "generating"}
                      spellCheck={false}
                    />
                  ) : (
                    <pre className={styles.diffPre} style={{ fontStyle: "italic" }}>
                      {isZh ? "生成后在此对照建议稿" : "The suggested draft appears here"}
                    </pre>
                  )}
                </div>
              </div>
              )}
            </div>
          </div>
        </div>

        {/* ── Footer ── */}
        <div className={styles.footer}>
          <div className={styles.footerLeft}>
            <ModelPicker
              models={multimodalModels}
              providers={providers}
              value={modelId}
              onChange={setModelId}
              disabled={phase === "generating"}
            />
            <span className={styles.footerNote}>
              {t("lore.improve.footerNote", { defaultValue: "应用后会覆盖当前内容 · 请先审阅建议稿" })}
            </span>
          </div>
          <div className={styles.footerRight}>
            <button className={styles.btnGhost} onClick={requestClose}>{t("lore.improve.cancel")}</button>
            {phase === "input" && (
              <button className={styles.btnPrimary} onClick={handleGenerate} disabled={!modelId || reading}>
                <Sparkles size={13} /> {t("lore.improve.generate")}
              </button>
            )}
            {phase === "generating" && (
              <button className={styles.btnAbort}
                onClick={() => { review.stop(); setPhase(output ? "result" : "input"); }}>
                {t("lore.improve.stop")}
              </button>
            )}
            {phase === "result" && (
              <>
                <button className={styles.btnSecondary} onClick={handleGenerate} disabled={!modelId || reading}>
                  <RotateCw size={12} /> {t("lore.improve.regenerate")}
                </button>
                <button className={styles.btnPrimary} onClick={handleApply} disabled={saving || !output.trim()}>
                  {saving
                    ? t("lore.improve.applying")
                    : isNewFacet
                      ? t("lore.improve.applyNew", { defaultValue: "新建特征" })
                      : t("lore.improve.applyTo", { file: targetFileLabel, defaultValue: `应用到 ${targetFileLabel}` })}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </ModalShell>
  );
}
