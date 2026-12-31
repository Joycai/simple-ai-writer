/**
 * Review card for a pending manuscript proposal (L2 "write-approval").
 *
 * The agent's tool loop is blocked on this decision: approve applies the
 * proposal (with automatic backup) and unblocks the run; reject feeds the
 * optional reason back to the model verbatim so it can adjust course.
 *
 * The card is one frame — title, file, a metric, the reason, and the
 * approve/reject footer — around a body that varies by proposal kind. Adding a
 * kind means adding a body and a case to each switch, not reshaping the frame.
 */
import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  FilePenLine,
  FilePlus2,
  FileText,
  FolderInput,
  MapPin,
  Mic,
  Presentation,
  Sparkles,
  Table2,
  Terminal,
  Trash2,
  Wrench,
} from "lucide-react";
import type { Proposal } from "../../lib/agent/registry";
import {
  COMMAND_GRANT_MAX,
  ILLUSTRATE_GRANT_MAX,
  autoApproveScope,
  canGrantCommand,
  isAutoApprovable,
} from "../../lib/agent/autoApprove";
import { addCliAllowedAll } from "../../lib/cli/allowlist";
import { editWindows } from "../../lib/diff/windows";
import { useNarrow } from "../common/useNarrow";
import { Select } from "../common/Select";
import { useAgentStore, type PendingApproval } from "../../stores/agentStore";
import { useAppStore } from "../../stores/appStore";
import { useEditorStore } from "../../stores/editorStore";
import { whenFocusSettles } from "../../stores/openDocument";
import { useProjectStore, useTerms } from "../../stores/projectStore";
import styles from "./ApprovalCard.module.css";
import { baseName, isSamePath } from "../../lib/paths";
import {
  type EditView,
  EditBody,
  RewriteBody,
  AppendBody,
  InsertBody,
  CreateBody,
  MoveBody,
  DeleteBody,
  IllustrateBody,
  editAnchors,
} from "./approvalEdits";
import {
  CopyBody,
  PptxBody,
  DocxBody,
  XlsxBody,
  ConvertBody,
  GoogleSlidesCreateBody,
  GoogleSlidesEditBody,
} from "./approvalExports";
import { TranscribeBody, McpSettingsBody, McpBody, CommandBody } from "./approvalTools";
import {
  LoreStepBody,
  NARROW_CARD,
  headerScale,
  WINDOWS_NARROW,
  WINDOWS_WIDE,
  headerTitle,
  EditMeta,
  RewriteMeta,
  DeleteMeta,
  LoreStepMeta,
  headerMeta,
} from "./approvalSummary";

function ProposalBody({
  proposal,
  edit,
  narrow,
}: {
  proposal: Proposal;
  /** Everything the edit card's frame and body share; null for every other kind. */
  edit: EditView | null;
  narrow: boolean;
}) {
  switch (proposal.kind) {
    case "edit":
      return edit ? <EditBody proposal={proposal} {...edit} /> : null;
    case "rewrite":
      return <RewriteBody proposal={proposal} narrow={narrow} />;
    case "append":
      return <AppendBody proposal={proposal} />;
    case "insert":
      return <InsertBody proposal={proposal} narrow={narrow} />;
    case "create":
      return <CreateBody proposal={proposal} />;
    case "move":
      return <MoveBody proposal={proposal} />;
    case "copy":
      return <CopyBody proposal={proposal} />;
    case "delete":
      return <DeleteBody proposal={proposal} narrow={narrow} />;
    case "illustrate":
      return <IllustrateBody proposal={proposal} />;
    case "pptx":
      return <PptxBody proposal={proposal} />;
    case "docx":
      return <DocxBody proposal={proposal} />;
    case "xlsx":
      return <XlsxBody proposal={proposal} />;
    case "convert":
      return <ConvertBody proposal={proposal} />;
    case "transcribe":
      return <TranscribeBody proposal={proposal} />;
    case "mcpSettings":
      return <McpSettingsBody proposal={proposal} />;
    case "mcp":
      return <McpBody proposal={proposal} />;
    case "command":
      return <CommandBody proposal={proposal} />;
    case "loreStep":
      return <LoreStepBody proposal={proposal} narrow={narrow} />;
    case "googleSlidesCreate":
      return <GoogleSlidesCreateBody proposal={proposal} />;
    case "googleSlidesEdit":
      return <GoogleSlidesEditBody proposal={proposal} />;
  }
}

