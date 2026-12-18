/**
 * `.ai-writer/roleplay/` 的读写。
 *
 *   .ai-writer/roleplay/
 *   ├── agents.json          花名册：顺序、元数据、作者身份
 *   └── <agentId>/
 *       ├── agent.md         人设卡（frontmatter + 作者手写的扮演指令）
 *       ├── transcript.md    对话记录（资产，见 ./transcript）
 *       ├── memory.md        角色记忆：约定 / 待办 / 事件 / 关系（见 ./memory）
 *       ├── summary.md       滚动摘要（压缩时写）
 *       ├── session.json     wire history + meta（缓存，可丢）
 *       └── archive/         历次「新开会话」封存的旧场次
 *           ├── transcript-01.md
 *           ├── summary-01.md      （有才存）
 *           └── memory-01.md       （只在作者选了「同时清空记忆」时才有）
 *
 * 落在项目目录而不是 `chat_sessions` 表：那张表每次写入都把自己裁到最新
 * 5 个会话，对话助手的对话是缓存、删了无所谓，而攒了两周的角色互动被一次
 * 普通提问挤掉是不可接受的数据丢失。放在 `.ai-writer/` 下还顺带被
 * `projectBackup` 带走（它的排除表是白名单式的）。
 */

import {
  fileExists, makeDir, readDir, readFile, removeFile, renamePath, writeFile,
} from "../fs/fileio";
import {
  deserializeChatSession, serializeChatSession, type ChatSnapshot,
} from "../agent/chatSession";
import type { StreamMessage } from "../ai/types";
import type { FacetImageCandidate } from "../context/facetImages";
import { toPosixPath } from "../paths";
import {
  isValidAgentId, NO_PERSONA, type AuthorPersona, type FacetStateChange, type FacetVisibility,
  type KnowledgePoolEntry, type RoleKnowledgeConfig, type RoleplayAgent,
} from "./model";
import { cleanFacetOverrides, sanitizeKnowledge } from "./knowledge";
import { renderTranscript } from "./transcript";

function roleplayDir(projectPath: string): string {
  return `${projectPath}/.ai-writer/roleplay`;
}

export function agentDir(projectPath: string, agentId: string): string {
  if (!isValidAgentId(agentId)) throw new Error(`invalid agent id: ${agentId}`);
  return `${roleplayDir(projectPath)}/${agentId}`;
}

export const rosterPath = (p: string) => `${roleplayDir(p)}/agents.json`;
export const personaPath = (p: string, id: string) => `${agentDir(p, id)}/agent.md`;
export const transcriptPath = (p: string, id: string) => `${agentDir(p, id)}/transcript.md`;
export const summaryPath = (p: string, id: string) => `${agentDir(p, id)}/summary.md`;
export const memoryPath = (p: string, id: string) => `${agentDir(p, id)}/memory.md`;
export const sessionPath = (p: string, id: string) => `${agentDir(p, id)}/session.json`;

interface Roster {
  authorPersona: AuthorPersona;
  /** 显示顺序即数组顺序。 */
  agents: RoleplayAgent[];
}

// ─── 花名册 ──────────────────────────────────────────────────────────────────

function coercePersona(raw: unknown): AuthorPersona {
  if (!raw || typeof raw !== "object") return NO_PERSONA;
  const p = raw as Record<string, unknown>;
  // 认不出的 mode 一律读成 `none`（导演）——那是默认档，也是最不会说错话的一档。
  const mode: AuthorPersona["mode"] =
    p.mode === "lore" || p.mode === "prompt" || p.mode === "stranger" ? p.mode : "none";
  return {
    mode,
    dirPath: typeof p.dirPath === "string" ? toPosixPath(p.dirPath) : null,
    prompt: typeof p.prompt === "string" ? p.prompt : "",
  };
}

function coerceFacetOverrides(raw: unknown): Record<string, FacetVisibility> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: Record<string, FacetVisibility> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k && (v === "resident" || v === "hidden")) out[k] = v;
  }
  return cleanFacetOverrides(out);
}

