import type { ReactNode } from "react";
import { AudioLines, FileText, Image, Languages, ScanSearch, Sparkles } from "lucide-react";
import type { ModelGroupSurface } from "./modelGroupFixtures";
import "./model-group-surfaces.css";

interface SurfaceProps {
  surface: ModelGroupSurface;
  picker: ReactNode;
  scenario: ReactNode;
  activity: ReactNode;
  action: ReactNode;
  result: ReactNode;
}

const manuscript = [
  "夜里起了薄雾，候车室的灯一盏盏熄下去。她隔着窗看见站台的长椅，椅面上积着雨水。",
  "就在几分钟前，今天的最后一班列车已经从站里开走了。那座挂在旧月台上方的钟，在夜色里还亮着。",
];

export function ModelGroupSurfaces({ surface, picker, scenario, activity, action, result }: SurfaceProps) {
  const output = <div className="mg-surface-output">{activity}{result}</div>;
  const rewrite = surface.id === "rewrite";

  return (
    <div className="mg-surface-review">
      <div className="mg-surface-scenario">{scenario}</div>

      {surface.id === "assistant" ? (
        <section className="mg-surface-window mg-surface-assistant" aria-label={surface.label}>
          <div className="mg-surface-manuscript">
            <header className="mg-surface-document-head"><FileText size={14} aria-hidden="true" />旧车站.md</header>
            <article className="mg-surface-paper">
              <h3>旧车站</h3>
              {manuscript.map((paragraph) => <p key={paragraph}>{paragraph}</p>)}
            </article>
          </div>
          <div className="mg-surface-chat">
            <header className="mg-surface-app-head">
              <strong>AI 助手</strong>
              <div className="mg-surface-picker">{picker}</div>
            </header>
            <div className="mg-surface-tabstrip"><span>对话助手</span></div>
            <div className="mg-surface-thread">
              <div className="mg-surface-turn">
                <span>你</span>
                <p>先帮我看一眼《旧车站》的开头。</p>
              </div>
              <div className="mg-surface-turn">
                <span>助手</span>
                <p>开头用雾和雨水铺陈，最后停在月台的钟上。这只钟可以成为下一段的线索。</p>
              </div>
              {output}
            </div>
            <div className="mg-surface-composer">
              <p>{surface.prompt}</p>
              {action}
            </div>
          </div>
        </section>
      ) : surface.id === "continue" || rewrite ? (
        <section className="mg-surface-window" aria-label={surface.label}>
          <header className="mg-surface-app-head">
            <strong>AI 助手 <span>生成</span></strong>
            <div className="mg-surface-picker">{picker}</div>
          </header>
          <div className="mg-surface-work-columns">
            <div className="mg-surface-task-controls">
              <div className="mg-surface-task-name"><small>当前任务</small><h3>{surface.label}</h3></div>
              <div className="mg-surface-task-details">
                <div className="mg-surface-field-label">{rewrite ? "已选文字" : "续写位置"}</div>
                {rewrite ? (
                  <blockquote>{manuscript[1]}</blockquote>
                ) : (
                  <p className="mg-surface-document-chip"><FileText size={14} aria-hidden="true" />旧车站.md <span>文末</span></p>
                )}
                <div className="mg-surface-field-label">{rewrite ? "任务要求" : "写作方向"}</div>
                <p className="mg-surface-prompt">{surface.prompt}</p>
              </div>
              <div className="mg-surface-task-actions">{action}</div>
            </div>
            <div className="mg-surface-work-result">
              <header className="mg-surface-result-head">生成结果</header>
              {activity || result ? output : <p className="mg-surface-idle">运行{surface.label}后，结果会出现在这里。</p>}
            </div>
          </div>
        </section>
      ) : surface.id === "roleplay" ? (
        <section className="mg-surface-window mg-surface-roleplay" aria-label={surface.label}>
          <aside className="mg-surface-roster" aria-label="花名册">
            <header>花名册</header>
            <div className="mg-surface-roster-row"><span className="mg-surface-narrator" aria-hidden="true" />旁白</div>
            <div className="mg-surface-roster-row mg-surface-roster-active"><span className="mg-surface-avatar" aria-hidden="true">值</span>值班员</div>
          </aside>
          <div className="mg-surface-script">
            <header className="mg-surface-app-head">
              <strong>值班员</strong>
              <div className="mg-surface-picker"><span>本角色</span>{picker}</div>
            </header>
            <div className="mg-surface-scene">
              <p className="mg-surface-scene-caption">旧站候车室</p>
              <div className="mg-surface-turn mg-surface-script-author"><span>你</span><p>「旧月台还开放吗？」</p></div>
              <div className="mg-surface-turn mg-surface-script-character"><span>值班员</span><p><em>他的声音从值班室里传来。</em>「门还没锁。你自己过去看看。」</p></div>
              {output}
            </div>
            <div className="mg-surface-composer mg-surface-role-composer">
              <p>{surface.prompt}</p>
              {action}
            </div>
          </div>
        </section>
      ) : (
        <section className="mg-surface-window mg-surface-generic" aria-label={surface.label}>
          <header className="mg-surface-app-head">
            <strong>{surface.label}</strong>
            <span>{surface.location}</span>
          </header>
          <div className="mg-surface-work-columns">
            <div className="mg-surface-task-controls">
              <div className="mg-surface-generic-prompt"><TaskIcon capability={surface.capability} /><p>{surface.prompt}</p></div>
              <div className="mg-surface-model-field">
                <span>{surface.id === "consistency" ? "全局模型" : "模型"}</span>
                <div className="mg-surface-picker">{picker}</div>
              </div>
              <div className="mg-surface-task-actions">{action}</div>
            </div>
            <div className="mg-surface-work-result">
              <header className="mg-surface-result-head">运行结果</header>
              {activity || result ? output : <p className="mg-surface-idle">运行后可查看实际使用的模型。</p>}
            </div>
          </div>
        </section>
      )}
    </div>
  );
}

function TaskIcon({ capability }: { capability: ModelGroupSurface["capability"] }) {
  const icons = { chat: Sparkles, vision: ScanSearch, image: Image, translation: Languages, transcription: AudioLines, embedding: ScanSearch, rerank: ScanSearch };
  const Icon = icons[capability] ?? Sparkles;
  return <Icon size={16} aria-hidden="true" />;
}
