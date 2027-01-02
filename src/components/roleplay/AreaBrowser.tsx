/**
 * 记忆区的浏览与编辑。设计稿 04b 屏 2d。
 *
 * **它必须一眼看出不是知识库。** 知识库是世界的事实：格纸墙、硬阴影卡片、按分类
 * 着色。这里是**某个角色以为的事**：横格纸内页、单色、细线分行、卡片不浮起。
 * 同一套材料，两种装订。顶上那条斜纹带把这句话直接说出来。
 *
 * 它可以和正典矛盾，而那是**特性**——所以这里从不「纠正」，也不提供任何把它同步回
 * 知识库的入口。
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { ArrowLeft, Plus, Search, X } from "lucide-react";
import { useProjectStore } from "../../stores/projectStore";
import { useRoleplayStore } from "../../stores/roleplayStore";
import { estimateTextTokens } from "../../lib/ai/tokenEstimate";
import { readFile } from "../../lib/fs/fileio";
import { parseFrontmatter } from "../../lib/fs/markdown";
import {
  addAreaEntry, areaEntities, deleteAreaEntry, scanArea, updateAreaEntry,
  type AreaMeta,
} from "../../lib/roleplay/area";
import { avatarGlyph } from "../../lib/roleplay/model";
import type { LoreEntity } from "../../lib/lore/model";
import { ModalShell } from "../common/ModalShell";
import { useImeGuard } from "../../lib/ime";
import styles from "./AreaBrowser.module.css";

/** 条目目录名就是它的 id（`e001`）——`dirPath` 的最后一段。 */
function entryIdOf(e: LoreEntity): string {
  return e.dirPath.split(/[/\\]/).pop() ?? e.id;
}

interface AreaDraft {
  path: string;
  title: string;
  body: string;
  keys: string[];
  scene: number;
}

export interface AreaBrowserNavigation {
  dirty: boolean;
  busy: boolean;
  requestClose: () => void;
}

