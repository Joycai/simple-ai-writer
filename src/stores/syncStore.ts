import { useProjectStore } from "./projectStore";
import { prepareSchema, withSchemaChoices, schemaHash, SCHEMA_PATH } from "../lib/sync/schema";
import type { SchemaChoices } from "../lib/profile/transferSchema";
/**
 * Knowledge-base sync: connection, binding, and the plan→run lifecycle.
 *
 * Everything decision-shaped already lives in `lib/sync` (the three-way plan,
 * the client, the executor). This store is the sequencing around it — which of
 * the settings pane's three states to show, and which phase of the preview
 * modal is on screen.
 *
 * One rule shapes the whole thing: **a direction is never executed without a
 * plan the author has seen.** `startPreview` computes; `confirmRun` executes
 * the plan already on screen and nothing else. There is deliberately no
 * "sync now" that does both — a one-way mirror the author did not preview is
 * the failure this feature exists to prevent (docs §14.2).
 */

import { create } from "zustand";
import {
  createSyncClient,
  manifestHashes,
  probeHealth,
  SyncHttpError,
  type RemoteKb,
  type RemoteSyncRecord,
  type SyncClient,
} from "../lib/sync/client";
import {
  getServerUrl,
  loadToken,
  normalizeServerUrl,
  saveToken,
  setServerUrl,
} from "../lib/sync/config";
import { deviceLabel, localEntryHashes } from "../lib/sync/local";
import type {
  EntryPath,
  HashMap,
  SyncAction,
  SyncBinding,
  SyncDecision,
  SyncDirection,
  SyncPlan,
} from "../lib/sync/model";
import { actionableSteps, planSync, withDecisions } from "../lib/sync/plan";
import { compareFreshness, type Freshness } from "../lib/sync/status";
import { runSync, type SyncRunResult } from "../lib/sync/run";
import { clearBinding, loadBinding, saveBinding } from "../lib/sync/store";
import { useLoreStore } from "./loreStore";
import { readPref, writePref } from "../lib/prefs";

/** Entering the Knowledge Base page skips a re-check within this window. */
export const WALL_RECHECK_COOLDOWN_MS = 30_000;
/** Dense local knowledge-base edits coalesce into one silent check after this quiet window. */
export const LOCAL_CHANGE_DEBOUNCE_MS = 2_000;

type ConnectionState = "disconnected" | "connecting" | "connected" | "error";

/** Which surface the preview flow is showing. `idle` = no modal. */
type SyncPhase = "idle" | "planning" | "preview" | "running" | "done";

interface SyncProgress {
  done: number;
  total: number;
  path: string;
}

interface SyncState {
  setSchemaChoices: (choices: SchemaChoices) => void;
  serverUrl: string;
  token: string;
  /** This machine's own name (`deviceLabel`), for the 「本机」 tag on records. */
  device: string;
  /** Which project the last hydrate ran for — `ensureReady`'s guard. */
  hydratedFor: string | null;
  connection: ConnectionState;
  /**
   * When this machine last reached the server (ms epoch), persisted as a pref —
   * the offline strip reads 「连不上 · 上次连通 今天 09:12」 after a restart too.
   */
  lastConnectedAt: number | null;
  /** Why the last connect attempt failed; also used for pane-level errors. */
  error: string | null;
  /** Knowledge bases on the server; empty until connected. */
  kbs: RemoteKb[];

  binding: SyncBinding | null;
  /** Entry counts for the binding card. -1 = not known yet. */
  localCount: number;
  remoteCount: number;
  /** Who is newer, from the three-way hash comparison. null = not known
   *  (disconnected, or the manifest could not be fetched). */
  freshness: Freshness | null;
  comparing: boolean;
  /** Silent background re-check in flight; keeps the previous verdict visible. */
  refreshing: boolean;
  /** Timestamp (ms epoch) of the last completed comparison for the current project. */
  lastCheckedAt: number | null;
  comparisonError: string | null;
  /** Recent sync runs from the server's per-base log, newest first — every
   *  machine's, which is what a local record could never show. */
  records: RemoteSyncRecord[];
  /** Local hashing in flight for the comparison (refreshCounts / startPreview).
   *  Hashing reads every byte of every gallery image, so a picture-heavy
   *  knowledge base takes seconds — this is what keeps that from looking like
   *  a hang. null = not hashing. */
  checking: SyncProgress | null;

