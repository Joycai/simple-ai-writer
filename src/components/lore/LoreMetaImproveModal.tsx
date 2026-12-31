import { useReviewSlot } from "./useReviewSlot";
import { draftMetadata, type MetaProposal } from "../../lib/lore/reviewMetadata";
import { resolveLoreModel } from "../../lib/lore/reviewRequest";
import { selectedModelGroup, resolveModelSelection } from "../../lib/ai/modelGroups";
import { canSeeImages, chatModels } from "../../lib/ai/configDb";
import { useState, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { X, Sparkles, RotateCw, AlertTriangle, Check } from "lucide-react";
import { useAiStore } from "../../stores/aiStore";
import { useProjectStore } from "../../stores/projectStore";
import { useLoreStore } from "../../stores/loreStore";
import {
  assignableCategories, readEntityFile, saveEntityMetaAndBody,
  type CategoryId, type LoreEntity,
} from "../../lib/lore";
import { categoryLabel } from "../../lib/profile";
import { useImageDataUrl } from "./useImageDataUrl";
import { MarkdownTextarea } from "../common/MarkdownTextarea";
import { ModalShell } from "../common/ModalShell";
import { parseFrontmatter } from "../../lib/fs/markdown";
import { useImeGuard } from "../../lib/ime";
import {
  LoreRunSteps, RunStatusLine, ThinkingPanel, estimateRunTokens, useRunClock,
  type RunStep,
} from "./ai/LoreRunProgress";
import { ModelPicker } from "./ai/ModelPicker";
import { Select } from "../common/Select";
import styles from "./LoreImproveModal.module.css";
import extra from "./LoreMetaImproveModal.module.css";

interface Props {
  entity: LoreEntity;
  onClose: () => void;
}



export function LoreMetaImproveModal({ entity, onClose }: Props) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith("zh");
  const { projectPath } = useProjectStore();
  const { models, modelGroups, providers, activeModelId } = useAiStore();
  // 本次任务使用的模型 — 默认跟随全局设置，改动不写回全局 (设计稿 v4)。
  const [modelId, setModelId] = useState(activeModelId ?? "");
  const { scanProject, refreshEntities } = useLoreStore();
  const avatarUrl = useImageDataUrl(entity.avatarPath);

  const [body, setBody] = useState("");
  const [phase, setPhase] = useState<"input" | "generating" | "result">("input");
  const [rawOutput, setRawOutput] = useState("");
  const [reasoning, setReasoning] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [instruction, setInstruction] = useState("");

  // Editable proposal fields (initialized from current entity, replaced after generate)
  const [pName, setPName] = useState(entity.name);
  const [pAliases, setPAliases] = useState<string[]>(entity.aliases);
  const [pCategory, setPCategory] = useState<CategoryId>(entity.category);
  const [pSummary, setPSummary] = useState(entity.summary);
  const [aliasInput, setAliasInput] = useState("");

  const review = useReviewSlot();
  const elapsedSec = useRunClock(phase === "generating");

  useEffect(() => {
    readEntityFile(entity.dirPath, "index.md")
      .then((raw) => {
        const { content } = parseFrontmatter(raw);
        setBody(content);
      })
      .catch(() => setBody(""));
  }, [entity.dirPath]);

  const handleGenerate = async () => {
    const resolved = resolveLoreModel(models, providers, modelId, modelGroups);
    if (!resolved.ok) { setError(resolved.error); return; }
    const run = review.begin();
    if (!run) return;
    setError(null);
    setRawOutput("");
    setReasoning("");
    setPhase("generating");

    try {
      const request = {
        resolved, projectPath, signal: run.signal,
        onText: run.guard<string>(setRawOutput), onReasoning: run.guard<string>(setReasoning),
      };
      const next = await draftMetadata(request, entity, body, instruction);
      if (!run.current()) return;
      setPName(next.name);
      setPAliases(next.aliases);
      setPCategory(next.category);
      setPSummary(next.summary);
      setPhase("result");
    } catch (e) {
      if (!run.current()) return;
      if ((e as Error).name !== "AbortError") {
        const msg = e instanceof Error ? e.message : String(e);
        setError(msg.includes("JSON") ? `模型未返回合法 JSON：${msg}` : msg);
      }
      setPhase(rawOutput ? "result" : "input");
    } finally {
      run.release();
    }
  };

  const handleApply = async () => {
    if (!review.inProject()) return;
    if (!projectPath || !pName.trim()) return;
    setSaving(true);
    try {
      const meta: MetaProposal = {
        name: pName.trim(),
        aliases: pAliases.map((a) => a.trim()).filter(Boolean),
        category: pCategory,
        summary: pSummary.trim(),
      };
      // dict 原样带过去：AI 的元数据建议不该顺手抹掉词典标记。
      const moved = await saveEntityMetaAndBody(projectPath, entity, { ...meta, dict: entity.dict }, body);
      // 建议里可能含改名或换分类——那两样会把文件夹搬走，索引里的位置也跟着变，
      // 只有落点没动时才重读一个文件夹。
      if (moved.dirPath === entity.dirPath) await refreshEntities(projectPath, [moved], review.inProject);
      else {
        await scanProject(projectPath, review.inProject);
        if (review.inProject()) useLoreStore.getState().markMutated();
      }
      if (review.inProject()) requestClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const aliasIme = useImeGuard();
  const addAlias = () => {
    const v = aliasInput.trim();
    if (!v || pAliases.includes(v)) { setAliasInput(""); return; }
    setPAliases([...pAliases, v]);
    setAliasInput("");
  };
  const removeAlias = (i: number) =>
    setPAliases(pAliases.filter((_, x) => x !== i));

  const [activeModel] = resolveModelSelection(modelId, chatModels(models), modelGroups);
  const imageCount = (entity.avatarPath ? 1 : 0) + entity.images.length;
  const willSendImages = !!activeModel && canSeeImages(activeModel) && imageCount > 0;

  // 语义步骤 (设计稿 03a 屏 17): 读取 → 生成建议 → 交给作者确认。
  const metaSteps: RunStep[] = [
    {
      label: t("lore.meta.stepRead", { defaultValue: "读取主条目与配图" }),
      status: "done",
      meta: `${body.length}${isZh ? " 字" : " ch"}${willSendImages ? ` · ${imageCount}${isZh ? " 图" : " img"}` : ""}`,
    },
    { label: t("lore.meta.stepDraft", { defaultValue: "生成建议 · 名称 / 别名 / 分类 / 概要" }), status: "active" },
    { label: t("lore.meta.stepConfirm", { defaultValue: "交给你确认后写入 index.md" }), status: "pending" },
  ];

  // Unsaved once the user has typed an instruction or a proposal was generated.
  const dirty = phase !== "input" || instruction.trim().length > 0;

  const shellCloseRef = useRef<(() => void) | null>(null);
  const requestClose = () => (shellCloseRef.current ?? onClose)();

  return (
    <ModalShell overlayClassName={styles.overlay} onClose={onClose} onClosing={review.close} isDirty={dirty} closeOnBackdrop={false} closeRef={shellCloseRef}>
      <div className={styles.panel}>
        {/* Header */}
        <div className={styles.header}>
          <div className={styles.headerLeft}>
            {avatarUrl
              ? <img src={avatarUrl} className={styles.headerAvatar} alt={entity.name} />
              : <div className={styles.headerAvatarPlaceholder}>{entity.name.charAt(0)}</div>}
            <div>
              <div className={styles.headerName}>
                {entity.name} · {t("lore.meta.title", { defaultValue: "主条目补全" })}
              </div>
              <div className={styles.headerSub}>
                {t("lore.meta.subtitle", { defaultValue: "缺失的概要与别名会显著降低命中率" })}
              </div>
              {(!entity.summary || entity.aliases.length === 0) && (
                <div className={extra.badges}>
                  {!entity.summary && (
                    <span className={extra.badge}>{t("lore.meta.missingSummary", { defaultValue: "缺概要" })}</span>
                  )}
                  {entity.aliases.length === 0 && (
                    <span className={extra.badge}>{t("lore.meta.missingAliases", { defaultValue: "缺别名" })}</span>
                  )}
                </div>
              )}
            </div>
          </div>
          <button className={styles.closeBtn} onClick={requestClose}><X size={16} /></button>
        </div>

        {/* Body */}
        <div className={styles.body}>
          {willSendImages && (
            <div className={styles.section} style={{ opacity: 0.75, fontSize: 12 }}>
              {t("lore.meta.sendImages", {
                count: imageCount,
                defaultValue: `将随条目一并发送 ${imageCount} 张图片（头像 + 图库）供多模态模型参考。`,
              })}
            </div>
          )}
          {/* Current snapshot */}
          <div className={styles.section}>
            <label className={styles.label}>{t("lore.meta.currentLabel", { defaultValue: "当前主条目" })}</label>
            <pre className={styles.currentPre}>
{`---
name: ${entity.name}
aliases: ${JSON.stringify(entity.aliases)}
category: ${entity.category}
summary: ${entity.summary}
---`}
            </pre>
          </div>

          {/* Instruction (optional) */}
          <div className={styles.section}>
            <label className={styles.label}>
              {t("lore.meta.instructionLabel", { defaultValue: "额外指令" })}
              <span className={styles.hint}> · {t("lore.facet.optional", { defaultValue: "可选" })}</span>
            </label>
            <MarkdownTextarea
              format={false}
              className={styles.textarea}
              rows={2}
              placeholder={t("lore.meta.instructionPlaceholder", {
                defaultValue: "例如：补充别名、把概要缩短到一句话…",
              })}
              value={instruction}
              onChange={(e) => setInstruction(e.target.value)}
              disabled={phase === "generating"}
            />
          </div>

          {/* 运行进度: 状态行 + 步骤列 + 思考过程 (设计稿 03a 屏 17) */}
          {phase === "generating" && (
            <div className={styles.section}>
              <div className={styles.label} style={{ display: "flex", alignItems: "center", gap: 8 }}>
                {t("lore.meta.suggestionLabel", { defaultValue: "AI 建议" })}
                <RunStatusLine state="running" elapsedSec={elapsedSec}
                  model={(selectedModelGroup(modelId, modelGroups)?.name ?? models.find((m) => m.id === modelId)?.name)} />
              </div>
              <LoreRunSteps steps={metaSteps} />
              <ThinkingPanel text={reasoning} running />
            </div>
          )}

          {/* Error */}
          {error && (
            <div className={styles.error}>
              <AlertTriangle size={13} style={{ flexShrink: 0 }} />
              {error}
            </div>
          )}

          {/* Editable proposal */}
          {phase === "result" && (
            <div className={styles.section}>
              <label className={styles.label} style={{ display: "flex", alignItems: "center", gap: 8 }}>
                {t("lore.meta.suggestionEditable", { defaultValue: "AI 建议（应用前可编辑）" })}
                <RunStatusLine
                  state="done"
                  elapsedSec={elapsedSec}
                  tokens={estimateRunTokens(rawOutput, reasoning)}
                />
              </label>
              <ThinkingPanel text={reasoning} running={false} />
              <div className={extra.grid}>
                <label className={extra.gLabel}>{t("lore.detail.fieldName", { defaultValue: "名称" })}</label>
                <input
                  className={extra.gInput}
                  value={pName}
                  onChange={(e) => setPName(e.target.value)}
                />

                <label className={extra.gLabel}>{t("lore.detail.fieldCategory", { defaultValue: "分类" })}</label>
                <Select
                  className={extra.gSelect}
                  value={pCategory}
                  onChange={(v) => setPCategory(v as CategoryId)}
                  // Same asymmetry as the detail pane's picker: an orphan is
                  // offered only when the entry already sits in it.
                  options={assignableCategories(entity.category).map((c) => ({
                    value: c.id,
                    label: categoryLabel(c, isZh),
                  }))}
                />

                <label className={extra.gLabel}>{t("lore.detail.fieldAliases", { defaultValue: "别名" })}</label>
                <div>
                  {pAliases.length > 0 && (
                    <div className={styles.chips} style={{ marginBottom: 6 }}>
                      {pAliases.map((a, i) => (
                        <span
                          key={`${a}-${i}`}
                          className={`${styles.chip} ${entity.aliases.includes(a) ? "" : extra.chipNew}`}
                        >
                          {a}
                          <button className={styles.chipRemove} onClick={() => removeAlias(i)}>
                            <X size={10} />
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                  <input
                    className={extra.gInput}
                    value={aliasInput}
                    onChange={(e) => setAliasInput(e.target.value)}
                    {...aliasIme.imeProps}
                    onKeyDown={(e) => {
                      if (aliasIme.isComposing(e)) return;
                      if (e.key === "Enter") { e.preventDefault(); addAlias(); }
                    }}
                    placeholder={t("lore.detail.aliasPlaceholder", { defaultValue: "添加别名（回车确认）" })}
                  />
                </div>

                <label className={extra.gLabel}>
                  {t("lore.detail.fieldSummary", { defaultValue: "概要" })}
                  {pSummary.trim() && (
                    <span className={extra.charNote}>
                      {t("lore.facet.chars", { chars: pSummary.trim().length, defaultValue: `${pSummary.trim().length} 字` })}
                    </span>
                  )}
                </label>
                <MarkdownTextarea
                  className={`${extra.gInput} ${extra.gTextarea} ${pSummary.trim() && pSummary.trim() !== entity.summary ? extra.gChanged : ""}`}
                  value={pSummary}
                  onChange={(e) => setPSummary(e.target.value)}
                  rows={2}
                />
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className={styles.footer}>
          <div className={styles.footerLeft}>
            <ModelPicker
              models={models}
              providers={providers}
              value={modelId}
              onChange={setModelId}
              disabled={phase === "generating"}
            />
            <span className={styles.footerNote}>
              {t("lore.meta.footerNote", {
                defaultValue: "「应用」只写入主条目四个字段：名称 · 别名 · 分类 · 概要，不改特征正文",
              })}
            </span>
          </div>
          <div className={styles.footerRight}>
            <button className={styles.btnGhost} onClick={requestClose}>
              {t("common.cancel", { defaultValue: "取消" })}
            </button>
            {phase === "input" && (
              <button
                className={styles.btnPrimary}
                onClick={handleGenerate}
                disabled={!modelId}
              >
                <Sparkles size={13} /> {t("lore.meta.generate", { defaultValue: "生成建议" })}
              </button>
            )}
            {phase === "generating" && (
              <button
                className={styles.btnAbort}
                onClick={() => { review.stop(); setPhase(rawOutput ? "result" : "input"); }}
              >
                {t("lore.improve.stop", { defaultValue: "停止" })}
              </button>
            )}
            {phase === "result" && (
              <>
                <button
                  className={styles.btnSecondary}
                  onClick={handleGenerate}
                  disabled={!modelId}
                >
                  <RotateCw size={12} /> {t("lore.improve.regenerate", { defaultValue: "重新生成" })}
                </button>
                <button
                  className={styles.btnPrimary}
                  onClick={handleApply}
                  disabled={saving || !pName.trim()}
                >
                  <Check size={13} /> {saving
                    ? t("lore.improve.applying", { defaultValue: "应用中…" })
                    : t("lore.meta.apply", { defaultValue: "应用" })}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </ModalShell>
  );
}
