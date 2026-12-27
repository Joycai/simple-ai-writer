/**
 * Where the app's own preferences live.
 *
 * They used to live in `localStorage`, scattered across whichever module
 * happened to need one, with the line between "this is a preference" and "this
 * is configuration" drawn by history rather than by anything. Two consequences
 * were real rather than cosmetic: clearing the webview's data (or moving to a
 * new machine) silently reset every one of them — including the recent-projects
 * list — and nothing could back them up, because nothing knew what the full set
 * was. This module is that missing registry, and `config.db` is now the store.
 *
 * ## The synchronous problem
 *
 * `localStorage` is synchronous and SQLite through the Tauri plugin is not,
 * while the two hottest readers are synchronous by nature: i18n picks a
 * language as its module initializes, and `appStore` computes its whole initial
 * state — theme, fonts, panel widths — at module scope. So the store here is a
 * plain in-memory `Map`, filled once by `hydratePrefs()` *before* anything that
 * reads a preference is imported (see `main.tsx`). Reads stay synchronous;
 * writes update the map and persist in the background.
 *
 * Until hydration — vitest, browser dev, and any path where the database
 * cannot be reached — every call falls through to `localStorage` exactly as
 * before. That is deliberate: a preference store that cannot reach its database
 * should cost the author their preferences syncing, not their app starting.
 */

/** Fixed keys. One row each. */
import { isSamePath } from "./paths";

