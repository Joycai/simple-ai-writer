import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Trash2, X } from "lucide-react";
import { isSamePath } from "../../../lib/paths";
import {
  defaultCharacterKnowledge,
  sanitizeKnowledge,
  setPrimaryFacetVisibility,
  switchPrimaryKnowledge,
} from "../../../lib/roleplay/knowledge";
import type { RoleKnowledgeConfig } from "../../../lib/roleplay/model";
import type { StoryCastMember } from "../../../lib/roleplay/story/model";
import { useLoreStore } from "../../../stores/loreStore";
import type { CastMemberDraft } from "../../../stores/storyRoleplayStore";
import { ModelSelector } from "../../ai/ModelSelector";
import { ModalShell } from "../../common/ModalShell";
import { Select } from "../../common/Select";
import { FacetVisibilityRow, RoleKnowledgePicker } from "../RoleKnowledgePicker";
import styles from "./StoryCastEditor.module.css";

export function StoryCastEditor({
  editing,
  onSave,
  onDelete,
  onClose,
}: {
  editing: StoryCastMember | null;
  onSave: (draft: CastMemberDraft) => Promise<void>;
  onDelete?: (castId: string) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const loreIndex = useLoreStore((s) => s.index);
  const entries = useMemo(
    () => Object.values(loreIndex).flat().sort((a, b) => a.name.localeCompare(b.name)),
    [loreIndex],
  );

  const [control, setControl] = useState<"agent" | "player">(editing?.control ?? "agent");
  const [name, setName] = useState(editing?.name ?? "");
  const [primaryDirPath, setPrimaryDirPath] = useState<string | null>(editing?.primaryDirPath ?? null);
  const [modelId, setModelId] = useState<string | null>(editing?.modelId ?? null);
  const [personaInstruction, setPersonaInstruction] = useState(editing?.personaInstruction ?? "");
  const initialKnowledge = useMemo(
    () => (editing?.knowledge
      ? sanitizeKnowledge(editing.knowledge, editing.primaryDirPath)
      : defaultCharacterKnowledge()),
    [editing],
  );
  const [knowledge, setKnowledge] = useState<RoleKnowledgeConfig>(() => initialKnowledge);
  const [tab, setTab] = useState<"profile" | "knowledge">("profile");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const primaryEntity = useMemo(
    () => (primaryDirPath ? entries.find((e) => isSamePath(e.dirPath, primaryDirPath)) : undefined),
    [entries, primaryDirPath],
  );

  const dirty = editing
    ? control !== editing.control
      || name !== editing.name
      || primaryDirPath !== editing.primaryDirPath
      || modelId !== editing.modelId
      || personaInstruction !== editing.personaInstruction
      || JSON.stringify(knowledge) !== JSON.stringify(initialKnowledge)
    : Boolean(
        name.trim()
        || primaryDirPath
        || personaInstruction.trim()
        || control !== "agent"
        || modelId !== null
        || JSON.stringify(knowledge) !== JSON.stringify(defaultCharacterKnowledge()),
      );

  const handlePrimaryChange = (nextPath: string) => {
    const next = nextPath || null;
    const entity = next ? entries.find((e) => isSamePath(e.dirPath, next)) : undefined;
    if (entity && (!name.trim() || name === primaryEntity?.name)) {
      setName(entity.name);
    }
    setKnowledge((prev) => switchPrimaryKnowledge(prev, primaryDirPath, next));
    setPrimaryDirPath(next);
  };

  const submit = async () => {
    if (!name.trim() || saving) return;
    setSaving(true);
    setError("");
    try {
      await onSave({
        ...(editing ? { id: editing.id } : {}),
        control,
        name: name.trim(),
        primaryDirPath,
        ...(control === "agent" ? { knowledge } : {}),
        modelId: control === "agent" ? modelId : null,
        personaInstruction: personaInstruction.trim(),
      });
      onClose();
    } catch (e) {
      setError(String(e));
      setSaving(false);
    }
  };

  const handleRemove = async () => {
    if (!editing || !onDelete || saving) return;
    if (!window.confirm(t("roleplay.story.cast.deleteConfirm", {
      name: editing.name,
      defaultValue: `确定将「${editing.name}」移出本故事花名册？（历史台词和私有记忆区文件仍保留）`,
    }))) return;
    setSaving(true);
    try {
      await onDelete(editing.id);
      onClose();
    } catch (e) {
      setError(String(e));
      setSaving(false);
    }
  };

  const requestClose = () => {
    if (saving) return;
    if (dirty && !window.confirm(t("common.unsavedConfirm"))) return;
    onClose();
  };

  return (
    <ModalShell
      overlayClassName={styles.overlay}
      onClose={onClose}
      isDirty={dirty}
      closeOnBackdrop={!saving}
      closeOnEscape={!saving}
      focusScopeLabel={editing
        ? t("roleplay.story.cast.editTitle", { defaultValue: "编辑故事角色" })
        : t("roleplay.story.cast.newTitle", { defaultValue: "新增故事角色" })}
    >
      <section className={styles.panel}>
        <header className={styles.head}>
          <h2 className={styles.title}>
            {editing
              ? t("roleplay.story.cast.editTitle", { defaultValue: "编辑故事角色" })
              : t("roleplay.story.cast.newTitle", { defaultValue: "新增故事角色" })}
          </h2>
          {control === "agent" && (
            <div className={styles.tabs} role="tablist" aria-label={t("roleplay.story.cast.profileTab", { defaultValue: "档案与指令" })}>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "profile"}
                className={`${styles.tabBtn} ${tab === "profile" ? styles.tabBtnOn : ""}`}
                onClick={() => setTab("profile")}
              >
                {t("roleplay.story.cast.profileTab", { defaultValue: "档案与指令" })}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "knowledge"}
                className={`${styles.tabBtn} ${tab === "knowledge" ? styles.tabBtnOn : ""}`}
                onClick={() => setTab("knowledge")}
              >
                {t("roleplay.knowledge.tab")}
              </button>
            </div>
          )}
          <div className={styles.spacer} />
          <button
            type="button"
            className={styles.iconBtn}
            onClick={requestClose}
            disabled={saving}
            aria-label={t("common.close")}
          >
            <X size={15} />
          </button>
        </header>

        <div className={styles.body} inert={saving || undefined}>
          {tab === "profile" || control === "player" ? (
            <>
              <div className={styles.field}>
                <span className={styles.label}>
                  {t("roleplay.story.cast.controlLabel", { defaultValue: "控制方式" })}
                </span>
                <div className={styles.controlGrid}>
                  <button
                    type="button"
                    disabled={Boolean(editing)}
                    aria-pressed={control === "agent"}
                    className={`${styles.controlCard} ${control === "agent" ? styles.controlCardOn : ""}`}
                    onClick={() => setControl("agent")}
                  >
                    <strong>{t("roleplay.story.cast.agentLabel", { defaultValue: "AI 扮演角色" })}</strong>
                    <small>
                      {t("roleplay.story.cast.agentDesc", {
                        defaultValue: "拥有独立记忆与知识边界，可与其他 AI 角色互动，也可由你随时接管。",
                      })}
                    </small>
                  </button>
                  <button
                    type="button"
                    disabled={Boolean(editing)}
                    aria-pressed={control === "player"}
                    className={`${styles.controlCard} ${control === "player" ? styles.controlCardOn : ""}`}
                    onClick={() => setControl("player")}
                  >
                    <strong>{t("roleplay.story.cast.playerLabel", { defaultValue: "玩家自建角色" })}</strong>
                    <small>
                      {t("roleplay.story.cast.playerDesc", {
                        defaultValue: "由你亲自出场扮演。AI 点到你时会立刻暂停交棒给你发言。",
                      })}
                    </small>
                  </button>
                </div>
              </div>

              <div className={styles.row}>
                <div className={styles.field}>
                  <label className={styles.label} htmlFor="story-cast-name">
                    {t("roleplay.story.cast.nameLabel", { defaultValue: "角色名" })}
                  </label>
                  <input
                    id="story-cast-name"
                    className={styles.input}
                    value={name}
                    disabled={saving}
                    onChange={(e) => setName(e.target.value)}
                    placeholder={t("roleplay.story.cast.namePlaceholder", { defaultValue: "例如：沈砚" })}
                  />
                </div>
                <div className={styles.field}>
                  <span className={styles.label}>{t("roleplay.composer.primary")}</span>
                  <Select
                    value={primaryDirPath ?? ""}
                    onChange={handlePrimaryChange}
                    searchable
                    disabled={saving}
                    ariaLabel={t("roleplay.composer.primary")}
                    className={styles.selectField}
                    searchPlaceholder={t("roleplay.story.shared.searchLore", { defaultValue: "搜索知识库条目…" })}
                    options={[
                      { value: "", label: t("roleplay.story.cast.noPrimary", { defaultValue: "不绑定知识库人物" }) },
                      ...entries.map((e) => ({ value: e.dirPath, label: e.name })),
                    ]}
                  />
                </div>
              </div>

              {control === "agent" && (
                <div className={styles.field}>
                  <span className={styles.label}>{t("roleplay.composer.model")}</span>
                  <ModelSelector
                    paper
                    disabled={saving}
                    value={modelId ?? ""}
                    onChange={(v) => setModelId(v)}
                    onFollowGlobal={() => setModelId(null)}
                  />
                </div>
              )}

              <div className={styles.field}>
                <label className={styles.label} htmlFor="story-cast-inst">
                  {control === "agent"
                    ? t("roleplay.composer.instruction")
                    : t("roleplay.story.cast.playerBio", { defaultValue: "角色简述（对 AI 可见）" })}
                </label>
                <textarea
                  id="story-cast-inst"
                  className={styles.textarea}
                  rows={4}
                  value={personaInstruction}
                  disabled={saving}
                  onChange={(e) => setPersonaInstruction(e.target.value)}
                  placeholder={control === "agent"
                    ? t("roleplay.composer.instructionPlaceholder")
                    : t("roleplay.story.cast.playerBioPlaceholder", {
                      defaultValue: "简述这个玩家角色在故事里的公开身份或外貌特征…",
                    })}
                />
              </div>

              {control === "agent" && primaryEntity && primaryEntity.facets.length > 0 && (
                <div className={styles.field}>
                  <span className={styles.label}>
                    {t("roleplay.knowledge.primaryFacetsTitle", { n: primaryEntity.facets.length })}
                  </span>
                  <div className={styles.facetList}>
                    {primaryEntity.facets.map((f) => (
                      <FacetVisibilityRow
                        key={f.file}
                        facet={f}
                        isPrimary
                        visibility={knowledge.primaryFacets?.[f.file] ?? "default"}
                        onChange={(vis) => setKnowledge((prev) =>
                          setPrimaryFacetVisibility(prev, f.file, vis, primaryDirPath))}
                      />
                    ))}
                  </div>
                </div>
              )}
            </>
          ) : (
            <RoleKnowledgePicker
              knowledge={knowledge}
              primary={primaryDirPath}
              onChange={setKnowledge}
            />
          )}

          {error && <p className={styles.error} role="alert">{error}</p>}
        </div>

        <footer className={styles.foot}>
          {editing && onDelete && (
            <button
              type="button"
              className={styles.dangerBtn}
              onClick={() => void handleRemove()}
              disabled={saving}
            >
              <Trash2 size={13} />
              {t("roleplay.deleteAgent")}
            </button>
          )}
          <div className={styles.spacer} />
          <button type="button" className={styles.ghostBtn} onClick={requestClose} disabled={saving}>
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className={styles.primaryBtn}
            onClick={() => void submit()}
            disabled={saving || !name.trim()}
          >
            {editing ? t("common.save") : t("roleplay.composer.create")}
          </button>
        </footer>
      </section>
    </ModalShell>
  );
}
