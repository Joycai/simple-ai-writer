import { useState } from "react";

export type Recap = { title: string; body: string; keys: string };
export type SceneResult = { mode: "continue" | "fresh"; clear: boolean; recap?: Recap };

export function SceneActions({ name, scene, turns, onCommit, onClose }: {
  name: string; scene: number; turns: number;
  onCommit: (result: SceneResult) => void; onClose: () => void;
}) {
  const [mode, setMode] = useState<SceneResult["mode"]>("continue");
  const [clear, setClear] = useState(false);
  const [brief, setBrief] = useState("");
  const [recap, setRecap] = useState<Recap | null>(null);
  return <section className="re-action" aria-label="转场" onKeyDown={e => { if (e.key === "Escape") onClose(); }}>
    <div className="re-heading"><div><h2>{recap ? "核对前情" : "转场"}</h2><p>{name} · 第 {scene} 场 · {turns} 轮</p></div><button autoFocus onClick={onClose}>取消</button></div>
    {recap ? <div className="re-form">
      <label>标题<input value={recap.title} onChange={e => setRecap({...recap, title:e.target.value})}/></label>
      <label>正文<textarea value={recap.body} onChange={e => setRecap({...recap, body:e.target.value})}/></label>
      <label>关键字（用顿号分隔）<input value={recap.keys} onChange={e => setRecap({...recap, keys:e.target.value})}/></label>
      <div className="re-action-buttons"><button onClick={() => setRecap(null)}>重新生成</button><button onClick={() => onCommit({mode,clear:false})}>不要前情，继续接续</button>
      <button className="re-save" onClick={() => onCommit({mode,clear:false,recap})}>封存并开始</button></div>
    </div> : <div className="re-form">
      <label>转场方式<select value={mode} onChange={e => setMode(e.target.value === "fresh" ? "fresh" : "continue")}><option value="continue">接续这一场</option><option value="fresh">另起一场</option></select></label>
      {mode === "continue" ? <><p>本场对话将封存。先预览前情，再决定带入下一场的内容。</p><label>摘要侧重（可选）<input value={brief} onChange={e => setBrief(e.target.value)}/></label>
      <button disabled={!turns} onClick={() => setRecap({title:brief.trim() || "灯塔的约定",body:"我答应许砚，雾散前每晚点亮主灯。",keys:"灯塔、许砚"})}>{turns ? "生成前情（模拟）" : "空场暂无前情"}</button></> :
      <><p>本场对话归档并标为作废，本场新增的记录会移出记事本。</p>
      <label className="re-check"><input type="checkbox" checked={clear} onChange={e => setClear(e.target.checked)}/>连更早的记忆一起清空</label>
      <button onClick={() => onCommit({mode,clear})}>作废本场并开始下一场</button></>}
    </div>}
  </section>;
}
