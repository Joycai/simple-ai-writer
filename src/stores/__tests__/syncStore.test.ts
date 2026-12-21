import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SyncBinding } from "../../lib/sync/model";
import type { RemoteManifest } from "../../lib/sync/client";
import { syncVerdict } from "../../lib/sync/status";

const mocks = vi.hoisted(() => ({
  manifest: vi.fn(), listKbs: vi.fn(), listSyncs: vi.fn(),
  hashes: vi.fn(), loadBinding: vi.fn(), saveBinding: vi.fn(),
  clearBinding: vi.fn(), probe: vi.fn(), run: vi.fn(),
}));
vi.mock("../../lib/sync/client", async (original) => ({
  ...await original<typeof import("../../lib/sync/client")>(),
  createSyncClient: () => ({
    manifest: mocks.manifest, listKbs: mocks.listKbs, listSyncs: mocks.listSyncs,
  }),
  probeHealth: mocks.probe,
}));
vi.mock("../../lib/sync/config", () => ({
  getServerUrl: () => "http://server", loadToken: async () => "token",
  normalizeServerUrl: (s: string) => s.trim().replace(/\/+$/, ""),
  saveToken: async () => {}, setServerUrl: () => {},
}));
vi.mock("../../lib/sync/local", () => ({ deviceLabel: async () => "device", localEntryHashes: mocks.hashes }));
vi.mock("../../lib/sync/store", () => ({
  loadBinding: mocks.loadBinding, saveBinding: mocks.saveBinding, clearBinding: mocks.clearBinding,
}));
vi.mock("../../lib/sync/run", () => ({ runSync: mocks.run }));
vi.mock("../loreStore", () => ({ useLoreStore: { getState: () => ({ scanProject: async () => {} }) } }));
vi.mock("../../lib/prefs", () => ({ readPref: () => null, writePref: () => {} }));

vi.mock("../../lib/profile/transferSchema", async original => ({
  ...await original<typeof import("../../lib/profile/transferSchema")>(),
  readSchemaProfile: async () => ({ schema: { version: 1, categories: [], categoryExtensions: {} } }),
}));
vi.mock("../projectStore", () => ({ useProjectStore: { getState: () => ({ reloadCategoryDefinitions: async () => {} }) } }));

