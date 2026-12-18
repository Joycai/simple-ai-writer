import { create } from "zustand";
import { isSamePath, toPosixPath } from "../lib/paths";
import {
  deletePref,
  readPref,
  WRITE_BOOKMARKS_PREFIX,
  writePref,
} from "../lib/prefs";

type BookmarksDockLayout = "tabs" | "stack";

const DOCK_OPEN_KEY = "app:bookmarksDockOpen";
const DOCK_LAYOUT_KEY = "app:bookmarksDockLayout";

export const EMPTY_BOOKMARKS: readonly string[] = [];

function normalizeProjectKey(projectPath: string): string {
  return toPosixPath(projectPath).replace(/\/+$/, "");
}

function prefKeyFor(projectPath: string): string {
  return `${WRITE_BOOKMARKS_PREFIX}${normalizeProjectKey(projectPath)}`;
}

function parseBookmarksPref(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((v): v is string => typeof v === "string" && v.length > 0))];
  } catch {
    return [];
  }
}

interface BookmarkState {
  open: boolean;
  layout: BookmarksDockLayout;
  activeDirPath: string | null;
  byProject: Record<string, string[]>;

  setOpen: (open: boolean) => void;
  toggleOpen: () => void;
  setLayout: (layout: BookmarksDockLayout) => void;
  setActiveDirPath: (dirPath: string | null) => void;
  ensureLoaded: (projectPath: string) => void;
  toggleBookmark: (projectPath: string, dirPath: string) => void;
  clearBookmarks: (projectPath: string) => void;
  evictProject: (projectPath: string) => void;
  evictUnlisted: (keepPaths: readonly string[]) => void;
}

export const useBookmarkStore = create<BookmarkState>((set, get) => ({
  open: readPref(DOCK_OPEN_KEY) === "1",
  layout: readPref(DOCK_LAYOUT_KEY) === "stack" ? "stack" : "tabs",
  activeDirPath: null,
  byProject: {},

  setOpen: (open) => {
    writePref(DOCK_OPEN_KEY, open ? "1" : "0");
    set({ open });
  },

  toggleOpen: () => {
    get().setOpen(!get().open);
  },

  setLayout: (layout) => {
    writePref(DOCK_LAYOUT_KEY, layout);
    set({ layout });
  },

  setActiveDirPath: (activeDirPath) => {
    set({ activeDirPath });
  },

  ensureLoaded: (projectPath) => {
    if (!projectPath) return;
    const key = normalizeProjectKey(projectPath);
    if (get().byProject[key] !== undefined) return;
    const parsed = parseBookmarksPref(readPref(prefKeyFor(projectPath)));
    set((s) => ({
      byProject: { ...s.byProject, [key]: parsed },
      activeDirPath: s.activeDirPath ?? parsed[0] ?? null,
    }));
  },

  toggleBookmark: (projectPath, dirPath) => {
    if (!projectPath || !dirPath) return;
    const key = normalizeProjectKey(projectPath);
    const current = get().byProject[key] ?? parseBookmarksPref(readPref(prefKeyFor(projectPath)));
    const exists = current.includes(dirPath);
    const next = exists
      ? current.filter((d) => d !== dirPath)
      : [dirPath, ...current];
    if (next.length > 0) writePref(prefKeyFor(projectPath), JSON.stringify(next));
    else deletePref(prefKeyFor(projectPath));
    set((s) => ({
      byProject: { ...s.byProject, [key]: next },
      activeDirPath: exists
        ? (s.activeDirPath === dirPath ? (next[0] ?? null) : s.activeDirPath)
        : dirPath,
    }));
  },

  clearBookmarks: (projectPath) => {
    if (!projectPath) return;
    const key = normalizeProjectKey(projectPath);
    deletePref(prefKeyFor(projectPath));
    set((s) => ({
      byProject: { ...s.byProject, [key]: [] },
      activeDirPath: null,
    }));
  },

  evictProject: (projectPath) => {
    set((s) => {
      let changed = false;
      const next: Record<string, string[]> = {};
      for (const [k, v] of Object.entries(s.byProject)) {
        if (isSamePath(k, projectPath)) changed = true;
        else next[k] = v;
      }
      return changed ? { byProject: next } : s;
    });
  },

  evictUnlisted: (keepPaths) => {
    const live = keepPaths.filter(Boolean);
    set((s) => {
      let changed = false;
      const next: Record<string, string[]> = {};
      for (const [k, v] of Object.entries(s.byProject)) {
        if (live.some((p) => isSamePath(k, p))) next[k] = v;
        else changed = true;
      }
      return changed ? { byProject: next } : s;
    });
  },
}));
