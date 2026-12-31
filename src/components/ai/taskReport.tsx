import { SemanticReport } from "./SemanticReport";
import { FacetImageTrace } from "./FacetImageTrace";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Copy, FileSearch, Pin, Repeat, RotateCw } from "lucide-react";
import { PromptViewer } from "./PromptViewer";
import type { StreamMessage } from "../../lib/ai/types";
import { useTerms } from "../../stores/projectStore";
import {
  MAX_AUTO_LORE_ENTITIES,
  MAX_REFS_PER_ENTITY,
  MAX_REF_ENTITIES,
  type LoreActivationReport,
} from "../../lib/context/loreSelect";
import styles from "./AiPanel.module.css";
import { SectionHead } from "./taskSections";

// ─── Results column ───────────────────────────────────────────────────────────

/** Post-assembly transparency: what got injected, what was dropped and why. */
export function LoreReportSection({
  report, charsPerToken, onRaiseBudget, collapseDropped = false,
}: { report: LoreActivationReport; charsPerToken: number; onRaiseBudget: () => void; collapseDropped?: boolean }) {
  const { t } = useTranslation();
  const terms = useTerms();
  const estTk = (chars: number) => Math.ceil(chars / charsPerToken);

  const dropReason = (reason: string) =>
    reason === "no-key" ? t("ai.panel.loreDropNoKey")
    : reason === "budget" ? t("ai.panel.loreDropBudget")
    : reason === "resident" ? t("ai.panel.loreDropResident")
    : reason === "hidden" ? t("ai.panel.loreDropHidden")
    : t("ai.panel.loreDropManual");

  const overBudget = report.entities.some((e) =>
    e.droppedFacets.some((d) => d.reason === "budget"));

  const droppedRows = (entity: LoreActivationReport["entities"][number]) =>
    (["no-key", "manual-only", "resident", "budget", "hidden"] as const).map((reason) => {
      const facets = entity.droppedFacets.filter((d) => d.reason === reason);
      const images = reason === "budget" ? entity.droppedImages : 0;
      if (facets.length === 0 && !images) return null;
      return (
        <div key={reason} className={styles.chipRow}>
          <span className={styles.droppedLabel}>{dropReason(reason)}</span>
          {facets.map((d) => (
            <span key={`drop-${d.file}`} className={styles.droppedChip} title={dropReason(d.reason)}>
              {d.title}
            </span>
          ))}
          {images ? (
            <span className={styles.droppedChip} title={dropReason("budget")}>
              {`${t("ai.panel.loreGallery")} ×${images}`}
            </span>
          ) : null}
        </div>
      );
    });

  return (
    <div className={styles.resultSection}>
      <SectionHead
        label={t("ai.panel.loreReportTitle", { entry: terms.entry })}
        meta={`${estTk(report.usedChars)} / ${estTk(report.budgetChars)} tk`}
      />
      <div className={styles.hintLine}><SemanticReport report={report} /></div>
      <FacetImageTrace images={report.facetImages} className={styles.hintLine} />
      {report.stateGroups && <div className={styles.hintLine} role="status">
        {report.stateGroups.text.split("\n").filter(Boolean).map((line, i) => <div key={i}>{line}</div>)}
        {report.stateGroups.degraded && <div>{t("ai.panel.stateGroupsDegraded")}</div>}
        {report.stateGroups.omitted && <div>{t("ai.panel.stateGroupsOmitted")}</div>}
      </div>}
      {report.documentRetrieval && <div className={styles.hintLine} role="status">
        {t(`semantic.documentStatus.${report.documentRetrieval.status}`, {
          n: report.documentRetrieval.matches.length, total: report.documentRetrieval.considered,
        })}
        {report.documentRetrieval.matches.map((match) => <div key={match.from}>
          {t("semantic.documentExcerpt", { from: match.from + 1, to: match.to })} · {match.score.toFixed(2)}
        </div>)}
      </div>}
      {report.entities.length === 0 ? (
        <div className={styles.hintLine}>{t("ai.panel.loreReportEmpty")}</div>
      ) : (
        report.entities.map((e) => (
          <div key={e.dirPath} className={styles.injectedEntity}>
            <div className={styles.injectedName}>
              {e.reason === "pinned" && <Pin size={10} strokeWidth={1.8} />}
              {e.name}
              {e.aliases && <span className={styles.injectedAlias}>{e.aliases}</span>}
              {/* Naming who cited it, not just that something did — the author's
                  next move is to open that entry and edit the citation, and
                  「被引用带入」 alone does not tell them which one. */}
              {e.reason === "ref" && e.refFrom && (
                <span className={styles.injectedAlias}>
                  {t("ai.panel.loreRefFrom", {
                    name: e.refFrom,
                    defaultValue: "← 由〈{{name}}〉引用带入（仅摘要）",
                  })}
                </span>
              )}
            </div>
            <div className={styles.chipRow}>
              {e.layers.filter((l) => l.kind !== "summary").map((l, i) => (
                <span
                  key={`${l.kind}-${l.file ?? i}`}
                  className={styles.injectedChip}
                  title={l.matchedKeys?.length
                    ? t("ai.panel.loreMatchedKeys", { keys: l.matchedKeys.join(", ") })
                    : undefined}
                >
                  {l.pinned && <Pin size={8} strokeWidth={1.8} />}
                  {l.kind === "core"
                    ? t("ai.panel.loreCore") + (l.truncated ? "✂" : "")
                    : l.kind === "gallery"
                      ? `${t("ai.panel.loreGallery")} ×${l.count ?? 0}`
                      : l.title}
                  <span className={styles.injectedTk}>{estTk(l.chars)}</span>
                </span>
              ))}
            </div>
            {collapseDropped && (e.droppedFacets.length > 0 || !!e.droppedImages) ? (
              <details>
                <summary>{t("ai.panel.parallel.excluded")}</summary>
                <div className={styles.section}>{droppedRows(e)}</div>
              </details>
            ) : droppedRows(e)}
          </div>
        ))
      )}
      {/* No silent caps: an auto-match the entity cap cut never appears above,
          so without this line a shortened list reads as "this is everything
          that matched" — and the author goes off tuning an entry that was
          never in the running. Raising the budget does not buy these back
          (the cap counts entities, not chars), so no action link. */}
      {report.refCapped ? (
        <div className={styles.hintLine}>
          {t("ai.panel.loreRefCapped", {
            n: report.refCapped,
            per: MAX_REFS_PER_ENTITY,
            total: MAX_REF_ENTITIES,
            defaultValue: "另有 {{n}} 条被引用的条目未列入（每条最多带 {{per}} 条、全局最多 {{total}} 条）",
          })}
        </div>
      ) : null}
      {report.refOutOfScope ? (
        <div className={styles.hintLine}>
          {t("ai.panel.loreRefOutOfScope", {
            n: report.refOutOfScope,
            defaultValue: "另有 {{n}} 条被引用的条目在取材范围之外，未带入",
          })}
        </div>
      ) : null}
      {report.autoCapped ? (
        <div className={styles.hintLine}>
          {t("ai.panel.loreAutoCapped", {
            n: report.autoCapped,
            cap: MAX_AUTO_LORE_ENTITIES,
            defaultValue: "另有 {{n}} 条匹配未列入（每次最多取 {{cap}} 条，按命中词长度排序）",
          })}
        </div>
      ) : null}
      {overBudget && (
        <button className={styles.linkBtn} onClick={onRaiseBudget}>
          {t("ai.panel.loreRaiseBudget", { defaultValue: "提高预算" })} →
        </button>
      )}
    </div>
  );
}

