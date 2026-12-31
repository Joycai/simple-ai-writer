/**
 * 一个 agent 的对话区（设计稿 04a 屏 1a / 1b / 1e / 1h）。
 *
 * 稿面而不是聊天：一栏 640px 居中、与编辑器正文同宽，作者的回合只用一条 2px
 * 赭石左规 + 一个小号名标区分，角色的回合直接落在纸上。没有气泡、没有左右
 * 分栏、没有小尾巴——理由写在设计稿 1c：气泡把每条消息切成独立单元，而剧本
 * 要的是连续的稿面。
 */

import { useEffect, useRef, useState, type MutableRefObject } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, Feather, History, Layers, PanelRightClose, PanelRightOpen, SlidersHorizontal } from "lucide-react";
import { useRoleplayStore } from "../../stores/roleplayStore";
import { listArchives, type ArchivedScene } from "../../lib/roleplay/store";
import { useProjectStore } from "../../stores/projectStore";
import { ModelSelector } from "../ai/ModelSelector";
import { ApprovalCard } from "../ai/ApprovalCard";
import { RoundLimitCard } from "../ai/RoundLimitCard";
import { TruncationCard } from "../ai/TruncationCard";
import { useAgentStore } from "../../stores/agentStore";
import { useAppStore } from "../../stores/appStore";
import { cardsForSurface } from "../../lib/agent/approvalRouting";
import { ArchiveViewer } from "./ArchiveViewer";
import { useSnippetSave } from "../ai/SnippetSaveMenu";
import { MemoryPanel } from "./MemoryPanel";
import { imeOwnsKey, type CompositionState } from "../../lib/ime";
import { hasOpenModal } from "../common/ModalShell";
import { useNarrow } from "../common/useNarrow";
import { avatarGlyph } from "../../lib/roleplay/model";
import type { RoleplayAgent } from "../../lib/roleplay/model";
import styles from "./RoleplayChat.module.css";
import { useRoleplayChatContext } from "./useRoleplayChatContext";
import { useRoleplayDraft } from "./useRoleplayDraft";
import { useRoleplayNavigation } from "./useRoleplayNavigation";
import { RoleplayTranscript } from "./RoleplayTranscript";
import { RoleplayChatComposer } from "./RoleplayChatComposer";

