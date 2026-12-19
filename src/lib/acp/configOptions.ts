/**
 * Pure helpers for reading, grouping, updating, and displaying ACP
 * `configOptions` and `usage_update` values.
 */

import type { AcpConfigOption, AcpConfigOptionValue } from "./protocol";

interface AcpControls {
  models: AcpConfigOptionValue[];
  currentModel: string | null;
  thoughtLevels: AcpConfigOptionValue[];
  currentThoughtLevel: string | null;
  modes: AcpConfigOptionValue[];
  currentMode: string | null;
}

interface AgyModelGroup {
  label: "Gemini" | "Orchestrator" | "Claude" | "Other";
  items: AcpConfigOptionValue[];
}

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
): AcpControls {
  const modelOpt = findConfigOption(configOptions, "model", "model");
  const thoughtOpt = findConfigOption(configOptions, "thought_level", "thought_level");
  const modeOpt = findConfigOption(configOptions, "mode", "mode");
  return {
    models: Array.isArray(modelOpt?.options) ? modelOpt.options : [],
    currentModel: typeof modelOpt?.currentValue === "string" && modelOpt.currentValue.length > 0
      ? modelOpt.currentValue
      : null,
    thoughtLevels: Array.isArray(thoughtOpt?.options) ? thoughtOpt.options : [],
    currentThoughtLevel: typeof thoughtOpt?.currentValue === "string" && thoughtOpt.currentValue.length > 0
      ? thoughtOpt.currentValue
      : null,
    modes: Array.isArray(modeOpt?.options) ? modeOpt.options : [],
    currentMode: typeof modeOpt?.currentValue === "string" && modeOpt.currentValue.length > 0
      ? modeOpt.currentValue
      : null,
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

export function groupAgyModels(options: readonly AcpConfigOptionValue[]): AgyModelGroup[] {
  const gemini: AcpConfigOptionValue[] = [];
  const orchestrator: AcpConfigOptionValue[] = [];
  const claude: AcpConfigOptionValue[] = [];
  const other: AcpConfigOptionValue[] = [];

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

  const groups: AgyModelGroup[] = [
    { label: "Gemini", items: gemini },
    { label: "Orchestrator", items: orchestrator },
    { label: "Claude", items: claude },
    { label: "Other", items: other },
  ];
  return groups.filter((g) => g.items.length > 0);
}

function formatTokenCount(n: number): string {
  const safe = Math.max(0, Math.round(n));
  if (safe >= 1_000_000) {
    const m = safe / 1_000_000;
    const rounded = m >= 10 || Math.abs(m - Math.round(m)) < 0.05
      ? String(Math.round(m))
      : m.toFixed(1);
    return `${rounded}M`;
  }
  if (safe >= 1_000) {
    const k = safe / 1_000;
    const rounded = k >= 10 || Math.abs(k - Math.round(k)) < 0.05
      ? String(Math.round(k))
      : k.toFixed(1);
    return `${rounded}k`;
  }
  return String(safe);
}

export function formatAcpUsage(used: number, size: number): string {
  return `${formatTokenCount(used)} / ${formatTokenCount(size)}`;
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
