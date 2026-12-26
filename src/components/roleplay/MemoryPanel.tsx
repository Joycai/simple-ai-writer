/**
 * 记事本 —— 一个 agent 记下的约定 / 待办 / 事件 / 关系。
 *
 * 设计稿 04a 没有画这一屏，所以这里的判断是我做的，理由如下：
 *
 * **可收起的第三栏，默认收起。** 对话稿面固定 640px（与编辑器正文同宽，那是
 * 整个面板不肯让步的一条），抽屉 1180px 减去 272 的花名册只剩 908——一栏常驻的
 * 记事本会把稿面压到 640 以下，等于为一个「需要时才看」的东西破坏那条一直在
 * 看的东西。所以它从顶部信息带按需拉开。
 *
 * **但入口带计数。** 面板里其余控件都压成一行小字，记事本是唯一的例外：它不是
 * 配置，是作品的一部分。作者应当一眼看到「这个角色还欠着三件事」，所以那个
 * 数字常驻在信息带上。
 *
 * **不做成待办清单 app。** 没有复选框方阵、没有进度条、没有优先级星标——它是
 * 故事的账本，不是效率工具。「已兑现」和「已作废」不靠颜色区分（整个应用只有
 * 一个赭石），靠的是把它们整组折起来。
 */

import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pencil, Plus, X } from "lucide-react";
import { useRoleplayStore } from "../../stores/roleplayStore";
import { useProjectStore } from "../../stores/projectStore";
import { areaEntities, loadAreaMeta, scanArea, type AreaMeta } from "../../lib/roleplay/area";
import { useImeGuard } from "../../lib/ime";
import { AreaBrowser } from "./AreaBrowser";
import type { LoreEntity } from "../../lib/lore/model";
import { MEMORY_KINDS, hasDoneState, kindLabel, type MemoryPatch } from "../../lib/roleplay/memory";
import type { MemoryKind, MemoryRecord } from "../../lib/roleplay/model";
import styles from "./MemoryPanel.module.css";

export interface MemoryNotebookAdapter {
  scopeKey: string;
  title: string;
  records: readonly MemoryRecord[];
  memoryStale: boolean;
  compacting: boolean;
  areaId: string | null;
  areaRootDir?: string;
  areaRevision?: number;
  variant?: "drawer" | "embedded";
  readOnly?: boolean;
  describeRecord?: (rec: MemoryRecord) => {
    sourceLabel: string;
    futureLocked: boolean;
    canJumpTurn: boolean;
  };
  onAdd: (draft: { kind: MemoryKind; title: string; body: string; subject: string | null }) => Promise<void>;
  onRevise: (id: string, patch: MemoryPatch) => Promise<void>;
  onRefresh: () => Promise<void>;
  onJump?: (turn: number) => void;
  onAreaMutated?: () => void | Promise<void>;
}