function ProposalIcon({ kind, className }: { kind: Proposal["kind"]; className: string }) {
  switch (kind) {
    case "create":
    case "loreStep":
      return <FilePlus2 size={13} strokeWidth={1.8} className={className} aria-hidden />;
    case "delete":
      return <Trash2 size={13} strokeWidth={1.8} className={className} aria-hidden />;
    case "move":
    case "copy":
      return <FolderInput size={13} strokeWidth={1.8} className={className} aria-hidden />;
    case "command":
      return <Terminal size={13} strokeWidth={1.8} className={className} aria-hidden />;
    case "transcribe":
      return <Mic size={13} strokeWidth={1.8} className={className} aria-hidden />;
    case "illustrate":
      return <Sparkles size={13} strokeWidth={1.8} className={className} aria-hidden />;
    case "docx":
    case "convert":
      return <FileText size={13} strokeWidth={1.8} className={className} aria-hidden />;
    case "xlsx":
      return <Table2 size={13} strokeWidth={1.8} className={className} aria-hidden />;
    case "pptx":
    case "googleSlidesCreate":
    case "googleSlidesEdit":
      return <Presentation size={13} strokeWidth={1.8} className={className} aria-hidden />;
    case "mcp":
    case "mcpSettings":
      return <Wrench size={13} strokeWidth={1.8} className={className} aria-hidden />;
    default:
      return <FilePenLine size={13} strokeWidth={1.8} className={className} aria-hidden />;
  }
}

