/**
 * 生成面板「上下文分配」条的预估。
 *
 * 这一层错了**不会报错**。它只会画一条看着很宽裕的条，然后运行时把知识库挤成
 * 零——作者看见注入报告是空的，去改一份本来没问题的设定。所以每一条口径在这里
 * 各占一条用例，包括那几个「条会消失」「条画满了却已经超上限」的角落。
 */

import { describe, expect, it } from "vitest";
import { resolveTaskInstruction } from "../taskInstruction";
import { planForecast, type ForecastInput } from "../forecast";
import { DEFAULT_TASKS, type TaskDef } from "../../profile/model";
import { BOOK_PREV_TAIL_CHARS } from "../bookContext";
import { SUBAGENT_KINDS, type SubAgentConfig, type SubAgentKind } from "../../agent/subagentModel";

const NO_SUBS = Object.fromEntries(
  SUBAGENT_KINDS.map((k) => [k, { enabled: false, modelId: null } as unknown as SubAgentConfig]),
) as Record<SubAgentKind, SubAgentConfig>;

const taskById = (id: string): TaskDef => DEFAULT_TASKS.find((t) => t.id === id)!;

/** 一份中文稿：`measureCharsPerToken` 会量出 ~1 字/token，换算因此是恒等的。 */
const CJK_DOC = "他握着那柄铁鳞甲的残片，站在雪原尽头。".repeat(200);

function input(over: Partial<ForecastInput> = {}): ForecastInput {
  return {
    runTask: taskById("custom"),
    contextSize: 32_000,
    maxOutputTokens: undefined,
    utilization: 0.5,
    loreBudgetTokens: 4_000,
    subAgents: NO_SUBS,
    models: [],
    systemPromptChars: 2_000,
    instructionChars: 0,
    selectionChars: 0,
    outlineChars: 0,
    knowledgeChars: 0,
    documentText: CJK_DOC,
    anchorOffset: 50_000,
    contextChars: 1_000,
    continueLength: undefined,
    memoryChars: 0,
    isZh: true,
    ...over,
  };
}

const seg = (f: NonNullable<ReturnType<typeof planForecast>>, key: string) =>
  f.segments.find((s) => s.key === key)?.chars ?? 0;

describe("预估读的是**会跑的那个任务**", () => {
  /**
   * 这条用例就是这个模块搬出组件的理由。
   *
   * Agent 模式把 `custom`（`tools: "none"`）换成 `agent`（`tools: "full"`），而
   * 原来的实现在组件里取了作者点的那个格子。两份数字差得不是一点：面板承诺
   * 4,000 tk 的条目，运行注入 **零**，参考窗口从五千多字塌到两百出头。
   */
  it("Agent 模式：工具集算进了系统段，工具挤掉工作区时上限随之抬高", () => {
    const shown = planForecast(input({ runTask: taskById("custom") }))!;
    const real = planForecast(input({ runTask: taskById("agent") }))!;

    expect(seg(shown, "lore")).toBe(4_000);
    expect(seg(shown, "recent")).toBeGreaterThan(4_000);
    // 工具折进「系统+工具」段，所以看差值：真正跑的那个多带了助手工具集的**常驻**
    // 那半（延迟组在方案批准前不上线，预估不再把它算满——§13）。
    expect(seg(real, "system") - seg(shown, "system")).toBeGreaterThan(5_000);
    // 参考窗口被工具集挤小了——取错任务对象时面板正是这样骗人的。
    expect(seg(real, "recent")).toBeLessThan(seg(shown, "recent"));
    // 这条用例原先还钉着「知识库被挤到比承诺少」和「上限没变」。32k × 50% 在助手
    // 档的工具之后只剩五千出头，那正是 window-edge-plan.md D3 的工作区保底要修的
    // 状态：真正跑的任务上限被抬高、知识库拿回全额。上限两边不同本身就证明预估读
    // 的是会跑的那个任务——取错对象的话两边会一样。
    expect(real.ceilingTokens).toBeGreaterThan(shown.ceilingTokens);
    expect(seg(real, "lore")).toBe(seg(shown, "lore"));
  });

  /** 续写与否也只由这一个对象决定：它决定要不要给【全书前情】留位置。 */
  it("续写任务才把上一章结尾算进固定成本", () => {
    const cont = planForecast(input({ runTask: taskById("continue"), anchorOffset: 50_000 }))!;
    const flat = planForecast(input({ runTask: taskById("custom"), anchorOffset: 50_000 }))!;
    expect(cont.usedTokens).toBeGreaterThan(flat.usedTokens - seg(flat, "recent"));
    expect(seg(cont, "memory")).toBeGreaterThan(0); // 全书前情拿到了份额
    expect(seg(flat, "memory")).toBe(0);
  });

  /**
   * 「参考上文」选择器只有声明了 `referenceWindow` 的任务有。没有选择器的任务
   * 传进来的 `contextChars` 必须被忽略，否则参考窗口会被钉死在一个作者根本看不
   * 见的控件的值上。
   */
  it("没有参考窗口选择器的任务忽略 contextChars", () => {
    const withPicker = planForecast(input({ runTask: taskById("polish"), contextChars: 500 }))!;
    const noPicker = planForecast(input({ runTask: taskById("custom"), contextChars: 500 }))!;
    expect(seg(withPicker, "recent")).toBe(500);
    expect(seg(noPicker, "recent")).toBeGreaterThan(500);
  });
});

