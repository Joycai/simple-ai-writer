import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { LoreEntity, LoreStateGroup } from "../../lib/lore/model";
import { defaultStateGroup, editStateGroup, STATE_GROUP_PRESETS } from "../../lib/lore/stateGroups";
import { ModalShell } from "../common/ModalShell";
import { Select } from "../common/Select";
import styles from "./CategorySlotsModal.module.css";

export function StateGroupModal({ entity, onClose, refresh }: {
  entity: LoreEntity;
  onClose: () => void;
  refresh: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const [initial] = useState(entity);
  const definitions = initial.stateGroups ?? [];
  const [newId] = useState(() => crypto.randomUUID());
  const empty = (id: string): LoreStateGroup => ({ id, name: "", description: "" });
  const [group, setGroup] = useState(() => definitions[0] ?? empty(newId));
  const members = (id: string) => initial.facets.filter((f) => f.group === id).map((f) => f.file);
  const [selected, setSelected] = useState(() => new Set(members(group.id)));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const closeRef = useRef<(() => void) | null>(null);
  const original = definitions.find((g) => g.id === group.id);
  const choice = (id: string) => definitions.find((g) => g.id === id) ?? (id === newId ? empty(id) : defaultStateGroup(id));
  const baseline = choice(group.id);
  const dirty = group.name !== baseline.name || group.description !== baseline.description ||
    initial.facets.some((f) => selected.has(f.file) !== (f.group === group.id));
  const ids = [...new Set([...definitions.map((g) => g.id), ...STATE_GROUP_PRESETS, newId])];

  const apply = async (deleting: boolean) => {
    setBusy(true);
    setError("");
    try {
      await editStateGroup(initial, { ...group, name: group.name.trim(), description: group.description.trim() }, selected, deleting);
      await refresh();
      onClose();
    } catch (e) {
      await refresh();
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return (
    <ModalShell overlayClassName={styles.overlay} onClose={onClose} isDirty={dirty} closeOnEscape={!busy} closeOnBackdrop={false} closeRef={closeRef}>
      <div className={styles.modal} role="dialog" aria-modal="true" aria-labelledby="state-groups-title">
        <header className={styles.header}>
          <h2 id="state-groups-title">{t("lore.stateGroups.manage")}</h2>
          <p>{entity.name}</p>
        </header>
        <div className={styles.body}>
          <fieldset disabled={busy} className={styles.fields}>
            <Select ariaLabel={t("lore.facet.fieldGroup")} value={group.id} disabled={busy}
              options={ids.map((id) => ({ value: id, label: choice(id).name || t("lore.stateGroups.create") }))}
              onChange={(id) => {
                if (dirty && !window.confirm(t("common.unsavedConfirm"))) return;
                setGroup(choice(id)); setSelected(new Set(members(id))); setConfirmDelete(false); setError("");
              }} />
            <label>{t("lore.stateGroups.name")}<input value={group.name} onChange={(e) => setGroup({ ...group, name: e.target.value })} /></label>
            <label>{t("lore.stateGroups.description")}<textarea value={group.description} onChange={(e) => setGroup({ ...group, description: e.target.value })} /></label>
            {initial.facets.length > 0 && <section className={styles.slot}>
              <h3>{t("lore.stateGroups.members")}</h3>
              {initial.facets.map((facet) => <label key={facet.file} className={styles.checkbox}>
                <input type="checkbox" checked={selected.has(facet.file)} onChange={(e) => {
                  const next = new Set(selected);
                  if (e.target.checked) next.add(facet.file); else next.delete(facet.file);
                  setSelected(next);
                }} />
                {facet.title}
                {facet.group && facet.group !== group.id && ` · ${definitions.find((g) => g.id === facet.group)?.name ?? facet.group}`}
              </label>)}
            </section>}
            {original && <button type="button" onClick={() => setConfirmDelete(true)}>{t("lore.stateGroups.remove")}</button>}
            {confirmDelete && <div role="alert" className={styles.note}>
              <p>{t("lore.stateGroups.removeNote")}</p>
              <button type="button" onClick={() => void apply(true)}>{t("lore.slotEditor.confirmRemove")}</button>
              <button type="button" onClick={() => setConfirmDelete(false)}>{t("common.cancel")}</button>
            </div>}
          </fieldset>
          {error && <p role="alert">{error}</p>}
        </div>
        <footer className={styles.footer}>
          <button type="button" disabled={busy} onClick={() => { if (!dirty || window.confirm(t("common.unsavedConfirm"))) closeRef.current?.(); }}>{t("common.cancel")}</button>
          <button type="button" className={styles.primary} disabled={busy || !group.name.trim() || !group.description.trim()} onClick={() => void apply(false)}>{t("common.save")}</button>
        </footer>
      </div>
    </ModalShell>
  );
}