export const PREF_KEYS = [
  "app:privacyControl",
  "ai:semanticDefaults",
  "app:mcpBeta",
  "app:mcpServers",
  "app:theme",
  // Which appearance theme each polarity uses — a theme file's id, or the
  // built-in (`paper` / `night`). The mode above resolves the polarity, the
  // polarity picks one of these: 「跟随系统」 is a pair (lib/theme/install).
  "app:themeLight",
  "app:themeDark",
  "app:language",
  "app:fontScheme",
  "app:markdownTheme",
  "app:contentMode",
  "app:contentLight",
  "app:contentDark",
  "app:previewZoom",
  "app:sidebarWidth",
  "app:rightPanelWidth",
  "app:recentProjects",
  "app:pinnedProjects",
  "app:projectOpenedAt",
  "app:pinHintDone",
  "app:loreBudgetTokens",
  "app:contextUtilization",
  // 对话归纳：自动归纳开关 + 两条阈值滑块（lib/agent/compact → compactTriggerFor）。
  "app:autoCompact",
  "app:compactTriggerTokens",
  "app:compactTriggerRatio",
  "app:aiDrawerMode",
  "app:aiCompanionMode",
  "app:aiCompanionWidth",
  "app:bookmarksDockOpen",
  "app:bookmarksDockLayout",
  // 条目详情打开成哪种看法：阅读（书页）/ 管理（三栏台）。缺席＝阅读。
  // 常量与解析在 lib/lore/readView（LORE_DETAIL_MODE_PREF）。
  "app:loreDetailMode",
  "app:draftCount",
  "app:generateSettings",
  "app:generateDocuments",
  "app:defaultMaxOutput",
  // Longest edge a picture may have when it is sent to a model; anything
  // over it is downscaled first. 0 = never resize. See lib/image/downscalePlan.
  "app:imageMaxLongEdge",
  // The `detail` hint sent beside a picture ("low" | "high"); absent/"" sends
  // no field at all, which is what every endpoint reads as "your choice".
  // See lib/ai/imagePart.
  "app:imageDetail",
  "app:apiLogEnabled",
  "app:pptxExportBeta",
  "app:googleSlidesBeta",
  "app:googleSlidesClientId",
  "app:googleSlidesAccount",
  "app:docxExportBeta",
  "app:xlsxExportBeta",
  // Which 排版格式 preset an export uses when the model names none. An id, and
  // an installation property: one 公文 format is reused across every project.
  "app:docxDefaultFormat",
  "app:roleplayBeta",
  "app:roleplayMode",
  "app:translateBeta",
  "app:comfyuiBeta",
  // 助手工具包模式（orchestrator 档）的 Beta 开关 — lib/agent/packFlag.
  "app:toolPackOrchestratorBeta",
  // 状态记忆（SKILL.state 模式）的 Beta 开关 — lib/agent/stateFlag.
  "app:skillStateBeta",
  // 状态记忆开着时的子选项：新会话一开始就点亮状态记忆 — lib/agent/stateFlag.
  "app:skillStateDefaultOn",
  // 扮演的输入语法提示是否已经被作者收起过。四种标记要在第一次就看见——
  // 折成一行之后它只是四个符号，不认识的人不会去点「展开」。
  "app:roleplaySyntaxSeen",
  // 外观从「通用」搬出来之后，通用页顶的路标与导航上的「新」小框只到作者第一次
  // 打开外观页为止（设计稿 05m 1n）。首次提示类，跟 pinHintDone 一样只属于这台机器。
  "app:appearanceSeen",
  // The set of engine built-ins the author was already told this webview
  // lacks (lib/webviewCaps). Machine-local: the engine is the machine's.
  "app:webviewCapsNoticed",
  "app:notifyEnabled",
  "app:notifyApproval",
  "app:notifyDone",
  "app:notifyError",
  // Knowledge-base sync: the server's address. An installation property, not a
  // project one — several projects share one server. Its token lives in the OS
  // keyring instead (see lib/sync/config).
  "app:kbServerUrl",
  // When this machine last reached that server — the 「上次连通」 clause on the
  // anchor card's offline strip (设计稿 03d 屏 1g). Installation-level like the URL.
  "app:kbLastConnectedAt",
  "app:kbLocalBackupLimit",
  "manuscript:onboarding-done",
  "ai:activeModelId",
  "ai:activePromptId",
  "ai:memoryModelId",
  "ai:imageModelId",
  "ai:recentModels",
  "ai:blockedModels",
  "ai:subagent:search:modelId",
  "ai:subagent:search:enabled",
  "ai:subagent:vision:modelId",
  "ai:subagent:vision:enabled",
  "ai:subagent:longread:modelId",
  "ai:subagent:longread:enabled",
  "ai:subagent:pdf:modelId",
  "ai:subagent:pdf:enabled",
  "ai:subagent:imagegen:modelId",
  "ai:subagent:imagegen:enabled",
  "ai:subagent:translate:modelId",
  "ai:subagent:translate:enabled",
  "ai:subagent:writer:modelId",
  "ai:subagent:writer:enabled",
  "ai:subagent:asr:modelId",
  "ai:subagent:asr:enabled",
  // 音频转写（Beta）— lib/asr/flag：开关，以及两个产物偏好（时间戳缺席＝开，分离缺席＝关）。
  "app:asrBeta",
  "ai:asr:timestamps",
  "ai:asr:diarization",
  // 命令行（Beta）— lib/cli/flag：助手能不能提议在这台电脑上跑一条命令。
  "app:cliBeta",
  // 免审批命令：作者列出的程序名（JSON 数组）— lib/cli/allowlist。机器本地。
  "app:cliAllowlist",
  // 外部子代理开关、各代理本机可执行文件路径、沙箱与默认执行模式 — lib/extagent/*。机器本地。
  "app:acpBeta",
  "app:acpAgyPath",
  "app:acpSandbox",
  "app:acpAgyDefaultMode",
  "app:extCodexPath",
  "app:extCodexSandbox",
  "app:extCodexDefaultMode",
  // 写手的一次性说明看过没有。设置卡上的「再看一次说明」清掉它。
  "ai:writerIntroSeen",
  // 翻译时要不要从知识库抽术语表。默认开——没有知识库时它自然抽不到东西。
  "ai:translate:useLore",
  // 翻译每块行数（设置 → 子代理）— lib/translate/flag.
  "ai:translate:linesPerChunk",
] as const;

/**
 * Key *families*: one row per project, the project's path appended.
 *
 * These are the ones that need collecting — see `prunePrefsWithPrefix`. A key
 * carrying an absolute path stops matching the moment the author renames or
 * moves the folder, and nothing was ever removing the leftovers.
 */