/**
 * Error block with the recoveries that are actually actionable here.
 *
 * The order is the order they get reached for. A failure the author can fix by
 * re-running is already fixed by 重试; the ones that aren't — a safety filter, a
 * context overflow, a provider that rejects a tool schema — are answered either
 * by a different model or by reading what was really sent. Copying the message
 * is last because it is for asking someone else.
 */
export function ErrorBlock({
  message, onRetry, onSwitchModel, messages,
}: {
  message: string;
  onRetry: (() => void) | null;
  /** Opens the header's model picker; the retry fires once a model is chosen. */
  onSwitchModel?: () => void;
  /** What this run sent — enables 查看完整提示 when the run got that far. */
  messages?: StreamMessage[] | null;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const [showPrompt, setShowPrompt] = useState(false);

  const copy = () => {
    void navigator.clipboard.writeText(message).then(
      () => { setCopied(true); setTimeout(() => setCopied(false), 1600); },
      () => { /* clipboard may be blocked — the text is on screen either way */ },
    );
  };

  return (
    <div className={styles.errorBlock}>
      <div className={styles.errorBody}>{message}</div>
      <div className={styles.errorActions}>
        {onRetry && (
          <button className={styles.btnSecondary} onClick={onRetry}>
            <RotateCw size={10} strokeWidth={1.8} /> {t("ai.panel.retry", { defaultValue: "重试" })}
          </button>
        )}
        {onRetry && onSwitchModel && (
          <button
            className={styles.btnSecondary}
            onClick={onSwitchModel}
            title={t("ai.panel.switchModelRetryHint", {
              defaultValue: "打开模型选择器；选定后自动重跑本次请求",
            })}
          >
            <Repeat size={10} strokeWidth={1.8} />
            {t("ai.panel.switchModelRetry", { defaultValue: "换模型重试" })}
          </button>
        )}
        {messages && messages.length > 0 && (
          <button className={styles.btnSecondary} onClick={() => setShowPrompt(true)}>
            <FileSearch size={10} strokeWidth={1.8} />
            {t("ai.panel.viewPrompt", { defaultValue: "查看完整提示词" })}
          </button>
        )}
        <button className={styles.btnSecondary} onClick={copy}>
          <Copy size={10} strokeWidth={1.8} />
          {copied
            ? t("ai.panel.copied", { defaultValue: "已复制" })
            : t("ai.panel.copyError", { defaultValue: "复制错误" })}
        </button>
      </div>
      {showPrompt && messages && (
        <PromptViewer messages={messages} onClose={() => setShowPrompt(false)} />
      )}
    </div>
  );
}

export function ErrorPromptAction({ messages }: { messages: StreamMessage[] }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className={styles.btnSecondary} onClick={() => setOpen(true)}>
        <FileSearch size={10} strokeWidth={1.8} />
        {t("ai.panel.viewPrompt", { defaultValue: "查看完整提示词" })}
      </button>
      {open && <PromptViewer messages={messages} onClose={() => setOpen(false)} />}
    </>
  );
}
