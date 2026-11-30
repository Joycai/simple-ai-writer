import { useEffect, useRef, useState } from "react";
import { BookOpen, Check, ChevronRight, Image as ImageIcon, Moon, Sparkles, Sun, Wand2, X, ZoomIn } from "lucide-react";
import { applyThemeId } from "../../src/lib/theme/scheme";
import avatarStyles from "../../src/components/lore/ai/LoreAvatarModal.module.css";
import galleryStyles from "../../src/components/ai/ImageGenModal.module.css";
import portraitSheet from "./assets/lore-avatar-portraits.jpg";
import "./lore-avatar.css";
import "./lore-image-generation.css";

type Mode = "gallery" | "avatar";
type Candidate = { id: string; image: number };
type Batch = { id: number; candidates: Candidate[]; source?: Candidate; instruction?: string; regenerated?: boolean; calibrated?: boolean };
type Draft = {
  model: "reference" | "text";
  facets: string[];
  references: string[];
  direction: string;
  prompt: string;
  count: number;
  aspect: string;
  quality: string;
  resolution: string;
  style: string;
  negative: string;
  batches: Batch[];
  selected: string | null;
  edits: Record<string, string>;
  descriptions: Record<string, string>;
  running: string;
  error: boolean;
};
type SavedImage = { id: string; image: number; description: string };

const entryName = "温岚";
const entrySummary = "雾湾灯塔的守塔人。齐颌黑发，穿旧蓝呢大衣，常带一盏铜提灯。";
const facets = [
  { name: "外貌与衣着", text: "齐颌黑发，旧蓝呢大衣的领口有擦白的折痕。" },
  { name: "随身物件", text: "铜提灯透出微弱的暖光，灯罩边缘有一圈盐霜。" },
  { name: "值夜巡查", text: "涨潮之前沿礁石巡查，海风把大衣吹向身后。" },
];
const references = ["外套与铜提灯", "守塔人侧影"];
const captions = ["海风里的近景", "雾中的侧脸", "提灯巡查", "灯塔里的回眸"];
const titles = { gallery: "生成配图", avatar: "生成头像" };

function makeBatch(id: number, count: number, offset: number): Batch {
  return {
    id,
    candidates: Array.from({ length: count }, (_, index) => ({
      id: `${id}-${index + 1}`,
      image: (offset + index) % captions.length,
    })),
  };
}

function makeDraft(mode: Mode, seeded = false): Draft {
  return {
    model: "reference",
    facets: [],
    references: [...references],
    direction: seeded ? "海雾将散时，温岚提灯沿着礁石巡查。" : "",
    prompt: "",
    count: seeded ? 3 : 1,
    aspect: mode === "gallery" ? "3:4" : "1:1",
    quality: "默认",
    resolution: "默认",
    style: "",
    negative: "",
    batches: seeded ? [makeBatch(1, 3, 0)] : [],
    selected: seeded ? "1-2" : null,
    edits: {},
    descriptions: {},
    running: "",
    error: false,
  };
}

function SampleImage({ index }: { index: number }) {
  return <span className={`la-portrait la-portrait-${index}`}><img src={portraitSheet} alt="" draggable={false} /></span>;
}

function toggle(items: string[], value: string) {
  return items.includes(value) ? items.filter(item => item !== value) : [...items, value];
}