  phase: SyncPhase;
  direction: SyncDirection;
  plan: SyncPlan | null;
  /** Hashes the plan was computed from — reused when the run executes it. */
  planLocal: HashMap;
  planRemote: HashMap;
  progress: SyncProgress | null;
  result: SyncRunResult | null;
  /** Whether the author ticked the "I understand" box on a risky plan. */
  acknowledged: boolean;
  busy: boolean;

  setServerUrlDraft: (url: string) => void;
  setTokenDraft: (token: string) => void;
  hydrate: (projectPath: string, opts?: { skipRefresh?: boolean }) => Promise<void>;
  /**
   * The wall widget's entry point: hydrate once per project, quietly connect
   * when a binding and a saved token exist, refresh the comparison. Unlike
   * `hydrate` it never knocks a live connection back to "disconnected".
   */
  ensureReady: (
    projectPath: string,
    opts?: { minIntervalMs?: number; silent?: boolean; retryOnError?: boolean },
  ) => Promise<void>;
  connect: () => Promise<void>;
  disconnect: () => void;
  createKb: (name: string) => Promise<RemoteKb | null>;
  bind: (projectPath: string, kb: RemoteKb) => Promise<void>;
  unbind: (projectPath: string) => Promise<void>;
  refreshCounts: (projectPath: string, opts?: { silent?: boolean; force?: boolean }) => Promise<void>;
  /**
   * Record that the local knowledge base changed. Coalesces dense edits into
   * one silent check; if a check is already running, defers a single debounced
   * follow-up until it finishes instead of firing back-to-back.
   */
  notifyLocalChange: (projectPath: string) => void;

  startPreview: (projectPath: string, direction: SyncDirection) => Promise<void>;
  /** Turn the named steps on or off in the plan on screen. */
  setDecision: (paths: readonly EntryPath[], decision: SyncDecision) => void;
  setAcknowledged: (on: boolean) => void;
  confirmRun: (projectPath: string) => Promise<void>;
  closeModal: () => void;
  /**
   * The preview modal put away by the author while a run is in flight. Nothing
   * about the run changes; the wall widget keeps showing progress and offers
   * 「查看」 to bring the modal back. Cleared when the run finishes or the modal
   * is really closed.
   */
  modalHidden: boolean;
  hideModal: () => void;
  showModal: () => void;
}

/**
 * The connected client. Module-level rather than in the store because it holds
 * the token: keeping a bearer secret out of zustand state means it cannot end
 * up in a devtools dump or a serialised snapshot of the store.
 */
let client: SyncClient | null = null;
let clientUrl: string | null = null;

function requireClient(): SyncClient {
  if (!client) throw new Error("not connected to a sync server");
  return client;
}

function bindingServerMismatch(binding: SyncBinding): string | null {
  const boundUrl = normalizeServerUrl(binding.serverUrl);
  if (!boundUrl || clientUrl === boundUrl) return null;
  const connected = clientUrl ?? "未连接";
  return `当前连接的服务器（${connected}）与项目绑定的服务器（${boundUrl}）不一致，请重连原服务器或重新绑定。`;
}

/** Invalidate results whenever the project, binding, or connection changes.
 * Coalesce callers only within that context; a new context must not be dropped
 * just because the previous project's hashing is still in flight. */
