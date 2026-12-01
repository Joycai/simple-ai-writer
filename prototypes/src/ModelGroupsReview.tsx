import { useEffect, useRef, useState } from "react";
import { ArrowRight, Check, ChevronRight, Layers, Square, TriangleAlert } from "lucide-react";
import { Select } from "../../src/components/common/Select";
import { ModelGroupsSettings } from "./ModelGroupsSettings";
import { ModelGroupSurfaces } from "./ModelGroupSurfaces";
import {
  capabilityLabels, featuredSurfaces, findPrototypeModel, initialGroups, otherSurfaces, prototypeModels,
  type ModelGroup, type ModelGroupSurface,
} from "./modelGroupFixtures";
import "./model-groups-review.css";

const scenarios = [
  { value: "refusal", label: "拒绝、拦截后切换" },
  { value: "blocked", label: "仅拦截后切换" },
  { value: "success", label: "首选模型成功" },
  { value: "rate", label: "请求限流后切换" },
  { value: "exhausted", label: "所有兼容成员失败" },
  { value: "partial", label: "已输出时断流" },
  { value: "invalid", label: "请求参数错误" },
] as const;

type Scenario = (typeof scenarios)[number]["value"];
type Attempt = { name: string; state: "pending" | "failed" | "skipped" | "complete" | "stopped"; detail: string };
const sharedModelSurfaces = new Set(["assistant", "continue", "rewrite", "consistency"]);
const initialTargets: Record<string, string> = {
  global: "group:writing",
  roleplay: "global",
  ...Object.fromEntries(otherSurfaces.filter(({ id }) => id !== "consistency" && id !== "role-config").map((surface) => [
    surface.id,
    `group:${initialGroups.find((group) => group.memberIds.some((id) => canRun(id, surface)))?.id ?? ""}`,
  ])),
};

type Run = {
  target: string;
  isGroup: boolean;
  attempts: Attempt[];
  phase: "running" | "complete" | "failed" | "stopped" | "partial";
  message: string;
  winner?: string;
};

function canRun(id: string, surface: ModelGroupSurface) {
  const model = findPrototypeModel(id);
  return Boolean(model?.enabled && model.capabilities.includes(surface.capability));
}