const { useSyncStore, WALL_RECHECK_COOLDOWN_MS, LOCAL_CHANGE_DEBOUNCE_MS } = await import("../syncStore");
const { SyncHttpError } = await import("../../lib/sync/client");
const state = () => useSyncStore.getState();
const binding: SyncBinding = {
  serverUrl: "http://server", kbId: "kb", kbName: "Library", snapshot: {}, lastSyncAt: null,
};
const manifest: RemoteManifest = {
  kb: { id: "kb", name: "Library", createdAtMs: 1, entryCount: 0, updatedAtMs: 1, lastDevice: null },
  digest: "digest", entries: [], schema: null,
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
beforeEach(() => {
  state().disconnect();
  useSyncStore.setState(useSyncStore.getInitialState());
  vi.resetAllMocks();
  mocks.loadBinding.mockResolvedValue(binding);
  mocks.manifest.mockResolvedValue(manifest);
  mocks.listKbs.mockResolvedValue([manifest.kb]);
  mocks.listSyncs.mockResolvedValue([]);
  mocks.hashes.mockResolvedValue({});
  mocks.probe.mockResolvedValue(true);
});

async function connected() {
  await state().hydrate("/project");
  await state().connect();
}

describe("sync comparison lifecycle", () => {
  it("compares on the first manual connection without remounting the page", async () => {
    await state().hydrate("/project");
    expect(mocks.manifest).not.toHaveBeenCalled();
    expect(syncVerdict(state())).toBe("offline");
    const pending = deferred<RemoteManifest>();
    mocks.manifest.mockReturnValueOnce(pending.promise);
    const connect = state().connect();
    await vi.waitFor(() => expect(state().comparing).toBe(true));
    expect(syncVerdict(state())).toBe("loading");
    pending.resolve(manifest);
    await connect;
    expect(syncVerdict(state())).toBe("in-sync");
    expect(state()).toMatchObject({ localCount: 0, remoteCount: 0, checking: null });
    expect(mocks.listSyncs).toHaveBeenCalledWith("kb");
  });

  it("connects without a project and does not read a binding or hash files", async () => {
    await state().hydrate("");
    await state().connect();
    expect(state().connection).toBe("connected");
    expect(mocks.loadBinding).not.toHaveBeenCalled();
    expect(mocks.hashes).not.toHaveBeenCalled();
    expect(syncVerdict(state())).toBe("unknown");
  });

  it("automatic connection compares once, and reconnect replaces stale counts", async () => {
    await state().ensureReady("/project");
    expect(mocks.hashes).toHaveBeenCalledTimes(1);
    state().disconnect();
    expect(state().freshness).toBeNull();
    mocks.hashes.mockResolvedValue({ "people/new": "hash" });
    await state().connect();
    expect(state().localCount).toBe(1);
    expect(syncVerdict(state())).toBe("first-sync");
  });

  it.each(["manifest", "hashes"] as const)("exits loading after %s failure and allows retry", async (step) => {
    mocks[step].mockRejectedValueOnce(new Error("unavailable"));
    await connected();
    expect(state().connection).toBe("connected");
    expect(syncVerdict(state())).toBe("error");
    expect(state()).toMatchObject({ comparing: false, checking: null, comparisonError: "unavailable" });
    await state().refreshCounts("/project");
    expect(syncVerdict(state())).toBe("in-sync");
    expect(state().comparisonError).toBeNull();
  });

  it("coalesces concurrent refreshes and makes both callers await the result", async () => {
    await connected();
    const pending = deferred<RemoteManifest>();
    mocks.manifest.mockReturnValueOnce(pending.promise);
    const first = state().refreshCounts("/project");
    let finished = false;
    const second = state().refreshCounts("/project").then(() => { finished = true; });
    await Promise.resolve();
    expect(finished).toBe(false);
    pending.resolve(manifest);
    await Promise.all([first, second]);
    expect(mocks.manifest).toHaveBeenCalledTimes(2);
    expect(syncVerdict(state())).toBe("in-sync");
  });

  it("does not turn a failed history request into a failed comparison", async () => {
    mocks.listSyncs.mockRejectedValue(new Error("404"));
    await connected();
    expect(syncVerdict(state())).toBe("in-sync");
  });

  it("shows comparison complete even while history is still loading", async () => {
    const history = deferred<[]>();
    mocks.listSyncs.mockReturnValueOnce(history.promise);
    const connection = connected();
    await vi.waitFor(() => expect(syncVerdict(state())).toBe("in-sync"));
    expect(state().checking).toBeNull();
    history.resolve([]);
    await connection;
  });

  it.each(["disconnect", "unbind"] as const)("ignores late responses after %s", async (action) => {
    await connected();
    const pending = deferred<RemoteManifest>();
    mocks.manifest.mockReturnValueOnce(pending.promise);
    const refresh = state().refreshCounts("/project");
    if (action === "disconnect") state().disconnect();
    else await state().unbind("/project");
    pending.resolve(manifest);
    await refresh;
    expect(state()).toMatchObject({ freshness: null, comparing: false, localCount: -1, remoteCount: -1 });
    if (action === "unbind") expect(state().binding).toBeNull();
  });

  it("allows the new project's comparison while the old request is pending", async () => {
    await connected();
    const pending = deferred<RemoteManifest>();
    mocks.manifest.mockReturnValueOnce(pending.promise);
    const old = state().refreshCounts("/project");
    mocks.loadBinding.mockResolvedValue({ ...binding, kbId: "second" });
    mocks.manifest.mockResolvedValue({ ...manifest, kb: { ...manifest.kb, id: "second", name: "Second" } });
    await state().hydrate("/second");
    expect(syncVerdict(state())).toBe("in-sync");
    pending.resolve(manifest);
    await old;
    expect(state().binding?.kbId).toBe("second");
    expect(state().binding?.kbName).toBe("Second");
  });

  it("ignores obsolete hydration and a connection completed after disconnect", async () => {
    const pending = deferred<SyncBinding>();
    mocks.loadBinding.mockReturnValueOnce(pending.promise);
    const old = state().hydrate("/old");
    await state().hydrate("/new");
    pending.resolve({ ...binding, kbId: "old" });
    await old;
    expect(state().hydratedFor).toBe("/new");
    expect(state().binding?.kbId).toBe("kb");
    const listing = deferred<[]>();
    mocks.listKbs.mockReturnValueOnce(listing.promise);
    const connect = state().connect();
    await vi.waitFor(() => expect(mocks.listKbs).toHaveBeenCalled());
    state().disconnect();
    listing.resolve([]);
    await connect;
    expect(state().connection).toBe("disconnected");
  });
  it("binding a new library refreshes it without waiting for an old comparison", async () => {
    await connected();
    const pending = deferred<RemoteManifest>();
    mocks.manifest.mockReturnValueOnce(pending.promise);
    const old = state().refreshCounts("/project");
    await state().bind("/project", { ...manifest.kb, id: "new" });
    pending.resolve(manifest);
    await old;
    expect(state().binding?.kbId).toBe("new");
    expect(syncVerdict(state())).toBe("in-sync");
  });

  it("ignores hashing progress and failures after disconnect", async () => {
    await connected();
    const pending = deferred<Record<string, string>>();
    mocks.hashes.mockReturnValueOnce(pending.promise);
    const old = state().refreshCounts("/project");
    await vi.waitFor(() => expect(mocks.hashes).toHaveBeenCalledTimes(2));
    const progress = mocks.hashes.mock.calls[1][2];
    state().disconnect();
    progress({ done: 1, total: 2, path: "old" });
    pending.reject(new Error("old failure"));
    await old;
    expect(state()).toMatchObject({ checking: null, comparisonError: null, freshness: null });
  });

  it("does not compare when connecting fails", async () => {
    mocks.listKbs.mockRejectedValueOnce(new Error("unauthorized"));
    await connected();
    expect(state()).toMatchObject({ connection: "error", comparing: false });
    expect(mocks.hashes).not.toHaveBeenCalled();
  });

  it("does not let a stale health failure undo a manual connection", async () => {
    await state().hydrate("/project");
    const pending = deferred<boolean>();
    mocks.probe.mockReturnValueOnce(pending.promise);
    const ready = state().ensureReady("/project");
    await connected();
    pending.resolve(false);
    await ready;
    expect(syncVerdict(state())).toBe("in-sync");
  });

  it("still stops push and pull at preview without transferring anything", async () => {
    await connected();
    mocks.hashes.mockResolvedValue({ "people/new": "hash" });
    for (const direction of ["push", "pull"] as const) {
      await state().startPreview("/project", direction);
      expect(state().phase).toBe("preview");
      expect(state().plan?.direction).toBe(direction);
      expect(mocks.run).not.toHaveBeenCalled();
      state().closeModal();
    }
  });

  it("refuses comparison and preview when connected to a different server with the same kbId", async () => {
    mocks.loadBinding.mockResolvedValue({ ...binding, serverUrl: "http://server-a" });
    await state().hydrate("/project");
    state().setServerUrlDraft("http://server-b");
    await state().connect();
    expect(state().connection).toBe("connected");
    expect(state().comparisonError).toContain("http://server-b");
    expect(state().comparisonError).toContain("http://server-a");
    expect(mocks.manifest).not.toHaveBeenCalled();
    expect(mocks.hashes).not.toHaveBeenCalled();

    await state().startPreview("/project", "push");
    expect(state().phase).toBe("idle");
    expect(state().error).toContain("http://server-a");
    expect(mocks.manifest).not.toHaveBeenCalled();
    expect(mocks.hashes).not.toHaveBeenCalled();
  });

  it("refuses confirmRun when the connected server switched after preview", async () => {
    mocks.loadBinding.mockResolvedValue({ ...binding, serverUrl: "http://server" });
    await connected();
    mocks.hashes.mockResolvedValue({ "people/new": "hash" });
    await state().startPreview("/project", "push");
    expect(state().phase).toBe("preview");

    state().setServerUrlDraft("http://server-b");
    await state().connect();
    expect(state().connection).toBe("connected");

    await state().confirmRun("/project");
    expect(state().phase).toBe("preview");
    expect(state().error).toContain("http://server-b");
    expect(state().error).toContain("http://server");
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("enforces the 30s cooldown on entering the wall, bypasses on force, and refreshes silently", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-21T10:00:00Z"));
      await state().ensureReady("/project", { minIntervalMs: WALL_RECHECK_COOLDOWN_MS, silent: true, retryOnError: true });
      expect(mocks.manifest).toHaveBeenCalledTimes(1);
      expect(syncVerdict(state())).toBe("in-sync");
      expect(state().lastCheckedAt).toBe(Date.now());

      // Within 30s: skipped completely.
      vi.advanceTimersByTime(WALL_RECHECK_COOLDOWN_MS - 1);
      await state().ensureReady("/project", { minIntervalMs: WALL_RECHECK_COOLDOWN_MS, silent: true, retryOnError: true });
      expect(mocks.manifest).toHaveBeenCalledTimes(1);

      // Past 30s: runs a silent refresh that keeps the previous verdict visible.
      vi.advanceTimersByTime(2);
      const pending = deferred<RemoteManifest>();
      mocks.manifest.mockReturnValueOnce(pending.promise);
      const recheck = state().ensureReady("/project", { minIntervalMs: WALL_RECHECK_COOLDOWN_MS, silent: true, retryOnError: true });
      await vi.waitFor(() => expect(state().refreshing).toBe(true));
      expect(state().comparing).toBe(false);
      expect(syncVerdict(state())).toBe("in-sync");
      mocks.hashes.mockResolvedValue({ "people/new": "h1" });
      pending.resolve(manifest);
      await recheck;
      expect(mocks.manifest).toHaveBeenCalledTimes(2);
      expect(state().refreshing).toBe(false);
      expect(syncVerdict(state())).toBe("first-sync");
      expect(state().localCount).toBe(1);

      // Manual force check bypasses the 30s cooldown immediately.
      await state().refreshCounts("/project", { force: true });
      expect(mocks.manifest).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("hashes only once when switching projects while already connected", async () => {
    await connected();
    expect(mocks.hashes).toHaveBeenCalledTimes(1);
    mocks.loadBinding.mockResolvedValue({ ...binding, kbId: "second" });
    mocks.manifest.mockResolvedValue({ ...manifest, kb: { ...manifest.kb, id: "second", name: "Second" } });
    await state().ensureReady("/second", { minIntervalMs: WALL_RECHECK_COOLDOWN_MS, silent: true });
    expect(mocks.hashes).toHaveBeenCalledTimes(2);
    expect(state().binding?.kbId).toBe("second");
  });

  it("clears project state on close while preserving a live connection", async () => {
    await connected();
    expect(state().connection).toBe("connected");
    expect(state().binding).not.toBeNull();
    await state().hydrate("", { skipRefresh: true });
    expect(state().connection).toBe("connected");
    expect(state().binding).toBeNull();
    expect(state().freshness).toBeNull();
    expect(state().lastCheckedAt).toBeNull();
    expect(state().records).toEqual([]);
  });

  it("auto-recovers after a transient /health failure, but never retries a 401 auth failure", async () => {
    mocks.probe.mockResolvedValueOnce(false);
    await state().ensureReady("/project", { retryOnError: true });
    expect(state().connection).toBe("error");

    mocks.probe.mockResolvedValueOnce(true);
    await state().ensureReady("/project", { retryOnError: true });
    expect(state().connection).toBe("connected");
    expect(syncVerdict(state())).toBe("in-sync");

    // Simulate auth failure on reconnect.
    state().disconnect();
    mocks.listKbs.mockRejectedValueOnce(new SyncHttpError(401, "unauthorized", "bad token"));
    await state().connect();
    expect(state().connection).toBe("error");

    mocks.listKbs.mockClear();
    mocks.probe.mockClear();
    await state().ensureReady("/project", { retryOnError: true });
    expect(mocks.probe).not.toHaveBeenCalled();
    expect(mocks.listKbs).not.toHaveBeenCalled();

    // Updating token draft clears suppression.
    state().setTokenDraft("new-token");
    await state().ensureReady("/project", { retryOnError: true });
    expect(state().connection).toBe("connected");
  });

  it("coalesces dense local changes and defers one follow-up if a check is in flight", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-21T10:00:00Z"));
      await connected();
      expect(mocks.manifest).toHaveBeenCalledTimes(1);

      // Five rapid edits coalesce into one silent check after the debounce window.
      for (let i = 0; i < 5; i++) {
        state().notifyLocalChange("/project");
        vi.advanceTimersByTime(LOCAL_CHANGE_DEBOUNCE_MS / 4);
      }
      expect(mocks.manifest).toHaveBeenCalledTimes(1);

      const pending = deferred<RemoteManifest>();
      mocks.manifest.mockReturnValueOnce(pending.promise);
      await vi.advanceTimersByTimeAsync(LOCAL_CHANGE_DEBOUNCE_MS);
      expect(mocks.manifest).toHaveBeenCalledTimes(2);

      // Edits arriving while the check is in flight must NOT fire concurrently or back-to-back.
      state().notifyLocalChange("/project");
      state().notifyLocalChange("/project");
      pending.resolve(manifest);
      while (state().refreshing) {
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(mocks.manifest).toHaveBeenCalledTimes(2);

      // After one fresh debounce window, exactly one follow-up check runs.
      await vi.advanceTimersByTimeAsync(LOCAL_CHANGE_DEBOUNCE_MS - 10);
      expect(mocks.manifest).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(10);
      expect(mocks.manifest).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not auto-connect on local change when disconnected, but marks dirty for next wall entry", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-21T10:00:00Z"));
      await state().hydrate("/project", { skipRefresh: true });
      state().notifyLocalChange("/project");
      await vi.advanceTimersByTimeAsync(LOCAL_CHANGE_DEBOUNCE_MS * 2);
      expect(mocks.manifest).not.toHaveBeenCalled();

      // After connecting and completing a check, a local edit invalidates the 30s cooldown.
      await state().connect();
      expect(mocks.manifest).toHaveBeenCalledTimes(1);
      state().disconnect();
      // When disconnected during a change, re-entering checks immediately; also verify
      // connected + localDirty bypasses the 30s cooldown without waiting for the timer.
      await state().connect();
      expect(mocks.manifest).toHaveBeenCalledTimes(2);
      state().notifyLocalChange("/project");
      await state().ensureReady("/project", { minIntervalMs: WALL_RECHECK_COOLDOWN_MS, silent: true });
      expect(mocks.manifest).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("coalesces concurrent ensureReady calls into one /health probe and one check", async () => {
    await connected();
    mocks.probe.mockClear();
    mocks.manifest.mockClear();

    const probe = deferred<boolean>();
    mocks.probe.mockReturnValueOnce(probe.promise);
    const first = state().ensureReady("/project", { silent: true, retryOnError: true });
    const second = state().ensureReady("/project", { silent: true, retryOnError: true });
    probe.resolve(true);
    await Promise.all([first, second]);

    expect(mocks.probe).toHaveBeenCalledTimes(1);
    expect(mocks.manifest).toHaveBeenCalledTimes(1);
  });

  it("marks localDirty during preview and runs one debounced check after closeModal", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-21T10:00:00Z"));
      await connected();
      mocks.hashes.mockResolvedValue({ "people/new": "hash" });
      await state().startPreview("/project", "push");
      expect(state().phase).toBe("preview");
      mocks.manifest.mockClear();

      state().notifyLocalChange("/project");
      await vi.advanceTimersByTimeAsync(LOCAL_CHANGE_DEBOUNCE_MS * 2);
      expect(mocks.manifest).not.toHaveBeenCalled();

      state().closeModal();
      expect(mocks.manifest).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(LOCAL_CHANGE_DEBOUNCE_MS - 10);
      expect(mocks.manifest).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(10);
      expect(mocks.manifest).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

});