export const PINNED_LORE_PREFIX = "ai:pinnedLore:";
/**
 * 这个项目的**取材范围**（知识库集合名，见 lib/lore/collections）。
 *
 * 按项目一行，和置顶同一个理由：范围是「我现在在写哪一摊活」，跨项目共用一个值
 * 只会让打开另一个项目时围栏莫名其妙地还立着。空值/缺席＝全部。
 */
export const LORE_SCOPE_PREFIX = "lore:scope:";
export const SEMANTIC_LORE_PREFIX = "lore:semantic:";
export const PRIVACY_CONSENT_PREFIX = "privacy:consent:";
/** Per-project reading bookmarks beside the editor (distinct from `PINNED_LORE_PREFIX`, which forces AI prompt injection). */
export const WRITE_BOOKMARKS_PREFIX = "write:bookmarks:";
export const PREF_KEY_PREFIXES = [PRIVACY_CONSENT_PREFIX, PINNED_LORE_PREFIX, LORE_SCOPE_PREFIX, SEMANTIC_LORE_PREFIX, WRITE_BOOKMARKS_PREFIX] as const;

/**
 * Preferences that describe *this machine* rather than the author's taste, and
 * so must not travel in a config backup: paths that exist on one computer and
 * not another, and a first-run flag whose whole job is to be false once.
 */
export const MACHINE_LOCAL_PREF_KEYS: readonly string[] = [
  "app:kbLocalBackupLimit",
  "app:privacyControl",
  "app:mcpBeta",
  "app:mcpServers",
  // Absolute document paths and their continuation choices stay on this machine.
  "app:generateDocuments",
  "app:recentProjects",
  "app:pinnedProjects",
  "app:projectOpenedAt",
  "app:pinHintDone",
  "app:appearanceSeen",
  "app:webviewCapsNoticed",
  "manuscript:onboarding-done",
  // Trust in a program on *this* computer — the same name may be a different
  // program on another one, and the author never nodded there.
  "app:cliAllowlist",
  // External subagent toggles, local executable paths, sandbox and default mode flags stay on this machine.
  "app:acpBeta",
  "app:acpAgyPath",
  "app:acpSandbox",
  "app:acpAgyDefaultMode",
  "app:extCodexPath",
  "app:extCodexSandbox",
  "app:extCodexDefaultMode",
  // Google Slides Lab toggle & OAuth connection state stay on this machine.
  "app:googleSlidesBeta",
  "app:googleSlidesClientId",
  "app:googleSlidesAccount",
];

/**
 * Preferences that describe *this window* rather than the installation.
 *
 * The second axis beside `MACHINE_LOCAL_PREF_KEYS`, and a different question:
 * that one asks "may this travel to another computer", this one asks "may
 * another window on this computer speak through it".
 *
 * Every key here is still persisted, and still read at startup — a window
 * coming back on the tab and the model it was last left on is the whole point.
 * What changes is that `refreshPrefs` will not adopt them: the row is where
 * *this* window restores from, not a channel the other window talks over. The
 * distinction is invisible in a single-instance app and load-bearing in
 * several, because these are exactly the values the author is holding in their
 * hands while they work — the assistant's tab, the model it will run, the
 * width of the panel they just dragged. Letting a focus event pull them to
 * another window's choice moves the UI out from under someone who is looking
 * at it, which no amount of "but it is a preference" makes acceptable.
 *
 * The test of membership is not "is it UI state" but "would the author be
 * surprised to find the other window had changed it": a theme is a taste and
 * belongs to the installation, a font scheme likewise. A drawer tab is a place
 * you are standing.
 */
