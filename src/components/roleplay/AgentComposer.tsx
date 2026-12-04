import { useEffect, useId, useMemo, useRef, useState } from "react";
import { BookMarked, Layers, Settings2, Square, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { isSamePath } from "../../lib/paths";
import { avatarGlyph, type AgentKind, type RoleplayAgent } from "../../lib/roleplay/model";
import { loadPersonaCard } from "../../lib/roleplay/store";
import { useLoreStore } from "../../stores/loreStore";
import { useProjectStore, useTerms } from "../../stores/projectStore";
import { useRoleplayStore, type AgentDraft } from "../../stores/roleplayStore";
import { ModelSelector } from "../ai/ModelSelector";
import { ModalShell } from "../common/ModalShell";
import { useImageDataUrl } from "../lore/useImageDataUrl";
import { AreaPicker, type AreaChoice } from "./AreaPicker";
import { MemoryPanel } from "./MemoryPanel";
import { RoleBindings } from "./RoleBindings";
import { SceneTransition } from "./SceneTransition";
import styles from "./AgentComposer.module.css";

type Page = "notebook" | "bindings" | "settings";
type Operation = "transition" | "delete";

function initialBindings(agent: RoleplayAgent | null) {
  return (agent?.boundPaths ?? []).filter(path =>
    agent?.kind !== "character" || !agent.primaryDirPath || !isSamePath(path, agent.primaryDirPath));
}

export function AgentComposer({ editing, onClose, onJump, initialPage }: {
  editing: RoleplayAgent | null;
  onClose: () => void;
  onJump?: (turn: number) => void;
  initialPage?: "bindings";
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
  const [page, setPage] = useState<Page>(initialPage ?? (editing ? "notebook" : "settings"));
  const [operation, setOperation] = useState<Operation | null>(null);
  const [kind, setKind] = useState<AgentKind>(editing?.kind ?? "character");
  const [primary, setPrimary] = useState(editing?.primaryDirPath ?? null);
  const [query, setQuery] = useState("");
  const [choosing, setChoosing] = useState(!editing?.primaryDirPath);
  const [originalBound] = useState(() => initialBindings(editing));
  const [bound, setBound] = useState(originalBound);
  const [model, setModel] = useState(editing?.modelId ?? null);
  const [instruction, setInstruction] = useState("");
  const originalInstruction = useRef("");
  const [noteDirty, setNoteDirty] = useState(false);
  const [ready, setReady] = useState(!editing);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [area, setArea] = useState<AreaChoice>(editing?.areaId ?? (editing ? null : "new"));
  const [areaQuery, setAreaQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const primaryEntry = primary ? entries.find(e => isSamePath(e.dirPath, primary)) : undefined;
  const narrator = kind === "narrator";
  const portrait = useImageDataUrl(narrator ? null : primaryEntry?.avatarPath);
  const name = narrator ? (editing?.name ?? t("roleplay.kind.narrator")) : primaryEntry?.name ?? editing?.name;
  const selectedArea = areas.find(a => a.id === area);
  const title = editing ? t("roleplay.editor.editTitle") : t("roleplay.newAgent");
  const visible = entries.filter(e => e.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const closeButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<Element | null>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const transitionButton = useRef<HTMLButtonElement>(null);
  const transitionPanel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    returnFocus.current = document.activeElement;
    closeButton.current?.focus();
    return () => {
      if (returnFocus.current instanceof HTMLElement && returnFocus.current.isConnected) returnFocus.current.focus();
    };
  }, []);
  useEffect(() => { void refreshAreas(); }, [refreshAreas]);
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
    setPrimary(path);
    setBound(paths => paths.filter(p => !isSamePath(p, path)));
    setChoosing(false);
    setQuery("");
  };
  const canSave = ready && (narrator || !!primaryEntry);
  const dirty = noteDirty || kind !== (editing?.kind ?? "character")
    || primary !== (editing?.primaryDirPath ?? null) || model !== (editing?.modelId ?? null)
    || instruction !== originalInstruction.current || area !== (editing ? editing.areaId : "new")
    || bound.length !== originalBound.length || bound.some(path => !originalBound.includes(path));
  const canDiscard = () => !dirty || window.confirm(t("common.unsavedConfirm"));
  const requestClose = () => { if (!busy && canDiscard()) onClose(); };
  async function save() {
    if (!canSave || busy) return;
    const store = useRoleplayStore.getState();
    const draft: AgentDraft = {
      kind, name: name ?? "", primaryDirPath: narrator ? null : primary, modelId: model, instruction,
      boundPaths: !narrator && primary ? bound.filter(p => !isSamePath(p, primary)) : bound,
    };
    setBusy(true);
    setError("");
    try {
      const choice = narrator ? undefined : area;
      if (editingId) await store.updateAgent(editingId, draft, choice);
      else if (!await store.createAgent(draft, choice)) return;
      onClose();
    } catch (cause) {
      setError(t("roleplay.editor.saveFailed", { error: String(cause) }));
    } finally { setBusy(false); }
  }
  async function remove() {
    if (!editingId || busy || useRoleplayStore.getState().compacting.includes(editingId)) return;
    setBusy(true);
    setError("");
    try { await useRoleplayStore.getState().removeAgent(editingId); onClose(); }
    catch (cause) { setError(t("roleplay.editor.deleteFailed", { error: String(cause) })); }
    finally { setBusy(false); }
  }

  const tabs = [
    ...(editing ? [{ page: "notebook" as const, icon: BookMarked, text: t("roleplay.memory.title"), count: session?.memory.length ?? 0 }] : []),
    { page: "bindings" as const, icon: Layers, text: t("roleplay.composer.bound"), count: bound.length },
    { page: "settings" as const, icon: Settings2, text: t("roleplay.editor.settings"), count: null },
  ];
  const savedAgent = editingId ? agents[editingId] ?? editing : null;

  return <ModalShell overlayClassName={styles.scrim} onClose={onClose} closeOnBackdrop={!busy && !operation}
    closeOnEscape={!busy && operation !== "transition"} isDirty={dirty} onEscape={operation === "delete" ? closeOperation : undefined}>
    <aside className={styles.drawer} role="dialog" aria-modal aria-labelledby={id} onKeyDown={e => {
      // Select menus are portaled and own their keys. A nested memory browser
      // likewise has its own dialog and must keep keyboard navigation local.
      if (e.defaultPrevented || !(e.target instanceof HTMLElement)) return;
      if (e.key === "Tab") {
        const portaledMenu = !e.currentTarget.contains(e.target) && e.target.closest<HTMLElement>('[role="listbox"]');
        if (!portaledMenu && e.target.closest('[role="dialog"]') !== e.currentTarget) return;
        const stops = [...e.currentTarget.querySelectorAll<HTMLElement>(
          'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [href], [tabindex="0"]',
        )].filter(el => el.tabIndex >= 0 && el.getClientRects().length);
        if (portaledMenu) {
          const anchor = stops.findIndex(el => el.getAttribute("aria-controls") === portaledMenu.id);
          if (anchor >= 0) {
            e.preventDefault();
            stops[(anchor + stops.length + (e.shiftKey ? -1 : 1)) % stops.length].focus();
          }
          return;
        }
        const first = stops[0], last = stops[stops.length - 1];
        if (first && e.target === (e.shiftKey ? first : last)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        }
      }
    }}>
      <header className={styles.head}>
        <h2 id={id}>{title}</h2>
        <div className={styles.modelSlot}>
          <ModelSelector paper prefix={t("roleplay.composer.model")} value={model ?? undefined} onChange={setModel}
            disabled={busy || !!operation} onFollowGlobal={() => setModel(null)} />
        </div>
        <button type="button" ref={closeButton} className={styles.iconBtn} disabled={busy || !!operation}
          onClick={requestClose} aria-label={t("common.close")}><X size={18}/></button>
      </header>

      <div className={styles.body} inert={busy}>
        <aside className={styles.profile}>
          <div className={styles.portrait} aria-hidden="true">
            {portrait ? <img src={portrait} alt=""/> : narrator ? <Square size={32}/> : avatarGlyph(name ?? "")}
          </div>
          <div className={styles.identity}>
            <small>{t("roleplay.kind." + kind)}</small>
            <h3>{name || t("roleplay.composer.primary")}</h3>
            {!narrator && primaryEntry?.summary && <p>{primaryEntry.summary}</p>}
          </div>
          {!narrator && <dl className={styles.profileDetail}>
            <dt>{t("roleplay.area.label")}</dt><dd>{area === "new" ? t("roleplay.area.makeNew") : selectedArea?.name ?? "—"}</dd>
          </dl>}
        </aside>
        <div className={styles.sheet}>
          <nav className={styles.nav} hidden={!!operation} aria-label={title}>
            {tabs.map(({page: section, text, icon: Icon, count}) => <button key={section} type="button"
              aria-current={section === page ? "page" : undefined} disabled={busy} onClick={() => setPage(section)}>
              <Icon size={15}/>{text}{count !== null && <small>{count}</small>}
            </button>)}
          </nav>
          {editingId && <div className={styles.page} hidden={!!operation || page !== "notebook"}>
            <MemoryPanel agentId={editingId} onDirtyChange={setNoteDirty}
              onJump={onJump ? turn => { if (canDiscard()) onJump(turn); } : undefined}/>
          </div>}
          <div className={styles.page} hidden={!!operation || page !== "bindings"}>
            <RoleBindings primary={narrator ? null : primary} bound={bound} onChange={setBound}/>
          </div>
          <div className={styles.page} hidden={!!operation || page !== "settings"}>
            <div className={styles.fields}>
              {!editing && <fieldset><legend>{t("roleplay.composer.kind")}</legend>
                <div className={styles.kinds}>{(["character","narrator"] as const).map(k =>
                  <button type="button" key={k} aria-pressed={kind === k} disabled={busy} onClick={() => setKind(k)}>
                    <strong>{t("roleplay.kind." + k)}</strong><small>{t(k === "character" ? "roleplay.composer.kindCharacterDesc" : "roleplay.composer.kindNarratorDesc")}</small>
                  </button>)}</div>
              </fieldset>}
              {!narrator && <fieldset><legend>{t("roleplay.composer.primary")}</legend>
                {choosing || !primaryEntry ? <>
                  <input className={styles.input} type="search" aria-label={t("roleplay.composer.primary")}
                    placeholder={t("roleplay.composer.searchEntries", {n: entries.length})} value={query} onChange={e => setQuery(e.target.value)}/>
                  <div className={styles.choices}>{visible.map(e => <button type="button" key={e.dirPath} onClick={() => choosePrimary(e.dirPath)}>{e.name}</button>)}</div>
                  {!visible.length && <p>{t(entries.length ? "roleplay.editor.noMatches" : "roleplay.composer.noEntities", { entries: terms.entries })}</p>}
                </> : <div className={styles.current}><strong>{primaryEntry.name}</strong>
                  <button type="button" className={styles.ghost} onClick={() => setChoosing(true)}>{t("roleplay.composer.change")}</button></div>}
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
      {error && <div className={styles.error} role="alert">{error}</div>}
      {loadError !== null && <div className={styles.error} role="alert">
        {t("roleplay.editor.loadFailed", {error: loadError})}{" "}
        <button type="button" className={styles.ghost} onClick={() => setLoadAttempt(n => n + 1)}>{t("roleplay.retry")}</button>
      </div>}
      {noteDirty && <div role="status" className={styles.noteHint}>{t("roleplay.editor.finishNote")}</div>}
      {!operation && <footer className={styles.foot}>
        {editing && <>
          <button type="button" ref={transitionButton} className={styles.ghost} disabled={busy || noteDirty || !session || !mayTransition}
            onClick={() => { if (useRoleplayStore.getState().canChangeScene(editing.id)) setOperation("transition"); }}>{t("roleplay.transition.open")}</button>
          <button type="button" ref={deleteButton} className={styles.danger} disabled={busy || noteDirty || changingScene}
            onClick={() => { if (!useRoleplayStore.getState().compacting.includes(editing.id)) setOperation("delete"); }}>{t("roleplay.deleteAgent")}</button>
        </>}
        <span className={styles.spacer}/>
        <button type="button" className={styles.ghost} disabled={busy} onClick={requestClose}>{t("common.cancel")}</button>
        <button type="button" className={styles.primary} disabled={!canSave || busy || noteDirty} onClick={() => void save()}>
          {t(editing ? "common.save" : "roleplay.composer.create")}
        </button>
      </footer>}
    </aside>
  </ModalShell>;
}