function coerceKnowledge(raw: unknown, primaryDirPath: string | null): RoleKnowledgeConfig | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const mode: RoleKnowledgeConfig["mode"] = r.mode === "all" ? "all" : "restricted";
  const primaryFacets = coerceFacetOverrides(r.primaryFacets);
  const pool: KnowledgePoolEntry[] = [];
  if (Array.isArray(r.pool)) {
    for (const item of r.pool) {
      if (!item || typeof item !== "object") continue;
      const entry = item as Record<string, unknown>;
      if (typeof entry.dirPath !== "string" || !entry.dirPath.trim()) continue;
      const facets = coerceFacetOverrides(entry.facets);
      pool.push({
        dirPath: toPosixPath(entry.dirPath),
        core: entry.core === "resident" ? "resident" : "default",
        ...(facets ? { facets } : {}),
      });
    }
  }
  return sanitizeKnowledge(
    { mode, ...(primaryFacets ? { primaryFacets } : {}), pool },
    primaryDirPath,
  );
}

function coerceAgent(raw: unknown): RoleplayAgent | null {
  if (!raw || typeof raw !== "object") return null;
  const a = raw as Record<string, unknown>;
  if (typeof a.id !== "string" || !isValidAgentId(a.id)) return null;
  const kind = a.kind === "narrator" ? "narrator" : "character";
  const primaryDirPath = kind === "narrator" || typeof a.primaryDirPath !== "string" ? null : toPosixPath(a.primaryDirPath);
  const knowledge = kind === "character" ? coerceKnowledge(a.knowledge, primaryDirPath) : undefined;
  return {
    id: a.id,
    kind,
    name: typeof a.name === "string" && a.name.trim() ? a.name : a.id,
    // Normalised on read, not migrated: the roster is the only `.ai-writer`
    // JSON holding absolute paths, and these are matched by identity against a
    // live `LoreEntity.dirPath`. A stale spelling shows up as every character
    // reporting "primary entity gone" — see docs/feature/path-spelling-plan.md §3.
    primaryDirPath,
    // 主角条目的裸 pin 在**读取时**剥掉：它的正文住在 system 层的「## 你是谁」里，
    // 再绑一次就是同一个文件在同一次请求里出现两遍。绑定器现在也不让选它了，这一行
    // 是给早于那次改动的花名册用的——迁移做在读取侧，不重写作者的文件。
    // 特征 pin（`<dirPath>#<facet>`）不受影响：那是主角条目里的一段，常驻它是有意义的。
    boundPaths: Array.isArray(a.boundPaths)
      ? a.boundPaths
          .filter((x): x is string => typeof x === "string")
          .map(toPosixPath)
          .filter((pin) => kind === "narrator" || typeof a.primaryDirPath !== "string"
            || pin !== toPosixPath(a.primaryDirPath))
      : [],
    ...(knowledge ? { knowledge } : {}),
    modelId: typeof a.modelId === "string" ? a.modelId : null,
    areaId: typeof a.areaId === "string" ? a.areaId : null,
    authorPersona: a.authorPersona ? coercePersona(a.authorPersona) : null,
    createdAt: typeof a.createdAt === "number" ? a.createdAt : 0,
    updatedAt: typeof a.updatedAt === "number" ? a.updatedAt : 0,
    turnCount: typeof a.turnCount === "number" ? a.turnCount : 0,
    // 旧花名册没有这个字段，读成 null = 「没有基线」，于是不会误报「已更新」。
    //
    // `boundHash` 是它的旧名（那时只覆盖绑定块）。**读旧值而不是丢掉它**：丢掉
    // 就是基线归 null，而对一个已经有活 session.json 的 agent 来说，基线只在
    // 重新播种时才会被重建——它会安静地再也不亮提示。迁过来的旧值算法不同、
    // 必然对不上，于是每个 agent 会亮一次「设定已更新」，作者点一下「刷新设定」
    // 就回到正轨；一次可解释的误报，好过一个永远不响的提示。
    contextHash: typeof a.contextHash === "string"
      ? a.contextHash
      : (typeof a.boundHash === "string" ? a.boundHash : null),
  };
}

