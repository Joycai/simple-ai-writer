import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import {
  ArrowDown, ArrowRight, ArrowUp, BookOpen, ChevronDown, ChevronRight,
  Layers, ListOrdered, Palette, Plus, Search, SlidersHorizontal, Tags, Trash2, Users, X,
} from "lucide-react";
import shell from "../../src/components/settings/SettingsPage.module.css";
import form from "../../src/components/settings/settingsCommon.module.css";
import ui from "../../src/components/settings/settingsUi.module.css";
import { capabilityLabels, prototypeModels, type ModelGroup } from "./modelGroupFixtures";
import "./model-groups-settings.css";

const modelsById = new Map(prototypeModels.map((model) => [model.id, model]));

const generalNav = [
  { label: "通用", icon: SlidersHorizontal },
  { label: "外观", icon: Palette },
  { label: "工作台", icon: BookOpen },
];

const aiNav = [
  { label: "渠道与模型", icon: Layers },
  { label: "计费组", icon: Tags },
  { label: "模型组", icon: ListOrdered },
  { label: "子代理", icon: Users },
];

type Props = {
  groups: ModelGroup[];
  onGroupsChange: (groups: ModelGroup[]) => void;
};

export function ModelGroupsSettings({ groups, onGroupsChange }: Props) {
  const [editing, setEditing] = useState<{ group?: ModelGroup } | null>(null);
  const [query, setQuery] = useState("");
  const [notice, setNotice] = useState("");
  const createButton = useRef<HTMLButtonElement>(null);
  const searchId = useId();
  const term = query.trim().toLowerCase();
  const shown = groups.filter((group) =>
    group.name.toLowerCase().includes(term) ||
    group.memberIds.some((id) => modelsById.get(id)?.name.toLowerCase().includes(term)),
  );

  function save(group: ModelGroup) {
    onGroupsChange(editing?.group
      ? groups.map((old) => old.id === group.id ? group : old)
      : [...groups, group]);
    if (!editing?.group) setQuery("");
    setNotice(`已保存「${group.name}」。`);
    setEditing(null);
  }

  function remove(group: ModelGroup) {
    onGroupsChange(groups.filter((old) => old.id !== group.id));
    setNotice(`已删除「${group.name}」。`);
    setEditing(null);
    createButton.current?.focus();
  }

  return (
    <section className="mg-settings" aria-label="模型组设置原型">
      <div className={`${shell.page} mg-settings-shell`}>
        <header className={shell.header}>
          <span className={shell.title}>设置</span>
        </header>
        <div className={shell.body}>
          <aside className={`${shell.nav} mg-settings-nav`} aria-label="设置页签位置">
            <div className="mg-settings-nav-general">
              {generalNav.map(({ label, icon: Icon }) => (
                <span className={shell.navItem} key={label}><Icon size={15} />{label}</span>
              ))}
            </div>
            <div className={`${shell.navGroupLabel} mg-settings-nav-heading`}>AI 配置</div>
            {aiNav.map(({ label, icon: Icon }) => (
              <span
                className={`${shell.navItem} ${label === "模型组" ? shell.navItemActive : ""}`}
                aria-current={label === "模型组" ? "page" : undefined}
                key={label}
              >
                <Icon size={15} />
                {label}
              </span>
            ))}
          </aside>
          <div className={shell.paneHost}>
            <div className={ui.pane}>
              <div className={`${ui.scroll} with-scrollbar`}>
                <div className={`${ui.inner} mg-settings-inner`}>
                  <div className="mg-settings-heading">
                    <div>
                      <h1 className={ui.paneTitle}>模型组</h1>
                      <p className="mg-settings-description">首选模型遇到可切换的错误时，会按顺序尝试备用模型。</p>
                    </div>
                    <button className={`${form.btnPrimary} mg-settings-button`} type="button" ref={createButton} onClick={() => setEditing({})}>
                      <Plus size={15} /> 新建模型组
                    </button>
                  </div>
                  <div className="mg-settings-registry">
                    <div className="mg-settings-registry-bar">
                      <h2>已建模型组 <span>{groups.length}</span></h2>
                      {groups.length > 0 && (
                        <div className="mg-settings-search">
                          <label htmlFor={searchId}><Search size={14} aria-hidden="true" /></label>
                          <input id={searchId} className={form.input} aria-label="搜索模型组或模型" placeholder="搜索模型组或模型" value={query} onChange={(event) => setQuery(event.target.value)} />
                        </div>
                      )}
                    </div>
                    {shown.length > 0 ? (
                      <ul className="mg-settings-groups">
                        {shown.map((group) => (
                          <GroupRow group={group} onEdit={() => setEditing({ group })} key={group.id} />
                        ))}
                      </ul>
                    ) : (
                      <div className="mg-settings-empty">
                        {groups.length ? <Search size={21} /> : <ListOrdered size={23} />}
                        <strong>{groups.length ? "没有匹配的模型组" : "还没有模型组"}</strong>
                        <p>{groups.length ? "可以试试模型组名或组内模型名。" : "新建一组，并从已有模型中添加首选和备用模型。"}</p>
                        {groups.length > 0 && (
                          <button className={form.btnSecondary} type="button" onClick={() => setQuery("")}>清除搜索</button>
                        )}
                      </div>
                    )}
                  </div>
                  <p className="mg-settings-notice" role="status">{notice}</p>
                </div>
              </div>
            </div>
          </div>
        </div>
        {editing && (
          <GroupDrawer group={editing.group} groups={groups} onClose={() => setEditing(null)} onSave={save} onDelete={remove} />
        )}
      </div>
    </section>
  );
}

