import {
  Fragment,
  useState,
  useRef,
  useEffect,
  createContext,
  useContext,
  memo,
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { useTranslation } from "react-i18next";
import {
  Folder,
  FolderOpen,
  FileText,
  File,
  FileCode,
  FileImage,
  ChevronRight,
  AlertTriangle,
  Images,
  Link2,
  NotebookText,
} from "lucide-react";
import { GoogleSlidesInlineBar, type GoogleSlidesAskState } from "./GoogleSlidesBars";
import { isDirOpen } from "../../lib/fs/selection";
import { extLabel, isSecondary, resolveRowKind, type RowKind } from "../../lib/fs/rowMeta";
import { baseName } from "../../lib/import";
import { useImeGuard } from "../../lib/ime";
import { isVideoExt, SYNC_ASR_EXTENSIONS, type SyncRefusal } from "../../lib/asr/formats";
import type { AsrGroupApproval } from "../../lib/asr";
import { formatBytes } from "../../lib/asr/cost";
import { formatClock } from "../../lib/asr/render";
import { isSamePath } from "../../lib/paths";
import { transcriptionApproval } from "../../stores/treeTranscription";
import { useProjectStore } from "../../stores/projectStore";
import type { FileNode } from "../../lib/project";
import styles from "./FileTree.module.css";
import { isAdditiveClick } from "./useTreeNavigation";

/**
 * 转写前的确认条（设计稿 02f 屏 1c）要说的四件事，在打开它之前算好：文件多大、
 * WAV 能从文件头算出的时长、模型行有单价时的估价、会写到哪。`diarization` 是
 * 这一次的初值（子代理里的默认），作者在条上改的只管这一次。
 */
export interface TranscribeAskState {
  approval: ReturnType<typeof transcriptionApproval>;
  path: string;
  name: string;
  ext: string;
  bytes: number;
  seconds: number | null;
  pricePerSecond: number | undefined;
  estimate: number | null;
  target: string;
  diarization: boolean;
  /** The bound row uses the synchronous endpoint: no temporary storage, no timestamps, no speakers. */
  sync: boolean;
  /** Why a synchronous row cannot take this file — known before anything is sent, so the bar refuses instead of offering to pay. */
  refusal: SyncRefusal | null;
  modelGroup?: AsrGroupApproval;
  selectionId: string | null;
}

/** A dragged or clipboarded entry — the pair every transfer needs. */
export interface TransferSource { path: string; isDir: boolean }

// ── Context ───────────────────────────────────────────────────────────────────

export interface TreeCtx {
  activeFilePath: string | null;
  filterActive: boolean;
  /** Paths in the sidebar selection — one after a plain click, more after ⌘/⇧. */
  selected: ReadonlySet<string>;
  /** Click a row: updates the selection, and opens the file unless modified. */
  onRowClick: (e: MouseEvent, node: FileNode) => void;
  creatingIn: string | null;
  creatingType: "file" | "folder";
  cancelCreate: () => void;
  confirmCreate: (name: string) => Promise<void>;
  createError: string | null;
  renamingPath: string | null;
  renameError: string | null;
  confirmRename: (node: FileNode, name: string) => Promise<void>;
  cancelRename: () => void;
  openMenu: (e: MouseEvent, node: FileNode | null) => void;
  /** Paths being dragged right now, so they can dim themselves. */
  draggingPaths: ReadonlySet<string>;
  /** Path of the folder row currently lit up as the drop target. */
  dragOverDir: string | null;
  /** The folder counting down to a spring-open, so its chevron can fill. */
  springPath: string | null;
  /** Paths waiting to be pasted by a cut, dimmed until then. */
  cutPaths: ReadonlySet<string>;
  /** Documents under each folder, at any depth — precomputed once per tree. */
  docCounts: ReadonlyMap<string, number>;
  /** `assets/<组>` folders whose document is gone — one walk, not a lookup per row. */
  orphanAssets: ReadonlySet<string>;
  /** 作者自己的、只装图片的目录 —— 同样一次走查，判据在 `rowMeta`。 */
  pictureDirs: ReadonlySet<string>;
  /** The delete confirmation, rendered under the last row it would remove. */
  deleteAsk: { afterPath: string; text: string } | null;
  confirmDelete: () => void;
  cancelDelete: () => void;
  /** 失配 `assets/<组>` 的修复选择器，长在那一行下面。 */
  relinkAsk: { groupPath: string; candidates: readonly FileNode[] } | null;
  confirmRelink: (docPath: string) => void;
  cancelRelink: () => void;
  /** 转写前的确认条，长在那一行下面（设计稿 02f 屏 1c）。 */
  transcribeAsk: TranscribeAskState | null;
  confirmTranscribe: (diarization: boolean) => void;
  cancelTranscribe: () => void;
  googleSlidesAsk: GoogleSlidesAskState | null;
  googleSlidesBusy: boolean;
  onGoogleSlidesClose: () => void;
  onGoogleSlidesUpload: (path: string) => void;
  onGoogleSlidesRetryOpen: (path: string, editUrl: string) => void;
  onGoogleSlidesPull: (
    path: string,
    binding: import("../../lib/googleSlides").SlideBinding,
    mode: "copy" | "replace",
    expectedSha256?: string,
  ) => void;
  onGoogleSlidesReupload: (path: string, relativePath: string) => void;
  onGoogleSlidesUnbind: (relativePath: string) => void;
  onDragStart: (e: DragEvent, node: FileNode) => void;
  onDragEnd: () => void;
  onDragOverDir: (e: DragEvent, node: FileNode) => void;
  onDragLeaveDir: (e: DragEvent, node: FileNode) => void;
  onDropInDir: (e: DragEvent, node: FileNode) => void;
}

export const TreeCtx = createContext<TreeCtx>(null!);

/** `--depth` drives the row's indent in CSS — see FileTree.module.css `.node`. */
function depthVar(depth: number): CSSProperties {
  return { "--depth": depth } as CSSProperties;
}

// ── Row icon ──────────────────────────────────────────────────────────────────

/**
 * 七种行六枚图标（插图与图片目录共用一枚），两级灰，一个颜色都不加
 * （设计稿 01b §2g）：这个面板只有一个强调色，而
 * 赭石已经被「当前打开」和「选区」占满 —— 再给文件种类分色，等于用色相说三件互不
 * 相关的事。容器与叶子的区别交给**填充**：分组实心，文档描边。
 */
function RowIcon({ kind, open, orphan }: { kind: RowKind; open: boolean; orphan: boolean }) {
  const cls = [
    styles.nodeIcon,
    kind === "folder" ? styles.filled : "",
    isSecondary(kind) ? styles.secondary : "",
  ].filter(Boolean).join(" ");
  const icon = () => {
    switch (kind) {
      case "folder": return open ? <FolderOpen size={16} strokeWidth={1.6} /> : <Folder size={16} strokeWidth={1.6} />;
      case "assets": return orphan ? <Link2 size={16} strokeWidth={1.5} /> : <Images size={16} strokeWidth={1.5} />;
      // 与 assets 同一枚：两者说的是同一件事「这里面是图片」，区别在右列那个词上
      // ——「插图」绑着一份文档、有修复动作，「图片」就是个目录。
      case "pictures": return <Images size={16} strokeWidth={1.5} />;
      case "doc": return <FileText size={16} strokeWidth={1.6} />;
      // 目录说明：同一枚「本子」——它说的是这个目录，不是一章。
      case "note": return <NotebookText size={16} strokeWidth={1.6} />;
      case "deliverable": return <FileCode size={16} strokeWidth={1.6} />;
      case "image": return <FileImage size={16} strokeWidth={1.5} />;
      default: return <File size={16} strokeWidth={1.6} />;
    }
  };
  return <span className={cls}>{icon()}</span>;
}

// ── Inline name input (create + rename share the row) ─────────────────────────

/**
 * 输入行不改变树的行数：新建时插入一行（在父级的**第一个**位置——作者刚点了「在
 * 这里新建」，视线在那个分组的标题上），重命名时**替换**原行。任何情况下下面的行
 * 都不移位超过 26px，而全量渲染的树里一次布局就是几百行。
 */
function NameInputRow({
  depth, icon, initial, selectTo, placeholder, error, onSubmit, onCancel,
}: {
  depth: number;
  icon: React.ReactNode;
  initial: string;
  /** How much of the name to pre-select; `undefined` = all of it. */
  selectTo?: number;
  placeholder?: string;
  error: string | null;
  onSubmit: (name: string) => void | Promise<void>;
  onCancel: () => void;
}) {
  const [name, setName] = useState(initial);
  const submittingRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.setSelectionRange(0, selectTo ?? initial.length);
    // Mount only: re-running would fight the author's own caret.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const submit = async () => {
    submittingRef.current = true;
    await onSubmit(name.trim());
    submittingRef.current = false;
  };

  // A Chinese name is committed with Enter too — that Enter belongs to the IME.
  const ime = useImeGuard();
  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    // The tree's own keymap must not see these: ⌫ deletes the selection there.
    // Stop first, *then* ask the IME — a ⌫ that erases pinyin is still ours, and
    // bailing before this line let it bubble up and ask to delete the folder.
    e.stopPropagation();
    if (ime.isComposing(e)) return;
    if (e.key === "Enter") { e.preventDefault(); void submit(); }
    if (e.key === "Escape") onCancel();
  };

  return (
    <>
      <div
        className={`${styles.inputRow} ${error ? styles.invalid : ""}`}
        style={depthVar(depth)}
        onClick={(e) => e.stopPropagation()}
      >
        <span className={styles.chevron} />
        {icon}
        <input
          ref={inputRef}
          className={styles.nameInput}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={handleKeyDown}
          {...ime.imeProps}
          onBlur={() => { if (!submittingRef.current) onCancel(); }}
          placeholder={placeholder}
        />
      </div>
      {/* 出错只改颜色，不改几何：不抖、不清空、光标不动。 */}
      {error && <div className={styles.inputError} style={depthVar(depth)}>{error}</div>}
    </>
  );
}

