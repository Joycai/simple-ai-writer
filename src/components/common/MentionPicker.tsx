/**
 * The `@` mention picker, shared by every composer that has one.
 *
 * Two pieces, because the hosts differ in the part that matters: the hook owns
 * @-detection and text splicing over a controlled value, and the component
 * renders the list. The lore modals wrap a MarkdownTextarea; the chat composer
 * has its own textarea with Enter-to-send and IME handling that must not be
 * wrapped. Sharing the *logic* rather than the whole control is what lets both
 * keep their input behaviour.
 *
 * The list is scoped (设计稿 02i): a chip row on top — 全部 / 条目 / 文档 /
 * 图片 — narrows the candidates to one kind, Tab cycles it, and every fresh
 * `@` starts at 全部. Matching and ranking live in `lib/search/mentionSearch`;
 * `useMentionSearch` runs it for a host and `mentionKeyDown` is the one copy
 * of the keyboard protocol, so the three composers differ only in what they
 * do with a pick. This component only draws. An empty scope still renders the
 * chip row plus one line saying where the hits are — a list that vanished on
 * zero matches left the author unable to see which scope they were in, let
 * alone leave it. No candidates at all is different: then there is nothing to
 * scope, and the picker stays off screen as it always did.
 *
 * Rendered through a portal so the list escapes the modal's overflow context —
 * inside it, the picker is clipped by the panel it is anchored to.
 */
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { AudioLines, FileText, Film, Image as ImageIcon } from "lucide-react";
import { useImageDataUrl } from "../lore/useImageDataUrl";
import { imageToThumbnailDataUrl, isHtmlPath, type ProjectFile } from "../../lib/fs/images";
import { videoMimeOf } from "../../lib/fs/video";
import { mentionSub, type MentionScope, type ScopedKind } from "../../lib/search/mentionSearch";
import { Highlighted } from "./Highlighted";
// The pure vocabulary function, not stores/projectStore's useTerms hook: this
// module's helpers (findMention, mentionKeyDown, useMentionSearch) are imported by node-side
// tests, and a store import would drag appStore's module-scope theme work —
// which touches `document` — into that chain. Same words either way: useTerms
// is appTerms keyed on the app language, which i18n already knows.
import { appTerms } from "../../lib/profile/model";
import styles from "./MentionPicker.module.css";
import { type MentionState, type MentionItem, mentionKey, mentionLabel } from "./mentionEditing";
import { type MentionSearch } from "./mentionSearch";

// ── Thumbnails ───────────────────────────────────────────────────────────────

