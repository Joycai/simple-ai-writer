import { describe, expect, it } from "vitest";
import i18n from "../../../i18n";
import { findTask, promptParams } from "../../profile/active";
import { resolveTaskInstruction } from "../taskInstruction";

describe.each(["zh-CN", "en"])("task instruction in %s", language => {
  it("expands the actual pack terms, continuation length and empty document guidance", async () => {
    await i18n.changeLanguage(language);
    const task = findTask("continue")!;
    const params = promptParams(language === "zh-CN", task.packId);
    const body = i18n.t(task.instructionKey!, { ...params, length: 743 });
    const input = { task, length: 743, prompts: [], ask: "unused", documentText: "body" };
    expect(resolveTaskInstruction(input)).toBe(body);
    expect(body).toContain("743");
    expect(body).not.toContain("{{");
    expect(resolveTaskInstruction({ ...input, documentText: " \n " })).toBe(
      body + "\n\n" + i18n.t("ai.instructions.continueNewChapter", params),
    );
  });

  it("counts a built-in Agent prefix once, including empty and explicitly overridden inputs", async () => {
    await i18n.changeLanguage(language);
    const task = findTask("agent")!;
    const prefix = i18n.t(task.instructionKey!, promptParams(language === "zh-CN", task.packId));
    const base = { task, prompts: [], documentText: "" };
    expect(resolveTaskInstruction({ ...base, ask: "ask" })).toBe(prefix + "\n\nask");
    expect(resolveTaskInstruction({ ...base, ask: "", workflow: "flow", docx: "formats" }))
      .toBe(prefix + "\n\n\n\nflow\n\nformats");
    expect(resolveTaskInstruction({ ...base, prompts: [{ scene: task.id, content: "" }], ask: "ask" })).toBe("ask");
  });
});