let comparisonEpoch = 0;
let comparisonFlight: { epoch: number; promise: Promise<void> } | null = null;
let readyFlight: { projectPath: string; epoch: number; promise: Promise<void> } | null = null;
let hydrationEpoch = 0;
let connectionEpoch = 0;
/** True after an auth failure (401/403) so automatic retries wait for new credentials or manual connect. */
let reconnectSuppressed = false;
/** True when local knowledge-base edits happened since the last comparison started. */
let localDirty = false;
/** True when an edit arrived while a comparison was in flight; triggers one debounced follow-up. */
let pendingLocalRecheck = false;
let localChangeTimer: ReturnType<typeof setTimeout> | null = null;

function cancelLocalCheckTimer() {
  if (localChangeTimer !== null) {
    clearTimeout(localChangeTimer);
    localChangeTimer = null;
  }
}

function clearLocalCheckSchedule() {
  cancelLocalCheckTimer();
  pendingLocalRecheck = false;
}

const emptyComparison = {
  freshness: null,
  comparing: false,
  refreshing: false,
  lastCheckedAt: null,
  comparisonError: null,
  checking: null,
  localCount: -1,
  remoteCount: -1,
  records: [],
};

export const useSyncStore = create<SyncState>((set, get) => ({
  serverUrl: "",
  token: "",
  device: "",
  hydratedFor: null,
  connection: "disconnected",
  lastConnectedAt: readLastConnectedAt(),
  error: null,
  kbs: [],
  binding: null,
  localCount: -1,
  remoteCount: -1,
  freshness: null,
  comparing: false,
  refreshing: false,
  lastCheckedAt: null,
  comparisonError: null,
  records: [],
  checking: null,
  phase: "idle",
  modalHidden: false,
  direction: "push",
  plan: null,
  planLocal: {},
  planRemote: {},
  progress: null,
  result: null,
  acknowledged: false,
  busy: false,

  setServerUrlDraft: (url) => {
    reconnectSuppressed = false;
    set({ serverUrl: url, error: null });
  },
  setTokenDraft: (token) => {
    reconnectSuppressed = false;
    set({ token, error: null });
  },

  /**
   * Load what is already known for this project: the saved address, its token,
   * and the binding. Deliberately does NOT connect — opening settings should
   * not reach out to a server on its own, and an unreachable one would make
   * the pane look broken rather than merely disconnected.
   *
   * It does, however, respect a connection that already exists: the module's
   * `client` outlives any one surface, and re-opening settings while the wall
   * widget is happily synced must not repaint everything as disconnected.
   */
  hydrate: async (projectPath, opts) => {
    const hydration = ++hydrationEpoch;
    comparisonEpoch++;
    readyFlight = null;
    clearLocalCheckSchedule();
    localDirty = false;
    set({ hydratedFor: null, binding: null, ...emptyComparison });
    const serverUrl = getServerUrl();
    if (normalizeServerUrl(serverUrl) !== normalizeServerUrl(get().serverUrl)) {
      reconnectSuppressed = false;
    }
    const binding = projectPath ? await loadBinding(projectPath) : null;
    let token = "";
    if (serverUrl) {
      try {
        token = (await loadToken(serverUrl)) ?? "";
      } catch (e) {
        // A locked keyring is worth saying out loud: it looks exactly like
        // "no token saved" and would otherwise read as a forgotten setup.
        if (hydration === hydrationEpoch) set({ error: e instanceof Error ? e.message : String(e) });
      }
    }
    if (token !== get().token) reconnectSuppressed = false;
    let device = get().device;
    try {
      device = await deviceLabel();
    } catch {
      // Purely the 「本机」 tag on record rows; an unnamed machine loses nothing.
    }
    if (hydration !== hydrationEpoch) return;
    const alive = client !== null;
    set({
      serverUrl,
      token,
      device,
      binding,
      // The empty string ("no project") is a real hydrated state, not null:
      // the pane's cold-start effect keys on "has hydrate run at all".
      hydratedFor: projectPath,
      connection: alive ? "connected" : get().connection === "connecting" ? "connecting" : "disconnected",
      kbs: alive ? get().kbs : [],
      freshness: null,
      records: [],
    });
    if (binding && !opts?.skipRefresh) await get().refreshCounts(projectPath);
  },

  ensureReady: async (projectPath, opts) => {
    if (get().hydratedFor !== projectPath) {
      await get().hydrate(projectPath, { skipRefresh: true });
    }
    if (get().hydratedFor !== projectPath) return;
    const { binding, token, connection, freshness, lastCheckedAt } = get();
    if (!binding) return;
    if (connection === "connected") {
      if (comparisonFlight?.epoch === comparisonEpoch) {
        return comparisonFlight.promise;
      }
      if (
        opts?.minIntervalMs &&
        opts.minIntervalMs > 0 &&
        freshness !== null &&
        !localDirty &&
        lastCheckedAt !== null &&
        Date.now() - lastCheckedAt <= opts.minIntervalMs
      ) {
        return;
      }
    }
    const wantsConnect =
      Boolean(token) &&
      (connection === "disconnected" ||
        (Boolean(opts?.retryOnError) && connection === "error" && !reconnectSuppressed));
    if (!wantsConnect && connection !== "connected") return;
    if (readyFlight && readyFlight.projectPath === projectPath && readyFlight.epoch === comparisonEpoch) {
      return readyFlight.promise;
    }
    // Fast liveness gate for this automatic path only: a dead server becomes
    // one bounded /health probe instead of a full API call riding into the
    // OS's TCP timeout — and nothing downstream (hashing the whole local
    // tree included) runs at all. The manual 连接 button deliberately skips
    // this and makes the real attempt, whose error can tell a bad token
    // from a dead server.
    const epoch = comparisonEpoch;
    const prevCheckedAt = get().lastCheckedAt;
    const promise = (async () => {
      try {
        const healthy = await probeHealth(get().serverUrl);
        if (epoch !== comparisonEpoch) return;
        if (!healthy) {
          clearLocalCheckSchedule();
          comparisonEpoch++;
          client = null;
          clientUrl = null;
          set({ connection: "error", error: "服务器无响应（/health 超时或不可达）", kbs: [], ...emptyComparison });
          return;
        }
        if (wantsConnect) {
          // Quiet by design: the author bound this project to this server, so a
          // bound project reaching for its server is expected — the rule that
          // opening *settings* must not dial out (see hydrate) is about surfaces
          // that merely display configuration. A failure lands in `connection:
          // "error"` and the widget shows 连不上 with a manual 重连.
          await get().connect();
        } else {
          // A debounced local check may have completed while /health was in flight.
          if (get().lastCheckedAt !== prevCheckedAt && !localDirty) return;
          await get().refreshCounts(projectPath, {
            silent: Boolean(opts?.silent && get().freshness !== null),
          });
        }
      } finally {
        if (readyFlight?.epoch === epoch) readyFlight = null;
      }
    })();
    readyFlight = { projectPath, epoch, promise };
    await promise;
  },

  connect: async () => {
    const url = normalizeServerUrl(get().serverUrl);
    const token = get().token.trim();
    if (!url) {
      set({ error: "请先填写服务器地址", connection: "error" });
      return;
    }
    const attempt = ++connectionEpoch;
    comparisonEpoch++;
    clearLocalCheckSchedule();
    reconnectSuppressed = false;
    client = null;
    clientUrl = null;
    set({ connection: "connecting", error: null, ...emptyComparison });
    try {
      const next = createSyncClient(url, token, await deviceLabel());
      const kbs = await next.listKbs();
      if (attempt !== connectionEpoch) return;
      setServerUrl(url);
      await saveToken(url, token);
      if (attempt !== connectionEpoch) return;
      client = next;
      clientUrl = url;
      const now = Date.now();
      writePref("app:kbLastConnectedAt", String(now));
      set({ connection: "connected", kbs, serverUrl: url, lastConnectedAt: now });
      const projectPath = get().hydratedFor;
      if (projectPath && get().binding) await get().refreshCounts(projectPath);
    } catch (e) {
      if (attempt !== connectionEpoch) return;
      if (e instanceof SyncHttpError && (e.status === 401 || e.status === 403)) {
        reconnectSuppressed = true;
      }
      client = null;
      clientUrl = null;
      set({ connection: "error", error: e instanceof Error ? e.message : String(e), kbs: [] });
    }
  },

  disconnect: () => {
    connectionEpoch++;
    comparisonEpoch++;
    readyFlight = null;
    clearLocalCheckSchedule();
    localDirty = false;
    reconnectSuppressed = false;
    client = null;
    clientUrl = null;
    set({ connection: "disconnected", kbs: [], error: null, ...emptyComparison });
  },

  createKb: async (name) => {
    set({ busy: true, error: null });
    try {
      const kb = await requireClient().createKb(name);
      set((s) => ({ kbs: [...s.kbs, kb] }));
      return kb;
    } catch (e) {
      set({ error: e instanceof Error ? e.message : String(e) });
      return null;
    } finally {
      set({ busy: false });
    }
  },

  /**
   * Bind this project to a knowledge base.
   *
   * Nothing is transferred: binding only records the correspondence, so the
   * author's first sync still goes through a preview like every other one.
   * The snapshot starts empty, which is what makes that first plan report
   * every difference as two-sided — accurate, and explained in the modal.
   */
  bind: async (projectPath, kb) => {
    const binding: SyncBinding = {
      serverUrl: normalizeServerUrl(get().serverUrl),
      kbId: kb.id,
      kbName: kb.name,
      snapshot: {},
      lastSyncAt: null,
    };
    await saveBinding(projectPath, binding);
    hydrationEpoch++;
    comparisonEpoch++;
    readyFlight = null;
    clearLocalCheckSchedule();
    localDirty = false;
    set({ binding, hydratedFor: projectPath, ...emptyComparison });
    await get().refreshCounts(projectPath);
  },

  unbind: async (projectPath) => {
    await clearBinding(projectPath);
    hydrationEpoch++;
    comparisonEpoch++;
    readyFlight = null;
    clearLocalCheckSchedule();
    localDirty = false;
    set({ binding: null, ...emptyComparison });
  },

  notifyLocalChange: (projectPath) => {
    const phase = get().phase;
    if (!projectPath || get().hydratedFor !== projectPath || !get().binding || phase === "running" || phase === "done") {
      return;
    }
    localDirty = true;
    if (get().connection !== "connected" || phase !== "idle") return;
    if (comparisonFlight !== null) {
      pendingLocalRecheck = true;
      return;
    }
    cancelLocalCheckTimer();
    localChangeTimer = setTimeout(() => {
      localChangeTimer = null;
      const cur = get();
      if (cur.hydratedFor !== projectPath || !cur.binding || cur.connection !== "connected" || cur.phase !== "idle") {
        return;
      }
      if (comparisonFlight !== null) {
        pendingLocalRecheck = true;
        return;
      }
      void cur.refreshCounts(projectPath, { silent: true });
    }, LOCAL_CHANGE_DEBOUNCE_MS);
  },

  refreshCounts: async (projectPath, opts) => {
    const { binding, hydratedFor } = get();
    const activeClient = client;
    if (!binding || !activeClient || hydratedFor !== projectPath) return;
    const mismatch = bindingServerMismatch(binding);
    if (mismatch) {
      clearLocalCheckSchedule();
      set({ ...emptyComparison, comparisonError: mismatch });
      return;
    }
    if (comparisonFlight?.epoch === comparisonEpoch && !opts?.force) {
      return comparisonFlight.promise;
    }
    if (opts?.force && comparisonFlight?.epoch === comparisonEpoch) {
      comparisonEpoch++;
      clearLocalCheckSchedule();
    }
    const epoch = comparisonEpoch;
    const current = () => comparisonEpoch === epoch && client === activeClient;
    cancelLocalCheckTimer();
    localDirty = false;
    const silent = Boolean(
      opts?.silent &&
      !opts?.force &&
      get().freshness !== null &&
      get().comparisonError === null,
    );
    if (silent) {
      set({ refreshing: true });
    } else {
      set({
        comparing: true,
        refreshing: false,
        comparisonError: null,
        freshness: null,
        checking: null,
        localCount: -1,
        remoteCount: -1,
      });
    }
    const promise = (async () => {
      try {
        const manifest = await activeClient.manifest(binding.kbId);
        if (!current()) return;
        if (!silent) {
          set({ remoteCount: manifest.entries.length, checking: { done: 0, total: 0, path: "" } });
        }
        const local = await localEntryHashes(
          projectPath,
          undefined,
          silent ? undefined : (p) => { if (current()) set({ checking: p }); },
        );
        if (!current()) return;
        const schema = await prepareSchema(projectPath, manifest);
        const localSchemaHash = await schemaHash(schema.local), remoteSchemaHash = await schemaHash(schema.remote);
        if (!current()) return;
        set({
          localCount: Object.keys(local).length,
          remoteCount: manifest.entries.length,
          binding: { ...binding, kbName: manifest.kb.name },
          freshness: compareFreshness({ ...local, [SCHEMA_PATH]: localSchemaHash }, { ...manifestHashes(manifest), [SCHEMA_PATH]: remoteSchemaHash }, binding.snapshot),
          comparisonError: null,
          comparing: false,
          refreshing: false,
          checking: null,
          lastCheckedAt: Date.now(),
        });
        // History is optional: an older server may not implement this endpoint.
        try {
          const records = await activeClient.listSyncs(binding.kbId);
          if (current()) set({ records });
        } catch {
          // Keep the comparison even if history is unavailable.
        }
      } catch (e) {
        if (current()) {
          set({
            freshness: null,
            comparisonError: e instanceof Error ? e.message : String(e),
          });
        }
      } finally {
        if (current()) set({ comparing: false, refreshing: false, checking: null });
        if (comparisonFlight?.epoch === epoch) comparisonFlight = null;
        if (pendingLocalRecheck && current()) {
          pendingLocalRecheck = false;
          if (get().comparisonError !== null) {
            localDirty = true;
          } else {
            get().notifyLocalChange(projectPath);
          }
        }
      }
    })();
    comparisonFlight = { epoch, promise };
    await promise;
  },

  setSchemaChoices: (choices) => {
    const { plan } = get();
    if (plan) set({ plan: withSchemaChoices(plan, choices), acknowledged: false });
  },

  startPreview: async (projectPath, direction) => {
    const { binding } = get();
    if (!binding) return;
    const mismatch = bindingServerMismatch(binding);
    if (mismatch) {
      set({ phase: "idle", error: mismatch });
      return;
    }
    set({
      phase: "planning",
      direction,
      plan: null,
      result: null,
      progress: null,
      acknowledged: false,
      error: null,
    });
    try {
      const [local, manifest] = await Promise.all([
        localEntryHashes(projectPath, undefined, (p) => set({ checking: p })),
        requireClient().manifest(binding.kbId),
      ]);
      const remote = manifestHashes(manifest);
      const schema = await prepareSchema(projectPath, manifest);
      if (get().hydratedFor !== projectPath || get().binding !== binding) return;
      set({
        phase: "preview",
        plan: withSchemaChoices({ ...planSync({ local, remote, snapshot: binding.snapshot, direction }), schema }, {}),
        planLocal: local,
        planRemote: remote,
        localCount: Object.keys(local).length,
        remoteCount: manifest.entries.length,
      });
    } catch (e) {
      set({ phase: "idle", error: e instanceof Error ? e.message : String(e) });
    } finally {
      set({ checking: null });
    }
  },

  /**
   * Skip or re-enable steps.
   *
   * Re-summarising is `withDecisions`' job, which matters for more than the
   * counters: the acknowledgement gate is derived from the plan, so skipping
   * every two-sided conflict genuinely clears it — the author is no longer
   * confirming a loss, because the loss is no longer in the run. The tick
   * itself is cleared alongside so a re-enabled conflict has to be accepted
   * again rather than inheriting a nod given to a different plan.
   */
  setDecision: (paths, decision) => {
    const { plan } = get();
    if (!plan) return;
    set({ plan: withDecisions(plan, paths, decision), acknowledged: false });
  },

  setAcknowledged: (on) => set({ acknowledged: on }),

  /**
   * Execute the plan currently on screen.
   *
   * The plan is passed through unchanged rather than recomputed: recomputing
   * here would execute something the author never saw, which is the same
   * failure as not previewing at all. Drift since the preview is caught by the
   * per-entry preconditions in `lib/sync/run`, and surfaces as the "the server
   * changed after you confirmed" group in the result.
   */
  confirmRun: async (projectPath) => {
    const { binding, plan, hydratedFor, acknowledged } = get();
    if (!binding || !plan || hydratedFor !== projectPath || get().phase !== "preview") return;
    if (plan.summary.warnings && !acknowledged) return;
    // Every step skipped is not a sync — and for a pull it would still zip the
    // whole tree "before" writing nothing. The button is disabled in that state;
    // this is the guard for the paths that do not go through the button.
    if (actionableSteps(plan).length === 0) return;
    const mismatch = bindingServerMismatch(binding);
    if (mismatch) {
      set({ phase: "preview", error: mismatch, progress: null });
      return;
    }
    set({ phase: "running", progress: { done: 0, total: 0, path: "" } });
    try {
      const result = await runSync({
        projectPath,
        binding,
        client: requireClient(),
        plan,
        onProgress: (done, total, path) => set({ progress: { done, total, path } }),
      });
      await saveBinding(projectPath, result.binding);
      // A run the author had put away comes back with its result: the backup
      // location and the failures are shown nowhere else.
      comparisonEpoch++;
      set({ phase: "done", result, binding: result.binding, progress: null, modalHidden: false });
      // Report the run to the server's per-base sync log — the record another
      // machine will read to learn this one synced. Best-effort: the sync
      // itself already landed, and an older server without the endpoint
      // answers 404; neither is worth an error over a history line.
      if (result.succeeded.length > 0) {
        const done = new Set(result.succeeded);
        const ran = actionableSteps(plan).filter((s) => done.has(s.path));
        const count = (action: SyncAction) => ran.filter((s) => s.action === action).length;
        try {
          await requireClient().reportSync(binding.kbId, {
            direction: plan.direction,
            created: count("create"),
            replaced: count("overwrite"),
            deleted: count("delete"),
          });
        } catch {
          // Recorded nowhere, shown nowhere — the next completed run reports again.
        }
      }
      // The lore tree may have changed under the app — a pull rewrites entity
      // folders the index was built from, so it has to be rebuilt before any
      // surface reads it again.
      if (plan.direction === "pull") {
        await useProjectStore.getState().reloadCategoryDefinitions(projectPath);
        await useLoreStore.getState().scanProject(projectPath);
      }
      clearLocalCheckSchedule();
      localDirty = false;
      await get().refreshCounts(projectPath);
    } catch (e) {
      set({ phase: "preview", error: e instanceof Error ? e.message : String(e), progress: null });
    }
  },

  closeModal: () => {
    set({ phase: "idle", plan: null, result: null, progress: null, acknowledged: false, modalHidden: false });
    if (localDirty) {
      const p = get().hydratedFor;
      if (p && get().binding && get().connection === "connected") {
        get().notifyLocalChange(p);
      }
    }
  },
  hideModal: () => set({ modalHidden: true }),
  showModal: () => set({ modalHidden: false }),
}));

function readLastConnectedAt(): number | null {
  const raw = readPref("app:kbLastConnectedAt");
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}
