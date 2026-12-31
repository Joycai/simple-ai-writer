/**
 * 输入框的实时着色只改**颜色**，不改字号、字重、字形。设计稿给四种标记各配了
 * 字号（16/18/15/12）和斜体，那是**稿面**的排版；输入框是一个 textarea 上面
 * 盖一层镜像 div，任何度量差异都会让光标和字错位。所以这里只换色——「边打边
 * 变」要传达的是「标记生效了」，而颜色足以传达它。中文输入法组字期间镜像层
 * 让位给原生文本，否则作者会对着一片透明打字。
 */
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUp, FileText, Image as ImageIcon, Upload, X } from "lucide-react";
import { useRoleplayStore } from "../../stores/roleplayStore";
import { useLoreStore } from "../../stores/loreStore";
import { useProjectStore, useTerms } from "../../stores/projectStore";
import { readPref, writePref } from "../../lib/prefs";
import { residentCoreDirs } from "../../lib/roleplay/context";
import { MAX_IMAGE_BYTES } from "../../lib/fs/images";
import { downscaleNote, imageForModel } from "../../lib/image/normalize";
import { attachedKey } from "../../lib/lore/aiTask";
import { CapabilityMenu } from "../ai/CapabilityMenu";
import { ContextRing } from "../ai/ContextRing";
import { SnippetPicker } from "../ai/SnippetPicker";
import type { useSnippetSave } from "../ai/SnippetSaveMenu";
import { useAiTaskStore } from "../../stores/aiTaskStore";
import { MentionPicker, mentionKey, mentionKeyDown, selectionOf, useMentionSearch, type MentionItem } from "../common/MentionPicker";
import { useImeGuard } from "../../lib/ime";
import { useImageThumbnails } from "../lore/useImageDataUrl";
import { applyLineKind, classifySegment, type ScriptSegmentKind } from "../../lib/roleplay/markup";
import { projectFilesFromTree } from "../../lib/fs/images";
import { readFile } from "../../lib/fs/fileio";
import type { AttachedItem } from "../../lib/lore/aiTask";
import type { RoleplayAgent } from "../../lib/roleplay/model";
import styles from "./RoleplayChat.module.css";
import { RoleplayPersonaChip } from "./RoleplayPersonaChip";
import type { RoleplayDraft } from "./useRoleplayDraft";
import type { RoleplayChatContext } from "./useRoleplayChatContext";

/**
 * 图例的四项。收起的一行和展开的卡片读**同一份**——它们是同一组按钮的两种
 * 密度，拆成两份数组只会在下次改文案时悄悄分岔。
 */
const SYNTAX_ITEMS: {
  kind: ScriptSegmentKind;
  style: "syntaxAction" | "syntaxSpeech" | "syntaxScene" | "syntaxMeta";
  /** 收起态：标记直接包着类型名。裸文本没有标记可包，两头都是空串。 */
  open: string;
  close: string;
  /** 展开态左列的符号；裸文本那项是空串，渲染时换成本地化的「裸文本」。 */
  mark: string;
  nameKey: string;
  name: string;
  example: string;
}[] = [
  { kind: "action", style: "syntaxAction", open: "*", close: "*", mark: "*…*", nameKey: "roleplay.syntax.action", name: "动作", example: "*他没有回头。*" },
  { kind: "speech", style: "syntaxSpeech", open: "「", close: "」", mark: "「…」", nameKey: "roleplay.syntax.speech", name: "台词", example: "「你还在等？」" },
  { kind: "scene", style: "syntaxScene", open: "", close: "", mark: "", nameKey: "roleplay.syntax.scene", name: "场景", example: "屋里没有点灯。" },
  { kind: "meta", style: "syntaxMeta", open: "[", close: "]", mark: "[…]", nameKey: "roleplay.syntax.meta", name: "元指令", example: "[让他更冷一点]" },
];

const MIRROR_CLASS: Record<string, string> = {
  action: styles.mirrorAction,
  speech: styles.mirrorSpeech,
  scene: styles.mirrorScene,
  meta: styles.mirrorMeta,
};

/**
 * 输入框镜像层。**逐行**着色，空行原样保留——丢一行光标就往上跳一行。
 * 只换颜色：字号、字重、字形一律与 textarea 相同，任何度量差异都会让光标
 * 和字错开。
 */