function Record({
  agentId, record, sceneNo, onJump, onEdit, onReviseOverride, description, readOnly,
}: {
  agentId: string;
  record: MemoryRecord;
  onEdit?: () => void;
  /** 当前这一场的号，用来判断这条记忆是不是本场记的。 */
  sceneNo: number;
  onJump?: (turn: number) => void;
  onReviseOverride?: (id: string, patch: MemoryPatch) => Promise<void>;
  description?: { sourceLabel: string; futureLocked: boolean; canJumpTurn: boolean };
  readOnly?: boolean;
}) {
  const { t } = useTranslation();
  const reviseMemory = useRoleplayStore((s) => s.reviseMemory);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  async function setStatus(status: MemoryRecord["status"]) {
    setSaving(true);
    setFailed(false);
    try {
      if (onReviseOverride) await onReviseOverride(record.id, { status });
      else await reviseMemory(agentId, record.id, { status });
    }
    catch { setFailed(true); }
    finally { setSaving(false); }
  }
  const closed = record.status !== "open";
  // 场号是 0（改动之前记的）时按「本场」处理，维持原来的行为——那时还没有场号，
  // 猜一个「它来自别处」只会把一批本来能用的跳转按钮关掉。
  const older = record.scene > 0 && record.scene < sceneNo;
  const allowJump = description ? description.canJumpTurn : !older;

  return (
    <div className={`${styles.record} ${closed ? styles.recordClosed : ""}`}>
      <div className={styles.recordHead}>
        <span className={styles.recordTitle}>{record.title}</span>
        {description ? (
          <>
            {description.futureLocked && (
              <span className={styles.futureTag}>
                {t("roleplay.story.notebook.futureLocked", { defaultValue: "下游节点 · 本场未生效" })}
              </span>
            )}
            {allowJump && onJump && record.turn > 0 ? (
              <button type="button" className={styles.turnLink} onClick={() => onJump(record.turn)}>
                {description.sourceLabel}
              </button>
            ) : (
              <span className={styles.sceneTag}>{description.sourceLabel}</span>
            )}
          </>
        ) : older ? (
          <span className={styles.sceneTag}>
            {t("roleplay.memory.fromScene", { n: record.scene, defaultValue: `第 ${record.scene} 场` })}
          </span>
        ) : onJump && record.turn > 0 && (
          <button type="button" className={styles.turnLink} onClick={() => onJump(record.turn)}>
            {t("roleplay.memory.jumpToTurn", { n: record.turn, defaultValue: `第 ${record.turn} 轮` })}
          </button>
        )}
      </div>
      {record.subject && <div className={styles.subject}>{record.subject}</div>}
      {record.body && <div className={styles.body}>{record.body}</div>}
      <div className={styles.actions}>
        {closed ? (
          <button
            type="button"
            className={styles.action}
            disabled={saving || readOnly} onClick={() => void setStatus("open")}
          >
            {t("roleplay.memory.reopen", { defaultValue: "重新生效" })}
          </button>
        ) : (
          <>
            {hasDoneState(record.kind) && (
              <button
                type="button"
                className={styles.action}
                disabled={saving || readOnly} onClick={() => void setStatus("done")}
              >
                {t("roleplay.memory.markDone", { defaultValue: "已兑现" })}
              </button>
            )}
            <button
              type="button"
              className={styles.action}
              disabled={saving || readOnly} onClick={() => void setStatus("void")}
            >
              {t("roleplay.memory.markVoid", { defaultValue: "已作废" })}
            </button>
          </>
        )}
        <div className={styles.spacer} />
        <button type="button" disabled={saving || readOnly || !onEdit} className={styles.action} onClick={onEdit} aria-label={t("roleplay.notebookEditor.edit", { defaultValue: "编辑记录" }) + " · " + record.title}>
          <Pencil size={13} />
        </button>
        <span className={styles.id}>{record.id}</span>
      </div>
      {failed && <p role="alert">{t("roleplay.notebookEditor.failed", { defaultValue: "记录保存失败，请重试。" })}</p>}
    </div>
  );
}

