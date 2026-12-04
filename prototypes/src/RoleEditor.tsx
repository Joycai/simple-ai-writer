import { useState } from "react";
import { Anchor, BookOpen, BookMarked, Check, ChevronRight, Cpu, Feather, FolderOpen, Layers, Moon, Pencil, Plus, Search, SlidersHorizontal, Sun } from "lucide-react";
import { applyThemeId } from "../../src/lib/theme/scheme";
import { SceneActions, type SceneResult } from "./RoleSceneActions";
import "./role-editor.css";

const entries = [
  { name: "沈汐", category: "人物", groups: ["雾港档案", "灯塔值守"], facets: ["守灯人的来历", "说话习惯"] },
  { name: "白礁灯塔", category: "地点", groups: ["雾港档案", "灯塔值守"], facets: ["塔室与灯器", "值守规程"] },
  { name: "潮汐手册", category: "物件", groups: ["灯塔值守"], facets: ["潮时表", "手写批注"] },
  { name: "铜哨", category: "物件", groups: ["旧航线"], facets: ["哨音暗号"] },
  { name: "冬夜失航", category: "事件", groups: ["旧航线", "雾港档案"], facets: ["最后的电报", "搜救记录"] },
  { name: "许砚", category: "人物", groups: ["旧航线"], facets: ["航海经历", "与沈汐的约定"] },
];
const groups = [...new Set(entries.flatMap(e => e.groups))];
const kinds = ["约定", "待办", "事件", "关系", "前情", "其他"];
type Note = { id: number; kind: string; title: string; body: string; source: string; scene?: number; keys?: string; status?: string };
const initial = {
  primary: "沈汐", model: "跟随全局 · Qwen3", area: "雾港值守日志",
  instruction: "说话简短，先观察再回答。谈起失航的冬夜时，避开船长的名字。",
  bound: ["白礁灯塔／正文", "潮汐手册／手写批注"],
  notes: [
    { id: 1, kind: "约定", title: "雾散之前，保持灯火。", body: "答应许砚，每晚日落前点亮主灯，直到归航的船出现。", source: "第 2 场 · 第 8 轮" },
    { id: 2, kind: "待办", title: "核对手册里缺失的潮时", body: "手写批注和港务处的记录相差了一个小时。", source: "第 2 场 · 第 5 轮" },
    { id: 3, kind: "关系", title: "许砚认得那枚铜哨", body: "他听见两短一长的哨声后，第一次主动提起旧航线。", source: "第 1 场 · 第 6 轮" },
  ] as Note[],
};
const tabs = ["记事本", "绑定条目", "扮演设置"] as const;
const icons = [BookMarked, Layers, SlidersHorizontal];

