/**
 * Pure control-set mapping, model grouping, and approval/sandbox policy helpers
 * for `codex app-server`.
 */

import type {
  ExternalControlSet,
  ExternalModelGroup,
  ExternalOptionValue,
} from "../../types";
import type {
  CodexAskForApproval,
  CodexModel,
  CodexSandboxMode,
  CodexSandboxPolicy,
} from "./protocol";

export const CODEX_MODES: readonly ExternalOptionValue[] = [
  { value: "on-request", name: "On request" },
  { value: "read-only", name: "Read only" },
  { value: "untrusted", name: "Untrusted" },
  { value: "never", name: "Full auto (never ask)" },
];

export const DEFAULT_CODEX_MODE = "on-request";

/** Only `never` bypasses approval prompts; it requires confirmation and is never persisted. */
export function isElevatedCodexMode(modeId: string | null | undefined): boolean {
  return modeId === "never";
}

export function groupCodexModels(options: readonly ExternalOptionValue[]): ExternalModelGroup[] {
  const codex: ExternalOptionValue[] = [];
  const gpt: ExternalOptionValue[] = [];
  const other: ExternalOptionValue[] = [];

  for (const item of options) {
    const id = item.value.toLowerCase();
    if (id.includes("codex")) {
      codex.push(item);
    } else if (id.startsWith("gpt-")) {
      gpt.push(item);
    } else {
      other.push(item);
    }
  }

  const groups: ExternalModelGroup[] = [
    { label: "Codex", items: codex },
    { label: "GPT", items: gpt },
    { label: "Other", items: other },
  ];
  return groups.filter((g) => g.items.length > 0);
}

export function buildCodexControls(
  models: readonly CodexModel[],
  currentModelId: string | null,
  currentEffort: string | null,
  currentMode: string | null,
): ExternalControlSet {
  const visible = models.filter((m) => !m.hidden);
  const pool = visible.length > 0 ? visible : models;
  const modelOptions: ExternalOptionValue[] = pool.map((m) => ({
    value: m.model || m.id,
    name: m.displayName || m.model || m.id,
    description: m.description || undefined,
  }));

  const defaultModel = pool.find((m) => m.isDefault) ?? pool[0] ?? null;
  const activeModelId =
    (currentModelId && modelOptions.some((o) => o.value === currentModelId)
      ? currentModelId
      : defaultModel
        ? defaultModel.model || defaultModel.id
        : null);
  const activeModel =
    pool.find((m) => (m.model || m.id) === activeModelId) ?? defaultModel;

  const thoughtLevels: ExternalOptionValue[] = (
    activeModel?.supportedReasoningEfforts ?? []
  ).map((opt) => ({
    value: opt.reasoningEffort,
    name: opt.reasoningEffort,
    description: opt.description || undefined,
  }));

  const activeEffort =
    currentEffort && thoughtLevels.some((l) => l.value === currentEffort)
      ? currentEffort
      : activeModel?.defaultReasoningEffort ?? thoughtLevels[0]?.value ?? null;

  const mode =
    currentMode && CODEX_MODES.some((m) => m.value === currentMode)
      ? currentMode
      : DEFAULT_CODEX_MODE;

  return {
    models: modelOptions,
    currentModel: activeModelId,
    thoughtLevels,
    currentThoughtLevel: activeEffort,
    modes: [...CODEX_MODES],
    currentMode: mode,
    effortKeyLabel: "effort",
  };
}

export function resolveCodexPolicy(
  modeId: string | null | undefined,
  sandboxOn: boolean,
  writableRoot: string,
): {
  approvalPolicy: CodexAskForApproval;
  sandboxMode: CodexSandboxMode;
  sandboxPolicy: CodexSandboxPolicy;
} {
  if (modeId === "read-only") {
    return {
      approvalPolicy: "on-request",
      sandboxMode: "read-only",
      sandboxPolicy: { type: "readOnly", networkAccess: false },
    };
  }
  const approvalPolicy: CodexAskForApproval =
    modeId === "never" ? "never" : modeId === "untrusted" ? "untrusted" : "on-request";
  if (!sandboxOn) {
    return {
      approvalPolicy,
      sandboxMode: "danger-full-access",
      sandboxPolicy: { type: "dangerFullAccess" },
    };
  }
  return {
    approvalPolicy,
    sandboxMode: "workspace-write",
    sandboxPolicy: {
      type: "workspaceWrite",
      writableRoots: writableRoot ? [writableRoot] : [],
      networkAccess: false,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    },
  };
}