export function RoleplayChat({ agent, jumpRef, onEdit }: {
  agent: RoleplayAgent;
  jumpRef?: MutableRefObject<((turn: number) => void) | null>;
  onEdit: (jumpToTurn: (turn: number) => void, initialPage?: "notebook" | "bindings" | "settings", animateEntry?: boolean) => void;
}) {
  const { t } = useTranslation();
  // 字段级订阅，且只订阅**自己**的会话：最多三个 agent 并发生成，整库订阅
  // 意味着别人的每个流式落库都在重渲染这个稿面。
  const session = useRoleplayStore((s) => s.sessions[agent.id]);
  const isStale = useRoleplayStore((s) => !!s.stale[agent.id]);
  const refreshBinding = useRoleplayStore((s) => s.refreshBinding);
  const compacting = useRoleplayStore((s) => s.compacting.includes(agent.id));
  const setAgentModel = useRoleplayStore((s) => s.setAgentModel);

  const [showBindings, setShowBindings] = useState(false);
  const bindTriggerRef = useRef<HTMLButtonElement>(null);
  const bindPopoverRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!showBindings) return;
    const comp: CompositionState = { composing: false, endedAt: -Infinity };
    const onCompStart = () => { comp.composing = true; };
    const onCompEnd = () => {
      comp.composing = false;
      comp.endedAt = performance.now();
    };
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!bindPopoverRef.current?.contains(target) && !bindTriggerRef.current?.contains(target)) {
        setShowBindings(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const app = useAppStore.getState();
      if (hasOpenModal() || app.showCommandPalette || app.showSettings) return;
      if (imeOwnsKey(e, comp, performance.now())) return;
      e.preventDefault();
      e.stopPropagation();
      setShowBindings(false);
      bindTriggerRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("compositionstart", onCompStart, true);
    window.addEventListener("compositionend", onCompEnd, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("compositionstart", onCompStart, true);
      window.removeEventListener("compositionend", onCompEnd, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [showBindings]);
  const [showMemory, setShowMemory] = useState(false);
  // 封存的旧场次。挂在对话区而不是 store 里：它只在作者往上看的时候才有意义，
  // 而每次切 agent 重读一次目录比让 store 多背一份状态便宜。
  const [archives, setArchives] = useState<ArchivedScene[]>([]);
  const [showArchive, setShowArchive] = useState(false);
  // 右键 → 存为片段：输入框和每条气泡共用。
  const snippetSave = useSnippetSave();
  // 被这个 agent 阻塞住的卡片。按 surface 取，而不是把 agentStore 的队列整个
  // 渲染出来——三个 agent 并发时，不区分就等于每个面板都显示别人的卡片，而
  // 旁白的那张会跑到「对话助手」tab 里去（lib/agent/approvalRouting）。
  const approvals = cardsForSurface(useAgentStore((s) => s.pending), agent.id);
  const roundLimits = cardsForSurface(useAgentStore((s) => s.pendingRoundLimits), agent.id);
  const truncations = cardsForSurface(useAgentStore((s) => s.pendingTruncations), agent.id);

  const projectPath = useProjectStore((s) => s.projectPath);
  const paneRef = useRef<HTMLDivElement>(null);
  const compactInspector = useNarrow(paneRef, 880);
  useEffect(() => {
    setShowArchive(false);
    if (!projectPath) { setArchives([]); return; }
    let alive = true;
    void listArchives(projectPath, agent.id)
      .then((list) => { if (alive) setArchives(list); })
      .catch(() => { if (alive) setArchives([]); });
    return () => { alive = false; };
    // turnCount 变化 = 这个 agent 刚被「新开会话」（归零）或又聊了一轮，
    // 前者会多出一场存档。
  }, [projectPath, agent.id, agent.turnCount]);

  const openMemoryCount = (session?.memory ?? []).filter((m) => m.status === "open").length;

  const editor = useRoleplayDraft(agent);
  const chat = useRoleplayChatContext(agent, session, editor.setRefError);
  const {
    avatarUrl, boundCount, boundEntries, poolCount, poolEntries, primaryResidentEntries,
    tempPersonaEntity, isRestrictedPool,
  } = chat;
  const navigation = useRoleplayNavigation(session, jumpRef);
  const { jumpToTurn } = navigation;

  return (
    <div ref={paneRef} className={styles.pane}>
      <div className={styles.main} inert={compactInspector && showMemory} {...editor.dropProps}>
      {/* ── 舞台顶栏 · 46px ── */}
      <header className={`${styles.band} ${showMemory ? styles.bandNarrow : ""}`}>
        <div className={styles.bandLeft}>
          <span className={`${styles.bandAvatar} ${agent.kind === "narrator" ? styles.bandAvatarNarrator : ""}`} aria-hidden>
            {agent.kind === "narrator"
              ? <Feather size={14} strokeWidth={1.8} />
              : avatarUrl
                ? <img src={avatarUrl} alt="" />
                : avatarGlyph(agent.name)}
          </span>
          <span className={styles.bandName}>{agent.name}</span>
          {agent.kind === "narrator" && <span className={styles.kindTag}>NARRATOR</span>}
          <button
            ref={bindTriggerRef}
            type="button"
            className={`${styles.bandPillBtn} ${showBindings ? styles.bandBtnOn : ""}`}
            onClick={() => setShowBindings((v) => !v)}
            aria-expanded={showBindings}
          >
            <Layers size={12} strokeWidth={1.8} />
            <span>
              {isRestrictedPool
                ? boundCount > 0
                  ? t("roleplay.band.poolAndResident", {
                      n: poolCount, m: boundCount, defaultValue: `知识池 ${poolCount} · 常驻 ${boundCount}`,
                    })
                  : t("roleplay.band.poolOnly", {
                      n: poolCount, defaultValue: `知识池 ${poolCount} 条`,
                    })
                : t("roleplay.band.bound", { n: boundCount, defaultValue: `绑定 ${boundCount} 项` })}
            </span>
            <ChevronDown size={10} strokeWidth={2.2} />
          </button>
          <div className={styles.modelSlot}>
            <ModelSelector
              prefix={t("roleplay.band.modelScope", { defaultValue: "本角色" })}
              value={agent.modelId ?? undefined}
              onChange={(id) => void setAgentModel(agent.id, id)}
              onFollowGlobal={() => void setAgentModel(agent.id, null)}
            />
          </div>
        </div>

        <div className={styles.bandRight}>
          <span className={styles.isolation}>
            {agent.kind === "narrator"
              ? t("roleplay.band.narratorScope", { defaultValue: "可读全部角色记录" })
              : t("roleplay.band.isolated", { defaultValue: "记忆独立" })}
          </span>
          <button
            type="button"
            className={styles.bandActionBtn}
            onClick={event => onEdit(jumpToTurn, "settings", event.detail > 0)}
            title={t("roleplay.editAgent", { defaultValue: "角色配置" })}
          >
            <SlidersHorizontal size={13} strokeWidth={1.8} />
            <span>{t("roleplay.editAgent", { defaultValue: "角色配置" })}</span>
          </button>
          {archives.length > 0 && (
            <button
              type="button"
              className={styles.bandActionBtn}
              onClick={() => setShowArchive(true)}
              title={t("roleplay.archive.view", { defaultValue: "查看归档" })}
            >
              <History size={13} strokeWidth={1.8} />
              <span>{t("roleplay.archive.bar", { n: archives.length, defaultValue: `已封存 ${archives.length} 场` })}</span>
            </button>
          )}
          <button
            type="button"
            className={`${styles.bandActionBtn} ${showMemory ? styles.bandActionActive : ""}`}
            onClick={() => setShowMemory((v) => !v)}
            aria-expanded={showMemory}
            title={t("roleplay.memory.open", { defaultValue: "记事本" })}
          >
            {showMemory ? <PanelRightClose size={14} strokeWidth={1.8} /> : <PanelRightOpen size={14} strokeWidth={1.8} />}
            <span>{t("roleplay.memory.open", { defaultValue: "记事本" })}</span>
            {openMemoryCount > 0 && <span className={styles.memoryCount}>{openMemoryCount}</span>}
          </button>
        </div>
      </header>

      {showBindings && (
        <div ref={bindPopoverRef} className={styles.bindPopover}>
          {isRestrictedPool ? (
            <>
              <div className={styles.bindHead}>
                {t("roleplay.band.poolList", { n: poolCount, defaultValue: `知识池 · ${poolCount} 条` })}
              </div>
              {poolEntries.length === 0 && !tempPersonaEntity && (
                <div className={styles.bindEmpty}>{t("roleplay.band.poolNone", { defaultValue: "知识池内暂无其他条目" })}</div>
              )}
              {tempPersonaEntity && (
                <div className={styles.bindRow}>
                  <span className={styles.bindDotTemp} />
                  <span className={styles.bindLabel}>
                    {t("roleplay.band.tempPersonaRow", {
                      name: tempPersonaEntity.name,
                      defaultValue: `临时入池：${tempPersonaEntity.name}（当前对话者）`,
                    })}
                  </span>
                </div>
              )}
              {poolEntries.map((p) => (
                <div key={p.dirPath} className={`${styles.bindRow} ${p.gone ? styles.bindRowGone : ""}`}>
                  <span className={p.gone ? styles.bindDotGone : styles.bindDot} />
                  <span className={styles.bindLabel}>{p.label}</span>
                  {p.gone && <span className={styles.bindGoneTag}>{t("roleplay.band.deleted", { defaultValue: "已删除" })}</span>}
                </div>
              ))}
              {primaryResidentEntries.length > 0 && (
                <>
                  <div className={styles.bindSubHead}>
                    {t("roleplay.band.primaryResidentList", {
                      n: primaryResidentEntries.length,
                      defaultValue: `主角常驻特征 · ${primaryResidentEntries.length}`,
                    })}
                  </div>
                  {primaryResidentEntries.map((r) => (
                    <div key={r.key} className={`${styles.bindRow} ${r.gone ? styles.bindRowGone : ""}`}>
                      <span className={r.gone ? styles.bindDotGone : styles.bindDot} />
                      <span className={styles.bindLabel}>{r.label}</span>
                      {r.gone && <span className={styles.bindGoneTag}>{t("roleplay.band.deleted", { defaultValue: "已删除" })}</span>}
                    </div>
                  ))}
                </>
              )}
            </>
          ) : (
            <>
              <div className={styles.bindHead}>
                {t("roleplay.band.boundList", { n: boundCount, defaultValue: `本次对话注入的条目 · ${boundCount}` })}
              </div>
              {boundEntries.length === 0 && (
                <div className={styles.bindEmpty}>{t("roleplay.band.boundNone", { defaultValue: "没有绑定任何条目" })}</div>
              )}
              {boundEntries.map((b) => (
                <div key={b.raw} className={`${styles.bindRow} ${b.gone ? styles.bindRowGone : ""}`}>
                  <span className={b.gone ? styles.bindDotGone : styles.bindDot} />
                  <span className={styles.bindLabel}>{b.label}</span>
                  {b.gone && <span className={styles.bindGoneTag}>{t("roleplay.band.deleted", { defaultValue: "已删除" })}</span>}
                </div>
              ))}
            </>
          )}
        </div>
      )}

      {isStale && (
        <div className={styles.staleBar}>
          <span className={styles.staleDot} />
          <span className={styles.staleText}>
            {t("roleplay.stale.body", { defaultValue: "绑定内容被改过（条目、人设或身份），本次对话用的还是旧版本。" })}
          </span>
          <div className={styles.spacer} />
          <button
            type="button"
            className={styles.staleBtn}
            onClick={() => void refreshBinding(agent.id)}
            disabled={compacting}
          >
            {t("roleplay.stale.refresh", { defaultValue: "刷新绑定" })}
          </button>
        </div>
      )}

      <RoleplayTranscript
        agent={agent}
        chat={chat}
        navigation={navigation}
        editor={editor}
        archives={archives}
        onOpenMemory={() => setShowMemory(true)}
        onOpenArchive={() => setShowArchive(true)}
        onEditBindings={() => onEdit(jumpToTurn, "bindings")}
      />

      {/* 阻塞中的卡片：紧挨着输入框，因为它们是「现在轮到你」的东西。
          旁白改稿的确认卡就落在这里——没有它，旁白最重要的那条能力走不通。 */}
      {(approvals.length > 0 || roundLimits.length > 0 || truncations.length > 0) && (
        <div className={styles.approvals}>
          {approvals.map((p) => <ApprovalCard key={p.proposal.id} item={p} />)}
          {roundLimits.map((p) => <RoundLimitCard key={p.id} item={p} />)}
          {truncations.map((p) => <TruncationCard key={p.id} item={p} />)}
        </div>
      )}

      <RoleplayChatComposer agent={agent} editor={editor} chat={chat} snippetSave={snippetSave} />
      </div>
      {compactInspector && showMemory && (
        <button
          type="button"
          className={styles.sideScrim}
          aria-label={t("common.close", { defaultValue: "关闭" })}
          onClick={() => setShowMemory(false)}
        />
      )}
      {showArchive && archives.length > 0 && (
        <ArchiveViewer
          scenes={archives}
          agentName={agent.name}
          onClose={() => setShowArchive(false)}
        />
      )}

      {showMemory && (
        <MemoryPanel agentId={agent.id} onClose={() => setShowMemory(false)} onJump={jumpToTurn} />
      )}
      {/* 右键 → 存为片段 的菜单与命名浮层。 */}
      {snippetSave.node}
    </div>
  );
}