function GroupRow({ group, onEdit }: { group: ModelGroup; onEdit: () => void }) {
  const count = group.memberIds.filter((id) => modelsById.get(id)?.enabled).length;
  return (
    <li>
      <button className="mg-settings-group-row" type="button" onClick={onEdit} aria-label={`编辑模型组 ${group.name}`}>
        <span className="mg-settings-group-icon"><ListOrdered size={17} /></span>
        <span className="mg-settings-group-info">
          <span className="mg-settings-group-name">{group.name}</span>
          <span className="mg-settings-group-count">
            {group.memberIds.length} 个模型{count === 0 ? " · 暂无可用模型" : count < group.memberIds.length ? ` · ${count} 个可用` : ""}
          </span>
        </span>
        <span className="mg-settings-order">
          {group.memberIds.map((id, index) => {
            const model = modelsById.get(id);
            return (
              <span className="mg-settings-order-step" key={id}>
                {index > 0 && <ArrowRight className="mg-settings-order-arrow" size={12} aria-hidden="true" />}
                <span className="mg-settings-order-model" data-unavailable={!model?.enabled || undefined}>
                  <span className="mg-settings-order-index">{index + 1}</span>
                  <span>{model?.name ?? "已删除的模型"}</span>
                </span>
              </span>
            );
          })}
        </span>
        <ChevronRight className="mg-settings-edit-arrow" size={16} aria-hidden="true" />
      </button>
    </li>
  );
}

type DrawerProps = {
  group?: ModelGroup;
  groups: ModelGroup[];
  onClose: () => void;
  onSave: (group: ModelGroup) => void;
  onDelete: (group: ModelGroup) => void;
};

