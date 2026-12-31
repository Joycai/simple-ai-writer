import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { Library } from "lucide-react";
import { SnippetPicker } from "./SnippetPicker";
import { useSnippetSave } from "./SnippetSaveMenu";
import { useComposerStore, type ContinueMode } from "../../stores/composerStore";
import { useAppStore } from "../../stores/appStore";
import { MAX_DRAFTS } from "../../lib/ai/drafts";
import { useSectionLabel, useTerms } from "../../stores/projectStore";
import { defaultTask, findTask } from "../../lib/profile";
import { Select } from "../common/Select";
import styles from "./AiPanel.module.css";
import { ExtraSection } from "./taskSections";

const CONTINUE_LENGTH_OPTIONS = [200, 500, 1000, 2000];
const CONTEXT_CHARS_OPTIONS = [0, 500, 1000, 2000];
const DRAFT_COUNT_OPTIONS = Array.from({ length: MAX_DRAFTS }, (_, i) => i + 1);

interface TaskInstructionsProps {
  request: {
    task: ReturnType<typeof defaultTask>;
    agentMode: boolean;
    terms: ReturnType<typeof useTerms>;
    customInstr: string;
    setCustomInstr: ReturnType<typeof useComposerStore.getState>["setPanelInstruction"];
    snippetSave: ReturnType<typeof useSnippetSave>;
    agentTask: ReturnType<typeof findTask>;
  };
  opening: {
    isContinue: boolean;
    continueLength: number;
    continueMode: ContinueMode;
    setPanelDocument: ReturnType<typeof useComposerStore.getState>["setPanelDocument"];
    activeFilePath: string | null;
    outsideLibrary: "outside" | "excluded" | null;
    activeRel: string | null;
    addActiveToLibrary: () => Promise<void>;
    wantsOpeningChoice: boolean;
    bridgeCandidates: { volume: string; path: string; title: string; }[];
    openingMode: "bridge" | "standalone";
    bridgePath: string | null;
    volumes: { name: string; chapters: { path: string; title: string; }[]; }[];
  };
  draft: {
    outline: string;
    requirement: string;
    setRequirement: (value: string) => void;
    maxDrafts: number;
    parallelModelIds: readonly string[] | null;
    supportsExtras: boolean;
    contextChars: number;
  };
}

