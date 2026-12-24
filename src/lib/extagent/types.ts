/**
 * Driver-agnostic types for external subagent CLIs (e.g. `agy acp`, `codex app-server`).
 *
 * Adding a new external agent means implementing `ExternalAgentDriver` under
 * `drivers/<id>/` and registering it in `registry.ts`.
 */

import type { AttachedItem } from "../lore/aiTask";

export type ExternalAgentId = "agy" | "codex";

export type ExternalConfigKind = "model" | "thought_level" | "mode";

export interface ExternalOptionValue {
  value: string;
  name: string;
  description?: string;
}

export interface ExternalModelGroup {
  label: string;
  items: ExternalOptionValue[];
}

export interface ExternalControlSet {
  models: ExternalOptionValue[];
  currentModel: string | null;
  thoughtLevels: ExternalOptionValue[];
  currentThoughtLevel: string | null;
  modes: ExternalOptionValue[];
  currentMode: string | null;
  /** Wire key shown beside the thinking/effort heading (e.g. `thought_level`, `effort`). */
  effortKeyLabel?: string;
}

export interface ExternalPermissionOption {
  optionId: string;
  name: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always" | string;
}

export interface ExternalPermissionRequest {
  toolTitle: string;
  kind?: string;
  locations: string[];
  options: ExternalPermissionOption[];
}

export interface ExternalQuotaBucket {
  id: string;
  name: string;
  description: string;
  window: string;
  remainingFraction: number;
  resetTime: string | null;
}

export interface ExternalQuotaGroup {
  name: string;
  description: string;
  buckets: ExternalQuotaBucket[];
}

export interface ExternalAccountQuota {
  groups: ExternalQuotaGroup[];
  fetchedAt: number;
}

export interface ExternalAgentInfo {
  name: string;
  version: string;
}

export type ExternalTurnDelta =
  | { kind: "text"; text: string }
  | { kind: "thought"; text: string }
  | { kind: "tool-start"; callId: string; title: string; toolKind?: string; argsSummary?: string; status?: string }
  | {
      kind: "tool-update";
      callId: string;
      title?: string;
      toolKind?: string;
      argsSummary?: string;
      status?: string;
      resultSummary?: string;
    }
  | { kind: "controls"; controls: ExternalControlSet }
  | { kind: "usage"; used: number; size: number }
  | { kind: "inline-image"; data: string; mimeType: string }
  | { kind: "file-image"; path: string };

export interface ExternalRunTurnOptions {
  projectPath: string;
  existingSessionId: string | null;
  warmSessionId: string | null;
  warmGeneration: number | null;
  desiredModelId: string | null;
  desiredThoughtLevel: string | null;
  desiredModeId: string | null;
  message: string;
  refs: readonly AttachedItem[];
  signal: AbortSignal;
  onSessionBound: (sessionId: string, controls: ExternalControlSet | null) => void;
  onRunStart: (modelName: string) => void;
  onDelta: (delta: ExternalTurnDelta) => void;
  onPermission: (req: ExternalPermissionRequest) => Promise<string | null>;
}

interface ExternalAgentMeta {
  id: ExternalAgentId;
  displayName: string;
  loginCommand: string;
  pathPlaceholderKey: string;
  supportsSandboxToggle: boolean;
  supportsQuota: boolean;
  defaultModeId: string;
  defaultModeChoices: readonly ExternalOptionValue[];
  isElevatedMode: (modeId: string | null | undefined) => boolean;
  groupModels: (options: readonly ExternalOptionValue[]) => ExternalModelGroup[];
  pickRelevantQuotaGroup: (
    quota: ExternalAccountQuota | null | undefined,
    modelId: string | null | undefined,
  ) => ExternalQuotaGroup | null;
}

export interface ExternalAgentDriver {
  meta: ExternalAgentMeta;
  isReady(): boolean;
  getExePath(): string;
  setExePath(path: string): void;
  isSandbox(): boolean;
  setSandbox(on: boolean): void;
  getDefaultMode(): string;
  setDefaultMode(modeId: string): void;
  detect(): Promise<string[]>;
  test(exePath: string, cwd: string): Promise<ExternalAgentInfo>;
  getCachedControls(): ExternalControlSet | null;
  warmSession(projectPath: string): Promise<{
    sessionId: string;
    controls: ExternalControlSet | null;
    generation: number;
  }>;
  isGenerationCurrent(gen: number): boolean;
  setConfigOption(
    projectPath: string,
    sessionId: string | null,
    configId: ExternalConfigKind,
    value: string,
  ): Promise<ExternalControlSet | null>;
  runTurn(opts: ExternalRunTurnOptions): Promise<{
    sessionId: string;
    controls: ExternalControlSet | null;
  }>;
  getCachedQuota(): ExternalAccountQuota | null;
  fetchQuota(projectPath: string, force?: boolean): Promise<ExternalAccountQuota>;
  isAuthError(err: unknown): boolean;
  shutdown(): Promise<void>;
}