function GroupDrawer({ group, groups, onClose, onSave, onDelete }: DrawerProps) {
  const [name, setName] = useState(group?.name ?? "");
  const [members, setMembers] = useState(group?.memberIds ?? []);
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(!group);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<{ field: "name" | "members"; message: string } | null>(null);
  const [orderStatus, setOrderStatus] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const addSearch = useRef<HTMLInputElement>(null);
  const nameField = useRef<HTMLInputElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const cancelDeleteButton = useRef<HTMLButtonElement>(null);
  const headingId = useId();
  const fieldId = useId();
  const searchId = useId();
  const errorId = useId();

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    nameField.current?.focus();
    return () => { element?.close(); };
  }, []);

  const term = query.trim().toLowerCase();
  const candidates = prototypeModels.filter((model) =>
    !members.includes(model.id) && `${model.name} ${model.provider}`.toLowerCase().includes(term));

  function close() {
    dialog.current?.close();
    onClose();
  }

  function save(event: FormEvent) {
    event.preventDefault();
    if (confirming) return;
    const trimmed = name.trim();
    if (!trimmed || groups.some((other) => other.id !== group?.id && other.name.toLowerCase() === trimmed.toLowerCase())) {
      setError({ field: "name", message: trimmed ? "此名称已存在，请使用其他名称。" : "请填写模型组名称。" });
      nameField.current?.focus();
      return;
    }
    if (!members.length) {
      setError({ field: "members", message: "请至少添加一个模型。" });
      setAdding(true);
      requestAnimationFrame(() => addSearch.current?.focus());
      return;
    }
    dialog.current?.close();
    onSave({ id: group?.id ?? crypto.randomUUID(), name: trimmed, memberIds: members });
  }

  function setDeleteConfirmation(next: boolean) {
    setConfirming(next);
    requestAnimationFrame(() => (next ? cancelDeleteButton : deleteButton).current?.focus());
  }

  function move(index: number, direction: -1 | 1) {
    const target = index + direction;
    if (target < 0 || target >= members.length) return;
    const next = [...members];
    [next[index], next[target]] = [next[target], next[index]];
    setMembers(next);
    setOrderStatus(`${modelsById.get(next[target])?.name ?? "模型"}已移至第 ${target + 1} 位。`);
  }

  return (
    <dialog
      className="mg-settings-drawer"
      ref={dialog}
      aria-labelledby={headingId}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !confirming) return;
        event.preventDefault();
        event.stopPropagation();
        setDeleteConfirmation(false);
      }}
      onCancel={(event) => {
        event.preventDefault();
        if (confirming) setDeleteConfirmation(false);
        else close();
      }}
    >
      <form onSubmit={save} className="mg-settings-drawer-form">
        <header className="mg-settings-drawer-head">
          <div>
            <h2 id={headingId}>{group ? "编辑模型组" : "新建模型组"}</h2>
            <p>保存后可在支持组内模型的入口选择此组。</p>
          </div>
          <button type="button" className="mg-settings-icon-button" onClick={close} aria-label="关闭模型组抽屉"><X size={18} /></button>
        </header>
        <div className="mg-settings-drawer-body with-scrollbar">
          <div className={form.fieldGroup}>
            <label className={form.label} htmlFor={fieldId}>模型组名称</label>
            <input
              id={fieldId}
              className={form.input}
              ref={nameField}
              placeholder="例如：长文写作"
              maxLength={80}
              value={name}
              aria-invalid={error?.field === "name"}
              aria-describedby={error?.field === "name" ? errorId : undefined}
              onChange={(event) => { setName(event.target.value); if (error?.field === "name") setError(null); }}
            />
            {error?.field === "name" && <p className="mg-settings-error" id={errorId} role="alert">{error.message}</p>}
          </div>
          <div className="mg-settings-member-title">
            <div>
              <h3>尝试顺序</h3>
              <p>每次新运行从第一位可用模型开始。</p>
            </div>
          </div>
          {members.length > 0 ? (
            <ol className="mg-settings-members">
              {members.map((id, index) => {
                const model = modelsById.get(id);
                const label = model?.name ?? "已删除的模型";
                return (
                  <li className="mg-settings-member" key={id}>
                    <span className="mg-settings-member-number">{index + 1}</span>
                    <span className="mg-settings-member-info">
                      <strong>{label}</strong>
                      <small>{model ? `${model.provider}${model.enabled ? "" : " · 已停用，运行时跳过"}` : "运行时跳过"}</small>
                    </span>
                    <span className="mg-settings-member-actions">
                      <button type="button" className="mg-settings-icon-button" aria-label={`上移 ${label}`} aria-disabled={index === 0} onClick={() => move(index, -1)}><ArrowUp size={15} /></button>
                      <button type="button" className="mg-settings-icon-button" aria-label={`下移 ${label}`} aria-disabled={index === members.length - 1} onClick={() => move(index, 1)}><ArrowDown size={15} /></button>
                      <button type="button" className="mg-settings-icon-button" aria-label={`移除 ${label}`} onClick={() => {
                        setMembers(members.filter((member) => member !== id));
                        setOrderStatus(`已移除 ${label}。`);
                        addButton.current?.focus();
                      }}><X size={15} /></button>
                    </span>
                  </li>
                );
              })}
            </ol>
          ) : (
            <p className="mg-settings-member-empty">还未添加模型。</p>
          )}
          <p className="mg-settings-sr-only" role="status">{orderStatus}</p>
          <button ref={addButton} type="button" className="mg-settings-add-heading" aria-expanded={adding} onClick={() => {
            setAdding(!adding);
            if (!adding) requestAnimationFrame(() => addSearch.current?.focus());
          }}>
            <Plus size={15} />
            添加模型
            <ChevronDown size={15} />
          </button>
          {adding && (
            <section className="mg-settings-candidates" aria-label="可添加的模型">
              <div className="mg-settings-search">
                <label htmlFor={searchId}><Search size={14} aria-hidden="true" /></label>
                <input
                  ref={addSearch}
                  id={searchId}
                  className={form.input}
                  aria-label="搜索模型或渠道"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.nativeEvent.isComposing) event.preventDefault();
                  }}
                  placeholder="搜索模型或渠道"
                />
              </div>
              {candidates.length > 0 ? (
                <ul className="with-scrollbar">
                  {candidates.map((model) => (
                    <li className="mg-settings-candidate" key={model.id}>
                      <span className="mg-settings-member-info">
                        <strong>{model.name}</strong>
                        <small>{model.provider} · {model.capabilities.map((capability) => capabilityLabels[capability]).join(" / ")}</small>
                      </span>
                      {model.enabled ? (
                        <button
                          type="button"
                          className={form.fetchBtn}
                          aria-label={`添加 ${model.name}`}
                          onClick={() => {
                            setMembers([...members, model.id]);
                            if (error?.field === "members") setError(null);
                            setOrderStatus(`已添加 ${model.name}。`);
                            addSearch.current?.focus();
                          }}
                        >
                          添加
                        </button>
                      ) : (
                        <small className="mg-settings-candidate-disabled">已停用</small>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mg-settings-member-empty">{query.trim() ? "没有匹配的模型。" : "所有模型均已加入此组。"}</p>
              )}
            </section>
          )}
          {error?.field === "members" && <p className="mg-settings-error" role="alert">{error.message}</p>}
        </div>
        {confirming ? (
          <footer className="mg-settings-drawer-footer mg-settings-delete-confirm">
            <p><strong>删除「{group?.name}」？</strong> 已选用该组的入口需要重新选择。</p>
            <button className={form.btnSecondary} type="button" ref={cancelDeleteButton} onClick={() => setDeleteConfirmation(false)}>返回</button>
            <button className="mg-settings-delete-button" type="button" onClick={() => {
              if (!group) return;
              dialog.current?.close();
              onDelete(group);
            }}>删除模型组</button>
          </footer>
        ) : (
          <footer className="mg-settings-drawer-footer">
            {group && <button className="mg-settings-delete-link" type="button" ref={deleteButton} onClick={() => setDeleteConfirmation(true)}><Trash2 size={14} /> 删除模型组</button>}
            <span className={ui.spacer} />
            <button className={form.btnSecondary} type="button" onClick={close}>取消</button>
            <button className={form.btnPrimary} type="submit">保存</button>
          </footer>
        )}
      </form>
    </dialog>
  );
}
