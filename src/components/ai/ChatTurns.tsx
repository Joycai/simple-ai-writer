import { memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, FolderOpen } from "lucide-react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { ImageLightbox } from "../common/ImageLightbox";
import type { SnippetSave } from "./SnippetSaveMenu";
import { renderMarkdown } from "../../lib/fs/markdown";
import { imageToThumbnailDataUrl } from "../../lib/fs/images";
import { chatImageSource } from "../../lib/agent/chatImages";
import { useImageThumbnails } from "../lore/useImageDataUrl";
import { useProjectStore } from "../../stores/projectStore";
import { useAgentStore, type ChatTurn } from "../../stores/agentStore";
import { AgentLog } from "./AgentLog";
import type { AgentEvent } from "../../lib/agent/events";
import type { TurnExport } from "../../lib/agent/chatSession";
import { baseName, projectRelative as projectRel, toPosixPath } from "../../lib/paths";
import { ChatUserText } from "./ChatUserText";
import { handoffFailed, WorkOrder, WriterGutter, WriterUnavailable, type TurnHandoff } from "./WriterTurn";
import writer from "./WriterTurn.module.css";
import styles from "./AgentChat.module.css";

function formatTime(at: number): string {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** Compact token count: 200000 → "200k", 3244 → "3.2k". */



/**
 * A turn's pictures, as a row of thumbnails. Shared by both turn kinds: the
 * assistant's are ones it drew, the author's are ones they attached, and there
 * is no reason for a picture in a conversation to look like two different
 * things depending on who put it there. Click opens the full-resolution
 * picture in a zoomable preview (reaching the file on disk lives in that
 * preview's toolbar).
 */
function TurnImages({ paths, align }: { paths?: string[]; align?: "start" | "end" }) {
  const { t } = useTranslation();
  // Thumbnails, not full resolution — a generated picture can be several
  // megabytes (DashScope's wan models return up to 4096×4096), which both
  // wastes memory and can silently fail to render at all as an oversized
  // `<img src="data:...">`. The preview reads the file at full size on demand.
  const urls = useImageThumbnails(paths ?? []);
  const [preview, setPreview] = useState<string | null>(null);
  if (!paths?.length) return null;
  return (
    <div className={styles.turnImages} style={align === "end" ? { justifyContent: "flex-end" } : undefined}>
      {paths.map((path) => (
        <button
          key={path}
          className={styles.turnImage}
          onClick={() => setPreview(path)}
          title={t("ai.chat.previewImage")}
        >
          {urls[path] ? <img src={urls[path]} alt="" /> : <span className={styles.turnImageLoading} />}
        </button>
      ))}
      {preview && <ImageLightbox path={preview} onClose={() => setPreview(null)} />}
    </div>
  );
}

/**
 * 「在文件浏览器中显示」和它的失败。卡片是聊天记录里的一张存根，文件多半在那之后
 * 被挪走或删掉过——这正是 reveal 最常失败的情形，所以失败写成卡里紧挨路径的一行，
 * 不褪，直到下一次点。
 *
 * 它是这张卡上唯一用危险色的东西，和下面「没有红色」那条不冲突：那条说的是卡对
 * **文件**的陈述（降级不是错误）；这一行说的是作者刚点的那个动作失败了。
 */
function ExportReveal({ path }: { path: string }) {
  const { t } = useTranslation();
  const [error, setError] = useState<string | null>(null);
  const reveal = () => {
    setError(null);
    revealItemInDir(path).catch((e) => {
      console.error("[AgentChat] reveal export failed:", e);
      setError(`${t("fileTree.revealFailed", { name: baseName(path) })} ${e instanceof Error ? e.message : String(e)}`);
    });
  };
  return (
    <>
      <button className={styles.exportReveal} onClick={reveal}>
        <FolderOpen size={11} />
        {t("ai.chat.export.reveal")}
      </button>
      {error && <div className={styles.exportRevealError} role="alert">{error}</div>}
    </>
  );
}

/**
 * 一次导出的回执（设计稿 05f 屏 1k）。
 *
 * 它答的是四件事：落盘了、落在哪、按哪套格式排的、有没有东西没能原样带过去。
 * 前三件助手也会在正文里说一遍，但第四件它历来说不准——降级是转换器数出来的，
 * 不是模型看出来的，所以这张卡由**批准那一步**填，和图片同一条约定。
 *
 * 语气全在这里：绿勾和降级清单同处一张卡而不互相否定。没有红色、没有感叹号、
 * 没有「警告」——文件是对的，只是有几处东西换了形式，作者需要知道但不需要被拦住。
 */
function TurnExports({ items }: { items?: TurnExport[] }) {
  const { t } = useTranslation();
  const projectPath = useProjectStore((s) => s.projectPath);
  if (!items?.length) return null;
  return (
    <>
      {items.map((x, i) => (
        <div key={`${x.path}-${i}`} className={styles.exportCard}>
          <div className={styles.exportHead}>
            <Check size={13} className={styles.exportTick} />
            <span className={styles.exportTitle}>{t("ai.chat.export.title")}</span>
            <span className={styles.exportMeta}>
              {t("ai.chat.export.meta", { n: x.blocks, s: (x.ms / 1000).toFixed(1) })}
            </span>
          </div>
          <div className={styles.exportPathRow}>
            <span className={styles.exportPath}>
              {(projectPath ? projectRel(projectPath, x.path) : null) ?? toPosixPath(x.path)}
            </span>
            <ExportReveal path={x.path} />
          </div>
          <div className={styles.exportFormat}>
            {t("ai.chat.export.format", { line: x.formatLine })}
            {x.degraded.length === 0 && ` · ${t("ai.chat.export.clean")}`}
          </div>
          {x.degraded.length > 0 && (
            <div className={styles.exportDegraded}>
              <div className={styles.exportDegradedHead}>
                {t("ai.chat.export.degradedHead", { n: x.degraded.length })}
              </div>
              {x.degraded.map((d) => (
                <div key={d} className={styles.exportDegradedItem}>
                  <span className={styles.exportDegradedMark} />
                  {d}
                </div>
              ))}
              <div className={styles.exportDegradedNote}>{t("ai.chat.export.degradedNote")}</div>
            </div>
          )}
        </div>
      ))}
    </>
  );
}

/**
 * memo: the transcript re-renders on every streamed flush (the turns array is
 * rebuilt per store write), but only the *patched* turn gets a new object —
 * every earlier turn keeps its identity, so memoized turns skip entirely and
 * a stream only ever re-renders the one turn it is writing into.
 */
export const UserTurn = memo(function UserTurn({ turn, onCtx, onRewind, confirm, doomed }: {
  turn: ChatTurn;
  onCtx: SnippetSave["onMessageContextMenu"];
  /**
   * 回到这里重说 — given only for a question that can be rewound to, and only
   * while nothing is running. Takes the id (rather than closing over it) so the
   * same callback serves every turn and the memo above keeps holding.
   */
  onRewind?: (turnId: string) => void;
  /** The rewind confirm, when this is the question being rewound to. */
  confirm?: React.ReactNode;
  /** This turn would go with the pending rewind: dimmed, so "N exchanges" is visible. */
  doomed?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div
      className={`${styles.userBlock} ${doomed ? styles.turnDoomed : ""}`}
      onContextMenu={(e) => onCtx(e, turn.text)}
    >
      {turn.quote && (
        <div className={styles.quote}>
          <div className={styles.quoteLabel}>
            {t("ai.chat.quotedSelection", { defaultValue: "引用选区" })}
          </div>
          <div className={styles.quoteBody}>{turn.quote}</div>
        </div>
      )}
      {/* A picture sent on its own has no words: no empty bubble above it. */}
      {turn.text && <div className={styles.userTurn}><ChatUserText text={turn.text} /></div>}
      {/* Below the words, unlike an assistant turn's pictures: there the
          prose is a caption for the image, here it is the instruction
          the image came with. */}
      <TurnImages paths={turn.images} align="end" />
      <div className={styles.turnFoot}>
        {/* Hover-revealed: it is an undo, and an undo should not stand with
            its hand up on every line of the transcript. */}
        {onRewind && (
          <button type="button" className={styles.rewindBtn} onClick={() => onRewind(turn.id)}>
            {t("ai.chat.rewindHere", { defaultValue: "回到这里重说" })}
          </button>
        )}
        <span className={styles.turnAuthor}>{t("ai.chat.authorMe", { defaultValue: "我" })}</span>
        <span className={styles.turnTime}>{formatTime(turn.at)}</span>
      </div>
      {confirm}
    </div>
  );
});

/**
 * Same memo contract as {@link UserTurn} — props are the turn's own fields.
 *
 * "Own fields" is load-bearing, not descriptive: the parent re-renders on every
 * streamed chunk, so anything passed here that is freshly allocated per render
 * — an inline arrow, a wrapper object — re-renders the entire transcript per
 * chunk and silently turns this memo into a no-op. Hence the handoff arriving
 * as its two stable events rather than as a `TurnHandoff`, and the three
 * callbacks being `useCallback`'d up there.
 */
export const AssistantTurn = memo(function AssistantTurn({
  chatKey, turnId, text, log, images, exports, isLive, doomed, onRetry, onCtx, handoffOpen, handoffDone, firstHandoff,
  degradedOrdinal, onDisableWriter, onOpenSettings, onChangeModel,
}: {
  /** Which conversation and turn this is — strings, so the memo holds. */
  chatKey: string;
  turnId: string;
  text: string;
  log: AgentEvent[];
  images?: string[];
  /** Files this turn exported. Written by the approval, like `images`. */
  exports?: TurnExport[];
  isLive: boolean;
  /** Would go with the pending rewind — see UserTurn. */
  doomed?: boolean;
  onRetry?: () => void;
  onCtx: SnippetSave["onMessageContextMenu"];
  /** This turn's handoff events, when the writer produced its text. */
  handoffOpen: TurnHandoff["open"] | null;
  handoffDone: TurnHandoff["done"] | null;
  /** True on the session's first handoff — the one turn that spells the name out. */
  firstHandoff: boolean;
  degradedOrdinal: number;
  onDisableWriter: () => void;
  onOpenSettings: () => void;
  /** 降级说明里唯一可点的东西：换掉**助手**的模型，不是写手的。 */
  onChangeModel: () => void;
}) {
  const { t } = useTranslation();
  // Reassembled here so the wrapper is allocated once per *actual* change
  // rather than once per chunk — see the memo note above.
  const handoff = useMemo<TurnHandoff | null>(
    () => (handoffOpen ? { open: handoffOpen, ...(handoffDone ? { done: handoffDone } : {}) } : null),
    [handoffOpen, handoffDone],
  );
  const failed = handoff ? handoffFailed(handoff) : false;
  const runStart = log.find((e): e is Extract<AgentEvent, { kind: "run-start" }> => e.kind === "run-start");
  const modelLabel = runStart?.modelName ?? "";
  const startedAt = runStart?.at ?? log[0]?.at;

  return (
    <div
      className={`${styles.assistantTurn} ${handoff ? writer.turn : ""} ${doomed ? styles.turnDoomed : ""}`}
      onContextMenu={(e) => onCtx(e, text)}
    >
      {(modelLabel || startedAt != null) && (
        <div className={styles.assistantHead}>
          {modelLabel && <span className={styles.turnAuthor}>{modelLabel}</span>}
          {startedAt != null && <span className={styles.turnTime}>{formatTime(startedAt)}</span>}
        </div>
      )}
      <div className={styles.turnContent}>
        {log.length > 0 && (
          <AgentLog
            log={log}
            isRunning={isLive}
            compact
            liveOutputText={isLive ? text : undefined}
            onRetry={onRetry}
            onUndo={(ids) => useAgentStore.getState().undoTurnWrites(chatKey, turnId, ids)}
          />
        )}
        {/* Pictures this turn produced, above the prose: the assistant's text
            is a caption for them, and reading the caption first is backwards. */}
        <TurnImages paths={images} />
        {!handoff && (text ? (
          <AssistantBody text={text} />
        ) : (
          // Only until the log exists. Once it does, its in-flight round is
          // already a 思考中 line carrying the round count — a second one right
          // below it says nothing more and reads as two things happening.
          isLive && log.length === 0 && (
            <div className={styles.thinking}>
              <span className={styles.thinkingSpinner} />
              {t("ai.chat.thinking")}
            </div>
          )
        ))}
        {/* 导出回执在正文**之后**：助手先说它做了什么，回执确认它落在哪、有没有
            折损。图片反过来（正文是图的说明），所以两者不共用位置。 */}
        <TurnExports items={exports} />
        {/* The writer could not run: an app notice, not a reply. It gets no
            gutter and no rule — nothing was authored, so there is no boundary
            to mark. See lib/agent/runtime, which deliberately leaves the turn's
            text empty rather than putting app prose in the reading column. */}
        {failed && (
          <WriterUnavailable
            reason={handoff!.done!.error!}
            onOpenSettings={onOpenSettings}
            onDisable={onDisableWriter}
          />
        )}
      </div>

      {handoff && !failed && (
        <div className={styles.writerSplit}>
          <WriterGutter degraded={handoff.open.degraded} />
          <div className={writer.body}>
            <WorkOrder
              handoff={handoff}
              first={firstHandoff}
              degradedOrdinal={degradedOrdinal}
              onChangeModel={onChangeModel}
            />
            {text && <AssistantBody text={text} className={writer.prose} />}
          </div>
        </div>
      )}
    </div>
  );
});

/**
 * How wide a picture in a reply is decoded, in pixels of its longest side.
 *
 * Thumbnails rather than the file's own pixels, for the reason {@link
 * TurnImages} gives: a generated picture can be 4096², which WebKit silently
 * refuses to decode as a `data:` URI past a certain size — and this column is
 * a few hundred CSS pixels wide. Larger than TurnImages' tiles, since this one
 * renders at the full width of the column rather than as a strip of tiles.
 */
const BODY_IMAGE_MAX_DIM = 640;

/**
 * The assistant's prose, with any picture it embedded actually shown.
 *
 * A markdown `![](…)` in a reply is the one image link in the app that comes
 * from the *model* rather than from a file the author is editing, which is why
 * this cannot just be `dangerouslySetInnerHTML` (as it was — and every such
 * picture rendered as the webview's broken-image glyph):
 *
 * - The webview cannot load a filesystem path at all — `img-src` allows only
 *   `'self' data: blob: ai-writer-asset:`, and the app stopped emitting that
 *   protocol itself (see lib/lore/entity.ts). So the bytes are read off disk
 *   and inlined, the same as `Preview` and `MarkdownPreview` already do.
 * - Which folder a link is relative to, and which are refused outright, is
 *   `lib/agent/chatImages` — the policy is model-facing, so it is pure and
 *   tested rather than inlined here.
 *
 * Both prose columns of a turn render through here — the assistant's own, and
 * the writer's when the turn was handed off. `className` is the only thing that
 * differs: it is the same markdown from the same run, and a picture in it is
 * the same picture.
 */
function AssistantBody({ text, className }: { text: string; className?: string }) {
  const projectPath = useProjectStore((s) => s.projectPath);
  const ref = useRef<HTMLDivElement>(null);

  /**
   * Decoded pictures by absolute path — the value once it has landed, or the
   * in-flight read that will produce it. A live turn rebuilds this DOM on
   * every streamed chunk, so without it each chunk re-read and re-encoded
   * every picture already on screen, and each one blinked out while it did.
   *
   * A landed value is kept for the life of the turn, with no staleness check,
   * because nothing this app writes can invalidate one: every generated
   * picture goes through `uniqueAssetName` (lib/image/assets), so it lands on a
   * path that was free — the bytes under a path the chat has already rendered
   * never change. A *failed* read is forgotten instead, and that asymmetry is
   * the point: the file may not exist yet.
   */
  const decoded = useRef(new Map<string, string | Promise<string>>());
  const cachedFor = useRef(projectPath);

  // Layout, not passive: this writes the DOM the render it belongs to was
  // supposed to produce. As a `useEffect` it lands after paint, so every
  // streamed chunk paints the *previous* chunk's prose first and the text
  // visibly trails the stream by a frame.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;

    // A path only means anything relative to a project. Replaced rather than
    // `.clear()`ed, and reset in here rather than in an effect of its own:
    // a read still in flight resolves into the map it started in (now
    // unreachable) instead of seeding the new project's cache with the old
    // project's path, and one effect cannot run in the wrong order against
    // itself.
    if (cachedFor.current !== projectPath) {
      decoded.current = new Map();
      cachedFor.current = projectPath;
    }
    const cache = decoded.current;

    el.innerHTML = renderMarkdown(text);

    el.querySelectorAll<HTMLImageElement>("img").forEach((img) => {
      const raw = img.getAttribute("src") ?? "";
      const src = chatImageSource(projectPath ?? "", raw);
      if (src.kind === "skip") return;
      if (src.kind === "refuse") { markBroken(img, raw); return; }

      const hit = cache.get(src.path);
      if (typeof hit === "string") { img.src = hit; return; }
      // The `src` the renderer wrote is a path this webview cannot load. Drop
      // it now, or the browser spends the wait showing its own broken-image
      // icon — which is exactly what this whole component is here to stop.
      img.removeAttribute("src");
      img.setAttribute("data-loading", "true");

      const pending = hit ?? imageToThumbnailDataUrl(src.path, BODY_IMAGE_MAX_DIM)
        .then((url) => { cache.set(src.path, url); return url; });
      if (!hit) cache.set(src.path, pending);
      pending
        .then((url) => { img.removeAttribute("data-loading"); img.src = url; })
        .catch(() => {
          // Forgotten rather than remembered as broken: the file may be about
          // to be written by a tool call in this very run.
          cache.delete(src.path);
          markBroken(img, raw);
        });
    });
  }, [text, projectPath]);

  return (
    <div
      ref={ref}
      data-md-content
      className={className ? `${styles.assistantBody} ${className}` : styles.assistantBody}
    />
  );
}

/** Mark a picture that isn't coming, and say which one it was. */
function markBroken(img: HTMLImageElement, raw: string) {
  img.removeAttribute("src");
  img.removeAttribute("data-loading");
  // The alt text is what the CSS prints inside the box, and a bare `![](…)`
  // carries none — a blank dashed rectangle is not a diagnosis, the path is.
  if (!img.getAttribute("alt")) img.setAttribute("alt", raw);
  img.setAttribute("data-broken", "true");
}