describe("条的几何", () => {
  /**
   * **段的合计正好是上限，非 free 的那几段正好是「预计输入」。**
   *
   * 以前都不成立：固定成本（系统提示 / 任务指令 / 选区 / 大纲 / 附加知识）没有
   * 自己的段，只让「余量」变小，于是条的总宽是 `上限 − 固定成本`、填充部分比
   * 页脚那句「预计输入」少一个固定成本——同一屏上的两个数对不上。
   */
  it("段的合计 = 上限；非 free 的合计 = 预计输入", () => {
    for (const task of ["custom", "polish", "continue", "agent"]) {
      const f = planForecast(input({ runTask: taskById(task), systemPromptChars: 2_000 }))!;
      const total = f.segments.reduce((n, s) => n + s.chars, 0);
      const filled = total - seg(f, "free");
      // 「非 free 的合计 = 预计输入」是无条件的：那两个数说的是同一件事。
      expect(Math.round(filled / f.charsPerToken)).toBe(f.usedTokens);
      // 「合计 = 上限」只在没超的时候成立——超了 `free` 被 clamp 到 0，条画不
      // 出负数（这正是 `over` 存在的理由）。断言它此时不该悄悄地看着正常。
      if (f.over) expect(seg(f, "free")).toBe(0);
      else expect(Math.round(total / f.charsPerToken)).toBe(f.ceilingTokens);
    }
  });

  /**
   * 32k 的本地模型上，助手档现在**装得下了，而且知识库分到了预算**。
   *
   * 这条用例的上一版钉的是相反的事实（over=true、知识库为零），而那一半是虚
   * 的：预估把 `lore_write` 那组延迟装载的工具也算满了，可方案闸门每次运行都
   * 新建，**任何一条在运行之前规划的请求都不可能带着它们**。修掉之后（见
   * docs/feature/agent/edit-loop-plan.md §13），同一个模型、同一份任务，知识库
   * 从零变成有——这正是那 5.4k 的虚报此前一直在吃掉的东西。方案批准后中途装载
   * 的那次增长由 runtime 自己收缩 ceiling 兜住，不再摊进每一次预估。
   */
  it("小模型上 agent 档现在装得下，知识库不再分到零", () => {
    const f = planForecast(input({ runTask: taskById("agent") }))!;
    expect(f.over).toBe(false);
    expect(seg(f, "lore")).toBeGreaterThan(2_000);
  });

  /**
   * 选区要**看得见**。它是润色/改写/总结里最大的一块，也是作者一个手势就能改小
   * 的那一块——埋进一条灰色的「固定」里算术是对了，可作者仍然不知道是什么占满了
   * 窗口，而那正是这一段被加出来的全部理由。
   */
  it("选区自己一段，随选区一起长", () => {
    const small = planForecast(input({ runTask: taskById("polish"), selectionChars: 200 }))!;
    const big = planForecast(input({ runTask: taskById("polish"), selectionChars: 9_000 }))!;
    expect(seg(small, "input")).toBe(200);
    expect(seg(big, "input")).toBe(9_000);
    // 而且是从「余量」里拿走的，不是凭空多出来的宽度。
    expect(seg(big, "free")).toBeLessThan(seg(small, "free"));
  });

  /** 续写不带选区，带的是大纲 + 附加知识——同一段，由 `runTask` 决定装谁。 */
  it("续写时这一段装大纲和附加知识", () => {
    const f = planForecast(input({
      runTask: taskById("continue"), selectionChars: 9_000,
      outlineChars: 300, knowledgeChars: 120,
    }))!;
    expect(seg(f, "input")).toBe(420);
  });

  /**
   * 上一章结尾是**原文**，所以它归「近期」而不是「选区/附加」：分界是「逐字的
   * vs 概括的」，不是「planContextBudget 把它记在哪个变量上」。
   */
  it("上一章结尾并进「近期」，不是并进固定成本", () => {
    const cont = planForecast(input({ runTask: taskById("continue"), anchorOffset: 400 }))!;
    expect(seg(cont, "recent")).toBe(400 + BOOK_PREV_TAIL_CHARS);
  });

  /** read 层任务的系统提示实际还接着一份工具说明；漏掉它续写每次都少算一点。 */
  it("工具说明算进「系统+工具」", () => {
    const withBriefing = planForecast(input({ runTask: taskById("continue") }))!;
    const without = planForecast(input({ runTask: taskById("polish") }))!;
    // 两者的系统提示、指令长度在这里都一样，差的就是那份说明（read 层才有）。
    expect(seg(withBriefing, "system")).toBeGreaterThan(seg(without, "system"));
  });

  /**
   * 排版格式清单跟着 `export_docx` 走，不是跟着档位走（`aiTaskStore` 挂它的判据
   * 就是这一条）。
   *
   * 这条用例原来拿 `htmlArtifact` 当「full 层」的例子——那时它确实是。现在它是
   * `write` 档、没有 export_docx，于是它**不该**收到这份清单：一份它用不上的
   * Word 格式表，在这条链上最长的那类任务里每轮都要付一遍。
   */
  it("排版格式清单跟着 export_docx 走，不跟着档位走", () => {
    const carries = (id: string) => {
      const runTask = taskById(id);
      const size = (docx: string) => resolveTaskInstruction({
        task: runTask, prompts: [], documentText: CJK_DOC, docx,
      }).length;
      const withRoster = planForecast(input({ runTask, instructionChars: size("字".repeat(900)) }))!;
      const without = planForecast(input({ runTask, instructionChars: size("") }))!;
      return seg(withRoster, "system") - seg(without, "system");
    };
    expect(carries("agent")).toBe(902); // full 档：有 export_docx
    expect(carries("htmlArtifact")).toBe(0); // write 档：没有
    expect(carries("polish")).toBe(0); // 无工具
  });

  /**
   * 收窄工具集的整个理由，钉成一个数。
   *
   * 同一个模型、同一份指令，只有档位不同：`write` 档不带知识库写工具、生图、
   * memory 和另外两条导出线，于是它的工具段明显更短。预估改按常驻算之后
   * （§13）full 档在 32k 上不再直接爆表，但差距仍然是真金白银。
   *
   * 这里原先钉的是「full 把 14k 的上限用到一字不剩、知识库被挤小」。
   * window-edge-plan.md D3 的工作区保底之后，那个状态不再出现——full 的上限被抬到
   * 约 69%，知识库拿回全额——所以差距换了一种说法：**write 在作者自己设的 50%
   * 里就装得下，full 要靠保底把上限抬高才装得下**。收窄工具集省下的，正是那一截
   * 本该留给回复和思考的窗口。
   */
  it("write 档的工具段明显小于 full 档，在作者设的占用里就装得下", () => {
    const write = planForecast(input({ runTask: taskById("htmlArtifact") }))!;
    const full = planForecast(input({ runTask: taskById("agent") }))!;
    const none = planForecast(input({ runTask: taskById("custom") }))!;

    expect(write.usedTokens).toBeLessThan(full.usedTokens);
    expect(seg(write, "system")).toBeLessThan(seg(full, "system"));
    expect(seg(write, "free")).toBeGreaterThan(0);
    // write 的上限就是作者的 50%（和无工具的任务一样）；full 的被保底抬高了。
    expect(write.ceilingTokens).toBe(none.ceilingTokens);
    expect(full.ceilingTokens).toBeGreaterThan(write.ceilingTokens);
  });

  /** 工具段走 token→字→token 的往返，必须原样回来（提示词里印的就是回来那个数）。 */
  it("工具段的字数换算回 token 无损", () => {
    const withTools = planForecast(input({ runTask: taskById("agent") }))!;
    const noTools = planForecast(input({ runTask: taskById("custom") }))!;
    const back = Math.round(
      (seg(withTools, "system") - seg(noTools, "system")) / withTools.charsPerToken,
    );
    expect(back).toBeGreaterThan(5_000);
    expect(withTools.usedTokens).toBeGreaterThanOrEqual(back);
  });

  /** 预算装不满的层要按实际裁——不然条会把「装不下的空位」说成「用掉了」。 */
  it("参考窗口与前情裁到真正存在的量", () => {
    const f = planForecast(input({ anchorOffset: 300, memoryChars: 120 }))!;
    expect(seg(f, "recent")).toBe(300);
    expect(seg(f, "memory")).toBe(120);
  });
});

