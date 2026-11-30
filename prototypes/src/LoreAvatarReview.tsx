import { useEffect, useRef, useState } from "react";
import { BookOpen, Check, ChevronRight, Image as ImageIcon, Moon, Sparkles, Sun, X } from "lucide-react";
import { applyThemeId } from "../../src/lib/theme/scheme";
import portraitSheet from "./assets/lore-avatar-portraits.jpg";
import "./lore-avatar.css";

const models = [
  { name: "海图 · 支持参考图", references: true },
  { name: "纸墨 · 仅文字", references: false },
] as const;
const shots = ["头像", "全身照", "图标"];
const portraitDescriptions = ["海浪前的近景", "雾中的侧脸", "提灯的全身像", "灯塔里的回眸"];
const referenceLabels = ["外套与铜提灯", "守塔人侧影"];
const entryName = "温岚";
const entrySummary = "雾湾灯塔的守塔人。她留齐颌黑发，穿旧蓝呢大衣，常带一盏铜提灯。";
type Candidate = { id: string; portrait: number };
type Batch = { id: number; candidates: Candidate[] };

function makeBatch(id: number, count: number): Batch {
  return {
    id,
    candidates: Array.from({ length: count }, (_, index) => ({
      id: `${id}-${index + 1}`,
      portrait: (index + id - 1) % portraitDescriptions.length,
    })),
  };
}

function Portrait({ index }: { index: number }) {
  return (
    <span className={`la-portrait la-portrait-${index}`}>
      <img src={portraitSheet} alt="" draggable={false} />
    </span>
  );
}