/**
 * `depth` is the depth of the row the new entry is being created *under* — so
 * a create at the project root passes -1, which lands the input at the same
 * indent as a top-level row.
 */
export function CreateInput({ depth }: { depth: number }) {
  const { t } = useTranslation();
  const { cancelCreate, confirmCreate, createError, creatingType } = useContext(TreeCtx);
  return (
    <NameInputRow
      depth={depth + 1}
      // 图标先于名字：「我正在造一个什么」不需要文案说明。
      icon={
        <span className={`${styles.nodeIcon} ${creatingType === "folder" ? styles.filled : ""}`}>
          {creatingType === "folder"
            ? <Folder size={16} strokeWidth={1.6} />
            : <FileText size={16} strokeWidth={1.6} />}
        </span>
      }
      initial=""
      error={createError}
      placeholder={creatingType === "folder" ? t("fileTree.folderNamePlaceholder") : t("fileTree.fileNamePlaceholder")}
      onSubmit={(name) => (name ? confirmCreate(name) : cancelCreate())}
      onCancel={cancelCreate}
    />
  );
}

function RenameInput({ node, depth, kind, orphan }: { node: FileNode; depth: number; kind: RowKind; orphan: boolean }) {
  const { cancelRename, confirmRename, renameError } = useContext(TreeCtx);
  // Only the stem is offered for editing; the extension survives untouched.
  const dot = node.is_dir ? -1 : node.name.lastIndexOf(".");
  return (
    <NameInputRow
      depth={depth}
      icon={<RowIcon kind={kind} open={false} orphan={orphan} />}
      initial={node.name}
      selectTo={dot > 0 ? dot : undefined}
      error={renameError}
      onSubmit={(name) => confirmRename(node, name)}
      onCancel={cancelRename}
    />
  );
}