function RecordForm({ agentId, record, missing, readOnly, onDone, onAddOverride, onReviseOverride }: {
  agentId: string;
  record?: MemoryRecord;
  missing: boolean;
  readOnly?: boolean;
  onDone: () => void;
  onAddOverride?: MemoryNotebookAdapter["onAdd"];
  onReviseOverride?: MemoryNotebookAdapter["onRevise"];
}) {
  const { t } = useTranslation();
  const ime = useImeGuard();
  const addMemory = useRoleplayStore((s) => s.addMemory);
  const reviseMemory = useRoleplayStore((s) => s.reviseMemory);
  const [kind, setKind] = useState<MemoryKind>(record?.kind ?? "pact");
  const [title, setTitle] = useState(record?.title ?? "");
  const [body, setBody] = useState(record?.body ?? "");
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  const submit = async () => {
    if (!title.trim() || saving || missing || readOnly) return;
    setSaving(true);
    setFailed(false);
    try {
      if (record) {
        const patch = {
          ...(title.trim() !== record.title && { title: title.trim() }),
          ...(body.trim() !== record.body && { body: body.trim() }),
          ...(kind !== record.kind && { kind }),
        };
        if (onReviseOverride) await onReviseOverride(record.id, patch);
        else await reviseMemory(agentId, record.id, patch);
      } else {
        const draft = { kind, title: title.trim(), body: body.trim(), subject: null };
        if (onAddOverride) await onAddOverride(draft);
        else await addMemory(agentId, draft);
      }
      onDone();
    } catch {
      setFailed(true);
      setSaving(false);
    }
  };
  return (
    <div className={styles.form}>
      {missing && <p role="alert">{t("roleplay.notebookEditor.removed")}</p>}
      <div className={styles.kindRow}>
        {MEMORY_KINDS.map((k) => (
          <button
            key={k}
            type="button"
            className={`${styles.kindChip} ${kind === k ? styles.kindChipOn : ""}`}
            aria-pressed={kind === k}
            disabled={saving || readOnly || (record?.status === "done" && !hasDoneState(k))}
            onClick={() => setKind(k)}
          >
            {kindLabel(k)}
          </button>
        ))}
      </div>
      <input
        className={styles.input}
        value={title}
        autoFocus
        disabled={saving || readOnly}
        aria-label={t("roleplay.transition.fieldTitle")}
        onChange={(e) => setTitle(e.target.value)}
        placeholder={t("roleplay.memory.titlePlaceholder", { defaultValue: "一行话" })}
        {...ime.imeProps}
        onKeyDown={(e) => { if (e.key === "Enter" && !ime.isComposing(e)) void submit(); }}
      />
      <textarea
        className={styles.textarea}
        disabled={saving || readOnly}
        aria-label={t("roleplay.memory.bodyPlaceholder")}
        value={body}
        onChange={(e) => setBody(e.target.value)}
        placeholder={t("roleplay.memory.bodyPlaceholder", { defaultValue: "细节" })}
      />
      {failed && <p role="alert">{t("roleplay.notebookEditor.failed", { defaultValue: "记录保存失败，请重试。" })}</p>}
      <div className={styles.formFoot}>
        <button type="button" className={styles.ghost} disabled={saving} onClick={onDone}>
          {t("roleplay.memory.cancel", { defaultValue: "取消" })}
        </button>
        <button type="button" className={styles.primary} onClick={submit} disabled={saving || missing || readOnly || !title.trim()}>
          {record ? t("roleplay.notebookEditor.save", { defaultValue: "保存记录" }) : t("roleplay.memory.save", { defaultValue: "记下" })}
        </button>
      </div>
    </div>
  );
}