function ComposerMirror({ text, innerRef }: {
  text: string;
  /** 必须挂在 `.mirror` 自己身上：滚动同步设的是**它**的 scrollTop。 */
  innerRef: React.Ref<HTMLDivElement>;
}) {
  return (
    <div ref={innerRef} className={styles.mirror} aria-hidden>
      {text.split(/\r?\n/).map((line, i) => {
        const seg = classifySegment(line, { requireClosed: true });
        return (
          <div key={i} className={seg ? MIRROR_CLASS[seg.kind] : styles.mirrorScene}>
            {line || "\u200b"}
          </div>
        );
      })}
    </div>
  );
}

export function RoleplayChatComposer({ agent, editor, chat, snippetSave }: {
  agent: RoleplayAgent;
  editor: RoleplayDraft;
  chat: RoleplayChatContext;
  snippetSave: ReturnType<typeof useSnippetSave>;
}) {
  const {
    draft, setDraft, landDraft, clearComposer, refs, setRefs, taRef, placeSelection, mention,
    reading, trackRead, failRead, refError, setRefError, projectPath, dragging, dropping,
    composing, setComposing, mirrorRef, syncMirror,
  } = editor;
  const { canSeeImages, disabledSubs, context, contextVersion, preflightBar } = chat;
  const { t } = useTranslation();
  // 字段级订阅，且只订阅**自己**的会话：最多三个 agent 并发生成，整库订阅
  // 意味着别人的每个流式落库都在重渲染这个稿面。
  const session = useRoleplayStore((s) => s.sessions[agent.id]);
  const isRunning = useRoleplayStore((s) => s.running.includes(agent.id));
  const queuePos = useRoleplayStore((s) => s.queue.findIndex((j) => j.agentId === agent.id));
  const send = useRoleplayStore((s) => s.send);
  const stop = useRoleplayStore((s) => s.stop);
  const toggleSubAgent = useRoleplayStore((s) => s.toggleSubAgent);
  const compacting = useRoleplayStore((s) => s.compacting.includes(agent.id));
  const compactNow = useRoleplayStore((s) => s.compactNow);
  // 第一次进来默认展开：折起来之后它只剩四个符号，不认识的人不会去点「展开」。
  // 作者亲手收起过一次就记住，此后一直折着。
  const [showSyntax, setShowSyntax] = useState(() => readPref("app:roleplaySyntaxSeen") !== "1");
  /**
   * 作者主动摘掉了这次的选区。
   *
   * 默认带上——有选区几乎总意味着「我说的是这一段」。摘掉之后在编辑器里重新
   * 划一次就会再带上（`selection` 换了新值，这个开关也跟着复位）。
   */
  const [detached, setDetached] = useState(false);

  const loreIndex = useLoreStore((s) => s.index);
  const fileTree = useProjectStore((s) => s.fileTree);
  const refThumbs = useImageThumbnails(
    refs.flatMap((r) => (r.kind === "image" ? [r.file.path] : [])),
    48,
  );
  // 键盘的组字判断走这里，不看下面那个裸 `composing`：那个只为镜像层服务，而
  // Windows 上 compositionend 先于同一下 Enter 的 keydown 到，它已经翻回 false
  // 了（lib/ime）——拿它当门，输入法提交拼音的那一下 Enter 会选中一行或把话发出去。
  const ime = useImeGuard();

  const selection = useAiTaskStore((s) => s.selection);
  useEffect(() => { setDetached(false); }, [selection]);
  const quote = !detached && selection ? selection : undefined;

  const terms = useTerms();
  const candidates: MentionItem[] = useMemo(() => [
    ...Object.values(loreIndex).flat().map((entity): MentionItem => ({ type: "lore", entity })),
    ...projectFilesFromTree(fileTree)
      .filter((f) => f.kind === "text" || (f.kind === "image" && canSeeImages))
      .map((file): MentionItem => ({ type: "file", file })),
  ], [loreIndex, fileTree, canSeeImages]);

  // 归纳中不发：store 会拒绝，这里让按钮先说清楚。`@` 选中的文件还在读也不发：
  // 发出去的是不带附件的 `@潮`，读完的附件落进清空的输入框。
  const canSend = draft.trim().length > 0 && !compacting && !reading && !dropping;

  const doSend = () => {
    if (!canSend) return;
    void send(agent.id, draft, refs, quote);
    clearComposer();
    // 放行发送的 Enter（哪个档都没命中的 @）不会自己关掉提名；空列表的选择器
    // 现在会留在屏上，不关它就一直挂在空输入框上方吃 Tab 和方向键。
    mention.close();
    setRefError(null);
    // 发完就摘掉：同一段选区跟着后面每一条消息一路走下去，是在替作者做一个他
    // 只做过一次的决定。想再带上，在编辑器里重新划一次。
    setDetached(true);
  };

  // 作用域、打分、截断（设计稿 02i）都在共用的 hook 里，宿主不另写一份规则；
  // `mentionSearch.open` 是选择器唯一的门。
  const mentionSearch = useMentionSearch(candidates, mention, projectPath);

  /**
   * 「+ 引用」按钮只是替作者敲了一个 `@`。
   *
   * 走同一条 splice，是为了只有一条代码路径：选中的东西以同样的方式落进正文，
   * 芯片也以同样的方式出现。否则「点按钮加的」和「打 @ 加的」会长出两套语义。
   */
  const openMentionFor = () => {
    const el = taRef.current;
    const caret = el?.selectionStart ?? draft.length;
    const before = draft.slice(0, caret);
    // `foo@bar` 是地址不是提名——findMention 拒绝跟在 ASCII 词字符后面的 `@`，
    // 所以这里先补一个边界，别丢下一个什么都打不开的 `@`。中文不需要。
    const pad = /[\w@]$/.test(before) ? " " : "";
    const at = caret + pad.length;
    const next = `${before}${pad}@${draft.slice(caret)}`;
    setDraft(next, at + 1);
    mention.sync(next, at + 1);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(at + 1, at + 1);
    });
  };
  /**
   * 图例点一下＝把光标所在的那一行改成那一类（判定与改写都在
   * {@link applyLineKind}，这里只负责把结果送回输入框）。
   *
   * 走和 `openMentionFor` 同一条 `setDraft` + `mention.sync` + `setSelectionRange`：
   * 镜像层、提名状态、光标由同一次编辑一起更新，「点出来的」和「手打的」才不会
   * 分岔成两套行为。
   */
  const applyKind = (kind: ScriptSegmentKind) => {
    const el = taRef.current;
    const { text, caret } = applyLineKind(draft, el?.selectionStart ?? draft.length, kind);
    setDraft(text, caret);
    mention.sync(text, caret);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(caret, caret);
    });
  };

  const applyHint = (name: string) =>
    t("roleplay.syntax.applyHint", { name, defaultValue: `把光标所在的那一行改成${name}` });

  const refKeys = useMemo(() => new Set(refs.map(attachedKey)), [refs]);

  /**
   * 正文已经常驻在上下文里的条目——`@` 它们不会再内联第二份（`roleplayStore.send`
   * 也照这个集合过滤），列表里标一句「已常驻」把这件事说清楚，否则作者只会看到
   * 「我引用了它，可它好像没被当回事」。
   */
  const resident = useMemo(
    () => residentCoreDirs(agent, session?.meta ?? null, loreIndex),
    [agent, session?.meta, loreIndex],
  );

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // 选择器在屏上就先走它的键（空档也在——chip 行留着，作者才能 Tab 出去或
    // Esc 关掉）；哪儿都没命中的 Enter 落到下面照常发送。见 mentionKeyDown。
    if (mentionKeyDown(e, mention, mentionSearch, ime.isComposing(e), (item) => void handlePickMention(item))) return;
    if (e.key === "Enter" && !e.shiftKey && !ime.isComposing(e)) {
      e.preventDefault();
      doSend();
    }
  };

  /**
   * 选中之后：先把文件读完，再落 `@[名字]`——和对话助手、知识库弹窗同一个顺序。
   *
   * 从前是先落字再读：读图那段时间里草稿已经写着 `@[名字]`，附件还没挂上，选择器
   * 也已经关了，这时一下 Enter 就把「提了却没图」的消息发了出去。先读后落，读的
   * 期间选择器一直开着，Enter 归它（至多重复选中同一项，落字只落一次——`accept`
   * 记账——附件按 key 去重）；但鼠标点「发送」、或打「，」关掉提名后按 Enter 都
   * 绕得过选择器，所以真正拦住发送的是 `canSend` 里的 `!reading`：从选中到落完字
   * 都算在读（`trackRead`）。读不到或太大就只报错、不落字，草稿里不会留一个没带
   * 附件的引用。代价是大图要读完才看见 `@[名字]`，另两处一直如此。
   */
  const handlePickMention = async (item: MentionItem) => {
    if (refKeys.has(mentionKey(item))) { mention.close(); return; }
    const claim = mention.claim(draft);
    if (!claim) return;
    // 读到落完字为止都算「在读」：计数一落就重渲染（比 await 之后的代码早一个
    // 微任务），那一刻草稿里还没有附件和 `@[名字]`。
    await trackRead(async () => {
      setRefError(null);
      // 挂到那一刻的列表上，且只挂一次：读的期间又选了一次同一项，是同一份附件。
      const attach = (ref: AttachedItem) =>
        setRefs((r) => (r.some((a) => attachedKey(a) === mentionKey(item)) ? r : [...r, ref]));
      if (item.type === "lore") {
        attach({ kind: "lore", entity: item.entity });
      } else if (item.file.kind === "image") {
        try {
          // 可能是缩过的：超上限的图先缩再发，只有缩完仍超的才在下面被拒。
          const { dataUrl, bytes, downscaled } = await imageForModel(item.file.path);
          // 在**选中的这一刻**就拒绝，不留到发送时：那时作者早忘了自己挑过什么，
          // 一条悄悄少了张图的消息从记录上根本看不出来。
          if (bytes.length > MAX_IMAGE_BYTES) {
            failRead(t("roleplay.composer.imageTooLarge", {
              name: item.file.name,
              size: (bytes.length / 1024 / 1024).toFixed(1),
              max: MAX_IMAGE_BYTES / 1024 / 1024,
              defaultValue: `${item.file.name} 太大（${(bytes.length / 1024 / 1024).toFixed(1)}MB，上限 ${MAX_IMAGE_BYTES / 1024 / 1024}MB）`,
            }));
            return;
          }
          attach({ kind: "image", file: item.file, dataUrl, downscaled });
        } catch {
          failRead(t("roleplay.composer.refUnreadable", {
            name: item.file.name, defaultValue: `读不到 ${item.file.name}`,
          }));
          return;
        }
      } else if (projectPath) {
        try {
          const content = await readFile(item.file.path);
          attach({ kind: "text", file: item.file, content });
        } catch {
          failRead(t("roleplay.composer.refUnreadable", {
            name: item.file.name, defaultValue: `读不到 ${item.file.name}`,
          }));
          return;
        }
      }
      // 落进 store 里**此刻**的草稿：updater 的参数由 zustand 给、只跑一次，读的
      // 期间作者接着打的字不会被闭包里的旧草稿盖掉。落上了 `accept` 会自己关掉选择器。
      // 选区取此刻的（两端都要），经这次替换平移，渲染之后放回去（useKeptSelection）；
      // 这个实例已经不在了就是 null，切回来的新实例按改动自己搬。
      const sel = selectionOf(taRef.current);
      landDraft((now) => {
        // 框里显示的正是 `now` 时，读到的选区才在这段文本的坐标里；之前另一处落字
        // 已写进 store 还没渲染，就交给渲染时读 DOM 那一份（useKeptSelection）。
        const landed = mention.accept(now, item, claim, projectPath, taRef.current?.value === now ? sel : null);
        placeSelection(landed.sel, landed.text);
        return landed.text;
      });
    });
  };

  return (
    <>
      {/* ── 输入区 ── */}
      <div className={styles.composer}>
        <div className={styles.composerHead}>
          {agent.kind === "narrator" ? (
            <span className={styles.personaHint}>
              {t("roleplay.persona.narratorNote", { defaultValue: "旁白不扮演任何人 · 无身份" })}
            </span>
          ) : (
            <RoleplayPersonaChip agent={agent} />
          )}
          <div className={styles.spacer} />
          {showSyntax ? (
            <button
              type="button"
              className={styles.syntaxToggle}
              onClick={() => { setShowSyntax(false); writePref("app:roleplaySyntaxSeen", "1"); }}
            >
              {t("roleplay.syntax.collapse", { defaultValue: "收起，只留一行" })}
            </button>
          ) : (
            <>
              {/* 收起态的那一行也是可点的：它是作者九成时间看得见的图例，
                  「要点得展开」等于把这个入口藏起来。 */}
              <span className={styles.syntaxRow}>
                {SYNTAX_ITEMS.map((item) => (
                  <button
                    key={item.kind}
                    type="button"
                    className={`${styles.syntaxChip} ${styles[item.style]}`}
                    onClick={() => applyKind(item.kind)}
                    title={applyHint(t(item.nameKey, { defaultValue: item.name }))}
                  >
                    {item.open}{t(item.nameKey, { defaultValue: item.name })}{item.close}
                  </button>
                ))}
              </span>
              <button type="button" className={styles.syntaxToggle} onClick={() => setShowSyntax(true)}>
                {t("roleplay.syntax.expand", { defaultValue: "展开" })}
              </button>
            </>
          )}
        </div>

        {showSyntax && (
          <div className={styles.syntaxCard}>
            <div className={styles.syntaxGrid}>
              {SYNTAX_ITEMS.map((item) => (
                <button
                  key={item.kind}
                  type="button"
                  className={styles.syntaxItem}
                  onClick={() => applyKind(item.kind)}
                  title={applyHint(t(item.nameKey, { defaultValue: item.name }))}
                >
                  <span className={styles.syntaxMark}>{item.mark || t("roleplay.syntax.bare", { defaultValue: "裸文本" })}</span>
                  <span className={styles.syntaxName}>{t(item.nameKey, { defaultValue: item.name })}</span>
                  <span className={styles.syntaxExample}>{item.example}</span>
                </button>
              ))}
            </div>
            {/* 引号只在这里说清楚。稿面上 `「」` 是正解，但它在中文输入法下不是
                一个键就能打出来的——不写这一行，作者只会看见最难打的那一种。 */}
            <p className={styles.syntaxNote}>
              {t("roleplay.syntax.clickNote", {
                defaultValue: "点任意一项，把输入框里光标所在的那一行改成这一类；「裸文本」是取消标记。",
              })}
              <br />
              {t("roleplay.syntax.quoteNote", {
                defaultValue: "台词的引号 「」 『』 “” \"\" 都认，但开合要同族。中文输入法下 Shift+' 出来的 “” 最省事。",
              })}
            </p>
          </div>
        )}

        {/* 附件行：这条消息**带着什么**（芯片）和这一场**怎么工作**（子代理）。
            原来只有一句「N 项引用」，删不掉任何一项——芯片本身就是删除入口。 */}
        <div className={styles.attachRow}>
          {/* 选区和 `@` 引用并排：两者都是「这条消息带着的材料」，拆成两行会
              读成两套互不相干的机制。 */}
          {quote ? (
            <button
              type="button"
              className={styles.attachChip}
              onClick={() => setDetached(true)}
              title={t("roleplay.composer.detachSelection", { defaultValue: "不附带选区" })}
            >
              {t("roleplay.composer.selectionChip", {
                n: quote.length, defaultValue: `选区 ${quote.length} 字`,
              })}
              <X size={10} strokeWidth={2} />
            </button>
          ) : selection ? (
            <button
              type="button"
              className={styles.attachGhost}
              onClick={() => setDetached(false)}
            >
              + {t("roleplay.composer.selectionChip", {
                n: selection.length, defaultValue: `选区 ${selection.length} 字`,
              })}
            </button>
          ) : null}
          {refs.map((r) => {
            const key = attachedKey(r);
            const label = r.kind === "lore" ? r.entity.name : r.file.name;
            // 悄悄发一张缩过的图，作者事后无从解释模型为什么看不清截图里的
            // 小字——chip 是他们唯一会看的地方。
            const remove = t("roleplay.composer.removeRef", { defaultValue: "移除这项引用" });
            const shrunk = r.kind === "image" && r.downscaled
              ? t("roleplay.composer.imageDownscaled", {
                  defaultValue: "已缩小以适应发送上限（{{detail}}）",
                  detail: downscaleNote(r.downscaled),
                })
              : null;
            return (
              <button
                key={key}
                type="button"
                className={styles.attachChip}
                onClick={() => setRefs((prev) => prev.filter((x) => attachedKey(x) !== key))}
                title={shrunk ? `${shrunk} · ${remove}` : remove}
              >
                {/* 图片是唯一一种代价看不出名字的附件——标出它是什么。 */}
                {r.kind === "image" && (refThumbs[r.file.path]
                  ? <img className={styles.attachThumb} src={refThumbs[r.file.path]} alt="" />
                  : <ImageIcon size={10} strokeWidth={2} />)}
                {r.kind === "text" && <FileText size={10} strokeWidth={2} />}
                @{label}
                <X size={10} strokeWidth={2} />
              </button>
            );
          })}
          {/* `@` 才是机制本身，这个按钮只是替作者敲它——它存在是为了让作者
              发现 `@` 能用，而不是为了取代它。一个而不是三个（设计稿 02g
              屏 1c）：拆成三个换来的只是选择器本来就有的分组。 */}
          <button
            type="button"
            className={styles.attachGhost}
            onClick={() => openMentionFor()}
            disabled={candidates.length === 0}
          >
            + {t("roleplay.composer.addRef", { defaultValue: "引用" })}
          </button>

          {/* 设计稿 02g 屏 1c 的行文法，这里同样成立：间隔左边是**这条消息带
              着什么**（有框、带 ×），右边是**这一场怎么工作**（无框）。 */}
          <span className={styles.attachSpacer} />
          {/* 屏 1z §4：这里原来是六个方框，换成一个词之后左边全留给这一位
              自己的材料。每位 agent 各传各的 disabled 集，词后面点的名跟着
              当前这位变——比六个方框更能看出「这是这一位的设置」。没有状态
              记忆：扮演根本不走那条路。 */}
          <span className={styles.attachSession}>
            <CapabilityMenu
              disabled={disabledSubs}
              onToggle={(kind) => toggleSubAgent(agent.id, kind)}
            />
          </span>
        </div>

        {refError && <div className={styles.refError}>{refError}</div>}

        <div className={styles.inputBox}>
          <div className={styles.inputStack}>
            {!composing && <ComposerMirror text={draft} innerRef={mirrorRef} />}
            <textarea
              ref={taRef}
              className={`${styles.textarea} ${composing ? styles.textareaVisible : ""}`}
              value={draft}
              rows={3}
              placeholder={
                agent.kind === "narrator"
                  ? t("roleplay.composer.narratorPlaceholder", { defaultValue: "和旁白讨论情节，或让它把某段互动整理进正文…" })
                  : t("roleplay.composer.placeholder", { defaultValue: "说一句台词，或写一个动作…" })
              }
              onChange={(e) => {
                // 选区终点定位这次改动（撤销恢复的字可能保持选中），起点是作者在打的位置。
                setDraft(e.target.value, e.target.selectionEnd);
                mention.sync(e.target.value, e.target.selectionStart);
              }}
              onKeyDown={onKeyDown}
              onContextMenu={snippetSave.onTextareaContextMenu}
              onCompositionStart={() => { setComposing(true); ime.imeProps.onCompositionStart(); }}
              onCompositionEnd={() => { setComposing(false); ime.imeProps.onCompositionEnd(); }}
              onScroll={() => {
                syncMirror();
              }}
            />
          </div>

          {mentionSearch.open && (
            <MentionPicker
              anchorRef={taRef}
              mention={mention}
              search={mentionSearch}
              projectPath={projectPath}
              usedKeys={refKeys}
              preferAbove
              noteFor={(item) => (item.type === "lore" && resident.has(item.entity.dirPath)
                ? t("roleplay.composer.refResident", { defaultValue: "已常驻" })
                : null)}
              onPick={(item) => void handlePickMention(item)}
            />
          )}

          <div className={styles.inputFoot}>
            {/* 插入而不是发送：片段是个开头，作者补完再发。 */}
            <SnippetPicker
              value={draft}
              onInsert={setDraft}
              onAfterInsert={() => requestAnimationFrame(() => {
                const el = taRef.current;
                if (!el) return;
                el.focus();
                el.setSelectionRange(el.value.length, el.value.length);
                el.scrollTop = el.scrollHeight;
              })}
            />
            <ContextRing key={agent.id} context={context} entryTerm={terms.entry}
              preflight={session?.history ? null : preflightBar}
              compacting={compacting} busy={isRunning || queuePos >= 0}
              contextVersion={contextVersion} onCompact={() => void compactNow(agent.id)} />
            <span className={styles.kbd}>{t("roleplay.composer.newline", { defaultValue: "⇧↵ 换行" })}</span>
            <div className={styles.spacer} />
            {isRunning && (
              <button type="button" className={styles.stopBtn} onClick={() => stop(agent.id)}>
                {t("roleplay.composer.stop", { defaultValue: "停止生成" })}
              </button>
            )}
            <button
              type="button"
              className={styles.sendBtn}
              onClick={doSend}
              disabled={!canSend}
              aria-label={t("roleplay.composer.send", { defaultValue: "发送" })}
              title={t("roleplay.composer.send", { defaultValue: "发送" })}
            >
              <ArrowUp size={16} strokeWidth={2.2} />
            </button>
          </div>
        </div>
      </div>
      {dragging && (
        <div className={styles.dropOverlay} aria-hidden>
          <div className={styles.dropBadge}>
            <Upload size={18} strokeWidth={1.8} />
            <div className={styles.dropTitle}>
              {t("ai.chat.dropOverlayTitle", { defaultValue: "松开以附加文件" })}
            </div>
            <div className={styles.dropHint}>
              {t("ai.chat.dropOverlayHint", { defaultValue: "支持 PNG、JPEG、WebP、GIF 图片与 TXT 文本文件" })}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
