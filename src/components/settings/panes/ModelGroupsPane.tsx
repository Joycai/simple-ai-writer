import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowDown, ArrowRight, ArrowUp, ChevronDown, ChevronRight, ListOrdered, Plus, Search, Trash2, X } from "lucide-react";
import { nanoid } from "nanoid";
import { isTranslateOnly, type Model, type Provider } from "../../../lib/ai/configDb";
import type { ModelGroup } from "../../../lib/ai/modelGroups";
import { useImeGuard } from "../../../lib/ime";
import { useAiStore } from "../../../stores/aiStore";
import { ModalShell } from "../../common/ModalShell";
import { Button } from "../../common/Button";
import { EmptyState } from "../../common/EmptyState";
import form from "../settingsCommon.module.css";
import ui from "../settingsUi.module.css";
import { Pane, PaneHeader } from "./bits";
import hub from "./ProvidersModels.module.css";
import styles from "./ModelGroups.module.css";

const modelName = (model: Model) => model.name || model.modelId;
const modelSearchText = (model: Model) => `${modelName(model)} ${model.modelId}`.toLocaleLowerCase();
const modelAvailable = (model: Model | undefined, providers: Map<string, Provider>) =>
  Boolean(model?.enabled && providers.has(model.providerId));

interface Props {
  onEscapeInterceptChange: (handler: (() => void) | null) => void;
}

export function ModelGroupsPane({ onEscapeInterceptChange }: Props) {
  const { t } = useTranslation(undefined, { keyPrefix: "settings.modelGroups" });
  const { t: translate } = useTranslation();
  const groups = useAiStore((state) => state.modelGroups);
  const models = useAiStore((state) => state.models);
  const providers = useAiStore((state) => state.providers);
  const saveGroup = useAiStore((state) => state.saveModelGroup);
  const deleteGroup = useAiStore((state) => state.deleteModelGroup);
  const modelMap = useMemo(() => new Map(models.map((model) => [model.id, model])), [models]);
  const providerMap = useMemo(() => new Map(providers.map((provider) => [provider.id, provider])), [providers]);
  const [editing, setEditing] = useState<{ group?: ModelGroup } | null>(null);
  const [query, setQuery] = useState("");
  const [notice, setNotice] = useState("");
  const createButton = useRef<HTMLButtonElement>(null);
  const filterInput = useRef<HTMLInputElement>(null);
  const drawerOpen = Boolean(editing);

  useEffect(() => {
    if (!drawerOpen) return;
    // The settings window and ModalShell both listen on window. Escape
    // belongs to the drawer while the shell's modal stack owns it.
    onEscapeInterceptChange(() => {});
    return () => onEscapeInterceptChange(null);
  }, [drawerOpen, onEscapeInterceptChange]);

  const term = query.trim().toLocaleLowerCase();
  const groupMatches = (group: ModelGroup) =>
    group.name.toLocaleLowerCase().includes(term) ||
    group.memberIds.some((id) => {
      const model = modelMap.get(id);
      return model && modelSearchText(model).includes(term);
    });
  const visible = groups.filter(groupMatches);

  return (
    <Pane width="wide">
      <PaneHeader title={t("title")} sub={t("description")} action={
        <button type="button" className={`${ui.primaryBtn} ${styles.newGroup}`} ref={createButton} onClick={() => setEditing({})}>
          <Plus size={15} aria-hidden="true" />
          {t("addGroup")}
        </button>
      } />
      <section className={styles.registry} aria-label={t("groupList")}>
        <div className={styles.registryHeader}>
          <h2>{t("groupList")} <span>{groups.length}</span></h2>
          {groups.length > 0 && (
            <div className={`${hub.searchWrap} ${styles.groupSearch}`}>
              <Search size={14} className={hub.searchIcon} aria-hidden="true" />
              <input className={hub.searchInput} ref={filterInput} aria-label={t("searchGroups")} placeholder={t("searchGroups")}
                value={query} onChange={(event) => setQuery(event.target.value)} />
            </div>
          )}
        </div>
        {visible.length > 0 ? (
          <ul className={styles.groupList}>
            {visible.map((group) => {
              const count = group.memberIds.filter((id) => modelAvailable(modelMap.get(id), providerMap)).length;
              return (
                <li key={group.id}>
                  <button type="button" className={styles.groupRow} aria-label={t("editGroupName", { name: group.name })}
                    onClick={() => setEditing({ group })}>
                    <span className={styles.groupIcon}><ListOrdered size={17} aria-hidden="true" /></span>
                    <span className={styles.groupIdentity}>
                      <strong>{group.name}</strong>
                      <small>{[
                        t("modelCount", { count: group.memberIds.length }),
                        count === 0 ? t("noneAvailable") : count < group.memberIds.length ? t("availableCount", { count }) : "",
                      ].filter(Boolean).join(" · ")}</small>
                    </span>
                    <span className={styles.order}>
                      {group.memberIds.map((id, index) => {
                        const model = modelMap.get(id);
                        return (
                          <span className={styles.orderStep} key={id}>
                            {index > 0 && <ArrowRight size={12} aria-hidden="true" />}
                            <span className={styles.orderModel} data-unavailable={!modelAvailable(model, providerMap) || undefined}>
                              <span className={styles.number}>{index + 1}</span>
                              {model ? modelName(model) : t("missingModel")}
                            </span>
                          </span>
                        );
                      })}
                    </span>
                    <ChevronRight className={styles.editArrow} size={16} aria-hidden="true" />
                  </button>
                </li>
              );
            })}
          </ul>
        ) : (
          <EmptyState
            icon={groups.length ? <Search size={21} aria-hidden="true" /> : <ListOrdered size={23} aria-hidden="true" />}
            title={t(groups.length ? "noMatches" : "empty")}
            description={t(groups.length ? "noMatchesHint" : "emptyHint")}
            action={groups.length > 0 ? (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setQuery("");
                  filterInput.current?.focus();
                }}
              >
                {translate("aiConfig.hub.clearSearch")}
              </Button>
            ) : undefined}
          />
        )}
      </section>
      <p className={styles.notice} role="status">{notice}</p>
      {editing && (
        <ModelGroupDrawer group={editing.group} groups={groups} models={modelMap} providers={providerMap}
          onClose={() => setEditing(null)}
          onSave={async (group) => {
            await saveGroup(group);
            if (!editing.group || !groupMatches(group)) setQuery("");
            setNotice(t("saved", { name: group.name }));
            setEditing(null);
          }}
          onDelete={async (group) => {
            await deleteGroup(group.id);
            setNotice(t("deleted", { name: group.name }));
            setEditing(null);
            requestAnimationFrame(() => createButton.current?.focus());
          }} />
      )}
    </Pane>
  );
}

