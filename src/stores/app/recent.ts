import {
  deletePref,
  LORE_SCOPE_PREFIX,
  PINNED_LORE_PREFIX,
  prunePrefsWithPrefix,
  WRITE_BOOKMARKS_PREFIX,
  writePref,
  writePrefMerged,
} from "../../lib/prefs";
import { useBookmarkStore } from "../bookmarkStore";
import {
  capRecentProjects,
  isProjectPinned,
  mergeOpenedAt,
  mergePinnedProjects,
  mergeRecentProjects,
  pruneOpenedAt,
} from "../../lib/recentProjects";
import { isSamePath, toPosixPath } from "../../lib/paths";
import type { StoreApi } from "zustand";
import type { AppState } from "../appStore";
import { RECENT_PROJECTS_KEY, PINNED_PROJECTS_KEY, OPENED_AT_KEY, PIN_HINT_KEY } from "./preferences";

export function recentActions(set: StoreApi<AppState>["setState"], get: () => AppState): Pick<AppState,
  | "addRecentProject" | "pinProject" | "unpinProject" | "removeRecentProject" | "clearRecentProjects"
  | "restoreRecentProjects" | "collectUnlistedProjectPrefs"
> {
  return {
    addRecentProject: (path) => {
      set((state) => {
        const pinned = state.pinnedProjects;
        const next = capRecentProjects(
          [path, ...state.recentProjects.filter((p) => !isSamePath(p, path))],
          pinned,
        );
        // Merged, not overwritten: another instance may have opened *its*
        // project since this one hydrated, and saving our snapshot plainly
        // would evict that entry (see lib/recentProjects). The merge is given
        // our pin set for the same reason the cap above is — a union trimmed
        // without it would evict a pinned project.
        writePrefMerged(RECENT_PROJECTS_KEY, JSON.stringify(next), (db, ours) =>
          mergeRecentProjects(db, ours, pinned));
        // Merged too, and "later wins" there: the other instance may have opened
        // its own project since we hydrated, and its stamp is the newer fact.
        const projectOpenedAt = { ...state.projectOpenedAt, [toPosixPath(path)]: Date.now() };
        writePrefMerged(OPENED_AT_KEY, JSON.stringify(projectOpenedAt), mergeOpenedAt);
        return { recentProjects: next, projectOpenedAt };
      });
    },

    /**
     * Pin a project: it stops being evictable and stops being cleared.
     *
     * Merged like `addRecentProject` — a pin made in another instance must not
     * be dropped by this one saving its snapshot.
     */
    pinProject: (path) => {
      set((state) => {
        if (isProjectPinned(state.pinnedProjects, path)) return {};
        // Appended, not prepended: a new pin lands at the end of 「已固定」 so the
        // rows already there do not shift under the author's cursor (设计稿 01a
        // 屏 1b: the row slides to the section's last place).
        const pinnedProjects = [...state.pinnedProjects, path];
        writePrefMerged(PINNED_PROJECTS_KEY, JSON.stringify(pinnedProjects), mergePinnedProjects);
        if (!state.pinHintDone) writePref(PIN_HINT_KEY, "1");
        return { pinnedProjects, pinHintDone: true };
      });
    },

    /**
     * Release a pin. Overwritten rather than merged, exactly like
     * `removeRecentProject`: a merge would hand the pin straight back from the
     * other instance's copy.
     *
     * Dropping the pin puts the entry back under the cap, so the list can now
     * be over it — re-cap here rather than waiting for the next open, or the
     * eleventh unpinned project would sit there until something else evicted it.
     */
    unpinProject: (path) => {
      set((state) => {
        if (!isProjectPinned(state.pinnedProjects, path)) return {};
        const pinnedProjects = state.pinnedProjects.filter((p) => !isSamePath(p, path));
        writePref(PINNED_PROJECTS_KEY, JSON.stringify(pinnedProjects));
        const recentProjects = capRecentProjects(state.recentProjects, pinnedProjects);
        if (recentProjects.length !== state.recentProjects.length) {
          writePrefMerged(RECENT_PROJECTS_KEY, JSON.stringify(recentProjects), (db, ours) =>
            mergeRecentProjects(db, ours, pinnedProjects));
        }
        return { pinnedProjects, recentProjects };
      });
    },

    // Dropping a project from the list also releases the preferences keyed to
    // its path. Nothing used to: `ai:pinnedLore:<path>` accumulated a row per
    // project ever opened, and even "clear the list" left every one of them
    // behind. `lib/prefs` sweeps the leftovers at startup as a backstop, but
    // collecting here is what keeps them from accruing in the first place —
    // this is the moment the app learns a project is gone.
    removeRecentProject: (path) => {
      set((state) => {
        const next = state.recentProjects.filter((p) => !isSamePath(p, path));
        writePref(RECENT_PROJECTS_KEY, JSON.stringify(next));
        // ✕ means "forget this project", so it releases the pin too. Leaving it
        // would keep the row on screen — the pinned group is drawn from the pin
        // row, not from the recents (see lib/recentProjects → splitProjects).
        const pinnedProjects = state.pinnedProjects.filter((p) => !isSamePath(p, path));
        if (pinnedProjects.length !== state.pinnedProjects.length) {
          writePref(PINNED_PROJECTS_KEY, JSON.stringify(pinnedProjects));
        }
        prunePrefsWithPrefix(PINNED_LORE_PREFIX, (p) => !isSamePath(p, path));
        prunePrefsWithPrefix(LORE_SCOPE_PREFIX, (p) => !isSamePath(p, path));
        prunePrefsWithPrefix(WRITE_BOOKMARKS_PREFIX, (p) => !isSamePath(p, path));
        useBookmarkStore.getState().evictProject(path);
        const projectOpenedAt = pruneOpenedAt(state.projectOpenedAt, [...next, ...pinnedProjects]);
        writePref(OPENED_AT_KEY, JSON.stringify(projectOpenedAt));
        return { recentProjects: next, pinnedProjects, projectOpenedAt };
      });
    },

    // 清空 keeps the pinned projects — that is what the pin is for. The pin row
    // itself is untouched; only the unpinned recents go.
    clearRecentProjects: () => {
      const state = get();
      const previous = state.recentProjects;
      const next = previous.filter((p) => isProjectPinned(state.pinnedProjects, p));
      if (next.length === previous.length) return [];
      if (next.length === 0) deletePref(RECENT_PROJECTS_KEY);
      else writePref(RECENT_PROJECTS_KEY, JSON.stringify(next));
      set({ recentProjects: next });
      return previous;
    },

    restoreRecentProjects: (previous) => {
      set((state) => {
        const pinned = state.pinnedProjects;
        const recentProjects = capRecentProjects(previous, pinned);
        writePrefMerged(RECENT_PROJECTS_KEY, JSON.stringify(recentProjects), (db, ours) =>
          mergeRecentProjects(db, ours, pinned));
        return { recentProjects };
      });
    },

    collectUnlistedProjectPrefs: () => {
      const { recentProjects, pinnedProjects, projectOpenedAt } = get();
      const listed = [...recentProjects, ...pinnedProjects];
      const keep = (p: string) => listed.some((q) => isSamePath(q, p));
      prunePrefsWithPrefix(PINNED_LORE_PREFIX, keep);
      prunePrefsWithPrefix(LORE_SCOPE_PREFIX, keep);
      prunePrefsWithPrefix(WRITE_BOOKMARKS_PREFIX, keep);
      useBookmarkStore.getState().evictUnlisted(listed);
      const next = pruneOpenedAt(projectOpenedAt, listed);
      if (Object.keys(next).length === Object.keys(projectOpenedAt).length) return;
      writePref(OPENED_AT_KEY, JSON.stringify(next));
      set({ projectOpenedAt: next });
    },
  };
}
