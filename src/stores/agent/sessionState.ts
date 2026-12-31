import { listChatSessions, listChatStashIds } from "../../lib/agent/sessionDb";
import { sweepChatStash } from "../../lib/agent/chatStash";
import type { ChatSnapshot } from "../../lib/agent/chatSession";
import { chatAutoApproveKey } from "../../lib/agent/autoApprove";
import type { TaskWorkspaceHandle } from "../../lib/agent/taskWorkspace";
import { newChatStateMemory } from "../../lib/agent/stateFlag";
import { isSamePath } from "../../lib/paths";
import type { LiveChat, AgentState } from "./types";
import { loadProjectModule } from "./lazyStores";

// ─── Multi-session plumbing ──────────────────────────────────────────────────

let chatKeyCounter = 0;
/** A tab's local identity. Never reused within a process, never persisted. */
export function newChatKey(): string {
  return `c${++chatKeyCounter}`;
}

/** A fresh, empty conversation: no row, no history, every switch at default. */
export function emptyChat(key: string): LiveChat {
  return {
    key, sessionId: null, title: "", turns: [], history: null, meta: null, usage: null,
    contextVersion: 0, taskWorkspace: null, stashId: null, error: null,
    disabledSubAgents: [], planMode: false, externalAgent: null,
    externalConfig: null, externalUsage: null, externalModelId: null, externalThoughtLevel: null, externalModeId: null,
    externalWarmSessionId: null, externalWarmGeneration: null, externalConfigLoading: false, externalConfigError: null,
    codeDevelopment: null, stateMemory: false, unread: false,
  };
}

/**
 * A conversation the author is about to start. Same as `emptyChat` except for
 * the one switch whose starting point is a preference: 状态记忆 under its
 * 「新会话默认打开」 sub-option. Read at creation, not at module scope's leisure —
 * the Lab pane can flip it while the app runs (`applyStateMemoryDefault`).
 */
export function freshChat(key: string): LiveChat {
  return { ...emptyChat(key), stateMemory: newChatStateMemory() };
}

/**
 * A saved conversation as an open one. The chips say "this conversation", so
 * they start at default — a temporary switch is not worth a format change.
 * 状态记忆 IS stored in the blob (the restored history's shape was made by it),
 * so the chip must show what it is. Auto-approve is deliberately not
 * persisted either: standing authorisation to rewrite prose is the last thing
 * that should follow the author into another manuscript.
 */
export function chatFromSnapshot(
  snap: ChatSnapshot,
  sessionId: number,
  title: string,
  taskWorkspace: TaskWorkspaceHandle | null,
): Omit<LiveChat, "key"> {
  return {
    sessionId, title,
    turns: snap.turns, history: snap.history, meta: snap.meta, usage: snap.usage,
    contextVersion: 0, taskWorkspace, stashId: snap.stashId ?? null, error: null,
    disabledSubAgents: [], planMode: false, externalAgent: snap.meta.externalAgent?.kind ?? null,
    externalConfig: null, externalUsage: null,
    externalModelId: snap.meta.externalAgent?.modelId ?? null,
    externalThoughtLevel: snap.meta.externalAgent?.thoughtLevel ?? null,
    externalModeId: null,
    externalWarmSessionId: null, externalWarmGeneration: null, externalConfigLoading: false, externalConfigError: null,
    codeDevelopment: null, stateMemory: snap.meta.stateMode, unread: false,
  };
}

export type Set = (fn: Partial<AgentState> | ((s: AgentState) => Partial<AgentState>)) => void;
export type Get = () => AgentState;

/**
 * The one way a conversation's fields are written. A missing key is a closed
 * tab whose run is still unwinding — nothing to update, and nothing to crash.
 */
export function patchChat(
  set: Set,
  key: string,
  patch: Partial<LiveChat> | ((c: LiveChat) => Partial<LiveChat>),
): void {
  set((s) => {
    const chat = s.chats[key];
    if (!chat) return {};
    const p = typeof patch === "function" ? patch(chat) : patch;
    return { chats: { ...s.chats, [key]: { ...chat, ...p } } };
  });
}

/** Row ids of every open tab — the prune's `keep` list. */
export function openSessionIds(s: AgentState): number[] {
  return s.chatOrder
    .map((k) => s.chats[k]?.sessionId)
    .filter((id): id is number => typeof id === "number");
}

export async function refreshSessionList(set: Set, get: Get): Promise<void> {
  const { useProjectStore } = await loadProjectModule();
  const { projectPath } = useProjectStore.getState();
  if (!projectPath) return;
  const chatSessions = await listChatSessions(projectPath, openSessionIds(get()));
  if (isSamePath(projectPath, useProjectStore.getState().projectPath)) set({ chatSessions });
}

/**
 * Reconcile `.ai-writer/tmp/chat/` against the sessions this project has: every
 * id a row claims, plus every open tab's (a tab that pasted but never sent has
 * no row yet). Once per project per launch — chatStash keeps the tally.
 * Best-effort from end to end: a failed sweep is stray pictures in tmp.
 */
export async function sweepStashFor(projectPath: string, s: AgentState): Promise<void> {
  try {
    const live = new Set(await listChatStashIds(projectPath));
    for (const k of s.chatOrder) {
      const id = s.chats[k]?.stashId;
      if (id) live.add(id);
    }
    await sweepChatStash(projectPath, live);
  } catch {
    // Not reading the live ids means not knowing what is orphaned: skip.
  }
}

/**
 * A card just landed for `surface`. If that is a chat conversation other than
 * the one on screen, the tab has to say so — a run blocked on a card the
 * author cannot see is a run that never finishes. (Roleplay's roster marks
 * only completions; this is the gap the plan's §4.4 closes for chat.)
 */
export function noteCardFor(set: Set, get: Get, surface: string | undefined): void {
  if (!surface || !surface.startsWith("chat:")) return;
  const key = surface.slice("chat:".length);
  if (get().activeChatKey !== key) patchChat(set, key, { unread: true });
}

/** A conversation's standing grant ends with the conversation (close / reset). */
export function endGrantFor(set: Set, get: Get, key: string): void {
  if (get().autoApprove?.key === chatAutoApproveKey(key)) set({ autoApprove: null });
}

/** The routing tag for one conversation's cards (lib/agent/approvalRouting). */
export function chatSurface(key: string): string {
  return `chat:${key}`;
}