function FileThumb({ file }: { file: ProjectFile }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (file.kind !== "image") return;
    // Cancellation flag, same as useImageDataUrl: the picker unmounts the
    // moment an item is chosen, and a large image can still be decoding.
    let cancelled = false;
    // Thumbnail tier — this renders at pickerThumb size; a full photo inlined
    // as base64 is megabytes of string for a 24px square (lib/fs/images).
    imageToThumbnailDataUrl(file.path, 96)
      .then((dataUrl) => { if (!cancelled) setUrl(dataUrl); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [file.path, file.kind]);

  if (file.kind !== "image" || !url) {
    return (
      <div className={styles.pickerThumbPlaceholder}>
        {file.kind === "image"
          ? <ImageIcon size={12} />
          : file.kind === "media"
            ? videoMimeOf(file.path) ? <Film size={12} /> : <AudioLines size={12} />
            : <FileText size={12} />}
      </div>
    );
  }
  return <img src={url} className={styles.pickerThumb} alt="" />;
}

function EntityThumb({ avatarPath }: { avatarPath: string | null }) {
  const url = useImageDataUrl(avatarPath);
  if (!url) return <div className={styles.pickerThumbPlaceholder}><FileText size={12} /></div>;
  return <img src={url} className={styles.pickerThumb} alt="" />;
}

// ── The list ─────────────────────────────────────────────────────────────────

interface MentionPickerProps {
  /** Element the list anchors to — the textarea itself (chat, roleplay) or its wrapper (the lore modals). */
  anchorRef: React.RefObject<HTMLElement | null>;
  /** The host's `useMentionState()`: query, scope, the highlighted row, and the chip / dismiss actions. */
  mention: MentionState;
  /** The host's `useMentionSearch(...)`: what the list holds. Render only while `search.open`. */
  search: MentionSearch;
  /** The project root, for a document's group-path line. */
  projectPath: string | null;
  /** Keys already attached; shown dimmed and inert. */
  usedKeys: Set<string>;
  /**
   * Anchor the list above the input instead of below. The chat composer sits at
   * the panel's bottom edge, so above is where the room is — and where the 2b
   * design puts it. The lore modals keep the below-first default: their
   * textareas are mid-modal and a list opening upwards would cover the field
   * being typed in.
   */
  preferAbove?: boolean;
  /**
   * A word about *this composer's* relationship with the row — today
   * 「已常驻」 in the roleplay composer, where an entry the character already
   * carries is still pickable but will not be inlined a second time.
   *
   * A callback rather than a set of keys, so the shared picker learns no
   * vocabulary from any one host: the roleplay drawer, the lore modals and the
   * chat composer all render the same list and mean different things by it.
   */
  noteFor?: (item: MentionItem) => string | null;
  onPick: (item: MentionItem) => void;
}

/**
 * The scopes' names. The chips keep the app's own words — 条目 / 文档 from
 * `appTerms`, the same words the row badges use; only 全部 and 图片 are the
 * picker's. Two spellings because English has them and Chinese does not: a
 * chip is a title («Entries»), the empty line's sentence wants the plain
 * plural («3 in entries»).
 */
function useScopeLabels() {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith("zh");
  const terms = appTerms(isZh);
  const word = (s: MentionScope): string =>
    s === "all" ? t("ai.mention.scopeAll", { defaultValue: "全部" })
      : s === "lore" ? terms.entries
        : s === "text" ? terms.docs
          : t("ai.mention.scopeImage", { defaultValue: "图片" });
  const chip = (s: MentionScope): string => {
    const w = word(s);
    return isZh ? w : w.charAt(0).toUpperCase() + w.slice(1);
  };
  const plain = (s: MentionScope): string => (isZh ? word(s) : word(s).toLowerCase());
  return { t, terms, chip, plain };
}

/**
 * The empty scope's one line: what is missing here, what the other chips
 * hold, and the key that gets there. Three cases — nothing anywhere, nothing
 * here for this query, nothing here at all (a scope emptied by a model
 * change) — each a plain fact, never an instruction to click. Its own
 * component so the tests can render it without the portal around it.
 */
export function EmptyLine({ scope, query, scopes, counts }: {
  scope: MentionScope;
  query: string;
  scopes: readonly MentionScope[];
  counts: Record<ScopedKind, number> | undefined;
}) {
  const { t, plain } = useScopeLabels();
  const here = plain(scope);
  const q = query.trim();
  const others = (["lore", "text", "image"] as const)
    .filter((k) => k !== scope && scopes.includes(k) && (counts?.[k] ?? 0) > 0);
  if (others.length === 0) {
    return q
      ? t("ai.mention.emptyAll", { q, defaultValue: "没有匹配「{{q}}」" })
      : t("ai.mention.emptyScope", { scope: here, defaultValue: "{{scope}}里还没有内容" });
  }
  // Past this point the scope is a narrow one: 全部 with an empty list means
  // nothing matched anywhere, which the branch above has already answered.
  const head = q
    ? t("ai.mention.emptyIn", { scope: here, q, defaultValue: "{{scope}}里没有「{{q}}」" })
    : t("ai.mention.emptyScope", { scope: here, defaultValue: "{{scope}}里还没有内容" });
  // The count is the one thing on this line worth the eye: interpolate a
  // sentinel for {{n}} and put the number back in a <b>. A translation that
  // lost its {{n}} still reads: the whole sentence lands in `before` and the
  // number follows it.
  const SENT = "\u0000";
  const parts = others.map((k) => {
    const n = counts?.[k] ?? 0;
    const text = t(
      k === "lore" ? "ai.mention.countLore" : k === "text" ? "ai.mention.countText" : "ai.mention.countImage",
      { scope: plain(k), n: SENT, defaultValue: k === "lore" ? "{{scope}}里有 {{n}} 条" : k === "text" ? "{{scope}}里有 {{n}} 篇" : "{{scope}}里有 {{n}} 张" },
    );
    const [before, after] = text.split(SENT);
    return <span key={k}>{" · "}{before}<b>{n}</b>{after ?? ""}</span>;
  });
  return (
    <>
      {head}
      {parts}
      {" · "}<i>Tab</i> {t("ai.mention.switchOver", { defaultValue: "切过去" })}
    </>
  );
}

export function MentionPicker({
  anchorRef, mention, search, projectPath, usedKeys, preferAbove = false, noteFor, onPick,
}: MentionPickerProps) {
  const { items, hits, scopes, counts } = search;
  const { scope, query, active: activeIndex, setScope, close: onDismiss } = mention;
  const { t, terms, chip } = useScopeLabels();
  const [style, setStyle] = useState<React.CSSProperties>({});
  const listRef = useRef<HTMLDivElement>(null);
  const rowsRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef<HTMLButtonElement>(null);

  // Keep the keyboard highlight in view — the list scrolls at 10 items.
  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);
  // A new scope is a new list: back to its top, whatever the old one had
  // scrolled to (the highlight index is already 0 and would not move it).
  useEffect(() => {
    if (rowsRef.current) rowsRef.current.scrollTop = 0;
  }, [scope]);

  // Below the anchor by default, flipping above when the viewport is short on
  // room; `preferAbove` swaps the roles and falls back below the same way.
  useEffect(() => {
    const el = anchorRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const height = Math.min(240, window.innerHeight * 0.4);
    const above = { bottom: window.innerHeight - r.top + 4, left: r.left, width: r.width };
    const below = { top: r.bottom + 4, left: r.left, width: r.width };
    if (preferAbove) {
      const spaceAbove = r.top - 8;
      setStyle(spaceAbove >= height ? above : below);
    } else {
      const spaceBelow = window.innerHeight - r.bottom - 8;
      setStyle(spaceBelow >= height ? below : above);
    }
  }, [anchorRef, items.length, preferAbove]);

  // Outside click closes — but a click inside the list is a selection.
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      const target = e.target as Node;
      if (anchorRef.current?.contains(target) || listRef.current?.contains(target)) return;
      onDismiss();
    };
    document.addEventListener("mousedown", handler, true);
    return () => document.removeEventListener("mousedown", handler, true);
  }, [anchorRef, onDismiss]);

  return createPortal(
    <div ref={listRef} className={styles.picker} style={{ position: "fixed", zIndex: 500, ...style }}>
      <div className={styles.scopes}>
        {scopes.map((s) => (
          <button
            key={s}
            type="button"
            className={`${styles.scope} ${s === scope ? styles.scopeOn : ""}`}
            // mousedown, not click, and prevented: the textarea keeps focus and
            // its caret, the same reason the rows do it.
            onMouseDown={(e) => { e.preventDefault(); setScope(s); }}
          >
            {chip(s)}
          </button>
        ))}
        <span className={styles.scopeHint}><b>Tab</b> {t("ai.mention.tabHint", { defaultValue: "切档" })}</span>
      </div>
      <div ref={rowsRef} className={styles.list}>
      {items.length === 0 && <div className={styles.empty}><EmptyLine scope={scope} query={query} scopes={scopes} counts={counts} /></div>}
      {items.map((item, i) => {
        const key = mentionKey(item);
        const used = usedKeys.has(key);
        const isActive = i === activeIndex;
        const hit = hits.get(i);
        // Second line: a document's group, or — for an entry found by one of
        // its aliases — that alias, else a name with no visible match would
        // look like a wrong answer.
        const sub = hit?.alias ?? mentionSub(item, projectPath);
        const subRanges = hit?.alias ? hit.aliasRanges : hit?.sub;
        return (
          <button
            key={key}
            ref={isActive ? activeRef : undefined}
            className={`${styles.pickerItem} ${used ? styles.pickerItemUsed : ""} ${isActive ? styles.pickerItemActive : ""}`}
            // mousedown, not click: the textarea must not lose focus (and with
            // it the caret) before the mention is spliced in.
            onMouseDown={(e) => { e.preventDefault(); onPick(item); }}
          >
            {item.type === "lore"
              ? <EntityThumb avatarPath={item.entity.avatarPath} />
              : <FileThumb file={item.file} />}
            <span className={styles.pickerText}>
              <span className={styles.pickerName}><Highlighted text={mentionLabel(item)} ranges={hit?.label} /></span>
              {/* A document's group: two chapters with one name are told apart
                  here, and a hit on the group path is shown where it landed. */}
              {sub && <span className={styles.pickerSub}><Highlighted text={sub} ranges={subRanges} /></span>}
            </span>
            {noteFor?.(item) && <span className={styles.pickerNote}>{noteFor(item)}</span>}
            {/* Lore keeps its category verbatim — that is the author's own
                vocabulary. File kinds are ours and get the workspace's words:
                terms.doc rather than 章节, because the workspace is a free file
                manager with no chapter model to classify against. */}
            <span className={styles.pickerBadge}>
              {item.type === "lore"
                ? item.entity.category
                : item.file.kind === "image"
                  ? t("ai.mention.badgeImage", { defaultValue: "图片" })
                : item.file.kind === "media" && videoMimeOf(item.file.path)
                  ? t("ai.mention.badgeVideo", { defaultValue: "视频" })
                : item.file.kind === "media"
                  ? t("ai.mention.badgeMedia", { defaultValue: "音频" })
                  // HTML files are read as text like any other, but calling one
                  // 文档 in a list beside the chapters hides the one thing that
                  // distinguishes it — it is the page, not prose about it.
                  : isHtmlPath(item.file.path)
                    ? "HTML"
                    : terms.doc}
            </span>
          </button>
        );
      })}
      </div>
    </div>,
    document.body,
  );
}

export {
  type MentionItem,
  mentionKey,
  findMention,
  type MentionState,
  type MentionCore,
  syncMention,
  spliceMention,
  editRange,
  shiftCore,
  shiftClaims,
  moveClaims,
  afterAccept,
  trackClaims,
  claimOf,
  caretThrough,
  type TextSelection,
  selectionOf,
  landSelection,
  selectionThrough,
  acceptPick,
} from "./mentionEditing";

export { useKeptSelection, useMentionReads, useMentionState, useOwnDraft } from "./useMentionEditing";

export { type MentionSearch, useMentionSearch, mentionKeyDown } from "./mentionSearch";