export function RoleEditor() {
  const [saved, setSaved] = useState(initial);
  const [draft, setDraft] = useState(initial);
  const [tab, setTab] = useState<typeof tabs[number]>("记事本");
  const [dark, setDark] = useState(document.documentElement.dataset.scheme === "dark");
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState("");
  const [onlyBound, setOnlyBound] = useState(false);
  const [open, setOpen] = useState("");
  const [note, setNote] = useState<Note | null>(null);
  const [notice, setNotice] = useState("");
  const [action, setAction] = useState<"scene" | "delete" | null>(null);
  const [scene, setScene] = useState(2);
  const [deleted, setDeleted] = useState(false);
  const [category, setCategory] = useState("");
  const [areaQuery, setAreaQuery] = useState("");
  const recordScene = (n: Note) => n.scene ?? (n.id === 3 ? 1 : 2);
  function commitScene(result: SceneResult) {
    const recapId = Date.now();
    function advance(notes: Note[]) {
      if (result.mode === "fresh") return result.clear ? [] : notes.filter(n => recordScene(n) < scene);
      const next = notes.filter(n => n.kind === "关系" || (!n.status && ["约定","待办"].includes(n.kind)));
      return result.recap ? [{...result.recap, id:recapId, kind:"前情", source:"第 " + scene + " 场 · 前情", scene:scene+1}, ...next] : next;
    }
    const advanced = advance(saved.notes);
    setSaved({...saved, notes:advanced});
    setDraft({...draft, notes:draft.notes === saved.notes ? advanced : advance(draft.notes)});
    setScene(scene+1);
    setAction(null);
    setTab("记事本");
    setNotice("第 " + scene + " 场已" + (result.mode === "fresh" ? "作废归档" : "封存"));
  }
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  function update(patch: Partial<typeof initial>) {
    setDraft(current => ({ ...current, ...patch }));
    setNotice("");
  }
  const visible = entries.filter(e =>
    (!group || e.groups.includes(group)) && (!category || e.category === category) &&
    [e.name, e.category, ...e.groups, ...e.facets].join(" ").includes(query.trim()) &&
    (!onlyBound || draft.bound.some(key => key.startsWith(e.name + "／"))));
  function toggle(keys: string[]) {
    const remove = keys.every(key => draft.bound.includes(key));
    update({ bound: remove ? draft.bound.filter(key => !keys.includes(key)) : [...new Set([...draft.bound, ...keys])] });
  }
  const changeTab = (next: typeof tab) => { setTab(next); };
  if (deleted) return <main className="re re-removed"><section><h1>角色已移出花名册</h1><p>本次预览模拟了将「{saved.primary}」的对话记录移至项目备份。</p><button autoFocus onClick={() => setDeleted(false)}>恢复预览角色</button></section></main>;
  return <div className="re">
    <header className="re-bar"><div><Feather size={19}/><a href="#overview" title="关闭编辑器并返回原型工作台">原型工作台</a><ChevronRight size={14}/>角色扮演</div>
      <button aria-label="切换明暗主题" onClick={() => { applyThemeId(dark ? "paper" : "night", dark ? "light" : "dark"); setDark(!dark); }}>{dark ? <Sun/> : <Moon/>}</button>
    </header>
    <div className="re-top"><div className="re-top-inner"><h1>编辑角色</h1><label className="re-model"><Cpu size={16}/>绑定模型<select value={draft.model} onChange={e => update({model:e.target.value})}>{["跟随全局 · Qwen3", "Claude Sonnet", "Qwen3", "Gemini Pro"].map(m => <option key={m}>{m}</option>)}</select></label></div></div>
    <main className="re-main"><aside className="re-profile">
      <div className={draft.primary === "沈汐" ? "re-photo" : "re-glyph"} role="img" aria-label={draft.primary + "的角色头像"}>{draft.primary !== "沈汐" && draft.primary.slice(-1)}</div>
      <div className="re-bio"><small><Anchor size={13}/> 雾港档案</small><h2>{draft.primary}</h2><p>{draft.primary === "沈汐" ? "白礁灯塔的守灯人" : draft.primary === "许砚" ? "旧航线的领航员" : entries.find(e=>e.name===draft.primary)?.category}</p></div>
      <dl><dt>主角条目</dt><dd>{draft.primary}</dd><dt>记忆区</dt><dd>{draft.area}</dd></dl>
    </aside>
    <section className="re-sheet">{action === "scene" ? <SceneActions name={saved.primary} scene={scene} turns={scene === 2 ? 8 : 0} onCommit={commitScene} onClose={() => setAction(null)}/> : action === "delete" ? <section className="re-action" onKeyDown={e=>{if(e.key==="Escape") setAction(null);}}><div className="re-heading"><h2>删除「{saved.primary}」？</h2></div><p>角色将移出花名册，对话记录移入项目的 .ai-writer/backups 目录。</p><div className="re-action-buttons"><button autoFocus onClick={()=>setAction(null)}>取消</button><button onClick={()=>{setAction(null);setDeleted(true);}}>确认删除角色</button></div></section> : <><nav aria-label="角色编辑分区">{tabs.map((name,i) => { const Icon = icons[i]; return <button key={name} aria-current={tab === name ? "page" : undefined} onClick={() => changeTab(name)}><Icon size={16}/>{name}{i < 2 && <small>{i === 0 ? draft.notes.length : draft.bound.length}</small>}</button>; })}</nav>
    <div className="re-content" key={tab}>
    {tab === "记事本" && <><div className="re-heading"><div><h2>角色记事本</h2><p>这场互动里，{draft.primary}记得的事。</p></div><button disabled={!!note} onClick={() => setNote({id:Date.now(),kind:"约定",title:"",body:"",scene,source:"手动记录"})}><Plus/>记一条</button></div>
    {note && <form className="re-form" onSubmit={e => {e.preventDefault(); if (!note.title.trim()) return; const record = {...note,title:note.title.trim()}; update({notes:draft.notes.some(n => n.id === note.id) ? draft.notes.map(n => n.id === note.id ? record : n) : [record,...draft.notes]}); setNote(null);}}>
      <label>类型<select value={note.kind} onChange={e => setNote({...note,kind:e.target.value})}>{kinds.map(k => <option key={k}>{k}</option>)}</select></label>
      <label>标题<input autoFocus required value={note.title} onChange={e => setNote({...note,title:e.target.value})}/></label>
      <label>细节<textarea value={note.body} onChange={e => setNote({...note,body:e.target.value})}/></label>
      <div><button type="button" onClick={() => setNote(null)}>取消</button> <button disabled={!note.title.trim()}>记下</button></div></form>}
    {draft.notes.map(n => <article key={n.id} className="re-note"><div className="re-meta"><span>{n.kind}</span><small>{n.source}{n.status && " · "+n.status}</small></div><h3>{n.title}</h3><p>{n.body}</p>{n.keys && <small>{n.keys}</small>}<div className="re-record-tools">{(n.status ? ["重新生效"] : (["约定","待办"].includes(n.kind) ? ["已兑现","已作废"] : ["已作废"])).map(label=><button key={label} onClick={()=>update({notes:draft.notes.map(item=>item.id===n.id ? {...item,status:n.status ? undefined : label} : item)})}>{label}</button>)}</div><button disabled={!!note} aria-label={"编辑记录 "+n.title} onClick={() => setNote({...n})}><Pencil/></button></article>)}</>}
    {tab === "绑定条目" && <><div className="re-heading"><div><h2>绑定条目</h2><p>勾选的正文与特征会常驻角色上下文。</p></div></div>
      <label className="re-search"><Search size={16}/><input aria-label="搜索条目、特征或集合" placeholder="搜索条目、特征或集合…" value={query} onChange={e => setQuery(e.target.value)}/></label>
      <div className="re-filters"><label><FolderOpen size={15}/><select aria-label="筛选集合" value={group} onChange={e => setGroup(e.target.value)}><option value="">全部集合</option>{groups.map(g => <option key={g}>{g}</option>)}</select></label><label><input type="checkbox" checked={onlyBound} onChange={e => setOnlyBound(e.target.checked)}/>只看已绑定</label></div>
      <div className="re-filters"><select aria-label="筛选分类" value={category} onChange={e=>setCategory(e.target.value)}><option value="">全部分类</option>{[...new Set(entries.map(e=>e.category))].map(c=><option key={c}>{c}</option>)}</select><small>已选 {draft.bound.length} 项 · 约 {draft.bound.reduce((sum,k)=>sum+(k.endsWith("／正文") ? 240 : 60),0)} tok（示例）</small></div>
      <details className="re-selected"><summary>已绑定清单（{draft.bound.length}）</summary>{draft.bound.map(k=><button key={k} aria-label={"解除绑定 "+k} onClick={()=>toggle([k])}>{k} ×</button>)}</details>
      {visible.map(e => {const primary=e.name === draft.primary; const parts=["正文",...e.facets]; const keys=parts.filter(p => !(primary && p === "正文")).map(p => e.name+"／"+p); const count=keys.filter(k=>draft.bound.includes(k)).length;
        return <div className="re-entry" key={e.name}><button aria-expanded={open === e.name} onClick={() => setOpen(open === e.name ? "" : e.name)}><ChevronRight className={open===e.name ? "expanded":""}/><div><strong>{e.name}</strong><small>{e.category} · {e.groups.join(" / ")}</small></div><small>{count ? "已绑定 "+count+" 项" : primary ? "正文常驻" : ""}</small></button>
        {open===e.name && <div className="re-parts">{!primary && <button onClick={() => toggle([e.name+"／正文"])}>{draft.bound.includes(e.name+"／正文") ? "取消整条绑定" : "整条绑定"}</button>}{parts.map(p => <label key={p}><input type="checkbox" disabled={primary && p==="正文"} checked={(primary && p==="正文") || draft.bound.includes(e.name+"／"+p)} onChange={() => toggle([e.name+"／"+p])}/>{p}{primary && p==="正文" && " · 主角常驻"}</label>)}</div>}</div>;})}
      {!visible.length && <p>没有匹配的条目。 <button onClick={() => {setQuery("");setGroup("");setCategory("");setOnlyBound(false);}}>清除筛选</button></p>}</>}
    {tab === "扮演设置" && <><div className="re-heading"><div><h2>扮演设置</h2><p>选择角色身份、记忆来源与说话方式。</p></div></div><div className="re-form">
      <small>类型 · 扮演角色（创建后固定）</small><label>主角条目<select value={draft.primary} onChange={e => update({primary:e.target.value,bound:draft.bound.filter(k=>k!==e.target.value+"／正文")})}>{entries.map(e=><option key={e.name}>{e.name}</option>)}</select></label>
      <label>查找记忆区<input value={areaQuery} onChange={e=>setAreaQuery(e.target.value)} placeholder="搜索记忆区名称"/></label><label>记忆区<select value={draft.area} onChange={e=>update({area:e.target.value})}>{["雾港值守日志","旧航海日志","海图册（许砚占用）","新建空白记忆区"].filter(a=>a===draft.area || a.includes(areaQuery.trim()) || a==="新建空白记忆区").map(a=><option key={a} disabled={a.includes("占用")}>{a}</option>)}</select></label>
      <label>扮演指令<textarea rows={5} value={draft.instruction} onChange={e=>update({instruction:e.target.value})}/></label></div></>}
    </div></>}</section></main>
    <footer><div><div className="re-operations"><button aria-expanded={action==="scene"} disabled={!!note} onClick={()=>setAction(action==="scene" ? null : "scene")}>转场</button><button aria-expanded={action==="delete"} onClick={()=>setAction(action==="delete" ? null : "delete")}>删除</button></div><span role="status"><BookOpen size={15}/>第 {scene} 场 · {note ? "记录编辑中" : notice || (dirty ? "有未保存的更改" : "交互原型 · 示例数据")}</span><button disabled={!!action || (!dirty && !note)} onClick={() => {setDraft(saved);setNote(null);setNotice("已撤销本次修改");}}>撤销修改</button><button className="re-save" disabled={!!note || !!action} onClick={() => {setSaved(draft);setNotice("已保存到本次预览");}}><Check/>保存角色</button></div></footer>
  </div>;
}