// ── Tree node ─────────────────────────────────────────────────────────────────

// memo: the tree renders one of these per visible row, and the rows all hang
// off one context — memoizing keeps a FileTree-local state change that does
// *not* feed the (memoized) context value, like opening the context menu,
// from re-rendering every row in the project.
/**
 * 转写前的确认条本体（设计稿 02f 屏 1c）。四行按「是什么 → 花多少 → 去哪里 → 落在哪」
 * 排；估价只有算得出时长且填了单价时才有数，否则虚线 + 「按实际秒数计」；「去处」
 * 那句是隐私事实，陈述句、不加色、不进 tooltip。按钮写动作：「上传并转写」。
 */
function TranscribeAskBar({
  ask, onConfirm, onCancel,
}: { ask: TranscribeAskState; onConfirm: (diarization: boolean) => void; onCancel: () => void }) {
  const { t } = useTranslation();
  const [dia, setDia] = useState(ask.diarization);
  const sizeLine = ask.seconds !== null
    ? `${formatBytes(ask.bytes)} · ${formatClock(ask.seconds * 1000)}`
    : `${formatBytes(ask.bytes)} · ${t("fileTree.transcribeAskNoLength", { ext: ask.ext })}`;
  const estimate = ask.estimate !== null && ask.seconds !== null
    ? { v: `¥ ${ask.estimate.toFixed(2)}`, sub: t("fileTree.transcribeAskEstimateSub", { s: Math.round(ask.seconds).toLocaleString(), p: ask.pricePerSecond }), dash: false }
    : {
        v: t("fileTree.transcribeAskEstimateUnknown"),
        sub: ask.pricePerSecond === undefined ? t("fileTree.transcribeAskNoPrice") : t("fileTree.transcribeAskRate"),
        dash: true,
      };
  const goesTo = ask.sync
    ? "fileTree.transcribeAskGoesToSync"
    : isVideoExt(ask.ext) ? "fileTree.transcribeAskGoesToVideo" : "fileTree.transcribeAskGoesToText";
  const rows: { k: string; v: string; sub?: string; dash?: boolean }[] = [
    { k: t("fileTree.transcribeAskFile"), v: ask.name, sub: sizeLine },
    ...(ask.modelGroup ? [{
      k: t("ai.modelPicker.modelGroups"),
      v: ask.modelGroup.name,
      sub: t("ai.approval.transcribeGroupPlan", { models: ask.modelGroup.candidates.map(({ name }) => name).join(" → ") }),
    }] : []),
    { k: t("fileTree.transcribeAskEstimate"), ...estimate },
    { k: t("fileTree.transcribeAskGoesTo"), v: t(goesTo) },
    { k: t("fileTree.transcribeAskWrites"), v: baseName(ask.target), sub: t("fileTree.transcribeAskWritesSub") },
  ];
  // The same pre-check `transcribe_audio` makes (lib/asr/formats syncRefusal),
  // worded for the author: the bar stays, so the numbers that explain the
  // refusal are on screen, but there is nothing to confirm.
  const refusal = ask.refusal === null ? null
    : ask.refusal.reason === "bytes" ? t("fileTree.transcribeSyncTooBig", { size: formatBytes(ask.refusal.bytes) })
    : ask.refusal.reason === "seconds" ? t("fileTree.transcribeSyncTooLong", { length: formatClock(ask.refusal.seconds * 1000) })
    : t("fileTree.transcribeSyncExt", { ext: ask.refusal.ext, list: SYNC_ASR_EXTENSIONS.join(" / ") });
  return (
    <div className={styles.transcribeAsk} onClick={(e) => e.stopPropagation()}>
      <div className={styles.deleteAskText}>
        {refusal ?? t(ask.sync ? "fileTree.transcribeAskLeadSync" : "fileTree.transcribeAskLead")}
      </div>
      <div className={styles.transcribeAskRows}>
        {rows.map((r) => (
          <Fragment key={r.k}>
            <span className={styles.transcribeAskKey}>{r.k}</span>
            <span>
              <span className={r.dash ? styles.transcribeAskValDash : styles.transcribeAskVal}>{r.v}</span>
              {r.sub && <span className={styles.transcribeAskSub}>{r.sub}</span>}
            </span>
          </Fragment>
        ))}
        <span className={styles.transcribeAskKey}>{t("ai.approval.transcribeThisRun", { defaultValue: "本次" })}</span>
        {ask.sync ? (
          // One plain string comes back: a diarization switch would have no effect.
          <span>
            <span className={styles.transcribeAskVal}>{t("fileTree.transcribeAskSyncPlain")}</span>
            <span className={styles.transcribeAskSub}>{t("fileTree.transcribeAskSyncPlainSub")}</span>
          </span>
        ) : (
          <span>
            <label className={styles.transcribeAskToggle}>
              <input type="checkbox" checked={dia} onChange={(e) => setDia(e.target.checked)} />
              {t("fileTree.transcribeAskDiarization")}
            </label>
            <span className={styles.transcribeAskSub}>{t("fileTree.transcribeAskDiarizationSrc")}</span>
          </span>
        )}
      </div>
      <div className={styles.deleteAskRow}>
        {!refusal && (
          <button className={styles.transcribeAskGo} onClick={() => onConfirm(ask.sync ? false : dia)}>
            {t(ask.sync ? "fileTree.transcribeAskGoSync" : "fileTree.transcribeAskGo")}
          </button>
        )}
        <button className={styles.deleteAskCancel} onClick={onCancel}>{t("common.cancel")}</button>
      </div>
    </div>
  );
}