export function ModelGroupsReview() {
  const [groups, setGroups] = useState(initialGroups);
  const [active, setActive] = useState("settings");
  const [targets, setTargets] = useState(initialTargets);
  const [scenario, setScenario] = useState<Scenario>("refusal");
  const [run, setRun] = useState<Run | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const surface = [...featuredSurfaces, ...otherSurfaces].find(({ id }) => id === active);
  const running = run?.phase === "running";
  const changeSurface = (id: string) => {
    clearTimeout(timer.current);
    setRun(null);
    setActive(id);
  };

  function preview(surface: ModelGroupSurface) {
    const modelOptions = prototypeModels.filter(({ id }) => canRun(id, surface));
    const groupOptions = groups.flatMap((group) => {
      const count = group.memberIds.filter((id) => canRun(id, surface)).length;
      return count ? [{ value: `group:${group.id}`, label: `${group.name} · ${count} 个可用`, group: "模型组" }] : [];
    });
    const binding = sharedModelSurfaces.has(surface.id) ? "global" : surface.id === "role-config" ? "roleplay" : surface.id;
    const followsGlobal = targets[binding] === "global";
    const target = (followsGlobal ? targets.global : targets[binding]) ?? groupOptions[0]?.value ?? "";
    const roleOptions = surface.id === "roleplay" || surface.id === "role-config"
      ? [{ value: "global", label: "跟随全局设置" }] : [];
    const group: ModelGroup | undefined = groups.find(({ id }) => target === `group:${id}`);
    const model = modelOptions.find(({ id }) => target === `model:${id}`);
    const validGroup = groupOptions.some(({ value }) => value === target);
    const stale = Boolean(target && !validGroup && !model);

    function start() {
      if (running || stale || !target) return;
      const memberIds = group?.memberIds ?? (model ? [model.id] : []);
      const next: Run = {
        target: group?.name ?? model?.name ?? "",
        isGroup: Boolean(group),
        attempts: [],
        phase: "running",
        message: "",
      };
      const publish = () => setRun({ ...next, attempts: next.attempts.map((attempt) => ({ ...attempt })) });
      let attempted = 0;

      function attempt(index: number) {
        const id = memberIds[index];
        if (!id) {
          next.phase = "failed";
          next.message = next.isGroup ? "组内可用模型均未完成请求" : "模型未完成请求";
          publish();
          return;
        }
        const member = findPrototypeModel(id);
        if (!canRun(id, surface) || !member) {
          next.attempts.push({
            name: member?.name ?? id,
            state: "skipped",
            detail: !member ? "模型已移除" : !member.enabled ? "模型已停用" : `不支持${capabilityLabels[surface.capability]}`,
          });
          attempt(index + 1);
          return;
        }

        const row: Attempt = { name: member.name, state: "pending", detail: "正在请求" };
        next.attempts.push(row);
        publish();
        timer.current = setTimeout(() => {
          const failure = scenario === "refusal" ? ["refused", "blocked"][attempted]
            : scenario === "blocked" && attempted === 0 ? "blocked"
            : scenario === "rate" && attempted === 0 ? "HTTP 429 · 请求限流"
            : scenario === "exhausted" ? ["HTTP 503 · 服务暂不可用", "blocked", "连接超时"][attempted % 3]
            : undefined;
          attempted++;
          if (scenario === "partial") {
            Object.assign(row, { state: "stopped", detail: "已有输出 · 连接中断" });
            next.phase = "partial";
            next.winner = member.name;
            next.message = "连接中断，已保留收到的内容。";
          } else if (scenario === "invalid") {
            Object.assign(row, { state: "failed", detail: "HTTP 400 · 请求参数错误" });
            next.phase = "failed";
            next.message = "请调整请求参数后重试。";
          } else if (failure) {
            Object.assign(row, { state: "failed", detail: failure });
            publish();
            timer.current = setTimeout(() => attempt(index + 1), 280);
            return;
          } else {
            Object.assign(row, { state: "complete", detail: "已完成" });
            next.phase = "complete";
            next.winner = member.name;
          }
          publish();
        }, 580);
      }

      attempt(0);
    }

    const cancel = () => {
      clearTimeout(timer.current);
      setRun((current) => current && ({
        ...current, phase: "stopped", message: "已取消请求",
        attempts: current.attempts.map((row) => row.state === "pending" ? { ...row, state: "stopped", detail: "已取消" } : row),
      }));
    };

    return <ModelGroupSurfaces
      surface={surface}
      picker={<div className="mgr-picker">
        <Select ariaLabel="执行模型" value={stale ? "" : followsGlobal ? "global" : target}
          placeholder={stale ? "原选择已失效，请重新选择" : "选择模型或模型组"} searchable
          searchPlaceholder="搜索模型或模型组" noResultsText="没有匹配项"
          options={[...roleOptions, ...groupOptions, ...modelOptions.map(({ id, name, provider }) => ({
            value: `model:${id}`, label: `${name} · ${provider}`, group: "单个模型",
          }))]}
          onChange={(value) => { setTargets((previous) => ({ ...previous, [binding]: value })); setRun(null); }} disabled={running} />
        {followsGlobal && !stale && <span className="mgr-inherited">当前 · {group?.name ?? model?.name}</span>}
      </div>}
      scenario={<div className="mgr-scenario"><span>模拟响应</span>
        <Select ariaLabel="模拟响应" value={scenario} disabled={running}
          options={scenarios.map(({ value, label }) => ({ value, label }))}
          onChange={(value) => { setScenario(value as Scenario); setRun(null); }} />
      </div>}
      action={running
        ? <button className="mgr-button mgr-button-secondary" onClick={cancel}><Square size={14} /> 停止</button>
        : <button className="mgr-button" disabled={stale || !target} onClick={start}>
          {surface.id === "assistant" || surface.id === "roleplay" ? "发送" : surface.id === "continue" || surface.id === "rewrite" ? "开始生成" : "模拟运行"} <ArrowRight size={15} />
        </button>}
      activity={run ? <AttemptDetails key={surface.id} run={run} /> : null}
      result={run && (run.phase === "complete" || run.phase === "partial") && <div className="mgr-result">
        <span>{run.phase === "partial" ? "已保留的内容" : run.winner}</span>
        <p>{run.phase === "partial" ? [...surface.reply].slice(0, 23).join("") : surface.reply}</p>
      </div>}
    />;
  }

  return <div className="mgr-review">
    <nav className="mgr-review-nav" aria-label="模型组原型页面">
      <div className="mgr-review-pages">
        {[{ id: "settings", label: "设置" }, ...featuredSurfaces].map(({ id, label }) =>
          <button key={id} aria-current={active === id ? "page" : undefined} onClick={() => changeSurface(id)}>{label}</button>)}
      </div>
      <Select ariaLabel="其他模型入口" value={otherSurfaces.some(({ id }) => id === active) ? active : ""}
        placeholder="其他模型入口" options={otherSurfaces.map(({ id, label }) => ({ value: id, label }))} onChange={changeSurface} />
    </nav>
    {surface ? preview(surface) : <ModelGroupsSettings groups={groups} onGroupsChange={setGroups} />}
  </div>;
}

function AttemptDetails({ run }: { run: Run }) {
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const latest = run.attempts[run.attempts.length - 1];
  const hadFailures = run.attempts.some(({ state }) => state === "failed");
  const showDetails = run.phase === "running" || (expanded ?? (hadFailures || run.attempts.length > 1));
  const summary = run.phase === "complete" ? `由 ${run.winner} 完成`
    : run.phase === "running" ? latest?.state === "failed" ? `${latest.name} · ${latest.detail}，正在切换` : `正在请求 ${latest?.name ?? ""}`
    : run.message;

  return <section className="mgr-attempts" aria-label="模型请求状态">
    <button aria-expanded={showDetails} className="mgr-attempt-summary"
      type="button" onClick={() => setExpanded(!showDetails)} disabled={run.phase === "running"}>
      {run.phase === "failed" || run.phase === "partial" ? <TriangleAlert size={16} />
        : run.phase === "complete" && !hadFailures ? <Check size={16} /> : <Layers size={16} />}
      <span className="mgr-attempt-main"><strong>{run.target}</strong><span aria-live="polite">{summary}</span></span>
      <span className="mgr-attempt-disclosure">尝试明细 <ChevronRight size={14} /></span>
    </button>
    {showDetails && <ol className="mgr-attempt-list" aria-label="尝试明细">
      {run.attempts.map((row, index) => <li key={index}>
        <span className="mgr-attempt-number">{index + 1}</span>
        <span>{row.name}</span>
        <span data-state={row.state}>{row.detail}</span>
      </li>)}
    </ol>}
  </section>;
}
