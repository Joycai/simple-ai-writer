import { useEffect, useRef, useState } from "react";
import { ArrowRight, Check, ChevronDown, FileText, X } from "lucide-react";
import "./parallel-writing.css";

const models = ["GPT", "Claude", "Gemini"] as const;
type Model = (typeof models)[number];
export type WritingTask = "续写" | "重写" | "润色";
type Status = "running" | "done" | "failed" | "stopped";

const source = "启动阶段先核对需求范围，整理现有资料，再将目标拆解为可检查的阶段成果。";
const closing = "后续的沟通安排与联系人将在启动会上确认。";
const samples: Record<WritingTask, Record<Model, string[]>> = {
  续写: {
    GPT: ["进入执行阶段后，团队按阶段目标推进工作。每个阶段明确负责人、交付内容和完成条件。", "发现进度偏差时，负责人记录原因和调整方案，并在下次例会上与团队确认。", "最终验收以启动时确认的条件为准。对暂未解决的问题，双方共同约定补交期限。"],
    Claude: ["准备工作结束时，项目负责人带着阶段成果清单，与各方逐项确认交付范围。", "这份清单也会带进每次进度会议。团队记录已完成的工作，把需要协调的事项落实到具体负责人。", "到了验收环节，双方可以沿着同一份清单回看每一项约定及其交付记录。"],
    Gemini: ["下一步建立阶段交付表，逐项填写里程碑、交付物、负责人和验收条件。", "每周更新交付表，并记录需要调整的任务及其对整体进度的影响。", "项目收尾时，按表核对交付物，确认遗留事项的负责人和处理日期。"],
  },
  重写: {
    GPT: ["启动阶段要完成三项工作。", "团队先确认需求边界，再汇总可用资料，最后明确各阶段可验收的成果。"],
    Claude: ["启动时，团队先就需求范围达成一致，并梳理已有资料。", "有了这两项基础，再把整体目标拆成各阶段可以逐项核对的成果。"],
    Gemini: ["启动阶段以需求确认、资料盘点和目标拆解为主。", "阶段目标应对应具体成果，并在后续验收时逐项核对。"],
  },
  润色: {
    GPT: ["项目启动阶段，先核对需求范围并整理现有资料，再将目标拆解为可核查的阶段成果。"],
    Claude: ["项目启动时，先确认需求范围、整理现有资料，再将整体目标分解为各阶段可核对的成果。"],
    Gemini: ["启动阶段应核对需求范围，梳理现有资料，并将目标拆解为可逐项检查的阶段成果。"],
  },
};

type Candidate = { model: Model; status: Status; text: string };
type Run = {
  target: string;
  candidates: Candidate[];
  preview: Model;
  applied?: Model;
};

export function useParallelWriting() {
  const [selected, setSelected] = useState<Model[]>(["GPT", "Claude"]);
  const [run, setRun] = useState<Run | null>(null);
  const [simulateFailure, setSimulateFailure] = useState(false);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const running = run?.candidates.some(candidate => candidate.status === "running") ?? false;

  useEffect(() => () => timers.current.forEach(clearTimeout), []);

  function clearTimers() {
    timers.current.forEach(clearTimeout);
    timers.current = [];
  }

  function start(task: WritingTask, target: string) {
    if (!selected.length || running) return;
    clearTimers();
    const candidates: Candidate[] = selected.map(model => ({ model, status: "running", text: "" }));
    setRun({ target, candidates, preview: selected[0] });
    selected.forEach((model, index) => {
      const paragraphs = samples[task][model];
      const fails = simulateFailure && index === selected.length - 1;
      const steps = fails ? 1 : paragraphs.length;
      for (let step = 1; step <= steps; step++) {
        const delay = 260 + index * 500 + step * (380 + index * 170);
        timers.current.push(setTimeout(() => {
          const status: Status = fails ? "failed" : step === steps ? "done" : "running";
          const text = fails ? "" : paragraphs.slice(0, step).join("\n\n");
          setRun(current => current && {
            ...current,
            candidates: current.candidates.map(candidate => candidate.model === model ? { model, status, text } : candidate),
          });
        }, delay));
      }
    });
  }

  function stop() {
    clearTimers();
    setRun(current => current && {
      ...current,
      candidates: current.candidates.map(candidate => candidate.status === "running" ? { ...candidate, status: "stopped" } : candidate),
    });
  }

  function resetRun() {
    clearTimers();
    setRun(null);
  }

  return {
    selected, setSelected, running, run, start, stop, resetRun, simulateFailure, setSimulateFailure,
    preview: (model: Model) => setRun(current => current && { ...current, preview: model }),
    apply: (model: Model) => setRun(current => {
      if (current?.applied || !current?.candidates.some(candidate => candidate.model === model && candidate.status === "done")) return current;
      return { ...current, applied: model };
    }),
  };
}

type Writing = ReturnType<typeof useParallelWriting>;

