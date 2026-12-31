import { distributionAllows } from "../../lib/distribution";
import { backupFile, snapshotFile } from "../../lib/agent/backup";
import { connOptions, resolveConn } from "../../lib/ai/conn";
import { canAutoSelectAsChat } from "../../lib/ai/configDb";
import { loadApiKey } from "../../lib/keyStore";
import { buildSystemPrompt } from "../../lib/roleplay/context";
import {
  addRecord,
  dropRecordsFrom,
  dropSceneRecords,
  loadMemoryDoc,
  reviseRecord,
  saveMemoryDoc,
  takeSinkable,
} from "../../lib/roleplay/memory";
import { runSceneRecap } from "../../lib/roleplay/recap";
import { addAreaEntry, deleteAreaEntry, loadAreaMeta, saveAreaMeta } from "../../lib/roleplay/area";
import { hasQueuedJob } from "../../lib/roleplay/scheduler";
import {
  archiveSession,
  loadPersonaCard,
  memoryPath,
  peekNextArchiveNo,
  saveSummary,
  sessionPath,
  summaryPath,
  transcriptPath,
} from "../../lib/roleplay/store";
import { renderTranscript, truncateTurns } from "../../lib/roleplay/transcript";
import { fileExists, removeFile, writeFile } from "../../lib/fs/fileio";
import { readEntityFile } from "../../lib/lore/entity";
import { useLoreStore } from "../loreStore";
import { useAiStore } from "../aiStore";
import { emptySession, type RoleplayRuntime } from "./sessions";
import type { RoleplayState } from "./types";

/** Changes that replace a complete scene hold the same file locks as appends
 * and notebook edits, and release their reservation only after rollback. */
export function sceneActions(runtime: RoleplayRuntime, pump: () => Promise<void>): Pick<
  RoleplayState, "canChangeScene" | "previewRecap" | "newSession" | "rewind"
