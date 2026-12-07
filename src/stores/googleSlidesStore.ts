/**
 * Reactive store for Google Slides Lab toggle, Google account connection state,
 * and the active project's PPTX ↔ Google Slides bindings.
 */

import { create } from "zustand";
import { getDb } from "../lib/project";
import {
  cancelPendingGoogleAuth,
  deleteSlideBinding,
  disconnectGoogleAccount,
  isGoogleSlidesEnabled,
  isGoogleSlidesError,
  listSlideBindings,
  readGoogleSlidesAccount,
  setGoogleSlidesEnabled,
  startGoogleAuth,
  type GoogleAccountInfo,
  type SlideBinding,
} from "../lib/googleSlides";

interface GoogleSlidesState {
  enabled: boolean;
  account: GoogleAccountInfo | null;
  authStatus: "idle" | "authorizing" | "error";
  authError: string | null;
  bindingsProject: string | null;
  bindings: Record<string, SlideBinding>;

  setEnabled: (enabled: boolean) => void;
  refreshAccount: () => void;
  connectAccount: (lang?: string) => Promise<GoogleAccountInfo | null>;
  cancelConnect: () => Promise<void>;
  disconnectAccount: () => Promise<{ revokedRemotely: boolean }>;
  loadBindings: (projectPath: string | null) => Promise<void>;
  clearBindings: () => void;
  recordBinding: (binding: SlideBinding) => void;
  removeBinding: (projectPath: string, relativePath: string) => Promise<void>;
}

function indexBindings(rows: readonly SlideBinding[]): Record<string, SlideBinding> {
  const out: Record<string, SlideBinding> = {};
  for (const row of rows) {
    out[row.relativePath] = row;
  }
  return out;
}

export const useGoogleSlidesStore = create<GoogleSlidesState>((set, get) => ({
  enabled: isGoogleSlidesEnabled(),
  account: readGoogleSlidesAccount(),
  authStatus: "idle",
  authError: null,
  bindingsProject: null,
  bindings: {},

  setEnabled: (enabled) => {
    setGoogleSlidesEnabled(enabled);
    set({ enabled });
  },

  refreshAccount: () => {
    set({
      enabled: isGoogleSlidesEnabled(),
      account: readGoogleSlidesAccount(),
    });
  },

  connectAccount: async (lang) => {
    set({ authStatus: "authorizing", authError: null });
    try {
      const account = await startGoogleAuth({ lang });
      set({ account, authStatus: "idle", authError: null });
      return account;
    } catch (err) {
      if (isGoogleSlidesError(err, "auth_cancelled")) {
        set({ authStatus: "idle", authError: null });
        return null;
      }
      const message = err instanceof Error ? err.message : String(err);
      set({ authStatus: "error", authError: message });
      return null;
    }
  },

  cancelConnect: async () => {
    await cancelPendingGoogleAuth();
    set({ authStatus: "idle", authError: null });
  },

  disconnectAccount: async () => {
    const res = await disconnectGoogleAccount();
    set({ account: null, authStatus: "idle", authError: null });
    return res;
  },

  loadBindings: async (projectPath) => {
    set({ bindingsProject: projectPath, bindings: {} });
    if (!projectPath) return;
    try {
      const rows = await listSlideBindings(await getDb(projectPath));
      if (get().bindingsProject !== projectPath) return;
      set({ bindings: indexBindings(rows) });
    } catch {
      if (get().bindingsProject === projectPath) {
        set({ bindings: {} });
      }
    }
  },

  clearBindings: () => {
    set({ bindingsProject: null, bindings: {} });
  },

  recordBinding: (binding) => {
    set((s) => ({
      bindings: { ...s.bindings, [binding.relativePath]: binding },
    }));
  },

  removeBinding: async (projectPath, relativePath) => {
    try {
      await deleteSlideBinding(await getDb(projectPath), relativePath);
    } catch {
      /* best-effort DB removal */
    }
    set((s) => {
      const next = { ...s.bindings };
      delete next[relativePath];
      return { bindings: next };
    });
  },
}));