export function LoreAvatarReview() {
  const scenario = new URLSearchParams(location.search).get("state");
  const seeded = scenario !== "empty" && scenario !== "error";
  const [open, setOpen] = useState(true);
  const [dark, setDark] = useState(false);
  const [modelIndex, setModelIndex] = useState(0);
  const [count, setCount] = useState(1);
  const [instruction, setInstruction] = useState(seeded ? "海雾里的半身像，保留蓝呢大衣和铜色细节。" : "");
  const [batches, setBatches] = useState<Batch[]>(() => seeded ? [makeBatch(1, 4)] : []);
  const [selected, setSelected] = useState<string | null>(seeded ? "1-1" : null);
  const [avatar, setAvatar] = useState<number | null>(null);
  const [runningCount, setRunningCount] = useState<number | null>(null);
  const [error, setError] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const failNext = useRef(scenario === "error");
  const model = models[modelIndex];
  const running = runningCount !== null;
  const pictureCount = batches.reduce((total, batch) => total + batch.candidates.length, 0);
  const candidate = batches.flatMap(batch => batch.candidates).find(item => item.id === selected);
  const hasDraft = Boolean(instruction || batches.length || running || error || modelIndex !== 0 || count !== 1);

  useEffect(() => {
    applyThemeId(dark ? "night" : "paper", dark ? "dark" : "light");
    return () => applyThemeId("paper", "light");
  }, [dark]);

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (open && !element.open) {
      element.showModal();
      title.current?.focus({ preventScroll: true });
    }
    if (!open && element.open) {
      element.close();
      opener.current?.focus();
    }
  }, [open]);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  function generate() {
    if (running) return;
    setRunningCount(count);
    setError(false);
    timer.current = window.setTimeout(() => {
      setRunningCount(null);
      if (failNext.current) {
        failNext.current = false;
        setError(true);
        return;
      }
      setBatches(previous => [makeBatch((previous[0]?.id ?? 0) + 1, count), ...previous]);
    }, 750);
  }

  function confirm() {
    if (!candidate || running) return;
    setAvatar(candidate.portrait);
    setBatches([]);
    setSelected(null);
    setInstruction("");
    setModelIndex(0);
    setCount(1);
    setError(false);
    setOpen(false);
  }

  function toggleTheme() {
    setDark(value => !value);
  }

  return (
    <div className="la-workspace">
      <header className="la-workspace-bar">
        <span><BookOpen size={16} /> 知识库 <ChevronRight size={13} /> 人物 <ChevronRight size={13} /> {entryName}</span>
        <button className="la-icon" onClick={toggleTheme} aria-label={dark ? "切换浅色" : "切换深色"}>
          {dark ? <Sun size={17} /> : <Moon size={17} />}
        </button>
      </header>
      <main className="la-entry">
        <div className="la-entry-heading">
          <div className="la-entry-avatar">{avatar === null ? "岚" : <Portrait index={avatar} />}</div>
          <div>
            <h1>{entryName}</h1>
            <p>雾湾灯塔守塔人</p>
          </div>
          <button className="la-button" ref={opener} onClick={() => setOpen(true)}>
            <Sparkles size={15} /> {hasDraft ? "继续生成头像" : "生成头像"}
          </button>
        </div>
        <div className="la-entry-columns">
          <section><h2>主条目</h2><p>{entrySummary}</p></section>
          <section><h2>特征</h2><p>外貌与衣着</p><p>随身物件</p></section>
          <section><h2>配图</h2>{referenceLabels.map(label => <p key={label}>{label}</p>)}</section>
        </div>
        <p className="la-page-status" role="status">{avatar !== null && "已更新条目头像"}</p>
      </main>

      <dialog
        ref={dialog}
        className="la-dialog"
        aria-labelledby="la-modal-title"
        onCancel={event => { event.preventDefault(); setOpen(false); }}
      >
        <header className="la-dialog-head">
          <div>
            <div className="la-kicker"><Sparkles size={14} /> 知识库 <span>/</span> 人物</div>
            <h2 id="la-modal-title" ref={title} tabIndex={-1}>生成头像 <span>· {entryName}</span></h2>
            <p>仅使用本条目内容与下方的补充要求</p>
          </div>
          <div className="la-dialog-tools">
            <button className="la-icon" aria-label={dark ? "切换浅色" : "切换深色"} onClick={toggleTheme}>
              {dark ? <Sun size={17} /> : <Moon size={17} />}
            </button>
            <button className="la-icon" aria-label="关闭并保留草稿" onClick={() => setOpen(false)}><X size={20} /></button>
          </div>
        </header>

        <div className="la-dialog-body">
          <section className="la-controls" aria-label="生成设置">
            <div className="la-field">
              <label htmlFor="la-model">生图模型</label>
              <select id="la-model" value={modelIndex} onChange={event => setModelIndex(Number(event.target.value))}>
                {models.map(({ name }, index) => <option key={name} value={index}>{name}</option>)}
              </select>
            </div>

            <details className="la-sources">
              <summary>查看取材 <small>3 份文字 · {model.references ? "2 张参考图" : "仅文字"}</small></summary>
              <div className="la-source-details">
                <p>主条目 · 外貌与衣着 · 随身物件</p>
                <p>{entrySummary}</p>
                {model.references ? (
                  <ul aria-label="将发送的参考图">
                    {referenceLabels.map((label, index) => (
                      <li key={label}><Portrait index={index + 2} /><span>{label}</span></li>
                    ))}
                  </ul>
                ) : (
                  <p>当前模型仅接收文字，本条目的 2 张参考图将跳过。</p>
                )}
              </div>
            </details>

            <div className="la-field">
              <label htmlFor="la-instruction">补充要求 <small>选填</small></label>
              <textarea id="la-instruction" value={instruction} onChange={event => setInstruction(event.target.value)}
                placeholder="例如：侧脸、柔和光线、手绘风格" rows={3} />
              <div className="la-shots" aria-label="插入常用构图">
                {shots.map(shot => (
                  <button key={shot} className="la-button la-chip" onClick={() => {
                    setInstruction(previous => previous.trimEnd() ? `${previous.trimEnd()}\n${shot}` : shot);
                    document.getElementById("la-instruction")?.focus();
                  }}>{shot}</button>
                ))}
              </div>
            </div>

            <fieldset className="la-count">
              <legend>每批张数</legend>
              <div>
                {[1, 2, 3, 4].map(amount => (
                  <label key={amount}>
                    <input type="radio" name="la-count" checked={count === amount} onChange={() => setCount(amount)} />
                    <span>{amount}</span>
                  </label>
                ))}
              </div>
            </fieldset>
            <button className="la-button la-generate" onClick={generate} disabled={running}>
              <Sparkles size={15} /> {running ? "正在生成…" : batches.length ? `再生成 ${count} 张` : `生成 ${count} 张`}
            </button>
          </section>

          <section className="la-results" aria-labelledby="la-results-title">
            <header>
              <h3 id="la-results-title">候选图片</h3>
              <span aria-live="polite">{batches.length} 批 · {pictureCount} 张</span>
            </header>
            {error && <p className="la-error" role="alert">这批生成失败。可以重试，已有候选仍保留。</p>}
            {running && <p className="la-progress" role="status">正在生成 {runningCount} 张图片，可以稍后回来查看。</p>}
            {!batches.length && !running && (
              <div className="la-empty"><ImageIcon size={30} strokeWidth={1.25} /><p>生成后可在这里挑选头像</p></div>
            )}
            {batches.map(batch => (
              <fieldset className="la-batch" key={batch.id}>
                <legend>第 {batch.id} 批 <span>· {batch.candidates.length} 张</span></legend>
                <div className="la-grid">
                  {batch.candidates.map((item, index) => (
                    <label className="la-candidate" key={item.id}>
                      <input type="radio" name="la-candidate" checked={selected === item.id} onChange={() => setSelected(item.id)}
                        aria-label={`第 ${batch.id} 批第 ${index + 1} 张，${portraitDescriptions[item.portrait]}`} />
                      <span className="la-candidate-image">
                        <Portrait index={item.portrait} />
                        {selected === item.id && <span className="la-selected-mark"><Check size={14} strokeWidth={2.5} /></span>}
                      </span>
                      <span className="la-candidate-caption">{portraitDescriptions[item.portrait]}{selected === item.id && <span>已选</span>}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
            ))}
          </section>
        </div>

        <footer className="la-dialog-foot">
          <p>交互原型 <span>·</span> 使用示例图片</p>
          <div>
            <button className="la-button" onClick={() => setOpen(false)}>稍后继续</button>
            <button className="la-button la-primary" onClick={confirm} disabled={!candidate || running}>
              <Check size={15} /> 设为头像
            </button>
          </div>
        </footer>
      </dialog>
    </div>
  );
}