/**
 * 读花名册。**损坏时扫目录重建**，而不是把作者的 agent 全部当作不存在。
 *
 * 每个 agent.md 的 frontmatter 重复了 id/kind/name/primary，正是为了这一刻：
 * agents.json 是权威，但它不是唯一的真相来源。重建结果不写回——写回会在
 * 一次读失败上叠加一次写失败的风险；调用方拿到 `rebuilt` 自己决定。
 */
export async function loadRoster(projectPath: string): Promise<{ roster: Roster; rebuilt: boolean }> {
  const path = rosterPath(projectPath);
  try {
    if (await fileExists(path)) {
      const raw = JSON.parse(await readFile(path)) as Record<string, unknown>;
      const rawList = Array.isArray(raw.agents) ? raw.agents : null;
      const agents = (rawList ?? [])
        .map(coerceAgent)
        .filter((a): a is RoleplayAgent => a !== null);
      // 合法的空花名册（新项目）不触发重建；`agents` 字段缺失/不是数组，或者
      // 条目一个都认不出来，才算损坏。这里曾经是两个返回相同值的死分支——
      // 于是「JSON 合法但条目全坏」这种损坏返回了空花名册，目录重建从未发生，
      // 与本函数 docstring 的承诺相反。
      if (rawList !== null && (agents.length > 0 || rawList.length === 0)) {
        return { roster: { authorPersona: coercePersona(raw.authorPersona), agents }, rebuilt: false };
      }
      console.warn("[roleplay] agents.json entries unreadable, rebuilding from directories");
      const rebuilt = await rebuildRoster(projectPath);
      // 条目坏了不等于 persona 也坏了——能救的都带上。
      return {
        roster: { authorPersona: coercePersona(raw.authorPersona), agents: rebuilt },
        rebuilt: rebuilt.length > 0,
      };
    }
  } catch (e) {
    console.warn("[roleplay] agents.json unreadable, rebuilding from directories:", e);
  }
  const agents = await rebuildRoster(projectPath);
  return { roster: { authorPersona: NO_PERSONA, agents }, rebuilt: agents.length > 0 };
}

async function rebuildRoster(projectPath: string): Promise<RoleplayAgent[]> {
  const dir = roleplayDir(projectPath);
  if (!(await fileExists(dir))) return [];
  const out: RoleplayAgent[] = [];
  for (const entry of await readDir(dir)) {
    if (!entry.isDirectory || !isValidAgentId(entry.name)) continue;
    try {
      const meta = parsePersonaFrontmatter(await readFile(personaPath(projectPath, entry.name)));
      out.push({
        id: entry.name,
        kind: meta.kind,
        name: meta.name || entry.name,
        primaryDirPath: null,   // 只有花名册记绝对路径，人设卡里是相对的展示用值
        boundPaths: [],
        modelId: null,
        areaId: null,
        authorPersona: null,
        createdAt: 0,
        updatedAt: 0,
        turnCount: 0,
        contextHash: null,
      });
    } catch {
      // 连人设卡都读不出的目录不值得猜，跳过。
    }
  }
  return out;
}

export async function saveRoster(projectPath: string, roster: Roster): Promise<void> {
  await makeDir(roleplayDir(projectPath));
  const data = { v: 1, authorPersona: roster.authorPersona, agents: roster.agents };
  const path = rosterPath(projectPath);
  const temporary = path + "." + crypto.randomUUID() + ".tmp";
  try {
    await writeFile(temporary, JSON.stringify(data, null, 2) + "\n");
    await renamePath(temporary, path);
  } finally {
    await removeFile(temporary).catch(() => {});
  }
}

// ─── 人设卡 ──────────────────────────────────────────────────────────────────

interface PersonaMeta {
  kind: "character" | "narrator";
  name: string;
}

