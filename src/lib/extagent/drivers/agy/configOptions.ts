/**
 * Pure helpers for mapping ACP `configOptions` into `ExternalControlSet`
 * and grouping agy models.
 */

import type { ExternalControlSet, ExternalModelGroup, ExternalOptionValue } from "../../types";
import type { AcpConfigOption } from "./protocol";

export const AGY_DEFAULT_MODE_CHOICES: readonly ExternalOptionValue[] = [
  { value: "default", name: "Default" },
  { value: "accept-edits", name: "Accept edits" },
  { value: "auto", name: "Auto" },
  { value: "plan", name: "Plan" },
];

function findConfigOption(
  configOptions: readonly AcpConfigOption[] | null | undefined,
  id: string,
  category: string,
): AcpConfigOption | undefined {
  if (!Array.isArray(configOptions)) return undefined;
  return (
    configOptions.find((opt) => opt.id === id) ??
    configOptions.find((opt) => opt.category === category)
  );
}

export function extractAcpControls(
  configOptions: readonly AcpConfigOption[] | null | undefined,
): ExternalControlSet {
  const modelOpt = findConfigOption(configOptions, "model", "model");
  const thoughtOpt = findConfigOption(configOptions, "thought_level", "thought_level");
  const modeOpt = findConfigOption(configOptions, "mode", "mode");
  return {
    models: Array.isArray(modelOpt?.options) ? modelOpt.options : [],
    currentModel:
      typeof modelOpt?.currentValue === "string" && modelOpt.currentValue.length > 0
        ? modelOpt.currentValue
        : null,
    thoughtLevels: Array.isArray(thoughtOpt?.options) ? thoughtOpt.options : [],
    currentThoughtLevel:
      typeof thoughtOpt?.currentValue === "string" && thoughtOpt.currentValue.length > 0
        ? thoughtOpt.currentValue
        : null,
    modes: Array.isArray(modeOpt?.options) ? modeOpt.options : [],
    currentMode:
      typeof modeOpt?.currentValue === "string" && modeOpt.currentValue.length > 0
        ? modeOpt.currentValue
        : null,
    effortKeyLabel: "thought_level",
  };
}

/**
 * Modes other than `default` and `plan` relax approval prompts (e.g.
 * `accept-edits`, `auto`), so switching into them requires explicit confirmation
 * and is never persisted across sessions.
 */
export function isElevatedAcpMode(modeId: string | null | undefined): boolean {
  if (!modeId) return false;
  return modeId !== "default" && modeId !== "plan";
}

export function groupAgyModels(options: readonly ExternalOptionValue[]): ExternalModelGroup[] {
  const gemini: ExternalOptionValue[] = [];
  const orchestrator: ExternalOptionValue[] = [];
  const claude: ExternalOptionValue[] = [];
  const other: ExternalOptionValue[] = [];

  for (const item of options) {
    const id = item.value.toLowerCase();
    if (id.includes("orchestrator")) {
      orchestrator.push(item);
    } else if (id.startsWith("gemini-")) {
      gemini.push(item);
    } else if (id.startsWith("claude-")) {
      claude.push(item);
    } else {
      other.push(item);
    }
  }

  const groups: ExternalModelGroup[] = [
    { label: "Gemini", items: gemini },
    { label: "Orchestrator", items: orchestrator },
    { label: "Claude", items: claude },
    { label: "Other", items: other },
  ];
  return groups.filter((g) => g.items.length > 0);
}

export function patchConfigOptionValue(
  options: readonly AcpConfigOption[],
  configId: string,
  value: string,
): AcpConfigOption[] {
  return options.map((opt) =>
    opt.id === configId || opt.category === configId
      ? { ...opt, currentValue: value }
      : opt,
  );
}