export const WINDOW_LOCAL_PREF_KEYS: readonly string[] = [
  "app:generateSettings",
  "app:generateDocuments",
  // The assistant drawer's tab (生成 / 聊天 / 一致性 / 扮演) and dock state.
  "app:aiDrawerMode",
  "app:roleplayMode",
  "app:aiCompanionMode",
  "app:aiCompanionWidth",
  "app:bookmarksDockOpen",
  "app:bookmarksDockLayout",
  // Layout the author drags: both side panels, preview zoom, and draft count.
  "app:sidebarWidth",
  "app:rightPanelWidth",
  "app:previewZoom",
  "app:draftCount",
  // "What is selected right now" — the header model picker, the prompt, and
  // the two model picks made from a modal rather than from Settings. The
  // subagent bindings deliberately stay shared: those are configured once in
  // Settings → 子代理, which is installation configuration, not a place the
  // author stands.
  "ai:activeModelId",
  "ai:activePromptId",
  "ai:memoryModelId",
  "ai:imageModelId",
];

const TABLE = "prefs";

const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

const cache = new Map<string, string>();
let hydrated = false;

/** True once the database is the store. Exposed for tests and diagnostics. */
export function prefsHydrated(): boolean {
  return hydrated;
}

// ─── localStorage, as the pre-hydration store and the migration source ───────
// Every access is guarded: vitest's node environment has no `localStorage` at
// all, and a browser in private mode can throw on write.

function lsGet(key: string): string | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function lsSet(key: string, value: string): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(key, value);
  } catch {
    // A preference that fails to persist is not worth failing the write over.
  }
}

function lsRemove(key: string): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.removeItem(key);
  } catch {
    /* see above */
  }
}

function lsKeys(): string[] {
  try {
    return typeof localStorage !== "undefined" ? Object.keys(localStorage) : [];
  } catch {
    return [];
  }
}

/** Whether `key` is one this module owns — the filter the migration runs on. */
export function isPrefKey(key: string): boolean {
  return (
    (PREF_KEYS as readonly string[]).includes(key) ||
    PREF_KEY_PREFIXES.some((p) => key.startsWith(p) && key.length > p.length)
  );
}

// ─── The synchronous API every caller uses ───────────────────────────────────

export function readPref(key: string): string | null {
  return hydrated ? cache.get(key) ?? null : lsGet(key);
}

export function writePref(key: string, value: string): void {
  if (!hydrated) {
    lsSet(key, value);
    return;
  }
  cache.set(key, value);
  enqueue((db) =>
    db.execute(`INSERT OR REPLACE INTO ${TABLE} (key, value) VALUES (?, ?)`, [key, value]),
  );
}

/** Persist before publishing a value whose durability guards a secret write.
 * Unlike ordinary UI preferences, a missing account registry is not harmless.
 * Keep errors visible to this caller while leaving the shared queue usable.
 */
export async function writePrefConfirmed(key: string, value: string): Promise<void> {
  if (!hydrated) throw new Error("Preferences database is unavailable.");
  const operation = writeChain.then(async () => {
    const db = await openDb();
    await db.execute(`INSERT OR REPLACE INTO ${TABLE} (key, value) VALUES (?, ?)`, [key, value]);
    cache.set(key, value);
  });
  writeChain = operation.catch(() => {});
  await operation;
}

/**
 * Write `value`, but let another app instance's concurrent write survive.
 *
 * `writePref` is last-writer-wins over the *whole* row, which is right for a
 * scalar (a theme, a width) and wrong for a row holding a list two instances
 * both append to: each writes the full list from its own startup snapshot, so
 * whichever saves second silently drops the other's addition — the
 * recent-projects list was the real casualty. This variant keeps the
 * synchronous cache write (the caller's next read must see its own value) and
 * does the persistence as read-merge-write inside the ordinary write chain,
 * with `merge` deciding how the database's current row and ours combine. The
 * cache picks up the merged result afterwards unless a later write for the
 * same key has already superseded this one.
 */
export function writePrefMerged(
  key: string,
  value: string,
  merge: (dbValue: string | null, value: string) => string,
): void {
  if (!hydrated) {
    // Pre-hydration there is no shared database to race over.
    lsSet(key, value);
    return;
  }
  cache.set(key, value);
  enqueue(async (db) => {
    const rows =
      (await db.select<{ value: string }[]>(`SELECT value FROM ${TABLE} WHERE key = ?`, [key])) ?? [];
    const dbValue = typeof rows[0]?.value === "string" ? rows[0].value : null;
    const merged = merge(dbValue, value);
    if (cache.get(key) === value) cache.set(key, merged);
    await db.execute(`INSERT OR REPLACE INTO ${TABLE} (key, value) VALUES (?, ?)`, [key, merged]);
  });
}