export function MemoryPanel({
  agentId, onClose, onJump, onDirtyChange, onBrowseArea, areaOpen = false, adapter,
}: {
  agentId: string;
  onClose?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onBrowseArea?: (meta: AreaMeta) => void;
  areaOpen?: boolean;
  onJump?: (turn: number) => void;
  adapter?: MemoryNotebookAdapter;
}) {
  const { t } = useTranslation();
  const session = useRoleplayStore((s) => s.sessions[agentId]);
  const storeCompacting = useRoleplayStore((s) => s.compacting.includes(agentId));
  const storeRefreshMemory = useRoleplayStore((s) => s.refreshMemory);
  const [form, setForm] = useState<MemoryRecord | "new" | null>(null);
  useLayoutEffect(() => {
    onDirtyChange?.(form !== null);
    return () => onDirtyChange?.(false);
  }, [form, onDirtyChange]);
  useEffect(() => {
    setForm(null);
  }, [adapter?.scopeKey]);
  const [browsing, setBrowsing] = useState(false);
  const [areaMeta, setAreaMeta] = useState<AreaMeta | null>(null);
  const [showClosed, setShowClosed] = useState(false);

  const records = adapter ? adapter.records : (session?.memory ?? []);
  const hasSession = Boolean(adapter) || Boolean(session);
  const compacting = adapter ? adapter.compacting : storeCompacting;
  const memoryStale = adapter ? adapter.memoryStale : Boolean(session?.memoryStale);
  const effectiveJump = adapter?.onJump ?? onJump;
  const sceneNo = session?.sceneNo ?? 1;
  const isReadOnly = Boolean(adapter?.readOnly);
  useEffect(() => {
    if (isReadOnly) {
      setForm(null);
      setBrowsing(false);
    }
  }, [isReadOnly]);
  const open = useMemo(() => records.filter((r) => r.status === "open"), [records]);
  const activeCount = useMemo(
    () => open.filter((r) => !adapter?.describeRecord?.(r).futureLocked).length,
    [open, adapter],
  );
  const closed = useMemo(() => records.filter((r) => r.status !== "open"), [records]);

  // 记忆区那一层。读盘而不是进 store：它只在这个面板打开着的时候有人看，而每次
  // 转场都会改它——让 store 背一份就得再维护一条同步路径。
  const projectPath = useProjectStore((s) => s.projectPath);
  const storeAreaId = useRoleplayStore((s) => s.agents[agentId]?.areaId ?? null);
  const storeAgentName = useRoleplayStore((s) => s.agents[agentId]?.name ?? null);
  const areaId = adapter ? adapter.areaId : storeAreaId;
  const areaRootDir = adapter?.areaRootDir;
  const agentName = adapter ? adapter.title : storeAgentName;
  const [areaItems, setAreaItems] = useState<LoreEntity[]>([]);
  useEffect(() => {
    if (browsing || areaOpen) return;
    setAreaMeta(null);
    setAreaItems([]);
    if (!projectPath || !areaId) return;
    let alive = true;
    void scanArea(projectPath, areaId, areaRootDir)
      .then((idx) => { if (alive) setAreaItems(areaEntities(idx)); })
      .catch(() => { if (alive) setAreaItems([]); });
    void loadAreaMeta(projectPath, areaId, false, areaRootDir).then((m) => { if (alive) setAreaMeta(m); }).catch(() => {});
    return () => { alive = false; };
    // 换场、切换绑定区或从浏览器返回时重新读取。
  }, [projectPath, areaId, areaRootDir, sceneNo, browsing, areaOpen, adapter?.scopeKey, adapter?.areaRevision]);

  const isDrawer = Boolean(onClose) || adapter?.variant === "drawer";
  const asideClass = onClose ? styles.panel : isDrawer ? styles.drawerEmbedded : styles.embedded;

  // Keep the focused draft outside mutable kind/status groups. A model can
  // reclassify the record while the author is editing its text.
  const original = form && form !== "new" ? form : undefined;
  const missing = !!original && !records.some(record => record.id === original.id);
  const renderRecord = (record: MemoryRecord) => record.id === original?.id ? null : (
    <Record key={record.id} agentId={agentId} record={record} sceneNo={sceneNo}
      onJump={effectiveJump} onEdit={!isReadOnly && form === null ? () => setForm(record) : undefined}
      onReviseOverride={adapter?.onRevise} description={adapter?.describeRecord?.(record)}
      readOnly={isReadOnly} />
  );
  return (
    <aside className={asideClass}>
      <header className={styles.head}>
        <span className={styles.title}>{t("roleplay.memory.title", { defaultValue: "记事本" })}</span>
        <span className={styles.count}>
          {t("roleplay.memory.count", { n: activeCount, defaultValue: `${activeCount} 条在生效` })}
        </span>
        <div className={styles.spacer} />
        <button
          type="button"
          className={styles.iconBtn}
          disabled={!hasSession || form !== null || isReadOnly}
          onClick={() => { if (!isReadOnly) setForm("new"); }}
          aria-label={t("roleplay.memory.add", { defaultValue: "手动记一条" })}
          title={t("roleplay.memory.add", { defaultValue: "手动记一条" })}
        >
          <Plus size={13} strokeWidth={1.8} />
          {!isDrawer && t("roleplay.memory.add")}
        </button>
        {onClose && <button type="button" className={styles.iconBtn} onClick={onClose} aria-label={t("common.close")}>
          <X size={13} strokeWidth={1.8} />
        </button>}
      </header>
      {!isDrawer && <p className={styles.independent}>{t("roleplay.notebookEditor.immediate", { defaultValue: "记事本中的修改单独保存。" })}</p>}

      {memoryStale && (
        <div className={styles.staleBar}>
          <span className={styles.staleText}>
            {t("roleplay.memory.stale", { defaultValue: "记事本改过了，本次对话用的还是旧的。" })}
          </span>
          <button
            type="button"
            className={styles.staleBtn}
            onClick={() => void (adapter ? adapter.onRefresh() : storeRefreshMemory(agentId))}
            disabled={compacting || isReadOnly}
          >
            {t("roleplay.memory.refresh", { defaultValue: "刷新记忆" })}
          </button>
        </div>
      )}

      <div className={styles.scroll}>
        {form && <RecordForm key={original?.id ?? "new"} agentId={agentId} record={original} missing={missing} readOnly={isReadOnly}
          onDone={() => setForm(null)} onAddOverride={adapter?.onAdd} onReviseOverride={adapter?.onRevise} />}

        {!hasSession && <p role="status" className={styles.emptyHint}>{t("common.loading")}</p>}
        {hasSession && records.length === 0 && !form && (
          <div className={styles.empty}>
            <div className={styles.emptyTitle}>
              {t("roleplay.memory.empty", { defaultValue: "还没有记下任何东西。" })}
            </div>
            <div className={styles.emptyHint}>
              {t("roleplay.memory.emptyHint", {
                defaultValue: "角色会在你们说定一件事、或它对你的看法变化时自己记下来。你也可以手动加。",
              })}
            </div>
          </div>
        )}

        {/* ── 常驻层 ── 每轮都在，不需要被提起。 */}
        {(open.length > 0 || areaItems.length > 0) && (
          <div className={styles.tierLabel}>
            <span className={styles.tierName}>
              {t("roleplay.memory.tierStanding", { defaultValue: "常驻" })}
            </span>
            <span className={styles.tierNote}>
              {t("roleplay.memory.tierStandingNote", {
                n: activeCount, defaultValue: `${activeCount} · 每轮都在`,
              })}
            </span>
          </div>
        )}

        {MEMORY_KINDS.map((kind) => {
          const group = open.filter((r) => r.kind === kind);
          if (!group.length) return null;
          return (
            <section key={kind} className={styles.group}>
              <div className={styles.groupLabel}>{kindLabel(kind)}</div>
              {group.map(renderRecord)}
            </section>
          );
        })}

        {closed.length > 0 && (
          <section className={styles.group}>
            <button
              type="button"
              className={styles.closedToggle}
              onClick={() => setShowClosed((v) => !v)}
            >
              {showClosed
                ? t("roleplay.memory.hideClosed", { defaultValue: "收起已了结的" })
                : t("roleplay.memory.showClosed", { n: closed.length, defaultValue: `看已了结的（${closed.length}）` })}
            </button>
            {showClosed && closed.map(renderRecord)}
          </section>
        )}

        {/* ── 降级分隔 ── 两层之间的关系是**上下**，不是并列：转场时常驻的东西
            往下沉一层。所以这里画的是一支向下的箭头，不是一道普通的分节线。 */}
        {areaId && (
          <div className={styles.sinkRow}>
            <span className={styles.sinkLine} />
            <span className={styles.sinkArrow} aria-hidden />
            <span className={styles.sinkText}>
              {t("roleplay.memory.sink", { defaultValue: "转场时沉下去" })}
            </span>
            <span className={styles.sinkLine} />
          </div>
        )}

        {/* ── 记忆区层 ── 相关时才出现。 */}
        {areaId && (
          <>
            <div className={styles.tierLabel}>
              <span className={styles.tierName}>
                {t("roleplay.area.label", { defaultValue: "记忆区" })}
              </span>
              <span className={styles.tierNote}>
                {t("roleplay.memory.tierAreaNote", {
                  n: areaItems.length, defaultValue: `${areaItems.length} · 相关时才出现`,
                })}
              </span>
            </div>
            {areaItems.length === 0 && (
              <div className={styles.areaEmpty}>
                {t("roleplay.memory.areaEmpty", {
                  defaultValue: "还是空的。这一场转场时，上面那些不再欠着的东西会沉到这里。",
                })}
              </div>
            )}
            {areaMeta && (
              <button
                type="button"
                className={styles.browseAll}
                onClick={() => {
                  if (onBrowseArea && areaMeta) onBrowseArea(areaMeta);
                  else setBrowsing(true);
                }}
              >
                {t("roleplay.memory.browseAll", {
                  n: areaItems.length, defaultValue: `浏览全部 ${areaItems.length} 条`,
                })}
                <span className={styles.browseArrow} aria-hidden />
              </button>
            )}
            {areaItems.map((e) => (
              <div key={e.dirPath} className={styles.areaItem}>
                <div className={styles.areaTitle}>{e.name}</div>
                {e.summary && <div className={styles.areaSummary}>{e.summary}</div>}
                {e.aliases.length > 0 && (
                  <div className={styles.areaKeys}>
                    {e.aliases.map((k) => (
                      <span key={k} className={styles.areaKey}>{k}</span>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </>
        )}
      </div>

      {browsing && areaMeta && (
        <AreaBrowser
          meta={areaMeta}
          holderName={agentName}
          rootDir={areaRootDir}
          readOnly={isReadOnly}
          onAreaMutated={adapter?.onAreaMutated}
          onClose={() => setBrowsing(false)}
        />
      )}
    </aside>
  );
}
