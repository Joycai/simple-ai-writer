import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { ArrowLeft, BookMarked, Check, ChevronRight, Layers, RotateCcw, Search, Settings2, Square, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { isSamePath } from "../../lib/paths";
import {
  defaultCharacterKnowledge, effectiveKnowledge, residentPathsForAgent, sanitizeKnowledge,
  setPrimaryFacetVisibility, switchPrimaryKnowledge,
} from "../../lib/roleplay/knowledge";
import { avatarGlyph, type AgentKind, type RoleKnowledgeConfig, type RoleplayAgent } from "../../lib/roleplay/model";
import type { AreaMeta } from "../../lib/roleplay/area";
import { loadPersonaCard } from "../../lib/roleplay/store";
import { useLoreStore } from "../../stores/loreStore";
import { useProjectStore, useTerms } from "../../stores/projectStore";
import { useRoleplayStore, type AgentDraft } from "../../stores/roleplayStore";
import { ModalShell } from "../common/ModalShell";
import { ConfirmDialog } from "../common/ConfirmDialog";
import { ModelSelector } from "../ai/ModelSelector";
import { AreaBrowser, type AreaBrowserNavigation } from "./AreaBrowser";
import { useImageDataUrl } from "../lore/useImageDataUrl";
import { AreaPicker, type AreaChoice } from "./AreaPicker";
import { MemoryPanel } from "./MemoryPanel";
import { RoleBindings } from "./RoleBindings";
import { FacetVisibilityRow, RoleKnowledgePicker } from "./RoleKnowledgePicker";
import { SceneTransition } from "./SceneTransition";
import styles from "./AgentComposer.module.css";

type Page = "notebook" | "bindings" | "settings";
type Operation = "transition" | "delete";

function initialBindings(agent: RoleplayAgent | null) {
  return (agent?.boundPaths ?? []).filter(path =>
    agent?.kind !== "character" || !agent.primaryDirPath || !isSamePath(path, agent.primaryDirPath));
}

export function AgentComposer({ editing, onClose, onJump, initialPage, canLeaveRef }: {
  editing: RoleplayAgent | null;
  onClose: (animateReturn?: boolean) => void;
  onJump?: (turn: number) => void;
  initialPage?: Page;
  canLeaveRef: RefObject<((proceed?: () => void) => boolean) | null>;
}) {
  const { t } = useTranslation();
  const terms = useTerms();
  const id = useId();
  const editingId = editing?.id;
  const projectPath = useProjectStore(s => s.projectPath);
  const index = useLoreStore(s => s.index);
  const entries = useMemo(() => Object.values(index).flat().sort((a,b) => a.name.localeCompare(b.name)), [index]);
  const areas = useRoleplayStore(s => s.areas);
  const agents = useRoleplayStore(s => s.agents);
  const session = useRoleplayStore(s => editingId ? s.sessions[editingId] : undefined);
  const mayTransition = useRoleplayStore(s => !!editingId && s.canChangeScene(editingId));
  const changingScene = useRoleplayStore(s => !!editingId && s.compacting.includes(editingId));
  const refreshAreas = useRoleplayStore(s => s.refreshAreas);
  const ensureSession = useRoleplayStore(s => s.ensureSession);
  const [page, setPage] = useState<Page>(initialPage ?? "settings");
  const [operation, setOperation] = useState<Operation | null>(null);
  const [kind, setKind] = useState<AgentKind>(editing?.kind ?? "character");
  const [primary, setPrimary] = useState(editing?.primaryDirPath ?? null);
  const [query, setQuery] = useState("");
  const [choosing, setChoosing] = useState(!editing?.primaryDirPath);
  const [originalBound] = useState(() => initialBindings(editing));
  const [bound, setBound] = useState(originalBound);
  const [originalKnowledge] = useState<RoleKnowledgeConfig>(() =>
    editing
      ? (effectiveKnowledge(editing, index) ?? defaultCharacterKnowledge())
      : defaultCharacterKnowledge());
  const [knowledge, setKnowledge] = useState<RoleKnowledgeConfig>(originalKnowledge);
  const [primaryFacetsOpen, setPrimaryFacetsOpen] = useState(true);
  const globalPersona = useRoleplayStore(s => s.authorPersona);
  const effectivePersona = editing?.authorPersona ?? globalPersona;
  const [model, setModel] = useState(editing?.modelId ?? null);
  const [instruction, setInstruction] = useState("");
  const originalInstruction = useRef("");
  const [noteDirty, setNoteDirty] = useState(false);
  const [ready, setReady] = useState(!editing);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [area, setArea] = useState<AreaChoice>(editing?.areaId ?? (editing ? null : "new"));
  const [areaQuery, setAreaQuery] = useState("");
  const [browsing, setBrowsing] = useState<AreaMeta | null>(null);
  const areaNavigation = useRef<AreaBrowserNavigation | null>(null);
  const browseTrigger = useRef<HTMLElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [discardAsk, setDiscardAsk] = useState<{ action: () => void } | null>(null);
  const closingRef = useRef(false);
  const primaryEntry = primary ? entries.find(e => isSamePath(e.dirPath, primary)) : undefined;
  const narrator = kind === "narrator";
  const portrait = useImageDataUrl(narrator ? null : primaryEntry?.avatarPath);
  const name = narrator ? (editing?.name ?? t("roleplay.kind.narrator")) : primaryEntry?.name ?? editing?.name;
  const title = editing ? t("roleplay.editor.editTitle") : t("roleplay.newAgent");
  const visible = entries.filter(e => e.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const closeButton = useRef<HTMLButtonElement>(null);
  const shellCloseRef = useRef<(() => void) | null>(null);
  const animateReturnRef = useRef(false);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const transitionButton = useRef<HTMLButtonElement>(null);
  const transitionPanel = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => { closeButton.current?.focus(); }, []);
  useEffect(() => { void refreshAreas(); }, [refreshAreas]);
  useEffect(() => {
    if (editingId) void ensureSession(editingId);
  }, [editingId, ensureSession]);
  useEffect(() => {
    if (operation === "transition") transitionPanel.current?.focus();
  }, [operation]);
  useEffect(() => {
    if (!editingId || !projectPath) return;
    let active = true;
    setLoadError(null);
    setReady(false);
    void loadPersonaCard(projectPath, editingId, { strict: true }).then(value => {
      if (active) { originalInstruction.current = value; setInstruction(value); setReady(true); }
    }).catch(cause => { if (active) setLoadError(String(cause)); });
    return () => { active = false; };
  }, [editingId, projectPath, loadAttempt]);

  const closeOperation = () => {
    const button = operation === "delete" ? deleteButton : transitionButton;
    setOperation(null);
    setError("");
    requestAnimationFrame(() => button.current?.focus());
  };
  const choosePrimary = (path: string) => {
    setKnowledge(prev => switchPrimaryKnowledge(prev, primary, path));
    setPrimary(path);
    setBound(paths => paths.filter(p => !isSamePath(p, path)));
    setChoosing(false);
    setQuery("");
  };
  const canSave = ready && (narrator || !!primaryEntry);
  const knowledgeDirty = !narrator && (
    JSON.stringify(sanitizeKnowledge(knowledge, primary)) !== JSON.stringify(originalKnowledge)
  );
  const boundDirty = narrator && (
    bound.length !== originalBound.length || bound.some(path => !originalBound.includes(path))
  );
  const dirty = noteDirty || kind !== (editing?.kind ?? "character")
    || primary !== (editing?.primaryDirPath ?? null) || model !== (editing?.modelId ?? null)
    || instruction !== originalInstruction.current || area !== (editing ? editing.areaId : "new")
    || knowledgeDirty || boundDirty;
  const performClose = (animateReturn = false) => {
    if (closingRef.current) return;
    closingRef.current = true;
    animateReturnRef.current = animateReturn;
    if (shellCloseRef.current) shellCloseRef.current();
    else onClose(animateReturn);
  };
  const hasUnsaved = () => dirty || !!areaNavigation.current?.dirty;
  const requestLeave = (proceed?: () => void): boolean => {
    if (closingRef.current || busy || operation === "transition" || areaNavigation.current?.busy) return false;
    if (hasUnsaved()) {
      if (proceed) setDiscardAsk({ action: proceed });
      return false;
    }
    proceed?.();
    return true;
  };
  const requestClose = (animateReturn = false) => {
    void requestLeave(() => performClose(animateReturn));
  };
  const navigation = useRef({ requestLeave, escape: () => {} });
  navigation.current = {
    requestLeave,
    escape: () => {
      if (closingRef.current || busy || operation === "transition") return;
      if (browsing) areaNavigation.current?.requestClose();
      else if (operation === "delete") closeOperation();
      else requestClose();
    },
  };
  useLayoutEffect(() => {
    canLeaveRef.current = (proceed?: () => void) => navigation.current.requestLeave(proceed);
    return () => {
      canLeaveRef.current = null;
    };
  }, [canLeaveRef]);
  async function save() {
    if (!canSave || busy || closingRef.current) return;
    const store = useRoleplayStore.getState();
    const cleanKnowledge = !narrator ? sanitizeKnowledge(knowledge, primary) : undefined;
    const draft: AgentDraft = {
      kind, name: name ?? "", primaryDirPath: narrator ? null : primary, modelId: model, instruction,
      boundPaths: !narrator && cleanKnowledge
        ? residentPathsForAgent({ kind: "character", primaryDirPath: primary, boundPaths: [], knowledge: cleanKnowledge }, index)
        : bound,
      ...(cleanKnowledge ? { knowledge: cleanKnowledge } : {}),
    };
    setBusy(true);
    setError("");
    try {
      const choice = narrator ? undefined : area;
      if (editingId) await store.updateAgent(editingId, draft, choice);
      else if (!await store.createAgent(draft, choice)) return;
      performClose();
    } catch (cause) {
      setError(t("roleplay.editor.saveFailed", { error: String(cause) }));
    } finally { setBusy(false); }
  }
  async function remove() {
    if (!editingId || busy || closingRef.current || useRoleplayStore.getState().compacting.includes(editingId)) return;
    setBusy(true);
    setError("");
    try {
      await useRoleplayStore.getState().removeAgent(editingId);
      performClose();
    }
    catch (cause) { setError(t("roleplay.editor.deleteFailed", { error: String(cause) })); }
    finally { setBusy(false); }
  }

  const bindingsTabCount = narrator
    ? bound.length
    : knowledge.mode === "restricted"
      ? knowledge.pool.length
      : residentPathsForAgent({ kind: "character", primaryDirPath: primary, boundPaths: [], knowledge }, index).length;
  const tabs = [
    { page: "settings" as const, icon: Settings2, text: t("roleplay.editor.settings"), count: null },
    {
      page: "bindings" as const,
      icon: Layers,
      text: narrator ? t("roleplay.composer.bound") : t("roleplay.knowledge.tab", { defaultValue: "知识范围" }),
      count: bindingsTabCount,
    },
    ...(editing ? [{ page: "notebook" as const, icon: BookMarked, text: t("roleplay.memory.title"), count: session?.memory.length ?? 0 }] : []),
  ];
  const savedAgent = editingId ? agents[editingId] ?? editing : null;

  return (
    <>
    <ModalShell
      overlayClassName={styles.overlay}
      onClose={() => onClose(animateReturnRef.current)}
      isDirty={false}
      closeOnBackdrop={!busy && !operation && !browsing && !hasUnsaved() && !discardAsk}
      closeOnEscape
      onEscape={() => navigation.current.escape()}
      focusScopeLabel={name || title}
      closeRef={shellCloseRef}
    >
    <section className={styles.editor} aria-labelledby={id}>
      <header className={styles.head}>
        <button type="button" ref={closeButton} className={styles.iconBtn} disabled={busy || !!operation || !!browsing}
          onClick={event => requestClose(event.detail > 0)} title={t(editing ? "roleplay.editor.backToConversation" : "common.close")}
          aria-label={t(editing ? "roleplay.editor.backToConversation" : "common.close")}>
          <ArrowLeft size={16}/>
        </button>
        {name && <span className={styles.portrait} aria-hidden="true">
          {portrait ? <img src={portrait} alt=""/> : narrator ? <Square size={14}/> : avatarGlyph(name)}
        </span>}
        <div className={styles.headText}>
          <h2 id={id} title={name}>{name || title}</h2>
          <p className={styles.headSub}>
            {narrator
              ? t("roleplay.composer.kindNarratorDesc")
              : t("roleplay.composer.kindCharacterDesc")}
          </p>
        </div>
        <div className={styles.headActions}>
          <div className={styles.modelSlot}>
            <ModelSelector paper prefix={t("roleplay.composer.model")} value={model ?? undefined} onChange={setModel}
              disabled={busy || !!operation || !!browsing} onFollowGlobal={() => setModel(null)} />
          </div>
          <button
            type="button"
            className={styles.iconBtn}
            disabled={busy || !!operation || !!browsing}
            onClick={() => requestClose(false)}
            title={t("common.close")}
            aria-label={t("common.close")}
          >
            <X size={16} />
          </button>
        </div>
      </header>

      <div className={styles.sheet} hidden={!!browsing} inert={busy}>
        <nav className={styles.nav} hidden={!!operation} aria-label={title}>
          {tabs.map(({page: section, text, icon: Icon, count}) => <button key={section} type="button"
            aria-current={section === page ? "page" : undefined} disabled={busy} onClick={() => setPage(section)}>
            <Icon size={14}/>{text}{count !== null && <small>{count}</small>}
          </button>)}
        </nav>
        <div className={styles.body}>
          {editingId && <div className={styles.page} hidden={!!operation || page !== "notebook"}>
            <MemoryPanel agentId={editingId} onDirtyChange={setNoteDirty} areaOpen={!!browsing}
              onJump={onJump ? turn => { void requestLeave(() => onJump(turn)); } : undefined}
              onBrowseArea={meta => {
                browseTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
                setBrowsing(meta);
              }}/>
          </div>}
          <div className={styles.page} hidden={!!operation || page !== "bindings"}>
            {narrator ? (
              <RoleBindings primary={null} isNarrator bound={bound} onChange={setBound}/>
            ) : (
              <RoleKnowledgePicker
                primary={primary}
                knowledge={knowledge}
                onChange={setKnowledge}
                currentPersona={effectivePersona}
              />
            )}
          </div>
          <div className={styles.page} hidden={!!operation || page !== "settings"}>
            <div className={styles.fields}>
              {!editing && <fieldset><legend>{t("roleplay.composer.kind")}</legend>
                <div className={styles.kinds}>{(["character","narrator"] as const).map(k =>
                  <button type="button" key={k} aria-pressed={kind === k} disabled={busy} onClick={() => setKind(k)}>
                    <span className={styles.kindHead}>
                      <strong>{t("roleplay.kind." + k)}</strong>
                      {kind === k && <Check size={13} className={styles.kindCheck} />}
                    </span>
                    <small>{t(k === "character" ? "roleplay.composer.kindCharacterDesc" : "roleplay.composer.kindNarratorDesc")}</small>
                  </button>)}</div>
              </fieldset>}
              {!narrator && <fieldset><legend>{t("roleplay.composer.primary")}</legend>
                {choosing || !primaryEntry ? <>
                  <label className={styles.searchBox}>
                    <Search size={13} />
                    <input type="search" aria-label={t("roleplay.composer.primary")}
                      placeholder={t("roleplay.composer.searchEntries", {n: entries.length})} value={query} onChange={e => setQuery(e.target.value)}/>
                  </label>
                  <div className={styles.choices}>{visible.map(e => (
                    <button
                      type="button"
                      key={e.dirPath}
                      className={isSamePath(e.dirPath, primary) ? styles.choiceActive : undefined}
                      onClick={() => choosePrimary(e.dirPath)}
                    >
                      {e.name}
                    </button>
                  ))}</div>
                  {!visible.length && <p>{t(entries.length ? "roleplay.editor.noMatches" : "roleplay.composer.noEntities", { entries: terms.entries })}</p>}
                </> : <>
                  <div className={styles.currentCard}>
                    <div className={styles.currentMeta}>
                      <strong>{primaryEntry.name}</strong>
                      {primaryEntry.summary && <p>{primaryEntry.summary}</p>}
                    </div>
                    <span className={styles.residentPill}>{t("roleplay.composer.refResident", { defaultValue: "已常驻" })}</span>
                    <button type="button" className={styles.ghost} onClick={() => setChoosing(true)}>{t("roleplay.composer.change")}</button>
                  </div>
                  <div className={styles.primaryFacetsBox}>
                    <div className={styles.primaryFacetsHead}>
                      <button
                        type="button"
                        className={styles.primaryFacetsToggle}
                        aria-expanded={primaryFacetsOpen}
                        onClick={() => setPrimaryFacetsOpen(v => !v)}
                      >
                        <ChevronRight size={14} className={primaryFacetsOpen ? styles.chevronOpen : undefined} aria-hidden />
                        <span>
                          {t("roleplay.knowledge.primaryFacetsTitle", {
                            n: primaryEntry.facets.length,
                            defaultValue: `主角特征可见度（${primaryEntry.facets.length}）`,
                          })}
                        </span>
                      </button>
                      <div className={styles.primaryFacetsStats}>
                        {Object.values(knowledge.primaryFacets ?? {}).filter(v => v === "resident").length > 0 && (
                          <span className={styles.statResident}>
                            {t("roleplay.knowledge.facetResidentCount", {
                              n: Object.values(knowledge.primaryFacets ?? {}).filter(v => v === "resident").length,
                              defaultValue: `${Object.values(knowledge.primaryFacets ?? {}).filter(v => v === "resident").length} 常驻`,
                            })}
                          </span>
                        )}
                        {Object.values(knowledge.primaryFacets ?? {}).filter(v => v === "hidden").length > 0 && (
                          <span className={styles.statHidden}>
                            {t("roleplay.knowledge.facetHiddenCount", {
                              n: Object.values(knowledge.primaryFacets ?? {}).filter(v => v === "hidden").length,
                              defaultValue: `${Object.values(knowledge.primaryFacets ?? {}).filter(v => v === "hidden").length} 隐藏`,
                            })}
                          </span>
                        )}
                        {Object.keys(knowledge.primaryFacets ?? {}).length > 0 && (
                          <button
                            type="button"
                            className={styles.resetInlineBtn}
                            onClick={() => setKnowledge(prev => sanitizeKnowledge({ ...prev, primaryFacets: undefined }, primary))}
                          >
                            <RotateCcw size={11} />
                            {t("roleplay.knowledge.resetAllDefault", { defaultValue: "全部默认" })}
                          </button>
                        )}
                      </div>
                    </div>
                    <p className={styles.primaryFacetsNote}>
                      {t("roleplay.knowledge.primaryFacetsNote", {
                        defaultValue: "主条目正文已常驻；此处可覆写各特征的可见度（默认按条目自身规则自动触发，常驻始终注入，隐藏对该角色彻底不可见）。",
                      })}
                    </p>
                    {primaryFacetsOpen && (
                      primaryEntry.facets.length === 0 ? (
                        <div className={styles.primaryFacetsEmpty}>
                          {t("roleplay.knowledge.noFacets", { defaultValue: "该条目暂无特征。" })}
                        </div>
                      ) : (
                        <div className={styles.primaryFacetsList}>
                          {primaryEntry.facets.map(f => (
                            <FacetVisibilityRow
                              key={f.file}
                              facet={f}
                              isPrimary
                              visibility={knowledge.primaryFacets?.[f.file] ?? "default"}
                              onChange={vis => setKnowledge(prev => setPrimaryFacetVisibility(prev, f.file, vis, primary))}
                            />
                          ))}
                        </div>
                      )
                    )}
                  </div>
                </>}
              </fieldset>}
              <label className={styles.instruction}>
                <strong>{t("roleplay.composer.instruction")}</strong><small>{t("roleplay.composer.instructionNote")}</small>
                <textarea value={instruction} disabled={!ready || busy} onChange={e => setInstruction(e.target.value)}
                  placeholder={t("roleplay.composer.instructionPlaceholder")} rows={4}/>
              </label>
              {!narrator && <AreaPicker areas={areas} value={area} agentId={editingId ?? null}
                nameOf={agentId => agents[agentId]?.name ?? null} query={areaQuery} onQuery={setAreaQuery} onPick={setArea}/>}
            </div>
          </div>
          {operation === "transition" && savedAgent && session && <div className={styles.page} ref={transitionPanel} tabIndex={-1}>
            <SceneTransition agent={savedAgent} turns={session.turns} sceneNo={session.sceneNo} onClose={closeOperation}/>
          </div>}
          {operation === "delete" && savedAgent && <section className={styles.confirm}>
            <h3>{t("roleplay.editor.deleteTitle", {name: savedAgent.name})}</h3>
            <p>{t("roleplay.composer.deleteHint")}</p>
            <div><button type="button" autoFocus disabled={busy} className={styles.ghost} onClick={closeOperation}>{t("common.cancel")}</button>
              <button type="button" disabled={busy || changingScene} className={styles.danger} onClick={() => void remove()}>{t("common.delete")}</button></div>
          </section>}
        </div>
      </div>
      {browsing && <AreaBrowser meta={browsing} holderName={savedAgent?.name ?? null} navigationRef={areaNavigation}
        onClose={() => {
          setBrowsing(null);
          requestAnimationFrame(() => {
            (browseTrigger.current?.isConnected ? browseTrigger.current : closeButton.current)?.focus();
          });
        }}/>}
      {error && <div className={styles.error} role="alert">{error}</div>}
      {loadError !== null && <div className={styles.error} role="alert">
        {t("roleplay.editor.loadFailed", {error: loadError})}{" "}
        <button type="button" className={styles.ghost} onClick={() => setLoadAttempt(n => n + 1)}>{t("roleplay.retry")}</button>
      </div>}
      {noteDirty && !browsing && <div role="status" className={styles.noteHint}>{t("roleplay.editor.finishNote")}</div>}
      {!operation && !browsing && <footer className={styles.foot}>
        {editing && <>
          <button type="button" ref={transitionButton} className={styles.ghost} disabled={busy || noteDirty || !session || !mayTransition}
            onClick={() => { if (useRoleplayStore.getState().canChangeScene(editing.id)) setOperation("transition"); }}>{t("roleplay.transition.open")}</button>
          <button type="button" ref={deleteButton} className={styles.danger} disabled={busy || noteDirty || changingScene}
            onClick={() => { if (!useRoleplayStore.getState().compacting.includes(editing.id)) setOperation("delete"); }}>{t("roleplay.deleteAgent")}</button>
        </>}
        <span className={styles.spacer}/>
        <button type="button" className={styles.ghost} disabled={busy} onClick={() => requestClose()}>{t("common.cancel")}</button>
        <button type="button" className={styles.primary} disabled={!canSave || busy || noteDirty} onClick={() => void save()}>
          {t(editing ? "roleplay.editor.saveRole" : "roleplay.composer.create")}
        </button>
      </footer>}
    </section>
    </ModalShell>
    {discardAsk && (
      <ConfirmDialog
        title={t("common.unsavedTitle", { defaultValue: "未保存的更改" })}
        message={t("common.unsavedConfirm", { defaultValue: "有尚未保存的更改，关闭后将丢失。确定继续吗？" })}
        confirmLabel={t("common.discard", { defaultValue: "丢弃" })}
        danger
        onConfirm={() => {
          const action = discardAsk.action;
          setDiscardAsk(null);
          action();
        }}
        onClose={() => setDiscardAsk(null)}
      />
    )}
    </>
  );
}