export function AreaBrowser({ meta, holderName, onClose, navigationRef, rootDir, onAreaMutated, readOnly = false }: {
  meta: AreaMeta;
  /** 当前绑定它的角色名。`null` = 空闲。 */
  holderName: string | null;
  onClose: () => void;
  navigationRef?: RefObject<AreaBrowserNavigation | null>;
  /** Optional story-scoped areas root; defaults to 1:1 roleplay areas root. */
  rootDir?: string;
  /** Optional mutation callback used in story mode so 1:1 roster refresh is skipped. */
  onAreaMutated?: () => void | Promise<void>;
  readOnly?: boolean;
}) {
  const { t } = useTranslation();
  const projectPath = useProjectStore((s) => s.projectPath);
  const refreshAreas = useRoleplayStore((s) => s.refreshAreas);

  const [items, setItems] = useState<LoreEntity[]>([]);
  const [query, setQuery] = useState("");
  const [activeId, setActiveId] = useState<string | null>(null);
  const [original, setOriginal] = useState<AreaDraft | null>(null);
  const [draft, setDraft] = useState<AreaDraft | null>(null);
  const [pendingKey, setPendingKey] = useState("");
  const [error, setError] = useState("");
  const [readAttempt, retryRead] = useState(0);
  const [busy, setBusy] = useState(false);
  const dirty = !!pendingKey.trim() || (!!draft && !!original && (draft.title !== original.title ||
    draft.body !== original.body || draft.keys.length !== original.keys.length ||
    draft.keys.some((key, i) => key !== original.keys[i])));
  const backButton = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<(() => void) | null>(null);
  const closingRef = useRef(false);
  const inline = navigationRef !== undefined;
  const canLeave = () => !dirty || window.confirm(t("common.unsavedConfirm"));
  const requestClose = () => {
    if (closingRef.current || busy || !canLeave()) return;
    if (inline) {
      onClose();
    } else {
      closingRef.current = true;
      (closeRef.current ?? onClose)();
    }
  };
  useLayoutEffect(() => {
    if (navigationRef) navigationRef.current = { dirty, busy, requestClose };
    return () => { if (navigationRef) navigationRef.current = null; };
  });
  useLayoutEffect(() => { if (inline) backButton.current?.focus(); }, [inline]);

  const reload = async () => {
    if (!projectPath) return;
    const list = areaEntities(await scanArea(projectPath, meta.id, rootDir));
    setItems(list);
    return list;
  };
  useEffect(() => { void reload().catch(e => setError(String(e))); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [projectPath, meta.id, rootDir, readAttempt]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((e) =>
      e.name.toLowerCase().includes(q) || e.aliases.some((k) => k.toLowerCase().includes(q)));
  }, [items, query]);

  const active = items.find((e) => entryIdOf(e) === activeId) ?? null;
  const activePath = active?.dirPath;

  // 正文和「来自第几场」都在文件里，列表上没有——点开时才读。
  useEffect(() => {
    setDraft(null);
    setOriginal(null);
    setPendingKey("");
    setError("");
    if (!activePath) return;
    let alive = true;
    void readFile(`${activePath}/index.md`)
      .then((raw) => {
        if (!alive) return;
        const { data, content } = parseFrontmatter(raw);
        const value: AreaDraft = {
          path: activePath, title: typeof data.name === "string" ? data.name : activeId ?? "",
          body: content.trim(), keys: Array.isArray(data.aliases) ? data.aliases.filter((k): k is string => typeof k === "string") : [],
          scene: typeof data.scene === "number" ? data.scene : 0,
        };
        setOriginal(value);
        setDraft(value);
      })
      .catch(e => { if (alive) setError(String(e)); });
    return () => { alive = false; };
  }, [activePath, activeId, readAttempt]);

  const save = async () => {
    if (readOnly || !projectPath || !active || !draft || !original || draft.path !== active.dirPath || busy || !draft.title.trim()) return;
    setBusy(true);
    setError("");
    try {
      const keys = [...new Set([...draft.keys, pendingKey.trim()].filter(Boolean))];
      const next = {...draft, title: draft.title.trim(), body: draft.body.trim(), keys};
      await updateAreaEntry(projectPath, meta.id, entryIdOf(active), {
        ...(next.title !== original.title && { title: next.title }),
        ...(next.body !== original.body && { body: next.body }),
        ...(keys.length !== original.keys.length || keys.some((k, i) => k !== original.keys[i]) ? { keys } : {}),
      }, rootDir);
      setOriginal(next);
      setDraft(next);
      setPendingKey("");
      await reload();
      await onAreaMutated?.();
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  };

  const addManual = async () => {
    if (readOnly || !projectPath || busy || !canLeave()) return;
    setBusy(true);
    setError("");
    try {
      const id = await addAreaEntry(projectPath, meta.id, {
        title: t("roleplay.areaBrowser.newTitle", { defaultValue: "新记的一条" }),
        body: "",
        keys: [],
        // 手写的一条不属于任何一场——它不是从哪一场沉下来的。
        scene: 0,
      }, Math.floor(Date.now() / 1000), rootDir);
      await reload();
      setActiveId(id);
      await (onAreaMutated ? onAreaMutated() : refreshAreas());
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  };

  const remove = async () => {
    if (readOnly || !projectPath || !active || busy || !canLeave()) return;
    setBusy(true);
    setError("");
    try {
      await deleteAreaEntry(projectPath, meta.id, entryIdOf(active), Date.now(), rootDir);
      setActiveId(null);
      await reload();
      await (onAreaMutated ? onAreaMutated() : refreshAreas());
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  };

  const totalTokens = items.reduce(
    (n, e) => n + estimateTextTokens(`${e.name}${e.summary}${e.aliases.join("")}`), 0);

  const content = (
      <section className={inline ? styles.inline : styles.surface} aria-label={inline ? meta.name : undefined}>
        <header className={styles.head}>
          {inline && <button type="button" ref={backButton} className={styles.iconBtn} disabled={busy}
            onClick={requestClose} aria-label={t("roleplay.editor.backToNotebook")}><ArrowLeft size={16}/></button>}
          <div className={styles.headMain}>
            <div className={styles.titleRow}>
              <span className={styles.title}>{meta.name}</span>
              <span className={styles.mono}>
                {t("roleplay.areaBrowser.count", {
                  n: items.length, defaultValue: `${items.length} 条 · 记忆区`,
                })}
              </span>
            </div>
            <div className={styles.holderRow}>
              {holderName ? (
                <>
                  <span className={styles.glyph}>{avatarGlyph(holderName)}</span>
                  <span className={styles.holder}>
                    {t("roleplay.areaBrowser.boundTo", {
                      name: holderName, defaultValue: `当前绑定 ${holderName}`,
                    })}
                  </span>
                </>
              ) : (
                <span className={styles.holder}>
                  {t("roleplay.areaBrowser.free", { defaultValue: "空闲 · 可以被继承" })}
                </span>
              )}
              {meta.formerName && (
                <>
                  <span className={styles.sep} />
                  <span className={styles.mono}>
                    {t("roleplay.areaBrowser.former", {
                      name: meta.formerName, defaultValue: `曾属于 ${meta.formerName}`,
                    })}
                  </span>
                </>
              )}
            </div>
          </div>
          <div className={styles.spacer} />
          <div className={styles.searchBox}>
            <Search size={12} strokeWidth={2} />
            <input
              className={styles.search}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("roleplay.areaBrowser.search", { defaultValue: "搜条目或关键字" })}
            />
          </div>
          {!inline && <button type="button" className={styles.iconBtn} disabled={busy} onClick={requestClose} aria-label={t("common.close")}>
            <X size={15} strokeWidth={1.8} />
          </button>}
        </header>

        {/* 区隔标记。斜纹是这一屏唯一张扬的东西——它要说的就是「这里不是知识库」。 */}
        <div className={styles.marker}>
          <span className={styles.markerTag}>
            {t("roleplay.areaBrowser.markerTag", { defaultValue: "角色记忆" })}
          </span>
          <span className={styles.markerText}>
            {t("roleplay.areaBrowser.markerText", {
              name: holderName ?? meta.name,
              defaultValue: `这里写的是${holderName ?? meta.name}以为的事。它可以和知识库的正典矛盾，不作纠正。`,
            })}
          </span>
        </div>

        {error && <div className={styles.feedback} role="alert">
          {t("roleplay.areaBrowser.ioError", { error })}
          {!dirty && <button type="button" className={styles.addBtn} onClick={() => retryRead(n => n + 1)}>{t("roleplay.retry")}</button>}
        </div>}
        <div className={styles.body}>
          <div className={styles.list}>
            {visible.length === 0 && (
              <div className={styles.empty}>
                {items.length === 0
                  ? t("roleplay.areaBrowser.empty", {
                      defaultValue: "还是空的。转场的时候，不再欠着的东西会沉到这里。",
                    })
                  : t("roleplay.areaBrowser.noMatch", { defaultValue: "没有匹配的条目。" })}
              </div>
            )}
            {visible.map((e) => {
              const id = entryIdOf(e);
              return (
                <button
                  key={id}
                  type="button"
                  className={`${styles.row} ${id === activeId ? styles.rowOn : ""}`}
                  disabled={busy} onClick={() => { if (id !== activeId && canLeave()) setActiveId(id); }}
                >
                  <span className={styles.rowHead}>
                    <span className={styles.rowName}>{e.name}</span>
                    <span className={styles.spacer} />
                    <span className={styles.rowScene}>{sceneTagOf(e, t)}</span>
                  </span>
                  {e.summary && <span className={styles.rowSummary}>{e.summary}</span>}
                  {e.aliases.length > 0 && (
                    <span className={styles.rowKeys}>
                      {e.aliases.map((k) => <span key={k} className={styles.key}>{k}</span>)}
                    </span>
                  )}
                </button>
              );
            })}
            <div className={styles.listFoot}>
              <button type="button" className={styles.addBtn} onClick={() => void addManual()} disabled={busy || readOnly}>
                <Plus size={11} strokeWidth={2} />
                {t("roleplay.areaBrowser.addManual", { defaultValue: "手写一条" })}
              </button>
              <div className={styles.spacer} />
              <span className={styles.mono}>
                {t("roleplay.areaBrowser.total", {
                  n: items.length, tok: totalTokens < 1000 ? `${totalTokens}` : `${(totalTokens / 1000).toFixed(1)}k`,
                  defaultValue: `${items.length} 条 · 约 ${totalTokens} tok`,
                })}
              </span>
            </div>
          </div>

          {/* 详情在**横格纸**上：它是一本内页，不是一张卡片。 */}
          <div className={styles.detail}>
            {!active ? (
              <div className={styles.detailEmpty}>
                {t("roleplay.areaBrowser.pickOne", { defaultValue: "选一条看看。" })}
              </div>
            ) : !draft || draft.path !== activePath ? (
              <div className={styles.detailEmpty}>{!error && t("common.loading")}</div>
            ) : (
              <>
                <div className={styles.detailHead}>
                  <input
                    className={styles.detailTitle}
                    value={draft.title}
                    aria-label={t("roleplay.transition.fieldTitle")}
                    disabled={busy || readOnly}
                    onChange={e => setDraft({...draft, title:e.target.value})}
                  />
                  <div className={styles.spacer} />
                  <button type="button" className={styles.detailAction} onClick={() => void remove()} disabled={busy || readOnly}>
                    {t("common.delete", { defaultValue: "删除" })}
                  </button>
                </div>
                <div className={styles.detailMeta}>
                  {draft.scene > 0
                    ? t("roleplay.areaBrowser.fromScene", {
                        n: draft.scene, defaultValue: `来自第 ${draft.scene} 场 · 转场时沉入`,
                      })
                    : t("roleplay.areaBrowser.handwritten", { defaultValue: "作者手写" })}
                </div>

                <div className={styles.field}>
                  <div className={styles.fieldLabel}>
                    {t("roleplay.areaBrowser.bodyLabel", { defaultValue: "正文" })}
                    <span className={styles.fieldNote}>
                      {t("roleplay.areaBrowser.bodyNote", {
                        name: holderName ?? meta.name,
                        defaultValue: `改动只影响${holderName ?? meta.name}记得什么，不动正文和知识库`,
                      })}
                    </span>
                  </div>
                  <textarea
                    className={styles.bodyInput}
                    value={draft.body}
                    aria-label={t("roleplay.areaBrowser.bodyLabel")}
                    disabled={busy || readOnly}
                    onChange={e => setDraft({...draft, body:e.target.value})}
                  />
                </div>

                <div className={styles.field}>
                  <div className={styles.fieldLabel}>
                    {t("roleplay.transition.keys", { defaultValue: "关键字" })}
                    <span className={styles.fieldNote}>
                      {t("roleplay.areaBrowser.keysNote", {
                        defaultValue: "对话里出现这些词，这条才会被想起",
                      })}
                    </span>
                  </div>
                  <KeyEditor
                    keys={draft.keys} disabled={busy || readOnly}
                    draft={pendingKey} onDraft={setPendingKey}
                    onChange={keys => setDraft({...draft, keys})}
                    addLabel={t("roleplay.transition.keys", { defaultValue: "关键字" })}
                  />
                </div>
                {!readOnly && dirty && <div className={styles.actions}>
                  <button type="button" className={styles.addBtn} disabled={busy} onClick={() => { setDraft(original); setPendingKey(""); }}>{t("common.cancel")}</button>
                  <button type="button" className={styles.addBtn} disabled={busy || !draft.title.trim()} onClick={() => void save()}>{t("common.save")}</button>
                </div>}
              </>
            )}
          </div>
        </div>
      </section>
  );

  if (inline) return content;
  return (
    <ModalShell overlayClassName={styles.scrim} focusScopeLabel={meta.name} onClose={onClose}
      onClosing={() => { closingRef.current = true; }}
      closeRef={closeRef} isDirty={dirty} closeOnBackdrop={!busy} closeOnEscape={!busy}>
      {content}
    </ModalShell>
  );
}

function sceneTagOf(e: LoreEntity, t: TFunction): string {
  // 列表上不读文件，所以场号只能从 summary 之外的地方来——没有就留空，别猜。
  return e.mdFiles.length > 1 ? t("roleplay.areaBrowser.multi", { defaultValue: "多页" }) : "";
}

function KeyEditor({ keys, onChange, addLabel, draft, onDraft, disabled }: {
  keys: readonly string[];
  onChange: (keys: string[]) => void;
  addLabel: string;
  draft: string;
  onDraft: (value: string) => void;
  disabled: boolean;
}) {
  const ime = useImeGuard();
  const commit = () => {
    const k = draft.trim();
    onDraft("");
    if (k && !keys.includes(k)) onChange([...keys, k]);
  };
  return (
    <div className={styles.keys}>
      {keys.map((k) => (
        <button
          key={k}
          type="button"
          disabled={disabled}
          className={styles.keyChip}
          onClick={() => onChange(keys.filter((x) => x !== k))}
        >
          {k}
          <X size={8} strokeWidth={2.4} />
        </button>
      ))}
      <span className={styles.keyAdd}>
        <Plus size={9} strokeWidth={2.2} />
        <input
          className={styles.keyInput}
          value={draft}
          aria-label={addLabel}
          disabled={disabled}
          onChange={(e) => onDraft(e.target.value)}
          {...ime.imeProps}
          onKeyDown={(e) => { if (e.key === "Enter" && !ime.isComposing(e)) { e.preventDefault(); commit(); } }}
          onBlur={commit}
          placeholder={addLabel}
        />
      </span>
    </div>
  );
}
