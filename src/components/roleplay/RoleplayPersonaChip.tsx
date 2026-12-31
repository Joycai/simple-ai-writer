import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown } from "lucide-react";
import { useRoleplayStore } from "../../stores/roleplayStore";
import { useLoreStore } from "../../stores/loreStore";
import type { AuthorPersona, RoleplayAgent } from "../../lib/roleplay/model";
import styles from "./RoleplayChat.module.css";

/**
 * 「我此刻是谁」。
 *
 * 两级：全局一个，每个 agent 可以覆盖——作者不一定用同一个身份面对所有角色，
 * 对甲是「桐谷萤」，对乙可能是「一个陌生人」。`runJob` 一直读的就是
 * `agent.authorPersona ?? 全局`，这里只是把入口补上。
 *
 * 菜单顶部先选**作用域**再选人，而不是让两级挤在一张列表里：「这一次改的是
 * 谁」是作者按下之前必须知道的事，事后从高亮上反推太晚了。
 */
export function RoleplayPersonaChip({ agent }: { agent: RoleplayAgent }) {
  const { t } = useTranslation();
  const authorPersona = useRoleplayStore((s) => s.authorPersona);
  const setAuthorPersona = useRoleplayStore((s) => s.setAuthorPersona);
  const setAgentPersona = useRoleplayStore((s) => s.setAgentPersona);
  const loreIndex = useLoreStore((s) => s.index);
  const [open, setOpen] = useState(false);
  const overridden = agent.authorPersona !== null;
  const [scopeAgent, setScopeAgent] = useState(overridden);
  /** 正在写「自定义身份」。菜单换成一个表单，而不是在列表底下再挤一个输入框。 */
  const [custom, setCustom] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [open]);

  // 打开时把作用域重置成当前实际生效的那一档，而不是留着上次的选择。
  // 自定义身份的草稿一并丢掉：留着上一次没确认的半句话，比空着更让人困惑。
  useEffect(() => { if (open) { setScopeAgent(overridden); setCustom(null); } }, [open, overridden]);

  const characters = Object.values(loreIndex).flat();
  /** 实际生效的那一个——和 runJob 的取法必须一致。 */
  const effective = agent.authorPersona ?? authorPersona;
  /** 正在被编辑的那一档（可能不是生效的那一档）。 */
  const editing = scopeAgent ? (agent.authorPersona ?? authorPersona) : authorPersona;

  const nameOf = (p: AuthorPersona) => p.mode === "none"
    ? t("roleplay.persona.none", { defaultValue: "导演" })
    : p.mode === "stranger"
      ? t("roleplay.persona.stranger", { defaultValue: "陌生人" })
      : p.mode === "prompt"
        ? t("roleplay.persona.custom", { defaultValue: "自定义身份" })
        : characters.find((e) => e.dirPath === p.dirPath)?.name
          ?? t("roleplay.persona.none", { defaultValue: "导演" });

  const apply = (p: AuthorPersona) => {
    if (scopeAgent) void setAgentPersona(agent.id, p);
    else void setAuthorPersona(p);
    setOpen(false);
  };

  return (
    <div className={styles.personaWrap} ref={ref}>
      <span className={styles.personaLabel}>{t("roleplay.persona.iam", { defaultValue: "我此刻是" })}</span>
      <button type="button" className={styles.personaChip} onClick={() => setOpen((v) => !v)}>
        {nameOf(effective)}
        {/* 只在被覆盖时出现：没有覆盖是常态，常态不需要标记。 */}
        {overridden && (
          <span className={styles.personaOnly}>
            {t("roleplay.persona.onlyHere", { defaultValue: "仅此角色" })}
          </span>
        )}
        <ChevronDown size={8} strokeWidth={2.6} />
      </button>
      {open && (
        <div className={styles.personaMenu}>
          <div className={styles.personaScope}>
            <button
              type="button"
              className={`${styles.scopeTab} ${!scopeAgent ? styles.scopeTabOn : ""}`}
              onClick={() => setScopeAgent(false)}
            >
              {t("roleplay.persona.scopeAll", { defaultValue: "全部对话" })}
            </button>
            <button
              type="button"
              className={`${styles.scopeTab} ${scopeAgent ? styles.scopeTabOn : ""}`}
              onClick={() => setScopeAgent(true)}
            >
              {t("roleplay.persona.scopeOne", { name: agent.name, defaultValue: `只对 ${agent.name}` })}
            </button>
          </div>
          {custom !== null ? (
            <div className={styles.personaForm}>
              <div className={styles.personaFormLead}>
                {t("roleplay.persona.customLead", {
                  defaultValue: "一句话说清你是谁。知识库里没有这个人时用它。",
                })}
              </div>
              <textarea
                className={styles.personaInput}
                value={custom}
                autoFocus
                placeholder={t("roleplay.persona.customPlaceholder", {
                  defaultValue: "例如：一个刚进城的行脚商，谁也不认识。",
                })}
                onChange={(e) => setCustom(e.target.value)}
                onKeyDown={(e) => {
                  // ⌘/Ctrl+Enter 确认；单独的 Enter 留给换行，身份可能不止一行。
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && custom.trim()) {
                    apply({ mode: "prompt", dirPath: null, prompt: custom.trim() });
                  }
                  if (e.key === "Escape") { e.stopPropagation(); setCustom(null); }
                }}
              />
              <div className={styles.personaFormFoot}>
                <button type="button" className={styles.personaGhost} onClick={() => setCustom(null)}>
                  {t("common.cancel", { defaultValue: "取消" })}
                </button>
                <button
                  type="button"
                  className={styles.personaPrimary}
                  disabled={!custom.trim()}
                  onClick={() => apply({ mode: "prompt", dirPath: null, prompt: custom.trim() })}
                >
                  {t("roleplay.persona.customSave", { defaultValue: "确认" })}
                </button>
              </div>
            </div>
          ) : (
          <>
            <button
              type="button"
              className={`${styles.personaItem} ${editing.mode === "none" ? styles.personaItemActive : ""}`}
              onClick={() => apply({ mode: "none", dirPath: null, prompt: "" })}
            >
              <span className={styles.radio} />
              {t("roleplay.persona.none", { defaultValue: "导演" })}
              <span className={styles.personaNote}>
                {t("roleplay.persona.noneHint", { defaultValue: "你不在戏里，写场面和指令" })}
              </span>
            </button>
            {/* 「陌生人」是改动之前「不设定」的行为：作者**在戏里**，只是角色还
                不知道他是谁。它和导演是两件事——导演出戏，陌生人在场。 */}
            <button
              type="button"
              className={`${styles.personaItem} ${editing.mode === "stranger" ? styles.personaItemActive : ""}`}
              onClick={() => apply({ mode: "stranger", dirPath: null, prompt: "" })}
            >
              <span className={styles.radio} />
              {t("roleplay.persona.stranger", { defaultValue: "陌生人" })}
              <span className={styles.personaNote}>
                {t("roleplay.persona.strangerHint", { defaultValue: "你在戏里，角色还不认识你" })}
              </span>
            </button>
            {/* 自定义身份：不是每个「我此刻是」都在知识库里——试写和跑团里，作者
                常常是一个还没建条目的人。点开是一个表单，不是立刻生效。 */}
            <button
              type="button"
              className={`${styles.personaItem} ${editing.mode === "prompt" ? styles.personaItemActive : ""}`}
              onClick={() => setCustom(editing.mode === "prompt" ? editing.prompt : "")}
            >
              <span className={styles.radio} />
              {t("roleplay.persona.custom", { defaultValue: "自定义身份" })}
              <span className={styles.personaNote}>
                {editing.mode === "prompt" && editing.prompt.trim()
                  ? editing.prompt.trim().slice(0, 18)
                  : t("roleplay.persona.customHint", { defaultValue: "知识库里没有的人" })}
              </span>
            </button>
            {characters.map((e) => (
              <button
                key={e.dirPath}
                type="button"
                className={`${styles.personaItem} ${editing.dirPath === e.dirPath ? styles.personaItemActive : ""}`}
                onClick={() => apply({ mode: "lore", dirPath: e.dirPath, prompt: "" })}
              >
                <span className={styles.radio} />
                {e.name}
              </button>
            ))}
            {/* 撤销覆盖的入口就在做出覆盖的地方——和模型选择器的「跟随全局设置」
                同一条道理（§2.14）。 */}
            {overridden && (
              <button
                type="button"
                className={styles.personaFollow}
                onClick={() => { void setAgentPersona(agent.id, null); setOpen(false); }}
              >
                {t("roleplay.persona.follow", {
                  name: nameOf(authorPersona),
                  defaultValue: `跟随全局设置（${nameOf(authorPersona)}）`,
                })}
              </button>
            )}
          </>
          )}
        </div>
      )}
    </div>
  );
}