function parsePersonaFrontmatter(md: string): PersonaMeta {
  const m = md.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const meta: PersonaMeta = { kind: "character", name: "" };
  if (!m) return meta;
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^(\w+):\s*(.*)$/);
    if (!kv) continue;
    if (kv[1] === "kind" && kv[2].trim() === "narrator") meta.kind = "narrator";
    if (kv[1] === "name") meta.name = kv[2].trim();
  }
  return meta;
}

/** Keep the original text (including author frontmatter) for a failed editor commit. */
export async function readPersonaSource(projectPath: string, agentId: string, strict: boolean): Promise<string | null> {
  const path = personaPath(projectPath, agentId);
  if (!(await fileExists(path))) {
    // fs_exists may return false on access errors. A writer may accept a blank
    // card only after verifying the file is absent in a readable directory.
    if (!strict || !(await readDir(agentDir(projectPath, agentId))).some(e => e.name === "agent.md")) return null;
  }
  return readFile(path);
}

/** Runtime context can omit an unreadable card. An editor that will write it back must surface read errors. */
export async function loadPersonaCard(projectPath: string, agentId: string, options?: { strict: boolean }): Promise<string> {
  try {
    const md = (await readPersonaSource(projectPath, agentId, options?.strict ?? false)) ?? "";
    const m = md.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
    return (m ? md.slice(m[0].length) : md).trim();
  } catch (e) {
    if (options?.strict) throw e;
    console.warn(`[roleplay] persona card unreadable for ${agentId}:`, e);
    return "";
  }
}

export async function savePersonaCard(
  projectPath: string, agent: RoleplayAgent, instruction: string,
): Promise<void> {
  await makeDir(agentDir(projectPath, agent.id));
  const front = [
    "---",
    `id: ${agent.id}`,
    `kind: ${agent.kind}`,
    `name: ${agent.name}`,
    ...(agent.primaryDirPath ? [`primary: ${agent.primaryDirPath.split(/[/\\]/).slice(-2).join("/")}`] : []),
    "---",
    "",
  ].join("\n");
  await writeFile(personaPath(projectPath, agent.id), `${front}\n${instruction.trim()}\n`);
}

// ─── 会话（wire history） ────────────────────────────────────────────────────

export interface RoleplaySession {
  history: StreamMessage[];
  snapshot: ChatSnapshot;
  facetStateKey?: string;
  /** 绑定块在 history 里的位置，刷新绑定时按它定位。null = 没有绑定块。 */
  boundBlock: StreamMessage | null;
  /**
   * 记忆块，同一套下标↔身份处理。它曾经不在这里——`serializeChatSession` 只认
   * `ChatSessionMeta` 的字段，Roleplay 扩展出来的两个块引用它一概不存，于是
   * 重启之后 `meta.memoryBlock` 永远是 undefined，四个刷新时刻（恢复、压缩后、
   * 作者手动、播种）里前三个全部静默 no-op：历史里那条【记忆】消息内容冻结在
   * 上次存盘的时刻，之后角色新记的约定在压缩后就从上下文里消失了。
   */
  memoryBlock: StreamMessage | null;
}

interface SavedRoleplayRetry {
  authorIndex: number;
  authorText: string;
  wireText: string;
  match: string;
  refDirs: string[];
  imagePaths: string[];
  facetImages?: readonly Omit<FacetImageCandidate, "image">[];
  committed: boolean;
  error: string | null;
}

interface SerializedSession {
  v: 1;
  agentId: string;
  /** ./agent/chatSession 的 blob，原样嵌套——那套下标↔身份的重链接不重写第二遍。 */
  chat: string | null;
  /** 绑定块在 history 里的下标，-1 表示没有。 */
  boundBlock: number;
  /** 记忆块的下标。加法字段：旧文件读成 undefined，按「没有」处理，恢复时补块。 */
  memoryBlock?: number;
  facetStateKey?: string;
  retry?: SavedRoleplayRetry;
}