export function ApprovalCard({ item }: { item: PendingApproval }) {
  const { t } = useTranslation();
  const terms = useTerms();
  const { approve, reject, enableAutoApprove, grantAppendPath, grantIllustrations, grantCommands, grantMcpServer } = useAgentStore();
  const [rejectReason, setRejectReason] = useState("");
  const [deciding, setDeciding] = useState(false);
  /** How many follow-up pictures or commands 批准并连批 covers. */
  const [batchCount, setBatchCount] = useState(3);

  const cardRef = useRef<HTMLDivElement>(null);
  const narrow = useNarrow(cardRef, NARROW_CARD);
  /** Whether the folded-away windows are showing (edit cards only). */
  const [expanded, setExpanded] = useState(false);

  const { proposal, autoApproveKey } = item;
  const fileName = proposal.kind === "googleSlidesCreate"
    ? proposal.title
    : proposal.kind === "googleSlidesEdit"
      ? (proposal.boundRelativePath ? baseName(proposal.boundRelativePath) : proposal.presentationTitle)
      : baseName(proposal.path) || proposal.path;
  const scale = headerScale(proposal, t);

  // Built once for the whole card: the header's numbers, the body's windows and
  // the footer's buttons are three readings of the same model, and computing it
  // three times is how they would come to disagree.
  const editProposal = proposal.kind === "edit" ? proposal : null;
  const editModel = useMemo(
    () =>
      editProposal
        ? editWindows(editProposal.find, editProposal.replace, editAnchors(editProposal), {
            context: narrow ? 1 : 2,
            maxWindows: expanded
              ? Number.MAX_SAFE_INTEGER
              : narrow
                ? WINDOWS_NARROW
                : WINDOWS_WIDE,
          })
        : null,
    [editProposal, narrow, expanded],
  );
  const editView: EditView | null = editModel
    ? { model: editModel, narrow, expanded, onExpand: setExpanded }
    : null;
  /** An edit whose replacement is the text it replaces: nothing to authorise. */
  const nothingToDo = editModel?.empty ?? false;
  // Absent on a surface that cannot hold a grant, and never offered for the
  // two kinds a grant may not cover — so 删除 and 配图 cards simply don't grow
  // a third button, which needs no explaining.
  // A card with nothing to authorise does not offer a standing grant either:
  // "approve everything like this" means nothing when this one is a no-op.
  const canGrant = autoApproveKey !== undefined && isAutoApprovable(proposal.kind) && !nothingToDo;
  const canLocate = proposal.kind === "edit" || proposal.kind === "rewrite" || proposal.kind === "append"
    || proposal.kind === "insert";
  const handleLocate = async () => {
    if (!canLocate) return;
    const line = proposal.kind === "edit"
      ? (editAnchors(proposal)[0]?.line ?? 1)
      : proposal.kind === "insert"
        ? (proposal.insertions[0]?.line ?? 1)
        : 1;
    const app = useAppStore.getState();
    const leavingWide = app.aiCompanionMode === "wide";
    if (leavingWide) app.setAiCompanionMode("docked");
    app.setMainView("editor");
    const editor = useEditorStore.getState();
    if (editor.viewMode === "preview") editor.setViewMode("editor");
    const project = useProjectStore.getState();
    const switching = !isSamePath(editor.filePath, proposal.path);
    project.setActiveFilePath(proposal.path);
    if (switching) {
      const settled = await whenFocusSettles(proposal.path);
      if (!settled) return;
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      if (!isSamePath(useEditorStore.getState().filePath, proposal.path)) return;
    } else if (leavingWide) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      if (!isSamePath(useEditorStore.getState().filePath, proposal.path)) return;
    }
    useEditorStore.getState().jumpToLine(line);
  };

  return (
    <div ref={cardRef} className={nothingToDo ? `${styles.card} ${styles.cardQuiet}` : styles.card}>
      <div className={styles.header}>
        <ProposalIcon kind={proposal.kind} className={styles.headerIcon} />
        <span className={styles.headerTitle}>{headerTitle(proposal, t, terms)}</span>
        <span className={styles.headerFile} title={proposal.path}>
          {fileName}
          {narrow && scale ? ` · ${scale}` : ""}
        </span>
        {editModel && proposal.kind === "edit" ? (
          <EditMeta proposal={proposal} model={editModel} narrow={narrow} />
        ) : proposal.kind === "rewrite" ? (
          <RewriteMeta proposal={proposal} narrow={narrow} />
        ) : proposal.kind === "delete" ? (
          <DeleteMeta proposal={proposal} narrow={narrow} />
        ) : proposal.kind === "loreStep" ? (
          <LoreStepMeta proposal={proposal} narrow={narrow} />
        ) : (
          <span className={styles.headerDelta}>{headerMeta(proposal, t)}</span>
        )}
        <span className={styles.statusTag}>
          {nothingToDo
            ? t("ai.approval.statusSkip", { defaultValue: "无改动" })
            : t("ai.approval.statusPending", { defaultValue: "待确认" })}
        </span>
      </div>

      <div className={styles.body}>
        {proposal.reason && <div className={styles.reason}>{proposal.reason}</div>}
        <ProposalBody proposal={proposal} edit={editView} narrow={narrow} />
      </div>

      <div className={styles.footer}>
        <div className={styles.footerTop}>
          {canLocate && (
            <button
              type="button"
              className={styles.btnLocate}
              onClick={handleLocate}
              disabled={deciding}
              title={proposal.path}
            >
              <MapPin size={12} strokeWidth={1.8} />
              <span>{t("ai.approval.locateParagraph", { defaultValue: "定位段落" })}</span>
            </button>
          )}
          {proposal.fromWriter && (
            <span className={styles.verbatim}>{t("ai.approval.verbatimFromWriter")}</span>
          )}
          <input
            className={styles.rejectInput}
            value={rejectReason}
            onChange={(e) => setRejectReason(e.target.value)}
            placeholder={t("ai.approval.rejectPlaceholder")}
            disabled={deciding}
          />
        </div>
        <div className={styles.footerBtns}>
        <button
          className={styles.btnReject}
          onClick={() => { setDeciding(true); reject(proposal.id, rejectReason.trim() || undefined); }}
          disabled={deciding}
        >
          {proposal.kind === "loreStep" ? t("ai.approval.loreStep.skip") : t("ai.approval.reject")}
        </button>
        {proposal.kind === "mcp" && autoApproveKey !== undefined && proposal.serverTools && (
          <button
            className={styles.btnApproveAlways}
            onClick={() => {
              setDeciding(true);
              grantMcpServer(autoApproveKey, proposal);
              void approve(proposal.id);
            }}
            disabled={deciding}
            title={t("mcp.allowSessionHint", { server: proposal.serverName })}
          >
            {t(autoApproveScope(autoApproveKey) === "session" ? "mcp.allowSession" : "mcp.allowRun")}
          </button>
        )}
        {/* Building one deliverable is a dozen appends to the same file, and a
            dozen identical cards is how an author learns to stop reading them.
            Narrower than 本次都批准 on both axes — this file, appends only —
            so the click that ends the noise is not also a blanket write grant. */}
        {proposal.kind === "append" && autoApproveKey !== undefined && (
          <button
            className={styles.btnApproveAlways}
            onClick={() => {
              setDeciding(true);
              grantAppendPath(autoApproveKey, proposal.path);
              void approve(proposal.id);
            }}
            disabled={deciding}
            title={t("ai.approval.appendAlwaysHint", {
              defaultValue: "之后追加到这个文件都直接应用，其它改动照常询问",
            })}
          >
            {t("ai.approval.appendAlways", { defaultValue: "本文件都追加" })}
          </button>
        )}
        {/* Read commands never reach a card. An ordinary write can grant a
            small counted batch for this run, mirroring image generation; a
            dangerous-looking write never offers this control and never rides
            an existing batch. */}
        {proposal.kind === "command" && autoApproveKey !== undefined && canGrantCommand(proposal) && (
          <div className={styles.batchGroup}>
            <Select
              className={styles.batchCount}
              value={String(batchCount)}
              onChange={(v) => setBatchCount(parseInt(v, 10))}
              disabled={deciding}
              ariaLabel={t("ai.approval.commandBatchCount", { defaultValue: "连批命令数" })}
              options={Array.from({ length: COMMAND_GRANT_MAX }, (_, i) => ({
                value: String(i + 1),
                label: String(i + 1),
              }))}
            />
            <button
              className={styles.btnApproveAlways}
              onClick={() => {
                setDeciding(true);
                grantCommands(autoApproveKey, item.runId, batchCount);
                void approve(proposal.id);
              }}
              disabled={deciding}
              title={t("ai.approval.commandBatchHint", {
                n: batchCount,
                defaultValue: "接下来 {{n}} 条非危险的单条写命令不再逐条询问；含分隔、管道、重定向或看起来危险的仍会出卡。本轮结束或次数用完即恢复审批",
              })}
            >
              {t("ai.approval.commandBatch", { n: batchCount, defaultValue: "批准并连批 {{n}} 条" })}
            </button>
          </div>
        )}
        {/* 始终允许（shell-command-plan §3.8）：写进设置里的免审批命令，不是这次
            运行的授权——所以不要求 autoApproveKey，也不随运行结束失效。只在
            加进去之后这一行本身就能免审时出现（allowPrograms 建卡时算好）；
            程序名等宽嵌在句子里，和「本文件都追加」是同一族的带参数授权。 */}
        {proposal.kind === "command" && proposal.allowPrograms && proposal.allowPrograms.length > 0 && (
          <button
            className={`${styles.btnApproveAlways} ${styles.btnAllowProgram}`}
            onClick={() => {
              setDeciding(true);
              addCliAllowedAll(proposal.allowPrograms ?? []);
              void approve(proposal.id);
            }}
            disabled={deciding}
            title={t("ai.approval.commandAllowHint", {
              programs: proposal.allowPrograms.join(" · "),
              defaultValue: "之后只由 {{programs}} 和只读命令组成的命令（含 && || ; | 串起来的）不再询问；看起来危险、带重定向或指向项目外的仍会出卡。可在 设置 → 实验室 → 命令行 移除",
            })}
          >
            {t("ai.approval.commandAllow", { defaultValue: "始终允许" })}{" "}
            <span className={styles.allowProgramName}>{proposal.allowPrograms.join(" · ")}</span>
          </button>
        )}
        {/* The counted grant an illustrate card gets INSTEAD of 本次都批准:
            approving a picture spends money, so the author authorises an
            amount — the next N pictures of this run — never a mode. */}
        {proposal.kind === "illustrate" && autoApproveKey !== undefined && (
          <div className={styles.batchGroup}>
            <Select
              className={styles.batchCount}
              value={String(batchCount)}
              onChange={(v) => setBatchCount(parseInt(v, 10))}
              disabled={deciding}
              ariaLabel={t("ai.approval.illustrateBatchCount", { defaultValue: "连批张数" })}
              options={Array.from({ length: ILLUSTRATE_GRANT_MAX }, (_, i) => ({
                value: String(i + 1),
                label: String(i + 1),
              }))}
            />
            <button
              className={styles.btnApproveAlways}
              onClick={() => {
                setDeciding(true);
                grantIllustrations(autoApproveKey, item.runId, batchCount);
                void approve(proposal.id);
              }}
              disabled={deciding}
              title={t("ai.approval.illustrateBatchHint", {
                defaultValue: "接下来 {{n}} 张配图不再逐张询问（每张仍会计费）；本轮结束或次数用完即恢复审批",
                n: batchCount,
              })}
            >
              {t("ai.approval.illustrateBatch", { defaultValue: "批准并连批 {{n}} 张", n: batchCount })}
            </button>
          </div>
        )}
        {canGrant && (
          <button
            className={styles.btnApproveAlways}
            onClick={() => {
              setDeciding(true);
              enableAutoApprove(autoApproveKey, "proposals");
              void approve(proposal.id);
            }}
            disabled={deciding}
          >
            {autoApproveScope(autoApproveKey) === "session"
              ? t("ai.approval.approveAlways", { defaultValue: "本次对话都批准" })
              : t("ai.approval.approveAlwaysRun", { defaultValue: "本次任务都批准" })}
          </button>
        )}
        <button
          className={nothingToDo ? styles.btnSkip : styles.btnApprove}
          onClick={() => { setDeciding(true); void approve(proposal.id); }}
          disabled={deciding}
        >
          {nothingToDo
            ? t("ai.approval.skip")
            : proposal.kind === "transcribe"
              ? t("ai.approval.approveTranscribe", { defaultValue: "批准并转写" })
              : proposal.kind === "command"
                ? t("ai.approval.approveCommand", { defaultValue: "批准并运行" })
                : proposal.kind === "googleSlidesCreate"
                  ? t("ai.approval.approveGoogleSlidesCreate")
                  : proposal.kind === "googleSlidesEdit"
                    ? t(
                        proposal.conflictNotice
                          ? "ai.approval.reconfirmGoogleSlidesEdit"
                          : "ai.approval.approveGoogleSlidesEdit",
                      )
                    : t("ai.approval.approve")}
        </button>
        </div>
      </div>
    </div>
  );
}