interface DrawerProps {
  group?: ModelGroup;
  groups: ModelGroup[];
  models: Map<string, Model>;
  providers: Map<string, Provider>;
  onClose: () => void;
  onSave: (group: ModelGroup) => Promise<void>;
  onDelete: (group: ModelGroup) => Promise<void>;
}

function ModelGroupDrawer({ group, groups, models, providers, onClose, onSave, onDelete }: DrawerProps) {
  const { t } = useTranslation(undefined, { keyPrefix: "settings.modelGroups" });
  const { t: translate } = useTranslation();
  const [name, setName] = useState(group?.name ?? "");
  const [members, setMembers] = useState(group?.memberIds ?? []);
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(!group);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"nameRequired" | "nameExists" | "membersRequired" | "saveError" | "deleteError" | null>(null);
  const [notice, setNotice] = useState("");
  const closeRef = useRef<(() => void) | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const deleteRef = useRef<HTMLButtonElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const nameId = useId();
  const errorId = useId();
  const ime = useImeGuard();

  useEffect(() => { nameRef.current?.focus(); }, []);

  const title = group ? t("editGroup") : t("addGroup");
  const titleError = error === "nameRequired" || error === "nameExists";
  const unused = [...models.values()].filter((model) => !members.includes(model.id));
  const term = query.trim().toLocaleLowerCase();
  const candidates = unused.filter((model) => modelSearchText(model).includes(term) ||
    providers.get(model.providerId)?.name.toLocaleLowerCase().includes(term));

  function showAdd() {
    setAdding(true);
    requestAnimationFrame(() => (searchRef.current ?? addRef.current)?.focus());
  }

  function confirmDelete(confirm: boolean) {
    setConfirming(confirm);
    setError(null);
    requestAnimationFrame(() => (confirm ? backRef : deleteRef).current?.focus());
  }

  function move(index: number, offset: -1 | 1, control: HTMLButtonElement) {
    const target = index + offset;
    if (target < 0 || target >= members.length) return;
    const updated = [...members];
    [updated[index], updated[target]] = [updated[target], updated[index]];
    const model = models.get(updated[target]);
    setMembers(updated);
    setNotice(t("memberMoved", { name: model ? modelName(model) : t("missingModel"), position: target + 1 }));
    requestAnimationFrame(() => control.focus());
  }

  async function save() {
    if (busy || confirming) return;
    const trimmed = name.trim();
    if (!trimmed || groups.some((other) => other.id !== group?.id && other.name.toLocaleLowerCase() === trimmed.toLocaleLowerCase())) {
      setError(trimmed ? "nameExists" : "nameRequired");
      nameRef.current?.focus();
      return;
    }
    if (!members.length) {
      setError("membersRequired");
      showAdd();
      return;
    }

    setBusy(true);
    setError(null);
    try {
      await onSave({ id: group?.id ?? nanoid(), name: trimmed, memberIds: members });
    } catch {
      setError("saveError");
      setBusy(false);
    }
  }

  async function remove() {
    if (!group || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onDelete(group);
    } catch {
      setError("deleteError");
      setBusy(false);
    }
  }

  return (
    <ModalShell overlayClassName={styles.overlay} focusScopeLabel={title} closeOnBackdrop={false} closeRef={closeRef}
      onClose={onClose} onEscape={() => {
        if (busy) return;
        if (confirming) confirmDelete(false);
        else closeRef.current?.();
      }}>
      <div className={styles.drawer} aria-busy={busy}>
        <header className={hub.drawerHead}>
          <div className={styles.drawerHeaderText}>
            <h2 className={hub.drawerTitle}>{title}</h2>
            <p>{t("drawerHint")}</p>
          </div>
          <button type="button" className={styles.iconButton} aria-label={translate("common.close")} disabled={busy}
            onClick={() => closeRef.current?.()}><X size={18} aria-hidden="true" /></button>
        </header>
        <div className={`${hub.drawerBody} with-scrollbar`}>
          <div className={form.fieldGroup}>
            <label className={form.label} htmlFor={nameId}>{t("name")}</label>
            <input className={form.input} id={nameId} ref={nameRef} disabled={busy || confirming}
              placeholder={t("namePlaceholder")} maxLength={80} value={name}
              aria-invalid={titleError || undefined} aria-describedby={titleError ? errorId : undefined}
              {...ime.imeProps}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || ime.isComposing(event)) return;
                event.preventDefault();
                void save();
              }}
              onChange={(event) => {
                setName(event.target.value);
                if (titleError) setError(null);
              }} />
            {titleError && <p className={styles.error} id={errorId} role="alert">{t(error)}</p>}
          </div>
          <section aria-label={t("order")}>
            <div className={styles.memberHeading}>
              <h3>{t("order")}</h3>
              <p>{t("orderHint")}</p>
            </div>
            {members.length ? (
              <ol className={styles.memberList}>
                {members.map((id, index) => {
                  const model = models.get(id);
                  const provider = model && providers.get(model.providerId);
                  const label = model ? modelName(model) : t("missingModel");
                  const unavailable = !model ? t("skippedModel")
                    : !model.enabled ? t("disabledModel")
                    : !provider ? t("missingChannel") : "";
                  return (
                    <li className={styles.memberRow} key={id}>
                      <span className={`${styles.memberNumber} ${styles.number}`}>{index + 1}</span>
                      <span className={styles.memberIdentity}>
                        <strong>{label}</strong>
                        <small>{[provider?.name, unavailable].filter(Boolean).join(" · ")}</small>
                      </span>
                      <span className={styles.memberActions}>
                        <button type="button" className={styles.iconButton} aria-label={t("moveUp", { name: label })}
                          aria-disabled={index === 0} disabled={busy || confirming} onClick={(event) => move(index, -1, event.currentTarget)}>
                          <ArrowUp size={15} aria-hidden="true" />
                        </button>
                        <button type="button" className={styles.iconButton} aria-label={t("moveDown", { name: label })}
                          aria-disabled={index === members.length - 1} disabled={busy || confirming} onClick={(event) => move(index, 1, event.currentTarget)}>
                          <ArrowDown size={15} aria-hidden="true" />
                        </button>
                        <button type="button" className={styles.iconButton} aria-label={t("removeModel", { name: label })}
                          disabled={busy || confirming} onClick={() => {
                            setMembers(members.filter((member) => member !== id));
                            setNotice(t("memberRemoved", { name: label }));
                            addRef.current?.focus();
                          }}><X size={15} aria-hidden="true" /></button>
                      </span>
                    </li>
                  );
                })}
              </ol>
            ) : <p className={styles.emptyMembers}>{t("noMembers")}</p>}
          </section>
          <div>
            <button type="button" className={styles.addToggle} aria-expanded={adding} ref={addRef} disabled={busy || confirming}
              onClick={() => adding ? setAdding(false) : showAdd()}>
              <Plus size={15} aria-hidden="true" />{t("addModel")}<ChevronDown size={15} aria-hidden="true" />
            </button>
            {adding && (
              <section className={styles.candidates} aria-label={t("addModel")}>
                {unused.length > 0 && (
                  <div className={hub.searchWrap}>
                    <Search size={14} className={hub.searchIcon} aria-hidden="true" />
                    <input className={hub.searchInput} ref={searchRef} aria-label={t("searchModels")} placeholder={t("searchModels")}
                      disabled={busy || confirming} value={query} onChange={(event) => setQuery(event.target.value)} />
                  </div>
                )}
                {candidates.length ? (
                  <ul className={`${styles.candidateList} with-scrollbar`}>
                    {candidates.map((model) => {
                      const provider = providers.get(model.providerId);
                      const label = modelName(model);
                      return (
                        <li className={styles.candidateRow} key={model.id}>
                          <span className={styles.memberIdentity}>
                            <strong>{label}</strong>
                            <small>{[provider?.name, isTranslateOnly(model) ? translate("systemSettings.subagents.translate") : translate(`aiConfig.modelTypes.${model.type}`)].filter(Boolean).join(" · ")}</small>
                          </span>
                          {modelAvailable(model, providers) ? (
                            <button type="button" className={form.fetchBtn} aria-label={t("addModelName", { name: label })}
                              disabled={busy || confirming} onClick={() => {
                                setMembers([...members, model.id]);
                                if (error === "membersRequired") setError(null);
                                setNotice(t("memberAdded", { name: label }));
                                (unused.length === 1 ? addRef : searchRef).current?.focus();
                              }}>{t("addModel")}</button>
                          ) : <small>{t(model.enabled ? "missingChannel" : "disabledModel")}</small>}
                        </li>
                      );
                    })}
                  </ul>
                ) : <p className={styles.emptyMembers}>{t(unused.length ? "noMatchingModels" : models.size ? "allModelsAdded" : "noModels")}</p>}
              </section>
            )}
          </div>
          {error && !titleError && <p className={styles.error} role="alert">{t(error)}</p>}
          <p className={styles.srOnly} role="status">{notice}</p>
        </div>
        {confirming ? (
          <footer className={`${hub.drawerFoot} ${styles.drawerFoot}`}>
            <p className={styles.deleteMessage}>
              <strong>{t("deleteTitle", { name: group?.name })}</strong> {t("deleteHint")}
            </p>
            <button type="button" className={form.btnSecondary} ref={backRef} disabled={busy}
              onClick={() => confirmDelete(false)}>{translate("common.back")}</button>
            <button type="button" className={`${form.btnSecondary} ${styles.deleteButton}`} disabled={busy}
              onClick={() => void remove()}>{t("deleteGroup")}</button>
          </footer>
        ) : (
          <footer className={`${hub.drawerFoot} ${styles.drawerFoot}`}>
            {group && <button type="button" className={styles.deleteLink} ref={deleteRef} disabled={busy}
              onClick={() => confirmDelete(true)}><Trash2 size={14} aria-hidden="true" />{t("deleteGroup")}</button>}
            <span className={ui.spacer} />
            <button type="button" className={form.btnSecondary} disabled={busy} onClick={() => closeRef.current?.()}>{translate("common.cancel")}</button>
            <button type="button" className={form.btnPrimary} disabled={busy} onClick={() => void save()}>{translate("common.save")}</button>
          </footer>
        )}
      </div>
    </ModalShell>
  );
}