describe("装不下的两个角落", () => {
  it("counts an overridden prefix once at the exact boundary", () => {
    const runTask = taskById("custom");
    const forecast = (prefix: string) => planForecast(input({
      runTask, anchorOffset: 0, loreBudgetTokens: 0, contextSize: 32_000,
      instructionChars: resolveTaskInstruction({
        task: runTask, prompts: [{ scene: runTask.id, content: prefix }], ask: "问", documentText: CJK_DOC,
      }).length,
    }))!;
    const first = forecast("字");
    const prefix = "字".repeat(1 + first.ceilingTokens - first.usedTokens);
    const exact = forecast(prefix);
    expect(exact.usedTokens).toBe(exact.ceilingTokens);
    expect(exact.over).toBe(false);
    expect(forecast(prefix + "字").over).toBe(true);
  });
  /**
   * 固定成本吃光整条窗口。
   *
   * 以前这里每一段都是 0（固定成本没有段位），而组件用 `total > 0` 决定画不画
   * 条——于是**最需要这条条的那一刻它整个消失**，并且退回去打一句「当前模型未
   * 设置上下文大小」，模型明明设了。现在固定成本自己占着段位，条画得出来，并且
   * 画出的正是占满它的那样东西。
   */
  it("固定成本超过上限：条仍然画得出来，而且画的是占满它的那样东西", () => {
    const f = planForecast(input({
      runTask: taskById("polish"), contextSize: 8_000,
      systemPromptChars: 1_500, selectionChars: 3_000,
    }))!;
    expect(f.segments.reduce((n, s) => n + s.chars, 0)).toBeGreaterThan(0);
    expect(seg(f, "input")).toBe(3_000);
    expect(seg(f, "free")).toBe(0);
    expect(f.over).toBe(true);
  });

  /**
   * 工具集 + 固定成本一起超上限：`free` 被 clamp 到 0，条永远是满的，而「预计
   * 输入」已经越过上限了。`over` 就是为了这一刻——助手那条在同样的处境是红框加
   * 红数字，这条以前什么都不说。
   */
  it("条画得满满当当时，over 是唯一说得出「已经超了」的那个字段", () => {
    // 系统提示得大到「固定成本 + 常驻工具」自己就越过 14k——可规划的层（近期/
    // 知识库）是会被挤到零的，挤完还超才是 over。
    const f = planForecast(input({
      runTask: taskById("agent"), contextSize: 32_000, systemPromptChars: 12_000,
    }))!;
    expect(seg(f, "free")).toBe(0);
    expect(seg(f, "system")).toBeGreaterThan(9_000);
    expect(f.usedTokens).toBeGreaterThan(f.ceilingTokens);
    expect(f.over).toBe(true);
  });

  /** 装得下的时候不能瞎报——「余量」还在就说明没超。 */
  it("装得下时 over 为假", () => {
    const f = planForecast(input())!;
    expect(seg(f, "free")).toBeGreaterThan(0);
    expect(f.over).toBe(false);
  });

  /** 模型没声明窗口 = 没有计划可画，返回 null（组件退到静态兜底的说明）。 */
  it("没有上下文大小时返回 null", () => {
    expect(planForecast(input({ contextSize: 0 }))).toBeNull();
  });
});