export function TaskInstructions({
  request: { task, agentMode, terms, customInstr, setCustomInstr, snippetSave, agentTask },
  opening: { isContinue, continueLength, continueMode, setPanelDocument, activeFilePath,
    outsideLibrary, activeRel, addActiveToLibrary, wantsOpeningChoice, bridgeCandidates,
    openingMode, bridgePath, volumes },
  draft: { outline, requirement, setRequirement, maxDrafts, parallelModelIds, supportsExtras,
    contextChars },
}: TaskInstructionsProps) {
  const { t } = useTranslation();
  const priorAllLabel = useSectionLabel("priorAll");
  const priorRecapLabel = useSectionLabel("priorRecap");
  const draftCount = useAppStore((s) => s.draftCount);
  const setDraftCount = useAppStore((s) => s.setDraftCount);
  const setPanelSettings = useComposerStore((s) => s.setPanelSettings);
  const setOutline = useComposerStore((s) => s.setPanelOutline);
  const instrRef = useRef<HTMLTextAreaElement>(null);
  return (
    <>
      {/* Custom instruction (+ Agent 模式) */}
      {task.freeform ? (
        <>
          <textarea
            ref={instrRef}
            className={styles.textarea}
            rows={4}
            placeholder={t(
              agentMode ? "ai.panel.agentInstruction" : "ai.panel.customInstruction",
              { doc: terms.doc, kb: terms.kb },
            )}
            value={customInstr}
            onChange={(e) => setCustomInstr(e.target.value)}
            onContextMenu={snippetSave.onTextareaContextMenu}
          />
          {/* Insert (not send): a snippet is a starting point the
              author completes before running. */}
          <SnippetPicker
            value={customInstr}
            onInsert={setCustomInstr}
            onAfterInsert={() => requestAnimationFrame(() => {
              const el = instrRef.current;
              if (!el) return;
              el.focus();
              el.setSelectionRange(el.value.length, el.value.length);
              el.scrollTop = el.scrollHeight;
            })}
          />
          {/* Only where the task names one to switch to — a profile
              can offer a freeform task with no agent counterpart. */}
          {agentTask && (
            <label className={styles.toggleRow}>
              <input
                type="checkbox"
                checked={agentMode}
                onChange={(e) => setPanelSettings({ agentMode: e.target.checked })}
              />
              <span>{t("ai.panel.agentModeLabel", { kb: terms.kb })}</span>
            </label>
          )}
          {agentMode && agentTask && (
            <div className={styles.hintLine}>
              {t("ai.panel.agentModeHint", { kb: terms.kb, docs: terms.docs })}
            </div>
          )}
        </>
      ) : isContinue ? (
        <>
          <div className={styles.controlRow}>
            <span className={styles.controlLabel}>{t("ai.panel.continueLength")}</span>
            <div className={styles.chipGroup}>
              {CONTINUE_LENGTH_OPTIONS.map((len) => (
                <button
                  key={len}
                  className={`${styles.chip} ${continueLength === len ? styles.chipActive : ""}`}
                  onClick={() => setPanelSettings({ continueLength: len })}
                >
                  {len >= 1000 ? `${len / 1000}k` : len}
                </button>
              ))}
            </div>
            <span className={styles.controlUnit}>
              {t("ai.panel.unitChars", { defaultValue: "字" })}
            </span>
          </div>

          {/* Where the continuation attaches. Explicit, because the
              three answers are not inferable from document state —
              and because the panel promises this spot on the card
              above and then writes there. */}
          <div className={styles.controlRow}>
            <span className={styles.controlLabel}>
              {t("ai.panel.continuePosition", { defaultValue: "续写位置" })}
            </span>
            <div className={styles.chipGroup}>
              {([
                ["opening", "modeOpening", "开篇", "从本{{doc}}开头写起，插在现有正文之前"],
                ["end", "modeEnd", "文末", "接在本{{doc}}结尾，传统续写"],
                ["expand", "modeExpand", "扩写选区", "从选区末尾往下写，插在该段之后"],
              ] as const).map(([mode, key, label, hint]) => (
                <button
                  key={mode}
                  className={`${styles.chip} ${continueMode === mode ? styles.chipActive : ""}`}
                  onClick={() => setPanelDocument(activeFilePath, { pickedMode: mode })}
                  title={t(`ai.panel.${key}Hint`, { defaultValue: hint, doc: terms.doc })}
                >
                  {t(`ai.panel.${key}`, { defaultValue: label })}
                </button>
              ))}
            </div>
          </div>

          {outsideLibrary && (
            <div className={styles.libraryNote}>
              <Library size={13} strokeWidth={1.8} className={styles.libraryNoteIcon} />
              <div>
                {t("ai.panel.outsideLibrary", {
                  name: (activeRel?.split("/").pop() ?? "").replace(/\.(md|markdown|txt)$/i, ""),
                  doc: terms.doc,
                })}
                <button type="button" className={styles.libraryNoteAction} onClick={() => void addActiveToLibrary()}>
                  {outsideLibrary === "excluded"
                    ? t("ai.panel.addBackToLibrary")
                    : t("ai.panel.addToLibrary", { group: terms.group })}
                </button>
              </div>
            </div>
          )}

          {/* How this chapter opens — only a question while it is
              still (nearly) empty, and only when something precedes
              it in the book. Independent of the position above: a
              chapter with nothing in it lacks continuity of its own
              wherever you write. */}
          {wantsOpeningChoice && bridgeCandidates.length > 0 && (
            <div className={styles.controlRow}>
              <span className={styles.controlLabel}>
                {t("ai.panel.openingMode", { defaultValue: "开篇方式" })}
              </span>
              <div className={styles.chipGroup}>
                <button
                  className={`${styles.chip} ${openingMode === "standalone" ? styles.chipActive : ""}`}
                  onClick={() => setPanelDocument(activeFilePath, { openingMode: "standalone" })}
                  title={t("ai.panel.openingStandaloneHint", {
                    defaultValue: "不注入上一{{doc}}原文，本{{doc}}独立开头（{{priorAll}}与{{priorRecap}}照常提供）",
                    doc: terms.doc,
                    priorAll: priorAllLabel,
                    priorRecap: priorRecapLabel,
                  })}
                >
                  {t("ai.panel.openingStandalone", { defaultValue: "独立开篇" })}
                </button>
                <button
                  className={`${styles.chip} ${openingMode === "bridge" ? styles.chipActive : ""}`}
                  onClick={() => setPanelDocument(activeFilePath, { openingMode: "bridge" })}
                  title={t("ai.panel.openingBridgeHint", {
                    defaultValue: "注入所选{{doc}}的结尾原文，用来衔接文风与内容",
                    doc: terms.doc,
                  })}
                >
                  {t("ai.panel.openingBridge", { defaultValue: "承接前一{{doc}}", doc: terms.doc })}
                </button>
              </div>
              {openingMode === "bridge" && (
                <Select
                  className={styles.select}
                  value={bridgePath ?? ""}
                  onChange={(v) => setPanelDocument(activeFilePath, { bridgePath: v || null })}
                  ariaLabel={t("ai.panel.openingBridge", { defaultValue: "承接前一{{doc}}", doc: terms.doc })}
                  options={volumes.flatMap((v) =>
                    v.chapters
                      .filter((c) => bridgeCandidates.some((b) => b.path === c.path))
                      .map((c) => ({ value: c.path, label: c.title, group: v.name })),
                  )}
                />
              )}
            </div>
          )}

          <ExtraSection
            label={t("ai.panel.continueOutline")}
            badge={outline.trim() ? "✓" : undefined}
          >
            <textarea
              className={styles.extraTextarea}
              rows={4}
              placeholder={t("ai.panel.continueOutlinePlaceholder", { doc: terms.doc })}
              value={outline}
              onChange={(e) => setOutline(e.target.value)}
            />
          </ExtraSection>

        </>
      ) : (
        <textarea
          className={styles.textarea}
          rows={3}
          aria-label={t("ai.panel.taskRequirement")}
          placeholder={t("ai.panel.taskRequirementPlaceholder")}
          value={requirement}
          onChange={(e) => setRequirement(e.target.value)}
        />
      )}
                      {/* ── Draft count ──
      Hidden for the tasks that can't fan out (agent writes to disk;
      continue shares one execution log) rather than shown disabled —
      a control that never applies is just noise. See draftCountFor. */}
                      {maxDrafts > 1 && !parallelModelIds && (
                        <div className={styles.controlRow}>
      <span className={styles.controlLabel}>
        {t("ai.panel.draftCount", { defaultValue: "生成版本" })}
      </span>
      <div className={styles.chipGroup}>
        {DRAFT_COUNT_OPTIONS.map((n) => (
          <button
            key={n}
            className={`${styles.chip} ${draftCount === n ? styles.chipActive : ""}`}
            onClick={() => setDraftCount(n)}
            title={t("ai.panel.draftCountHint", {
              defaultValue: "并行生成多个版本，每个都是一次独立请求（费用相应增加）",
            })}
          >
            {n}
          </button>
        ))}
      </div>
      <span className={styles.controlUnit}>
        {t("ai.panel.unitDrafts", { defaultValue: "版" })}
      </span>
                        </div>
                      )}

                      {/* ── Reference window (edit tasks only — continue has no picker) ── */}
                      {supportsExtras && (
                        <div className={styles.controlRow}>
      <span className={styles.controlLabel}>{t("ai.panel.contextRange")}</span>
      <div className={styles.chipGroup}>
        {CONTEXT_CHARS_OPTIONS.map((n) => (
          <button
            key={n}
            className={`${styles.chip} ${contextChars === n ? styles.chipActive : ""}`}
            onClick={() => setPanelSettings({ contextChars: n })}
            title={t("ai.panel.contextRangeHint")}
          >
            {n === 0 ? t("ai.panel.contextRangeNone") : n >= 1000 ? `${n / 1000}k` : n}
          </button>
        ))}
      </div>
      <span className={styles.controlUnit}>
        {t("ai.panel.unitChars", { defaultValue: "字" })}
      </span>
                        </div>
                      )}

    </>
  );
}