export function deletePref(key: string): void {
  if (!hydrated) {
    lsRemove(key);
    return;
  }
  cache.delete(key);
  enqueue((db) => db.execute(`DELETE FROM ${TABLE} WHERE key = ?`, [key]));
}

/**
 * Drop every key under `prefix` whose suffix `keep` rejects.
 *
 * The collector for the per-project families above. Synchronous against the
 * cache — the caller's next read must not still see a key this just removed —
 * with the deletes persisted in the background like any other write.
 */
export function prunePrefsWithPrefix(prefix: string, keep: (suffix: string) => boolean): string[] {
  if (!hydrated) return [];
  const doomed = [...cache.keys()].filter((k) => k.startsWith(prefix) && !keep(k.slice(prefix.length)));
  for (const key of doomed) deletePref(key);
  return doomed;
}

/**
 * Drop every preference — the prefs half of 重置应用配置 (`lib/appReset`).
 *
 * Awaited rather than fire-and-forget, unlike every other write here: the
 * caller reloads the window straight afterwards, and a `DELETE` still sitting
 * in the write chain when the webview tears down is a reset that silently did
 * not happen. It goes *through* the chain all the same, so a preference written
 * a moment earlier cannot land after the wipe.
 *
 * `localStorage` is swept too. It is the pre-hydration store, and any copy left
 * there would be migrated back into the database on the next launch — the reset
 * would appear to work and then undo itself on restart.
 */
export async function clearAllPrefs(): Promise<void> {
  for (const key of lsKeys()) {
    if (isPrefKey(key)) lsRemove(key);
  }
  if (!hydrated) return;
  cache.clear();
  enqueue((db) => db.execute(`DELETE FROM ${TABLE}`));
  await flushPrefs();
}

/** Every stored key, for the config backup and for diagnostics. */
export function prefEntries(): [string, string][] {
  if (hydrated) return [...cache.entries()];
  return lsKeys()
    .filter(isPrefKey)
    .map((k) => [k, lsGet(k) ?? ""] as [string, string]);
}

/** The subset a config backup should carry (see `MACHINE_LOCAL_PREF_KEYS`). */
export function portablePrefEntries(): [string, string][] {
  return prefEntries().filter(
    ([k]) => !MACHINE_LOCAL_PREF_KEYS.includes(k) && !PREF_KEY_PREFIXES.some((p) => k.startsWith(p)),
  );
}

/**
 * Apply preferences from a config backup.
 *
 * Restricted to the portable set on the way in as well as on the way out: a
 * backup hand-edited (or written by a future version) to carry a
 * recent-projects list must not be able to plant paths from another machine.
 * Returns how many were applied. The caller reloads the UI afterwards — these
 * land in the store, not in the already-computed React state.
 */
export function applyPrefEntries(entries: [string, string][]): number {
  let applied = 0;
  for (const [key, value] of entries) {
    if (!isPrefKey(key) || MACHINE_LOCAL_PREF_KEYS.includes(key)) continue;
    if (PREF_KEY_PREFIXES.some((p) => key.startsWith(p))) continue;
    if (typeof value !== "string") continue;
    writePref(key, value);
    applied++;
  }
  return applied;
}

// ─── Persistence ─────────────────────────────────────────────────────────────

type Db = {
  execute: (sql: string, args?: unknown[]) => Promise<unknown>;
  select: <T>(sql: string, args?: unknown[]) => Promise<T>;
};

/**
 * Loaded lazily so that importing this module never pulls in the Tauri SQL
 * plugin. Half the test suite imports a store that reads a preference, and
 * none of them should have to mock a database to do it.
 */
