import { resolveSubAgentConn } from "../../lib/agent/subagentModel";
import { useAiStore } from "../aiStore";
import { useLoreStore } from "../loreStore";
import { projectRelativePath } from "../../lib/context/memory";
import { loadApiKey } from "../../lib/keyStore";
import { expandAuthorIntent } from "../../lib/context/expand";
import type { ModelChatJob } from "./types";

export async function describeChatFocus(job: ModelChatJob, requireCurrent: () => void) {
  const { projectPath, message, quoted, refs, focus } = job;
  const activeFilePath = focus.filePath;
  // ── Is this turn about the document the author has open? ──
  // The chat used to answer "always" and seed its tail window into every
  // session. Most questions are not about the file that happens to be in the
  // editor, so the default is now the path plus a *brief* (title, length,
  // outline) and the assistant reads the file itself when it judges it
  // relevant. See lib/context/docFocus for what counts as pointing at the
  // document, and docs/feature/agent/chat-memory-plan.md §5a for why the line is drawn
  // where it is.
  const { documentBrief, wantsDocumentBody } = await import("../../lib/context/docFocus");
  const docRelPath = activeFilePath ? projectRelativePath(projectPath, activeFilePath) : null;
  const wantsDocBody = !!activeFilePath && wantsDocumentBody({
    query: message,
    hasQuote: !!quoted,
    // The author `@`-ed the open file: chatRefs already inlined it, and the
    // window would send the same paragraphs a second time.
    alreadyAttached: refs.some(
      (r) => r.kind === "text" && r.file.path === activeFilePath,
    ),
  });
  // Sent in both modes — the title, length and outline describe parts of the
  // document the tail window doesn't reach. Only the "text withheld, read it
  // yourself" line is conditional.
  // The open file's folder note (nearest index.md up the tree, and whether any
  // ancestor is deprecated) — one line in the brief. Like the rest of the
  // brief it reaches the model when the file is first described (the seed, or
  // a switch onto it), not every turn: a note written mid-conversation shows
  // up when the author next opens a file under it.
  const { nearestFolderNote } = await import("../../lib/fs/folderNote");
  requireCurrent();
  const folder = activeFilePath ? await nearestFolderNote(projectPath, activeFilePath) : null;
  requireCurrent();
  const docBrief = docRelPath
    ? documentBrief(focus.text, { withheld: !wantsDocBody, folder })
    : null;
  return { docRelPath, wantsDocBody, docBrief };
}

/**
 * 查询扩展的一次调用，接在 `effectiveSubs` 上——所以「本次对话关掉它」这个
 * 芯片对它也有效……除了它没有芯片（见 SubAgentChips：轮到芯片渲染的时候它
 * 已经跑完了）。走 `effectiveSubs` 而不是原始配置仍然是对的：这一条不变量
 * 是「本轮谁是活的」只有一个答案。
 *
 * 永不抛、永不阻塞：没绑模型就整段不跑，其余一切失败都退回未扩展的行为。
 */
export function chatRetrieval(job: ModelChatJob, requireCurrent: () => void) {
  const { effectiveSubs } = job;
  return async (intent: string, signal: AbortSignal): Promise<string[]> => {
    const cfg = effectiveSubs.retrieval;
    if (!cfg?.enabled || !cfg.modelId || !intent.trim()) return [];
    const { models: allModels, providers: allProviders, modelGroups } = useAiStore.getState();
    const conn = await resolveSubAgentConn(
      "retrieval", allModels, allProviders, effectiveSubs, loadApiKey, modelGroups,
    );
    requireCurrent();
    if ("error" in conn) return [];
    return expandAuthorIntent({
      intent,
      loreIndex: useLoreStore.getState().index,
      scope: useLoreStore.getState().scope,
      conn,
      signal,
    });
  };
}