export const TreeNode = memo(function TreeNode({
  node, depth, parentName,
}: { node: FileNode; depth: number; parentName: string | null }) {
  const { t } = useTranslation();
  const {
    activeFilePath, filterActive, selected, onRowClick, creatingIn,
    renamingPath, openMenu, deleteAsk, confirmDelete, cancelDelete,
    relinkAsk, confirmRelink, cancelRelink,
    transcribeAsk, confirmTranscribe, cancelTranscribe,
    googleSlidesAsk, googleSlidesBusy, onGoogleSlidesClose, onGoogleSlidesUpload,
    onGoogleSlidesRetryOpen, onGoogleSlidesPull, onGoogleSlidesReupload, onGoogleSlidesUnbind,
    draggingPaths, dragOverDir, springPath, cutPaths, docCounts, orphanAssets, pictureDirs,
    onDragStart, onDragEnd, onDragOverDir, onDragLeaveDir, onDropInDir,
  } = useContext(TreeCtx);
  // Expansion is stored per project (projectStore.expandedDirs), not per node:
  // the sidebar's tab transition remounts this tree, so local state would
  // collapse every folder the author opened whenever they looked at another tab.
  // `isDirOpen` owns the default so the rendered tree and the flattened one the
  // selection ranges over cannot disagree about which rows exist.
  const stored = useProjectStore((s) => s.expandedDirs[node.path]);
  const open = filterActive || isDirOpen(stored, depth);
  const setOpen = (next: boolean) =>
    useProjectStore.getState().setDirExpanded(node.path, next);
  const isActive = !node.is_dir && isSamePath(activeFilePath, node.path);
  const isRenaming = renamingPath === node.path;
  const kind = resolveRowKind(node, parentName, pictureDirs);
  const orphan = orphanAssets.has(node.path);
  // 一列两义：分组显示它下面任意深度的 .md 篇数，文档显示后缀标签。
  const docCount = node.is_dir ? (docCounts.get(node.path) ?? 0) : 0;
  const ext = extLabel(node.name, kind);

  // Auto-expand when this folder becomes the target of an inline create
  // (context menu can trigger creates on collapsed folders).
  useEffect(() => {
    if (creatingIn === node.path) {
      useProjectStore.getState().setDirExpanded(node.path, true);
    }
  }, [creatingIn, node.path]);

  const handleClick = (e: MouseEvent) => {
    if (isRenaming) return;
    onRowClick(e, node);
    // A modified click is about building a selection, nothing else: opening a
    // document or toggling a folder on the way would undo what the author is
    // in the middle of assembling.
    if (e.shiftKey || isAdditiveClick(e)) return;
    if (node.is_dir) setOpen(!open);
  };

  const classes = [
    styles.node,
    isActive ? styles.active : "",
    selected.has(node.path) ? styles.selected : "",
    draggingPaths.has(node.path) || cutPaths.has(node.path) ? styles.leaving : "",
    dragOverDir === node.path ? styles.dropTarget : "",
  ].filter(Boolean).join(" ");

  const rightCol = () => {
    if (orphan) {
      return (
        <span className={styles.rightCol} title={t("fileTree.assetsOrphan")}>
          <AlertTriangle size={10} strokeWidth={1.8} />
        </span>
      );
    }
    if (kind === "assets") return <span className={`${styles.rightCol} ${styles.ext}`}>{t("fileTree.assetsLabel")}</span>;
    if (kind === "pictures") return <span className={`${styles.rightCol} ${styles.ext}`}>{t("fileTree.picturesLabel")}</span>;
    if (kind === "note") return <span className={`${styles.rightCol} ${styles.ext}`}>{t("fileTree.noteLabel")}</span>;
    if (node.is_dir) {
      return docCount > 0
        ? <span className={styles.rightCol} title={t("fileTree.dirCount", { count: docCount })}>{docCount}</span>
        : <span className={styles.rightCol} />;
    }
    return ext ? <span className={`${styles.rightCol} ${styles.ext}`}>{ext}</span> : <span className={styles.rightCol} />;
  };

  return (
    <div>
      {isRenaming ? (
        <RenameInput node={node} depth={depth} kind={kind} orphan={orphan} />
      ) : (
        <div
          className={classes}
          style={depthVar(depth)}
          data-path={node.path}
          onClick={handleClick}
          onContextMenu={(e) => openMenu(e, node)}
          draggable
          onDragStart={(e) => onDragStart(e, node)}
          onDragEnd={onDragEnd}
          onDragOver={(e) => onDragOverDir(e, node)}
          onDragLeave={(e) => onDragLeaveDir(e, node)}
          onDrop={(e) => onDropInDir(e, node)}
          role="button"
          tabIndex={-1}
        >
          <span className={styles.chevron}>
            {node.is_dir && (
              <ChevronRight
                size={14}
                strokeWidth={2}
                className={[
                  styles.chevronIcon,
                  open ? styles.open : "",
                  springPath === node.path ? styles.springing : "",
                ].filter(Boolean).join(" ")}
              />
            )}
          </span>
          <RowIcon kind={kind} open={node.is_dir && open} orphan={orphan} />
          <span
            className={[
              styles.label,
              node.is_dir && kind === "folder" ? styles.group : "",
              isSecondary(kind) ? styles.secondary : "",
            ].filter(Boolean).join(" ")}
          >
            {node.is_dir ? node.name : node.name.replace(/\.md$/i, "")}
          </span>
          {rightCol()}
        </div>
      )}

      {/* 删除确认长在**选区最后一行的下面**，而不是树顶：那里正是作者刚才操作的
          地方，而上面那几条赭石竖条就是「删哪几个」的清单。 */}
      {deleteAsk?.afterPath === node.path && (
        <div className={styles.deleteAsk} onClick={(e) => e.stopPropagation()}>
          <div className={styles.deleteAskText}>{deleteAsk.text}</div>
          <div className={styles.deleteAskRow}>
            <button className={styles.deleteAskGo} onClick={confirmDelete}>{t("fileTree.delete")}</button>
            <button className={styles.deleteAskCancel} onClick={cancelDelete}>{t("common.cancel")}</button>
          </div>
        </div>
      )}

      {/* 修复选择器长在失配的那一行下面，和删除确认同一条规矩：手指刚才在哪，
          问题就在哪问。语气是警告不是危险 —— 这是一次修补，不是一次销毁。 */}
      {relinkAsk?.groupPath === node.path && (
        <div className={styles.relinkAsk} onClick={(e) => e.stopPropagation()}>
          <div className={styles.deleteAskText}>
            {t("fileTree.relinkAskText", { name: node.name })}
          </div>
          <div className={styles.relinkChips}>
            {relinkAsk.candidates.map((doc) => (
              <button
                key={doc.path}
                className={styles.relinkChip}
                onClick={() => confirmRelink(doc.path)}
                title={t("fileTree.relinkTo", { name: doc.name.replace(/\.md$/i, "") })}
              >
                {doc.name.replace(/\.md$/i, "")}
              </button>
            ))}
          </div>
          <div className={styles.deleteAskRow}>
            <button className={styles.deleteAskCancel} onClick={cancelRelink}>
              {t("common.cancel")}
            </button>
          </div>
        </div>
      )}

      {/* 转写确认条：同一条规矩，手指在哪就在哪问。它是这组「对文件做一件事」里
          唯一一个上传 + 付费的，所以点下去不直接跑（设计稿 02f 屏 1c）。 */}
      {transcribeAsk?.path === node.path && (
        <TranscribeAskBar ask={transcribeAsk} onConfirm={confirmTranscribe} onCancel={cancelTranscribe} />
      )}

      {googleSlidesAsk?.path === node.path && (
        <GoogleSlidesInlineBar
          ask={googleSlidesAsk}
          busy={googleSlidesBusy}
          onClose={onGoogleSlidesClose}
          onConfirmUpload={onGoogleSlidesUpload}
          onRetryOpen={onGoogleSlidesRetryOpen}
          onConfirmPull={onGoogleSlidesPull}
          onReuploadNew={onGoogleSlidesReupload}
          onUnbind={onGoogleSlidesUnbind}
        />
      )}

      {node.is_dir && open && (
        <div>
          {creatingIn === node.path && <CreateInput depth={depth} />}
          {node.children?.map((child) => (
            <TreeNode key={child.path} node={child} depth={depth + 1} parentName={node.name} />
          ))}
        </div>
      )}
    </div>
  );
});