function readRetry(value: unknown): SavedRoleplayRetry | null {
  if (!value || typeof value !== "object") return null;
  const retry = value as Partial<SavedRoleplayRetry>;
  const strings = (items: unknown) =>
    Array.isArray(items) && items.every((item) => typeof item === "string");
  if (!(Number.isSafeInteger(retry.authorIndex) && typeof retry.authorText === "string"
    && typeof retry.wireText === "string" && typeof retry.match === "string"
    && strings(retry.refDirs) && strings(retry.imagePaths) && typeof retry.committed === "boolean"
    && (retry.error === null || typeof retry.error === "string"))) return null;
  const facetImages = Array.isArray(retry.facetImages) ? retry.facetImages.filter((item) =>
    item && typeof item.entityDir === "string" && typeof item.facetFile === "string"
    && typeof item.facetTitle === "string" && typeof item.imageId === "string"
    && (item.entityLabel === null || typeof item.entityLabel === "string"),
  ) : undefined;
  return { ...retry, facetImages } as SavedRoleplayRetry;
}

/**
 * 存一次会话。
 *
 * `turns` 传空数组是**故意**的：显示用的对话来自 transcript.md，不来自这个
 * blob。少存一份就少一份要和 transcript 保持一致的东西，而这正是不变量一
 * 想要的——session.json 丢了只损失模型脑子里的细节，不损失一个字的对话。
 */
export async function saveSession(
  projectPath: string, agentId: string, session: RoleplaySession | null, retry?: SavedRoleplayRetry,
): Promise<void> {
  const data: SerializedSession = {
    v: 1,
    agentId,
    chat: session ? serializeChatSession({ ...session.snapshot, turns: [], history: session.history }) : null,
    boundBlock: session?.boundBlock ? session.history.indexOf(session.boundBlock) : -1,
    memoryBlock: session?.memoryBlock ? session.history.indexOf(session.memoryBlock) : -1,
    facetStateKey: session?.facetStateKey,
    retry,
  };
  await makeDir(agentDir(projectPath, agentId));
  await writeFile(sessionPath(projectPath, agentId), JSON.stringify(data));
}

/** 会话缓存和重试记录分别校验，历史损坏时仍可用重试记录重新播种。 */
export async function loadSession(
  projectPath: string, agentId: string,
): Promise<{ session: RoleplaySession | null; retry: SavedRoleplayRetry | null } | null> {
  try {
    const path = sessionPath(projectPath, agentId);
    if (!(await fileExists(path))) return null;
    const raw = JSON.parse(await readFile(path)) as SerializedSession;
    if (raw.v !== 1) return null;
    const retry = readRetry(raw.retry);
    const snapshot = typeof raw.chat === "string" ? deserializeChatSession(raw.chat) : null;
    if (!snapshot) return { session: null, retry };
    const at = (i: number | undefined): StreamMessage | null =>
      Number.isInteger(i) && (i as number) >= 0 && (i as number) < snapshot.history.length
        ? snapshot.history[i as number]
        : null;
    return {
      retry,
      session: {
        history: snapshot.history,
        snapshot,
        boundBlock: at(raw.boundBlock),
        memoryBlock: at(raw.memoryBlock),
        ...(typeof raw.facetStateKey === "string" ? { facetStateKey: raw.facetStateKey } : {}),
      },
    };
  } catch (e) {
    console.warn(`[roleplay] session unreadable for ${agentId}, will reseed:`, e);
    return null;
  }
}

// ─── 摘要 ────────────────────────────────────────────────────────────────────

export async function loadSummary(projectPath: string, agentId: string): Promise<string> {
  try {
    const path = summaryPath(projectPath, agentId);
    return (await fileExists(path)) ? (await readFile(path)).trim() : "";
  } catch {
    return "";
  }
}

export async function saveSummary(projectPath: string, agentId: string, text: string): Promise<void> {
  await makeDir(agentDir(projectPath, agentId));
  await writeFile(summaryPath(projectPath, agentId), `${text.trim()}\n`);
}