export function LoreImageGenerationReview() {
  const params = new URLSearchParams(location.search);
  const scenario = params.get("state");
  const initialMode = params.get("mode") === "avatar" ? "avatar" : "gallery";
  const [mode, setMode] = useState<Mode>(initialMode);
  const [open, setOpen] = useState(true);
  const [dark, setDark] = useState(params.get("theme") === "dark");
  const [drafts, setDrafts] = useState(() => ({
    gallery: makeDraft("gallery", initialMode === "gallery" && !scenario),
    avatar: makeDraft("avatar", initialMode === "avatar" && !scenario),
  }));
  const [avatar, setAvatar] = useState<number | null>(null);
  const [gallery, setGallery] = useState<SavedImage[]>([]);
  const [notice, setNotice] = useState("");
  const [zoom, setZoom] = useState<Candidate | null>(null);
  const [replacing, setReplacing] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const preview = useRef<HTMLDialogElement>(null);
  const previewOpener = useRef<HTMLButtonElement>(null);
  const promptDetails = useRef<HTMLDetailsElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const openers = useRef<Record<Mode, HTMLButtonElement | null>>({ gallery: null, avatar: null });
  const timers = useRef<Partial<Record<Mode, number>>>({});
  const failNext = useRef(scenario === "error");
  const draft = drafts[mode];
  const isGallery = mode === "gallery";
  const selected = draft.batches.flatMap(batch => batch.candidates).find(item => item.id === draft.selected);
  const selectedCaption = selected && captions[selected.image];
  const alreadySaved = gallery.some(item => item.id === selected?.id);
  const edit = selected ? draft.edits[selected.id] ?? "" : "";
  const description = selected ? draft.descriptions[selected.id] ?? "" : "";
  const pictureCount = draft.batches.reduce((total, batch) => total + batch.candidates.length, 0);
  const referenceCount = draft.model === "reference" ? draft.references.length : 0;
  const textCount = 1 + (isGallery ? draft.facets.length : facets.length);

  useEffect(() => {
    applyThemeId(dark ? "night" : "paper", dark ? "dark" : "light");
    return () => applyThemeId("paper", "light");
  }, [dark]);

  useEffect(() => {
    if (!dialog.current) return;
    if (open && !dialog.current.open) {
      dialog.current.showModal();
      title.current?.focus({ preventScroll: true });
    }
    if (!open && dialog.current.open) {
      dialog.current.close();
      openers.current[mode]?.focus();
    }
  }, [mode, open]);

  useEffect(() => {
    if (zoom && !preview.current?.open) preview.current?.showModal();
    if (!zoom && preview.current?.open) {
      preview.current.close();
      previewOpener.current?.focus({ preventScroll: true });
    }
  }, [zoom]);

  useEffect(() => {
    const pending = timers.current;
    return () => Object.values(pending).forEach(window.clearTimeout);
  }, []);

  function update(target: Mode, patch: Partial<Draft> | ((previous: Draft) => Partial<Draft>)) {
    setDrafts(previous => ({
      ...previous,
      [target]: { ...previous[target], ...(typeof patch === "function" ? patch(previous[target]) : patch) },
    }));
  }

  function show(target: Mode) {
    setMode(target);
    setNotice("");
    setReplacing(false);
    setOpen(true);
  }

  function close() {
    setReplacing(false);
    setOpen(false);
  }

  function hasDraft(target: Mode) {
    const value = drafts[target];
    return Boolean(value.direction || value.prompt || value.batches.length || value.running || value.facets.length);
  }

  function buildPrompt() {
    const details = facets.filter(facet => draft.facets.includes(facet.name)).map(facet => facet.text);
    if (promptDetails.current) promptDetails.current.open = true;
    update(mode, { prompt: [draft.direction.trim() || `画出雾湾灯塔的守塔人${entryName}。`, entrySummary, ...details].join("\n") });
  }

  function generate(kind: "new" | "edit" | "calibrate") {
    if (draft.running || timers.current[mode] !== undefined) return;
    const source = kind === "edit" ? selected : undefined;
    if (kind === "edit" && (!source || !edit.trim())) return;
    const target = mode;
    const amount = source || kind === "calibrate" ? 1 : draft.count;
    const regenerated = Boolean(source && draft.model === "text");
    const willFail = failNext.current;
    failNext.current = false;
    update(target, {
      running: kind === "calibrate" ? "正在校准候选图片…" :
        source ? (regenerated ? "正在按要求重新生成…" : "正在修改所选图片…") : `正在生成 ${amount} 张图片…`,
      error: false,
    });
    setNotice("");
    timers.current[target] = window.setTimeout(() => {
      delete timers.current[target];
      update(target, previous => {
        if (willFail) return { running: "", error: true };
        const id = (previous.batches[0]?.id ?? 0) + 1;
        const batch = makeBatch(id, amount, source ? source.image + 1 : id - 1);
        return {
          running: "",
          batches: [{ ...batch, source, instruction: source ? edit.trim() : undefined, regenerated, calibrated: kind === "calibrate" }, ...previous.batches],
          edits: source ? { ...previous.edits, [source.id]: "" } : previous.edits,
        };
      });
    }, 850);
  }

  function save(asAvatar: boolean) {
    if (!selected || draft.running) return;
    if (asAvatar && avatar !== null && !replacing) {
      setReplacing(true);
      return;
    }
    if (isGallery && !alreadySaved) {
      const note = description.trim() || `${entryName} · ${selectedCaption}。`;
      setGallery(previous => [...previous, { id: selected.id, image: selected.image, description: note }]);
    }
    if (asAvatar) {
      setAvatar(selected.image);
      if (!isGallery) setDrafts(previous => ({ ...previous, avatar: makeDraft("avatar") }));
      setNotice(isGallery ? "已存入图集并更新头像" : "已更新头像");
      close();
    } else {
      setNotice("已存入图集");
    }
  }

  return (
    <div className="lig-workspace">
      <header className="la-workspace-bar">
        <span><BookOpen size={16} /> 知识库 <ChevronRight size={13} /> 人物 <ChevronRight size={13} /> {entryName}</span>
        <button className="la-icon" aria-label={dark ? "切换浅色" : "切换深色"} onClick={() => setDark(!dark)}>
          {dark ? <Sun size={17} /> : <Moon size={17} />}
        </button>
      </header>
      <main className="la-entry">
        <div className="la-entry-heading">
          <div className="la-entry-avatar">{avatar === null ? "岚" : <SampleImage index={avatar} />}</div>
          <div><h1>{entryName}</h1><p>雾湾灯塔守塔人</p></div>
          <button className="la-button" ref={element => { openers.current.avatar = element; }} onClick={() => show("avatar")}>
            <Sparkles size={15} /> {hasDraft("avatar") ? "继续生成头像" : "生成头像"}
          </button>
        </div>
        <div className="la-entry-columns">
          <section><h2>主条目</h2><p>{entrySummary}</p></section>
          <section><h2>特征</h2>{facets.map(facet => <p key={facet.name}>{facet.name}</p>)}</section>
          <section>
            <header className="lig-gallery-head">
              <h2>配图 <small>{gallery.length + references.length}</small></h2>
              <button className="la-button la-chip" ref={element => { openers.current.gallery = element; }} onClick={() => show("gallery")}>
                <Sparkles size={13} /> AI 生成{hasDraft("gallery") && <span className="lig-draft-label">有草稿</span>}
              </button>
            </header>
            {gallery.map(item => <div className="lig-saved-image" key={item.id}><SampleImage index={item.image} /><p>{item.description}</p></div>)}
            {references.map(reference => <p key={reference}>{reference}</p>)}
          </section>
        </div>
        <p className="la-page-status" role="status">{!open && notice}</p>
      </main>

      <dialog ref={dialog} className="la-dialog lig-dialog" aria-labelledby="lig-title" onCancel={event => {
        event.preventDefault();
        if (zoom) setZoom(null);
        else close();
      }}>
        <header className="la-dialog-head">
          <div>
            <div className="la-kicker"><Sparkles size={14} /> 知识库 <span>/</span> 人物</div>
            <h2 id="lig-title" ref={title} tabIndex={-1}>{titles[mode]} <span>· {entryName}</span></h2>
            <p>{isGallery ? "从本条目取材，选中的图片可存入图集。" : "方形头像构图，选中的图片可用于条目头像。"}</p>
          </div>
          <div className="la-dialog-tools">
            <button className={avatarStyles.closeButton} aria-label={dark ? "切换浅色" : "切换深色"} onClick={() => setDark(!dark)}>
              {dark ? <Sun size={17} /> : <Moon size={17} />}
            </button>
            <button className={avatarStyles.closeButton} aria-label="关闭并保留草稿" onClick={close}><X size={20} /></button>
          </div>
        </header>

        <div className="la-dialog-body lig-body" key={mode}>
          <section className="lig-controls" aria-label="出图设置">
            <div className="la-controls lig-form">
              <fieldset className="lig-fieldset">
                <legend>出图模型</legend>
                <div className="lig-options">
                  <label><input type="radio" name="lig-model" checked={draft.model === "reference"} onChange={() => update(mode, { model: "reference" })} /> 海图 · 支持参考图</label>
                  <label><input type="radio" name="lig-model" checked={draft.model === "text"} onChange={() => update(mode, { model: "text" })} /> 纸墨 · 仅文字</label>
                </div>
              </fieldset>

              <details className="la-sources lig-sources" open={isGallery || undefined}>
                <summary>取材 <small>{textCount} 份文字 · {referenceCount} 张参考图</small></summary>
                <div className="la-source-details">
                  <p>主条目 · 概要与正文</p>
                  {isGallery ? (
                    <fieldset className="lig-fieldset">
                      <legend>参考特征</legend>
                      <div className="lig-checks">{facets.map(facet => (
                        <label key={facet.name}><input type="checkbox" checked={draft.facets.includes(facet.name)}
                          onChange={() => update(mode, { facets: toggle(draft.facets, facet.name) })} /> {facet.name}</label>
                      ))}</div>
                    </fieldset>
                  ) : <p>{facets.map(facet => facet.name).join(" · ")}</p>}
                  {draft.model === "reference" ? (
                    <details className="lig-source-images">
                      <summary>发送参考图 · {referenceCount} 张</summary>
                      <div className="lig-checks lig-references">{references.map((reference, index) => (
                        <label key={reference}><input type="checkbox" checked={draft.references.includes(reference)}
                          onChange={() => update(mode, { references: toggle(draft.references, reference) })} />
                          <SampleImage index={index + 2} /> {reference}</label>
                      ))}</div>
                    </details>
                  ) : <p>当前模型仅接收文字，参考图跳过。</p>}
                </div>
              </details>

              <div className={avatarStyles.field}>
                <div className="lig-direction-head">
                  <label className={avatarStyles.labelRow} htmlFor="lig-direction">
                    <span className={avatarStyles.label}>{isGallery ? "画什么" : "补充要求"}</span> <small>选填</small>
                  </label>
                  {isGallery && (
                    <button className={`${avatarStyles.later} lig-fit`} onClick={buildPrompt} disabled={Boolean(draft.running)}>
                      <Wand2 size={14} /> 生成提示词
                    </button>
                  )}
                </div>
                <textarea id="lig-direction" value={draft.direction} rows={2}
                  placeholder={isGallery ? "例如：海雾里，侧身提灯走向礁石" : "例如：侧脸、柔和光线、手绘风格"}
                  onChange={event => update(mode, { direction: event.target.value })} />
                {isGallery ? (
                  <details ref={promptDetails} className="la-sources lig-prompt" open={draft.prompt ? true : undefined}>
                    <summary>编辑提示词</summary>
                    <div className="la-source-details">
                      <small>提示词模型 · 文稿（示例）</small>
                      <textarea aria-label="编辑提示词" rows={3} placeholder="可直接填写提示词"
                        value={draft.prompt} onChange={event => update(mode, { prompt: event.target.value })} />
                    </div>
                  </details>
                ) : (
                  <div className={avatarStyles.chips}>{["头像", "全身照", "图标"].map(shot => (
                    <button key={shot}
                      onClick={() => update(mode, { direction: [draft.direction.trim(), shot].filter(Boolean).join("\n") })}>{shot}</button>
                  ))}</div>
                )}
              </div>

              {isGallery && (
                <details className="la-sources lig-advanced">
                  <summary>出图设置 <small>{draft.aspect} · {draft.quality === "默认" ? "默认质量" : draft.quality + "质量"}</small></summary>
                  <div className="la-source-details">
                    <fieldset className="lig-fieldset"><legend>画幅</legend><div className="lig-options lig-ratios">
                      {["1:1", "3:4", "16:9"].map(aspect => <label key={aspect}><input type="radio" name="lig-aspect"
                        checked={draft.aspect === aspect} onChange={() => update(mode, { aspect })} /> {aspect}</label>)}
                    </div></fieldset>
                    {draft.model === "reference" && (
                      <>
                        <fieldset className="lig-fieldset"><legend>分辨率</legend><div className="lig-options lig-ratios">
                          {["默认", "1K", "2K"].map(resolution => <label key={resolution}><input type="radio" name="lig-resolution"
                            checked={draft.resolution === resolution} onChange={() => update(mode, { resolution })} /> {resolution}</label>)}
                        </div></fieldset>
                        <fieldset className="lig-fieldset"><legend>质量</legend><div className="lig-options lig-ratios">
                          {["默认", "标准", "高"].map(quality => <label key={quality}><input type="radio" name="lig-quality"
                            checked={draft.quality === quality} onChange={() => update(mode, { quality })} /> {quality}</label>)}
                        </div></fieldset>
                      </>
                    )}
                    <label className="lig-input-label">画风<input className={galleryStyles.input} value={draft.style} onChange={event => update(mode, { style: event.target.value })} /></label>
                    <label className="lig-input-label">排除<input className={galleryStyles.input} value={draft.negative} onChange={event => update(mode, { negative: event.target.value })} /></label>
                    <button className={`${avatarStyles.later} lig-fit`} disabled={Boolean(draft.running)} onClick={() => generate("calibrate")}>开始校准 · Beta</button>
                  </div>
                </details>
              )}

            </div>
            <div className="lig-generate-area">
              <fieldset className={`${avatarStyles.countField} lig-count`}>
                <legend className={avatarStyles.label}>每批张数</legend>
                <div className={avatarStyles.segmented}>{[1, 2, 3, 4].map(amount => (
                  <label key={amount}><input type="radio" name="lig-count" checked={draft.count === amount}
                    onChange={() => update(mode, { count: amount })} /><span>{amount}</span></label>
                ))}</div>
              </fieldset>
              <button className={`${avatarStyles.generate} lig-generate`} onClick={() => generate("new")} disabled={Boolean(draft.running)}>
                <Sparkles size={15} /> {draft.running ? "生成中…" : `${draft.batches.length ? "再生成" : "生成"} ${draft.count} 张`}
              </button>
            </div>
          </section>

          <section className="la-results lig-results" aria-labelledby="lig-results-title">
            <header><h3 id="lig-results-title">候选图片</h3><span aria-live="polite">{draft.batches.length} 批 · {pictureCount} 张</span></header>
            {draft.error && <p className="la-error" role="alert">这批生成失败，可以重试。已有候选已保留。</p>}
            {draft.running && <p className="la-progress" role="status">{draft.running} 关闭后可以回来查看。</p>}
            {!draft.batches.length && !draft.running && (
              <div className="la-empty"><ImageIcon size={30} strokeWidth={1.25} /><p>生成后可在这里挑选{isGallery ? "配图" : "头像"}</p></div>
            )}
            {draft.batches.map(batch => (
              <fieldset className="la-batch" key={batch.id}>
                <legend>第 {batch.id} 批 <span>· {batch.candidates.length} 张</span></legend>
                {batch.source && (
                  <div className="lig-branch"><SampleImage index={batch.source.image} />
                    <span>{batch.regenerated ? "参照要求重新生成" : "基于此图修改"} · {captions[batch.source.image]}<small>{batch.instruction}</small></span>
                  </div>
                )}
                {batch.calibrated && <p className="lig-calibration">校准完成 · 已保留最佳一轮</p>}
                <div className="la-grid lig-grid">
                  {batch.candidates.map(item => {
                    const saved = isGallery && gallery.some(image => image.id === item.id);
                    const active = draft.selected === item.id;
                    return (
                      <div className="lig-tile" key={item.id}>
                        <button className="lig-tile-select" aria-pressed={active} aria-label={`第 ${batch.id} 批 · ${captions[item.image]}`}
                          onClick={() => { update(mode, { selected: item.id }); setNotice(""); setReplacing(false); }}>
                          <span className="la-candidate-image"><SampleImage index={item.image} />
                            {active && <span className="la-selected-mark"><Check size={14} strokeWidth={2.5} /></span>}
                          </span>
                        </button>
                        <button className="la-icon lig-zoom" aria-label={`放大 ${captions[item.image]}`} onClick={event => {
                          previewOpener.current = event.currentTarget;
                          setZoom(item);
                        }}><ZoomIn size={15} /></button>
                        <p className="la-candidate-caption">{captions[item.image]}{saved && <span>已存入图集</span>}</p>
                      </div>
                    );
                  })}
                </div>
              </fieldset>
            ))}

            {isGallery && selected && (
              <section className="lig-selection" aria-label="所选配图">
                <div className="lig-selection-head">
                  <SampleImage index={selected.image} />
                  <div><h4>{selectedCaption}</h4><small>{alreadySaved ? "已存入图集" : "当前选中"}</small></div>
                </div>
                <label className="lig-input-label" htmlFor="lig-edit">继续改图</label>
                <div className="lig-edit-row">
                  <input className={galleryStyles.input} id="lig-edit" value={edit} placeholder="例如：提灯的光再暖一些"
                    onChange={event => update(mode, { edits: { ...draft.edits, [selected.id]: event.target.value } })} />
                  <button className={avatarStyles.later} disabled={Boolean(draft.running) || !edit.trim()} onClick={() => generate("edit")}>
                    {draft.model === "text" ? "按要求重新生成" : "基于此图修改"}
                  </button>
                </div>
                {!alreadySaved && <label className="lig-input-label" htmlFor="lig-description">配图描述
                  <input className={galleryStyles.input} id="lig-description" value={description} placeholder="选填 · 留空则自动描述"
                    onChange={event => update(mode, { descriptions: { ...draft.descriptions, [selected.id]: event.target.value } })} />
                </label>}
              </section>
            )}
          </section>
        </div>

        <footer className="la-dialog-foot lig-footer">
          <div className="lig-footer-info">
            {selected && <SampleImage index={selected.image} />}
            <div>
              <p role="status">{replacing ? "确认替换当前头像？" : notice || (selectedCaption ? `已选 · ${selectedCaption}` : "关闭后可恢复草稿")}</p>
              <small>交互原型 · 模拟生成及保存</small>
            </div>
          </div>
          <div className="lig-actions">
            {replacing ? (
              <>
                <button className={avatarStyles.later} onClick={() => setReplacing(false)}>取消</button>
                <button className={`${avatarStyles.apply} lig-primary`} onClick={() => save(true)}>确认替换</button>
              </>
            ) : (
              <>
                <button className={avatarStyles.later} onClick={close}>稍后继续</button>
                {isGallery && <button className={avatarStyles.later} disabled={!selected || Boolean(draft.running)} onClick={() => save(true)}>
                  {alreadySaved ? "设为头像" : "存入图集并设为头像"}
                </button>}
                <button className={`${avatarStyles.apply} lig-primary`} disabled={!selected || Boolean(draft.running) || (isGallery && alreadySaved)}
                  onClick={() => save(!isGallery)}><Check size={15} />
                  {isGallery ? (alreadySaved ? "已存入图集" : "存入图集") : avatar === null ? "设为头像" : "替换头像"}
                </button>
              </>
            )}
          </div>
        </footer>
      </dialog>

      <dialog ref={preview} className="lig-preview" aria-label="候选图片预览"
        onCancel={event => { event.preventDefault(); event.stopPropagation(); setZoom(null); }}
        onKeyDown={event => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          event.stopPropagation();
          setZoom(null);
        }}>
        {zoom && <>
          <header><h2>{captions[zoom.image]}</h2><button className={avatarStyles.closeButton} aria-label="关闭预览" onClick={() => setZoom(null)}><X size={20} /></button></header>
          <SampleImage index={zoom.image} />
        </>}
      </dialog>
    </div>
  );
}