// ── Source guard ─────────────────────────────────────────────────────────────

/**
 * 上面那条 Agent 模式的用例证明**函数**取对了任务，证明不了**调用点**传对了。
 *
 * 而调用点正是原来出错的地方：`AiPanel` 的作用域里同时躺着 `task`（作者点的那
 * 个格子，决定界面画什么）和 `runTaskDef`（真正会跑的那个）。两个都是合法的
 * `TaskDef`，传错不报错、类型也不拦——上一次它就这么活了下来。
 *
 * 所以这里扫源码。用 `import.meta.glob` 而不是 `node:fs`：项目的 tsconfig 没有
 * `@types/node`，走文件系统在 vitest 下跑得动、到 CI 的 `tsc --noEmit` 就炸。
 */
const SOURCES = import.meta.glob("/src/**/*.{ts,tsx}", {
  query: "?raw",
  eager: true,
  import: "default",
}) as Record<string, string>;

describe("调用点传的是会跑的那个任务", () => {
  it("planForecast 的 runTask 只接 runTaskDef", () => {
    const callers = Object.entries(SOURCES)
      .filter(([path]) => !path.includes("/__tests__/"))
      .filter(([path]) => !path.endsWith("/lib/context/forecast.ts"))
      .filter(([, text]) => text.includes("planForecast("))
      .map(([path, text]) => [path.replace(/^\//, ""), text] as const);

    // 先证明这次扫描确实扫到了东西。走空的源码扫描会永远通过——那是这类测试自己
    // 的失败模式。
    expect(callers.map(([p]) => p)).toEqual(["src/components/ai/AiPanel.tsx"]);

    const offenders = callers
      .filter(([, text]) => !/runTask:\s*runTaskDef\b/.test(text))
      .map(([p]) => p);

    expect(
      offenders,
      "这些文件在调 planForecast 时没有传 runTaskDef。传 `task` 会让整条预估描述" +
        "一个没人会发的请求：Agent 模式下工具集是 11k+ tokens，而作者点的那个格子" +
        "报 0——面板承诺的知识库预算在运行时是零。",
    ).toEqual([]);
  });
});


it("正文检索限制背景正文预估，完整选区仍按原长计入", () => {
  const base = input({ runTask: taskById("rewrite"), contextSize: 1_000_000,
    contextChars: 800_000, anchorOffset: 900_000, selectionChars: 100_000 });
  const full = planForecast(base)!;
  const retrieved = planForecast({ ...base, documentRetrieval: true })!;
  expect(seg(retrieved, "recent")).toBe(16_000);
  expect(seg(full, "recent")).toBeGreaterThan(16_000);
  expect(seg(retrieved, "input")).toBe(100_000);
  expect(seg(full, "input")).toBe(100_000);
});


it("正文检索开启时续写不会用无上限的前情预算重新填满百万上下文", () => {
  const result = planForecast(input({ runTask: taskById("continue"), contextSize: 1_000_000,
    utilization: 0.9, anchorOffset: 900_000, documentRetrieval: true, memoryChars: 300_000 }))!;
  expect(seg(result, "memory")).toBeLessThanOrEqual(12_000);
  expect(seg(result, "recent")).toBeLessThan(20_000);
  expect(result.usedTokens).toBeLessThan(50_000);
});