// ─── 新开会话 ────────────────────────────────────────────────────────────────

export const archiveDir = (p: string, id: string) => `${agentDir(p, id)}/archive`;

/**
 * 归档 transcript 的文件名。`.discarded` 后缀＝这一场被作者作废（「另起一场」，
 * 见 13-scene-memory-and-narrator-archive-plan §2）。
 *
 * **两处使用它的地方（编号推进和列表）必须是同一个正则**：只让列表认废弃后缀
 * 而编号不认，下一场就会拿到一个已经被占用的号，直接覆盖掉那一场的 summary。
 */
const ARCHIVE_TRANSCRIPT_RE = /^transcript-(\d+)(\.discarded)?\.md$/;

/**
 * 下一个存档编号。按**已有文件名解析出的最大值 + 1**，不按文件个数——作者
 * 手动删掉中间一场之后，按个数会撞名并覆盖掉另一场的记录。
 */
async function nextArchiveNo(dir: string): Promise<number> {
  if (!(await fileExists(dir))) return 1;
  let max = 0;
  for (const e of await readDir(dir)) {
    const m = ARCHIVE_TRANSCRIPT_RE.exec(e.name);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max + 1;
}

/**
 * 这一场封存时**将会**拿到的编号。转场分拣要在封存前把「来自第 N 场」写进
 * 记忆区条目，所以编号必须和 `archiveSession` 用同一个算法算出来——按个数数
 * （`listArchives().length + 1`）在作者手删过一场归档之后就和实际编号错开了。
 */
export async function peekNextArchiveNo(projectPath: string, agentId: string): Promise<number> {
  return nextArchiveNo(archiveDir(projectPath, agentId));
}

/**
 * 「新开会话」：把当前这一场封存，让 agent 从空白重新开始。
 *
 * **封存靠 rename，不靠改写**——transcript 是只追加、永不改写的资产（不变量
 * 一），移动一个文件不违反它，就地清空则会。作者攒了两周的互动必须一个字都
 * 不少地留在盘上，只是不再是「当前这一场」。
 *
 * `session.json` 是唯一直接删掉的：它按定义就是缓存，而且封存它毫无意义——
 * 一段接不回任何 transcript 的 wire history 谁也读不懂。
 *
 * 记忆默认**不动**。它是角色的长期知识，本就设计成能跨越压缩活下来；换一场
 * 戏不该让角色忘掉你们约好的事。作者明确要求清空时才一并封存（同样是移动）。
 *
 * `discard`（「另起一场」）在文件名上留一个 `.discarded` 后缀：这一场是试验性的，
 * **不属于故事**。标记编码进那次 rename 本身，因为封存本来就是一次 rename——零
 * 额外状态、作者在文件管理器里一眼看得懂、改主意就是再 rename 一次。只有
 * transcript 带这个后缀，`summary-NN.md` / `memory-NN.md` 是它的附属品，由
 * `listArchives` 按场号带出 `discarded` 供调用方判断。
 *
 * @returns 封存的对话场号。只有记忆文件被移动时，场号保持原值，返回 null。
 */
export async function archiveSession(
  projectPath: string, agentId: string, opts: {
    clearMemory: boolean;
    discard?: boolean;
    initialFacetStates?: readonly FacetStateChange[];
  },
): Promise<number | null> {
  const transcript = transcriptPath(projectPath, agentId);
  const hasTranscript = await fileExists(transcript);
  const memory = memoryPath(projectPath, agentId);
  const hasMemory = opts.clearMemory && (await fileExists(memory));
  // The first turn creates transcript.md. Starting fresh in an empty continued
  // scene still has to cut off its retained ancestry, including after reopen.
  const emptyBoundary = !hasTranscript && opts.discard &&
    (await listArchives(projectPath, agentId))[0]?.discarded === false;
  if (!hasTranscript && !hasMemory && !emptyBoundary) {
    // 没有对话也没有要清的记忆——但 session.json 仍可能挂着一段坏掉的历史。
    await dropIfPresent(sessionPath(projectPath, agentId));
    return null;
  }

  const dir = archiveDir(projectPath, agentId);
  const no = String(await nextArchiveNo(dir)).padStart(2, "0");
  await makeDir(dir);

  const summary = summaryPath(projectPath, agentId);
  const suffix = opts.discard ? ".discarded" : "";
  const moves: [string, string][] = [];
  if (await fileExists(summary)) moves.push([summary, `${dir}/summary-${no}.md`]);
  if (hasMemory) moves.push([memory, `${dir}/memory-${no}.md`]);
  if (hasTranscript) moves.push([transcript, `${dir}/transcript-${no}${suffix}.md`]);

  const continueBaseline = hasTranscript && !opts.discard && opts.initialFacetStates?.length;
  const staged = emptyBoundary || continueBaseline ? `${dir}/.next-transcript-${no}.md` : null;
  const moved: [string, string][] = [];
  try {
    if (staged) await writeFile(staged, renderTranscript(agentId, [], continueBaseline ? opts.initialFacetStates : undefined));
    const cache = sessionPath(projectPath, agentId);
    if (await fileExists(cache)) await removeFile(cache);
    // Commit the new transcript after all of the previous scene's files moved.
    for (const move of moves) {
      await renamePath(...move);
      moved.push(move);
    }
    if (staged) await renamePath(staged, emptyBoundary ? `${dir}/transcript-${no}.discarded.md` : transcript);
  } catch (error) {
    for (const [source, destination] of moved.reverse()) {
      await renamePath(destination, source).catch((rollbackError: unknown) =>
        console.warn("[roleplay] archive rollback failed", rollbackError));
    }
    throw error;
  } finally {
    if (staged) await dropIfPresent(staged);
  }

  return hasTranscript || emptyBoundary ? Number(no) : null;
}

async function dropIfPresent(path: string): Promise<void> {
  try {
    if (await fileExists(path)) await removeFile(path);
  } catch (e) {
    console.warn("[roleplay] stale cache not removed:", path, e);
  }
}

/** 一场封存的旧对话。`turns` 由调用方用 `parseTranscript` 解析。 */
export interface ArchivedScene {
  no: number;
  path: string;
  /**
   * 作者作废了这一场（「另起一场」）。文件还在盘上，但它**不属于故事**——
   * 任何面向模型的读路径都要先问这一句，默认答案是不给。
   */
  discarded: boolean;
}

/**
 * 列出封存过的场次，新的在前。
 *
 * 只认 `transcript-NN.md`——`summary-NN.md` / `memory-NN.md` 是它的附属品，
 * 接续后未发言就另起的空场也有作废归档，供读者识别场次边界。
 */
export async function listArchives(
  projectPath: string, agentId: string,
): Promise<ArchivedScene[]> {
  const dir = archiveDir(projectPath, agentId);
  if (!(await fileExists(dir))) return [];
  const out: ArchivedScene[] = [];
  for (const e of await readDir(dir)) {
    const m = ARCHIVE_TRANSCRIPT_RE.exec(e.name);
    if (m) {
      out.push({ no: Number(m[1]), path: `${dir}/${e.name}`, discarded: m[2] !== undefined });
    }
  }
  return out.sort((a, b) => b.no - a.no);
}

// ─── 删除 ────────────────────────────────────────────────────────────────────

/**
 * 删一个 agent：整个目录移进 `.ai-writer/backups/`，和删条目、删文档一致。
 *
 * 不真删，因为里面有 transcript——那是作者写的字。
 */
export async function deleteAgentDir(
  projectPath: string, agentId: string, now: number,
): Promise<string | null> {
  const src = agentDir(projectPath, agentId);
  if (!(await fileExists(src))) return null;
  const backups = `${projectPath}/.ai-writer/backups`;
  await makeDir(backups);
  const dest = `${backups}/roleplay-${now}-${agentId}`;
  await renamePath(src, dest);
  return dest;
}