> {
  const { set, get, patchSession, getPendingSends, fileChanges, acquireFileChange, persistRoster } = runtime;
  return {
    canChangeScene: (id) => {
      const { projectPath, agents, running, compacting, queue } = get();
      return !!projectPath && !!agents[id] && distributionAllows("roleplay")
        && !running.includes(id) && !compacting.includes(id) && !hasQueuedJob(queue, id)
        && !getPendingSends().has(id) && !fileChanges[transcriptPath(projectPath, id)];
    },

    previewRecap: async (id, brief) => {
      if (!get().canChangeScene(id)) return null;
      const { projectPath } = get();
      const agent = get().agents[id];
      if (!projectPath || !agent) return null;
      const turns = get().sessions[id]?.turns ?? [];
      if (!turns.length) return null;

      const { models, providers, activeModelId, modelGroups } = useAiStore.getState();
      const resolved = resolveConn(models, providers, agent.modelId ?? activeModelId, modelGroups, canAutoSelectAsChat);
      if (!resolved.ok) {
        patchSession(id, (s) => ({ ...s, error: resolved.error }));
        return null;
      }
      const { provider } = resolved;

      try {
        const apiKey = (await loadApiKey(provider.id)) ?? "";
        let primaryText = "";
        if (agent.primaryDirPath) {
          try { primaryText = await readEntityFile(agent.primaryDirPath, "index.md"); } catch { /* 条目没了也照写 */ }
        }
        const recap = await runSceneRecap({
          ...connOptions({ ...resolved, apiKey }),
          // 角色自己的那一份 system prompt：它是**以这个角色的身份**在回忆，
          // 不是一个通用摘要器在压缩文本。见 lib/roleplay/recap 的第 1 条。
          systemPrompt: buildSystemPrompt({
            agent,
            persona: agent.authorPersona ?? get().authorPersona,
            personaCard: await loadPersonaCard(projectPath, id),
            primaryText,
            loreIndex: useLoreStore.getState().index,
          }),
          turns,
          brief,
          memory: get().sessions[id]?.memory ?? [],
        });
        patchSession(id, (s) => ({ ...s, error: null }));
        return recap;
      } catch (e) {
        patchSession(id, (s) => ({ ...s, error: String(e) }));
        return null;
      }
    },

    newSession: async (id, opts) => {
      const { projectPath, agents } = get();
      const agent = agents[id];
      if (!projectPath || !agent || !get().canChangeScene(id)) return false;

      const continuing = opts.mode === "continue" && !!opts.recap;
      /**
       * 「另起一场」＝ 这一场是试验性的，**作废**（13 §2）。
       *
       * 判据是 `mode === "fresh"` 而**不是** `!continuing`：`mode: "continue"`
       * 却没带 recap（类型允许，UI 不会产生）落在两者之间，此时照常封存但既不
       * 分拣也不丢弃——把它当成「丢弃」，一次调用方的疏忽就会删掉作者的记忆。
       */
      const discarding = opts.mode === "fresh";
      const now = Math.floor(Date.now() / 1000);
      let summaryError: string | null = null;
      set((st) => ({ compacting: [...st.compacting, id] }));

      const lifetime = getPendingSends();
      const live = () => lifetime === getPendingSends() && !!get().agents[id];
      const releaseMemory = await acquireFileChange(memoryPath(projectPath, id));
      const undo: Array<() => Promise<void>> = [];
      try {
        if (!live()) return false;
        // **先写记忆，再封存。** 反过来的话，摘要落盘失败时上一场已经不在当前
        // transcript 里了，作者眼前一片空白却什么也没留下（06 §5.4）。
        //
        // 场次编号和封存编号必须出自同一个算法（最大值 + 1，不是文件个数）：
        // 作者手删过一场归档后，按个数算的编号会和 `archiveSession` 实际用的
        // 错开，记忆区条目的「来自第 N 场」就指错了场。
        const sceneNo = await peekNextArchiveNo(projectPath, id);
        const path = memoryPath(projectPath, id);
        const doc = await loadMemoryDoc(path, true);
        let next = doc;

        // **降级只发生在转场这一刻**（06 §3.1）。规则按性质，不按预算——分拣
        // 本身在 `takeSinkable` 里：欠着的约定和待办、关系留在常驻层；其余**移出**
        // 常驻层、沉进记忆区，各成一条，各带自己的关键字——合并成一段散文会把
        // 它们变成一份摘要，而那正是记忆当初要防的东西。
        //
        // **分拣只在正史转场时跑。** 它曾经在这里无条件执行，于是「另起一场」
        // 没有丢弃任何东西：一个试验场里记下的事件照样沉进记忆区、带着关键字，
        // 三场之后被某个关键字命中，角色就把它说出来了——恰好是作者选这一支时
        // 想避免的事（13 §1.2 差异 F）。
        if (discarding) {
          // 这一场作废：它记下的东西一并作废，不进记忆区，也不留在常驻层。
          // 备份在下面那次写入之前统一做——物理上一个字都没丢，只是不再是记忆。
          const { doc: survivors } = dropSceneRecords(doc, sceneNo);
          next = survivors;
        } else if (agent.areaId) {
          const { doc: remaining, sinking } = takeSinkable(doc);
          for (const rec of sinking) {
            const keys = rec.keys.length
              ? rec.keys
              // 没有关键字的旧记录（`remember` 那时还不收它）至少让标题和主语
              // 能命中——否则它沉下去就等于消失。
              : [rec.title, ...(rec.subject ? [rec.subject] : [])].filter(Boolean);
            const areaId = agent.areaId;
            const entryId = await addAreaEntry(projectPath, areaId, {
              title: rec.title,
              body: [rec.body, rec.status !== "open" ? `（${rec.status === "done" ? "已兑现" : "已作废"}）` : ""]
                .filter(Boolean).join("\n\n"),
              keys,
              scene: sceneNo,
            }, now);
            undo.push(() => deleteAreaEntry(projectPath, areaId, entryId, Date.now()));
          }
          // 全部写进区里才移出常驻层：中途失败最多把已沉的重复一次，绝不丢。
          if (sinking.length) next = remaining;
          const meta = await loadAreaMeta(projectPath, agent.areaId, true);
          undo.push(() => saveAreaMeta(projectPath, meta));
          await saveAreaMeta(projectPath, { ...meta, lastScene: sceneNo, boundTo: id });
        } else {
          // 没有记忆区时退回 PR 1 的行为：上一条前情作废但正文保留，只留最新的
          // 一条常驻。信息不丢，只是找不回来。
          for (const old of doc.records.filter((r) => r.kind === "scene" && r.status === "open")) {
            const revised = reviseRecord(next, old.id, { status: "void" }, now);
            if (revised) next = revised.doc;
          }
        }

        if (continuing) {
          const added = addRecord(next, {
            kind: "scene",
            title: opts.recap!.title,
            body: opts.recap!.body,
            keys: opts.recap!.keys,
            // 前情不属于任何一轮——它讲的是整整一场。
            turn: 0,
            // 它讲的是**刚刚结束的那一场**，所以带的是那一场的号，不是即将
            // 开始的这一场。两个后果都要的：作者/模型能据此读回 `#sceneNo`
            // 的原文；而下一次「另起一场」丢的是它自己那一场记的东西，不会
            // 把这条讲上一场的前情一起丢掉。
            scene: sceneNo,
            subject: null,
          }, now);
          next = added.doc;
        }

        if (next !== doc) {
          const hadMemory = await fileExists(path);
          await backupFile(projectPath, path);
          undo.push(async () => {
            if (hadMemory) await saveMemoryDoc(path, id, doc);
            else if (await fileExists(path)) await removeFile(path);
          });
          await saveMemoryDoc(path, id, next);
        }

        const archived = await archiveSession(projectPath, id, {
          clearMemory: opts.clearMemory === true,
          discard: discarding,
        });

        undo.length = 0; // Archive committed; its transcript is now the next scene’s boundary.

        // 封存把旧的 summary.md 一起搬走了，所以新的一场的摘要要在这之后写。
        // 它服务的是旁白的 read_scene_summary，以及下一次压缩的 prevSummary。
        if (continuing) {
          await saveSummary(projectPath, id, `${opts.recap!.title}\n\n${opts.recap!.body}`)
            .catch((error: unknown) => { summaryError = String(error); });
        }
        if (!live()) return false;
        // Reset the wire session after the archive is committed. The returned
        // archive number and the memory document already reflect the disk writes.
        // Archiving only memory does not create a numbered scene transcript.
        const nextSceneNo = archived !== null ? archived + 1 : sceneNo;
        set((st) => ({
          sessions: {
            ...st.sessions,
            [id]: {
              ...emptySession(), sceneNo: nextSceneNo,
              memory: opts.clearMemory ? [] : next.records, error: summaryError,
            },
          },
          unread: { ...st.unread, [id]: false },
          stale: { ...st.stale, [id]: false },
          agents: {
            ...st.agents,
            [id]: { ...st.agents[id], turnCount: 0, contextHash: null, updatedAt: now },
          },
        }));
        await persistRoster();
        return true;
      } catch (e) {
        const errors = [String(e)];
        for (const restore of undo.reverse()) {
          try { await restore(); } catch (failure) { errors.push(String(failure)); }
        }
        if (live()) patchSession(id, (s) => ({ ...s, error: errors.join("\n") }));
        return false;
      } finally {
        releaseMemory();
        if (lifetime === getPendingSends()) {
          set((st) => ({ compacting: st.compacting.filter((agentId) => agentId !== id) }));
          void pump();
        }
      }
    },

    /**
     * 回退到某一个作者轮。
     *
     * 撤销的东西分四份，各有各的理由：
     *
     * 1. **transcript** —— 截到这一轮之前，先 `backupFile`。这是唯一一处重写这个
     *    文件的地方，理由写在 `truncateTurns` 的注释里：只追加那条纪律防的是悄悄
     *    丢字，而回退是作者指名道姓要撤销哪一轮。
     * 2. **wire history 整个丢掉**（连同 `session.json`）。不做外科手术式的回卷——
     *    `meta` 里挂着轮起点、注入账本、摘要，一条条往回拆很难拆对，而下一次发送
     *    本来就会从截断后的 transcript 重新播种（§2.10 的回放）。这个功能几乎是
     *    那次修复的免费副产品。
     * 3. **记忆**里 `turn >= turnIndex` 的记录删掉。留着的话角色会言之凿凿地提起
     *    一件从没发生过的事，比丢掉它更糟。见 `dropRecordsFrom`。
     * 4. **summary.md 清掉**（先备份）。滚动摘要是散文，没法按轮号截断，而它很
     *    可能已经把被撤销的那几轮写了进去——一份悄悄断言了不存在的事的摘要，正是
     *    这个功能要消除的东西。代价是长对话的远期上下文，换回来的是不会撒谎。
     */
    rewind: async (agentId, turnIndex) => {
      const { projectPath } = get();
      const agent = get().agents[agentId];
      if (!projectPath || !agent) return null;
      const { running, compacting, queue } = get();
      if (
        running.includes(agentId) ||
        compacting.includes(agentId) ||
        hasQueuedJob(queue, agentId) || getPendingSends().has(agentId) ||
        fileChanges[transcriptPath(projectPath, agentId)]
      ) return null;

      const session = get().sessions[agentId];
      const turns = session?.turns ?? [];
      const target = turns.find((t) => t.index === turnIndex);
      if (!target || target.speaker !== "author") return null;

      const kept = truncateTurns(turns, turnIndex);
      const lifetime = getPendingSends();
      const live = () => lifetime === getPendingSends() && !!get().agents[agentId];
      set(st => ({ compacting: [...st.compacting, agentId] }));
      const tPath = transcriptPath(projectPath, agentId);
      const releaseTranscript = await acquireFileChange(tPath);
      const releaseMemory = await acquireFileChange(memoryPath(projectPath, agentId));
      const undo: Array<() => Promise<void>> = [];
      try {
        if (!live()) return null;
        const mPath = memoryPath(projectPath, agentId);
        const doc = await loadMemoryDoc(mPath, true);
        const { doc: nextDoc, dropped } = dropRecordsFrom(doc, turnIndex, session.sceneNo);
        const transcript = await snapshotFile(projectPath, tPath);
        if (!transcript) throw new Error("Transcript missing during rewind");
        const memory = dropped.length ? await snapshotFile(projectPath, mPath) : null;
        if (dropped.length && !memory) throw new Error("Memory missing during rewind");
        const sPath = summaryPath(projectPath, agentId);
        const summary = await snapshotFile(projectPath, sPath);
        undo.push(() => writeFile(tPath, transcript.text));
        await writeFile(tPath, renderTranscript(agentId, kept, session?.initialFacetStates));
        if (memory) {
          undo.push(() => writeFile(mPath, memory.text));
          await saveMemoryDoc(mPath, agentId, nextDoc);
        }

        if (summary) {
          undo.push(() => writeFile(sPath, summary.text));
          await removeFile(sPath);
        }
        // session.json 是缓存，不备份——一段接不回任何 transcript 的 wire
        // history 备份下来也没人读得懂。
        const jPath = sessionPath(projectPath, agentId);
        if (await fileExists(jPath)) await removeFile(jPath);

        if (!live()) return null;
        patchSession(agentId, (s) => ({
          ...s,
          turns: kept,
          log: Object.fromEntries(Object.entries(s.log).filter(([k]) => Number(k) < turnIndex)),
          // 取材事实也按轮号截：留着的话，被撤销轮号上的痕迹会错挂到重写后同
          // 轮号的新对话上——那是一条看起来完全正常、内容却属于另一段对话的记录。
          contextTrace: Object.fromEntries(
            Object.entries(s.contextTrace).filter(([k]) => Number(k) < turnIndex),
          ),
          history: null,
          meta: null,
          streaming: "",
          liveLog: [],
          error: null,
          lastJob: null,
          memory: nextDoc.records,
          memoryStale: false,
        }));
        set((st) => ({
          agents: {
            ...st.agents,
            [agentId]: { ...st.agents[agentId], turnCount: kept.length, contextHash: null },
          },
        }));
        void persistRoster();
        return target.text;
      } catch (e) {
        for (const restore of undo.reverse()) {
          try { await restore(); }
          catch (rollbackError) { console.error("[roleplay] rewind rollback failed", rollbackError); }
        }
        if (live()) patchSession(agentId, (s) => ({ ...s, error: String(e) }));
        return null;
      } finally {
        releaseMemory();
        releaseTranscript();
        if (lifetime === getPendingSends()) {
          set(st => ({ compacting: st.compacting.filter(id => id !== agentId) }));
          void pump();
        }
      }
    },
  };
}