async function openDb(): Promise<Db> {
  const { getGlobalDb } = await import("./project");
  const db = (await getGlobalDb()) as unknown as Db;
  await db.execute(`CREATE TABLE IF NOT EXISTS ${TABLE} (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  return db;
}

/**
 * One chain for every write.
 *
 * Two `setPref` calls for the same key resolve in whatever order the driver
 * finishes them, and the loser wins the row — a slider dragged quickly is
 * enough to produce that. Serializing makes last-call-wins actually true.
 * Failures are logged and swallowed: the in-memory value is already correct,
 * so the cost is that one preference does not survive the restart, which is
 * not worth propagating into whatever the author was doing.
 */
let writeChain: Promise<void> = Promise.resolve();

function enqueue(op: (db: Db) => Promise<unknown>): void {
  writeChain = writeChain
    .then(async () => {
      await op(await openDb());
    })
    .catch((e) => console.warn("[prefs] could not persist a preference:", e));
}

/** Awaits the pending writes. For tests and for a clean shutdown. */
export async function flushPrefs(): Promise<void> {
  await writeChain;
}

/**
 * Re-read every row and make the cache match the database.
 *
 * Multi-instance support: several app processes share one `config.db`, and
 * after hydration each treats its in-memory cache as the store — so a
 * preference changed in one window simply never reaches another until
 * restart. Window focus is the moment that gap becomes visible (the author
 * just came *from* the other window), so `usePrefsFocusSync` calls this
 * there, mirroring the file-tree's focus refresh. Own pending writes are
 * flushed first so re-reading cannot roll them back.
 *
 * `WINDOW_LOCAL_PREF_KEYS` are pinned to this window's own values rather than
 * adopted, and so can never appear in the result. Pinning at the cache — not
 * at the one caller that repaints — is deliberate: the cache is what every
 * reader sees, including the ones that read a preference at call time and the
 * stores that mirrored theirs at startup. Adopting the row and then declining
 * to repaint would leave those two disagreeing about which model is selected,
 * which is the same bug wearing a quieter shirt.
 *
 * Returns the keys whose value here actually changed — empty when nothing
 * did, which is what keeps a no-op focus from firing the animated theme
 * repaint, and what lets the caller apply only the parts that moved.
 */
export async function refreshPrefs(): Promise<string[]> {
  if (!hydrated) return [];
  await flushPrefs();
  let rows: { key: string; value: string }[];
  try {
    rows =
      (await (await openDb()).select<{ key: string; value: string }[]>(
        `SELECT key, value FROM ${TABLE}`,
      )) ?? [];
  } catch (e) {
    console.warn("[prefs] could not re-read the preference store:", e);
    return [];
  }
  const next = new Map<string, string>();
  for (const r of rows) {
    if (typeof r?.key === "string" && typeof r?.value === "string") next.set(r.key, r.value);
  }
  // Our own value stands for the window-local ones — including its absence,
  // so a row another window created cannot arrive here as a "change".
  for (const key of WINDOW_LOCAL_PREF_KEYS) {
    const mine = cache.get(key);
    if (mine === undefined) next.delete(key);
    else next.set(key, mine);
  }
  const changed: string[] = [];
  for (const [k, v] of next) {
    if (cache.get(k) !== v) changed.push(k);
  }
  for (const k of cache.keys()) {
    if (!next.has(k)) changed.push(k);
  }
  if (!changed.length) return [];
  cache.clear();
  for (const [k, v] of next) cache.set(k, v);
  return changed;
}

// ─── Hydration ───────────────────────────────────────────────────────────────

/**
 * Load every preference into memory, migrating anything still in
 * `localStorage`, and make the database the store from here on.
 *
 * Called once from `main.tsx` before the modules that read preferences are
 * imported. Resolves either way: outside Tauri there is no database to read,
 * and inside Tauri a database that will not open leaves the app on
 * `localStorage` rather than starting with every preference at its default.
 */
export async function hydratePrefs(): Promise<void> {
  if (hydrated || !isTauri) return;
  let db: Db;
  try {
    db = await openDb();
    const rows =
      (await db.select<{ key: string; value: string }[]>(`SELECT key, value FROM ${TABLE}`)) ?? [];
    for (const r of rows) {
      if (typeof r?.key === "string" && typeof r?.value === "string") cache.set(r.key, r.value);
    }
  } catch (e) {
    console.warn("[prefs] could not open the preference store; staying on localStorage:", e);
    return;
  }

  await migrateFromLocalStorage(db);
  hydrated = true;
  collectOrphanedProjectPrefs();
}

/**
 * Move preferences left behind by a build that stored them in the webview.
 *
 * Written to the database *before* being removed from `localStorage`, one key
 * at a time: the reverse order turns a failed write into a lost preference,
 * and a run interrupted halfway simply migrates the rest next launch. A key
 * already in the database wins — the database has been the store since the
 * moment this function first succeeded, so a `localStorage` copy that outlived
 * it is stale by definition.
 */
async function migrateFromLocalStorage(db: Db): Promise<void> {
  for (const key of lsKeys()) {
    if (!isPrefKey(key)) continue;
    const value = lsGet(key);
    if (value == null) continue;
    try {
      if (!cache.has(key)) {
        await db.execute(`INSERT OR REPLACE INTO ${TABLE} (key, value) VALUES (?, ?)`, [key, value]);
        cache.set(key, value);
      }
      lsRemove(key);
    } catch (e) {
      console.warn(`[prefs] could not migrate ${key}; leaving it in localStorage:`, e);
    }
  }
}

/** One project-list row as a plain string list; `null` = unreadable. */
function storedProjectList(key: string): string[] | null {
  try {
    const raw = JSON.parse(cache.get(key) ?? "[]") as unknown;
    return Array.isArray(raw) ? raw.filter((p): p is string => typeof p === "string") : [];
  } catch {
    return null;
  }
}

/**
 * Drop per-project preferences whose project is no longer listed anywhere.
 *
 * `ai:pinnedLore:<absolute path>` accumulated one row per project ever opened
 * and nothing ever removed one — renaming or moving a folder orphaned its row
 * permanently, and even "clear recent projects" left them all behind. The
 * project lists are the app's own answer to "which projects still exist", so
 * they are the right thing to collect against; a project the author reopens
 * later simply starts with nothing pinned, which is what it would have shown
 * anyway.
 *
 * **Both** lists, not just the recents: a pinned project can outlive the
 * recents row (`lib/recentProjects` → `splitProjects`, and the cross-instance
 * race its header documents), and it is still on screen in 「已固定」 —
 * sweeping it here would delete the lore pins of a project the author
 * deliberately kept. An unreadable row is not evidence of anything, so either
 * one being unparseable calls the whole sweep off.
 *
 * Matched with `isSamePath`, not string equality: a row written by an older
 * build carries the host's spelling of the same path.
 */
function collectOrphanedProjectPrefs(): void {
  const recents = storedProjectList("app:recentProjects");
  const pinned = storedProjectList("app:pinnedProjects");
  if (recents === null || pinned === null) return;
  const alive = [...recents, ...pinned];
  const keep = (path: string) => alive.some((p) => isSamePath(p, path));
  const dropped = [
    ...prunePrefsWithPrefix(PINNED_LORE_PREFIX, keep),
    ...prunePrefsWithPrefix(WRITE_BOOKMARKS_PREFIX, keep),
  ];
  if (dropped.length) {
    console.info(`[prefs] released ${dropped.length} preference(s) for projects no longer listed.`);
  }
}

/** Test seam: forget everything and go back to the pre-hydration behaviour. */
export function resetPrefsForTest(): void {
  cache.clear();
  hydrated = false;
  writeChain = Promise.resolve();
}

/** Security decisions must read the shared DB and fail closed, never a stale/fallback cache. */
export async function readPrefConfirmed(key: string): Promise<string | null> {
  if (!hydrated) throw new Error("Preferences database is unavailable.");
  await flushPrefs();
  const rows = await (await openDb()).select<{ value: string }[]>(
    `SELECT value FROM ${TABLE} WHERE key = ?`, [key],
  );
  return typeof rows[0]?.value === "string" ? rows[0].value : null;
}