export function WritingModelPicker({ writing }: { writing: Writing }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [pending, setPending] = useState<Model[]>([]);
  const { selected, setSelected, running } = writing;

  return <section className="pw-models" aria-label="写作模型">
    <div className="gw-section-title"><span>写作模型</span><small>{selected.length} 个模型</small></div>
    <button className="pw-model-trigger" disabled={running} onClick={() => {
      setPending(selected);
      dialog.current?.showModal();
      dialog.current?.querySelector("input")?.focus();
    }}>
      <span>{selected.join("、")}</span><span>选择模型 <ChevronDown size={14} /></span>
    </button>
    <p className="gw-help">{selected.length > 1 ? "每个模型各生成 1 版，可选用其中一版。" : "勾选多个模型即可并行生成。"}</p>
    <dialog ref={dialog} className="gw-dialog" aria-labelledby="pw-picker-title">
      <header><h2 id="pw-picker-title">选择写作模型</h2><button aria-label="关闭模型选择" onClick={() => dialog.current?.close()}><X size={18} /></button></header>
      <div className="gw-dialog-list">{models.map(model => <label key={model} className="gw-source-option">
        <input type="checkbox" checked={pending.includes(model)} onChange={event => {
          setPending(current => event.target.checked ? [...current, model] : current.filter(item => item !== model));
        }} />
        <strong>{model}</strong>
      </label>)}</div>
      <footer><small>已选 {pending.length} 个模型</small><button className="gw-run" disabled={!pending.length} onClick={() => {
        setSelected(models.filter(model => pending.includes(model)));
        dialog.current?.close();
      }}>完成</button></footer>
    </dialog>
  </section>;
}

const statusText: Record<Status, string> = { running: "生成中", done: "已完成", failed: "生成失败", stopped: "已停止" };

export function WritingResults({ task, writing }: { task: WritingTask; writing: Writing }) {
  const { run, running, preview, apply } = writing;
  const documentPreview = useRef<HTMLDialogElement>(null);
  const active = run?.candidates.find(candidate => candidate.model === run.preview);
  const applied = run?.candidates.find(candidate => candidate.model === run.applied);
  const completed = run?.candidates.filter(candidate => candidate.status === "done").length;
  let sampleDocument: string[] = [];
  if (applied) {
    if (task !== "续写") sampleDocument = [applied.text, closing];
    else if (run?.target === "开篇") sampleDocument = [applied.text, source, closing];
    else if (run?.target === "扩写选区") sampleDocument = [source, applied.text, closing];
    else sampleDocument = [source, closing, applied.text];
  }

  return <section className="gw-result pw-results" aria-label="生成结果">
    <div className="gw-result-head"><span>生成结果</span><small role="status">{run ? `已完成 ${completed} / ${run.candidates.length}` : "准备就绪"}</small></div>
    {run && active ? <>
      <div className="pw-versions" role="group" aria-label="查看模型版本">
        {run.candidates.map(candidate => <button key={candidate.model} aria-pressed={candidate.model === run.preview} onClick={() => preview(candidate.model)}>
          <strong>{candidate.model}</strong>
          <small data-status={candidate.status}>{candidate.model === run.applied ? "已采用" : statusText[candidate.status]}</small>
        </button>)}
      </div>
      <article key={active.model} className="pw-output" aria-label={`${active.model} 的版本`}>
        {active.text.split("\n\n").filter(Boolean).map((paragraph, index) => <p key={index}>{paragraph}</p>)}
        {active.status === "running" && <p className="pw-output-status">{active.text ? "正在生成后续内容…" : "正在等待模型输出…"}</p>}
        {active.status === "failed" && <p className="pw-output-status">本次模拟请求失败，可以继续查看其他版本。</p>}
        {active.status === "stopped" && <p className="pw-output-status">生成已停止。可继续查看已完成的版本。</p>}
      </article>
      <footer className="pw-apply">
        <div><strong>实施方案.md · {run.target}</strong><small role="status">{applied ? `已采用 ${applied.model} · 已更新示例文档` : "预览版本后，选择一版写入示例文档"}</small></div>
        {applied ? <button className="gw-run" onClick={() => documentPreview.current?.showModal()}>查看示例文档 <ArrowRight size={14} /></button>
          : <button className="gw-run" disabled={active.status !== "done"} onClick={() => apply(active.model)}><Check size={14} />采用此版本</button>}
      </footer>
      {applied && <dialog ref={documentPreview} className="gw-dialog" aria-labelledby="pw-document-title">
        <header><h2 id="pw-document-title">实施方案.md</h2><button aria-label="关闭示例文档" onClick={() => documentPreview.current?.close()}><X size={18} /></button></header>
        <p className="gw-help">{applied.model} · {run.target}</p>
        <div className="pw-document">{sampleDocument.flatMap(part => part.split("\n\n")).map((paragraph, index) => <p key={index}>{paragraph}</p>)}</div>
      </dialog>}
    </> : <div className="gw-empty"><FileText size={32} strokeWidth={1} /><h2>等待{task}结果</h2><p>开始后可切换模型版本，选择一版写入示例文档。</p></div>}
    <div className="gw-result-foot"><span>{running ? "正在生成" : "实施方案.md"}</span><span>模拟输出</span></div>
  </section>;
}
