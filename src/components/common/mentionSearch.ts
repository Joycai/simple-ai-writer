import { useMemo } from "react";
import {
  availableScopes,
  countByScope,
  hasHits,
  searchMentions,
  type MentionHit,
  type MentionScope,
  type ScopedKind,
} from "../../lib/search/mentionSearch";
import { type MentionItem, type MentionState } from "./mentionEditing";

// ── Search and keys, shared by the hosts ─────────────────────────────────────

/** What `useMentionSearch` hands a host: the picker's whole input for one keystroke. */
export interface MentionSearch {
  /**
   * The picker is on screen: a mention is open *and* the host has something
   * to offer. With no candidates at all there is nothing to scope — the
   * picker stays off and the keys fall through, as before it learned to
   * stay open on an empty scope.
   */
  open: boolean;
  /** Chips on offer — `availableScopes(candidates)`; empty while off screen. */
  scopes: readonly MentionScope[];
  /** Already scoped, ranked and cut. */
  items: MentionItem[];
  /** Where each shown row matched, by index; empty for an empty query. */
  hits: ReadonlyMap<number, MentionHit>;
  /**
   * Hits per kind for this query, ignoring the scope — what the *other* chips
   * would show. Only an empty list reads it — the empty line, the Enter
   * rule, and Tab skipping empty chips — so it is computed only then.
   */
  counts: Record<ScopedKind, number> | undefined;
}

const NO_ITEMS: MentionItem[] = [];
const NO_HITS: ReadonlyMap<number, MentionHit> = new Map();

/**
 * Run the search for a host's candidates. One place, so the three composers
 * cannot drift on *what* the list holds; nothing is computed while the picker
 * is off screen — the candidates change on every lore write and file-tree
 * refresh, and re-scoring them for a list nobody sees is pure waste.
 */
export function useMentionSearch(
  candidates: readonly MentionItem[],
  mention: MentionState,
  projectPath: string | null,
): MentionSearch {
  const open = mention.open && candidates.length > 0;
  const { query, scope } = mention;
  const scopes = useMemo(() => (open ? availableScopes(candidates) : []), [open, candidates]);
  const result = useMemo(
    () => (open ? searchMentions(candidates, query, scope, projectPath) : null),
    [open, candidates, query, scope, projectPath],
  );
  const items = result?.items ?? NO_ITEMS;
  const counts = useMemo(
    () => (open && items.length === 0 ? countByScope(candidates, query, projectPath) : undefined),
    [open, candidates, query, projectPath, items.length],
  );
  return { open, scopes, items, hits: result?.hits ?? NO_HITS, counts };
}

/** The fields of a keyboard event this reads — a React event, or a test's literal. */
interface KeyEventLike {
  key: string;
  shiftKey: boolean;
  preventDefault: () => void;
}

/**
 * The picker's share of a host's keydown — the one copy of the protocol.
 * Returns true when the key was the picker's and the host should stop; false
 * when it falls through to the host's own handling, Enter-to-send included.
 *
 * - Off screen → nothing claimed.
 * - Esc closes, mid-composition or not: it always did, and a chat host would
 *   otherwise read the same Esc as 「stop the run」.
 * - While an IME owns the keys (`composing` — pass `useImeGuard().isComposing(e)`,
 *   not a bare composition flag; lib/ime says why), the rest is left alone: a
 *   pinyin Enter commits letters, not a row.
 * - Tab / Shift+Tab cycle the scope, as ⌘K does — and from an empty list they
 *   skip chips that are empty too, so the line's «Tab 切过去» is one press;
 *   ↑ / ↓ move; Enter alone picks (设计稿 02i 1z §1).
 * - Enter on an empty list is swallowed only while another scope has the hit —
 *   sending now would send a half-formed mention. With nothing anywhere the
 *   `@` is probably just an `@`, and Enter goes through to the host.
 */
export function mentionKeyDown(
  e: KeyEventLike,
  mention: Pick<MentionState, "active" | "close" | "move" | "cycleScope">,
  search: MentionSearch,
  composing: boolean,
  onPick: (item: MentionItem) => void,
): boolean {
  if (!search.open) return false;
  if (e.key === "Escape") { e.preventDefault(); mention.close(); return true; }
  if (composing) return false;
  const { items, scopes, counts } = search;
  if (e.key === "Tab") {
    e.preventDefault();
    mention.cycleScope(scopes, e.shiftKey ? -1 : 1, items.length === 0 ? counts : undefined);
    return true;
  }
  if (e.key === "ArrowDown") { e.preventDefault(); mention.move(1, items.length); return true; }
  if (e.key === "ArrowUp") { e.preventDefault(); mention.move(-1, items.length); return true; }
  if (e.key === "Enter" && !e.shiftKey) {
    if (items.length > 0) { e.preventDefault(); onPick(items[mention.active] ?? items[0]); return true; }
    if (counts && hasHits(counts)) { e.preventDefault(); return true; }
  }
  return false;
}
