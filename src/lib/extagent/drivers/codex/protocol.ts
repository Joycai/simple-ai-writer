/**
 * Minimal `codex app-server` v2 JSON-RPC wire types, verified against
 * `codex app-server generate-ts` (codex-cli 0.179.0).
 */

export interface CodexInitializeParams {
  clientInfo: { name: string; title: string; version: string };
  capabilities: null;
}

export interface CodexInitializeResponse {
  userAgent: string;
  codexHome: string;
  platformFamily: string;
  platformOs: string;
}

interface CodexReasoningEffortOption {
  reasoningEffort: string;
  description: string;
}

export interface CodexModel {
  id: string;
  model: string;
  displayName: string;
  description: string;
  hidden: boolean;
  supportedReasoningEfforts: CodexReasoningEffortOption[];
  defaultReasoningEffort: string;
  isDefault: boolean;
}

export interface CodexModelListResponse {
  data: CodexModel[];
  nextCursor: string | null;
}

export type CodexAskForApproval = "untrusted" | "on-request" | "never";
export type CodexSandboxMode = "read-only" | "workspace-write" | "danger-full-access";

export type CodexSandboxPolicy =
  | { type: "dangerFullAccess" }
  | { type: "readOnly"; networkAccess: boolean }
  | {
      type: "workspaceWrite";
      writableRoots: string[];
      networkAccess: boolean;
      excludeTmpdirEnvVar: boolean;
      excludeSlashTmp: boolean;
    };

export type CodexUserInput =
  | { type: "text"; text: string; text_elements: [] }
  | { type: "localImage"; path: string };

export interface CodexThreadStartResponse {
  thread: { id: string };
  model: string;
  approvalPolicy: CodexAskForApproval;
  reasoningEffort: string | null;
}

export interface CodexTurnStartResponse {
  turn: { id: string; status: string };
}

export interface CodexRateLimitWindow {
  usedPercent: number;
  windowDurationMins: number | null;
  resetsAt: number | null;
}

export interface CodexRateLimitSnapshot {
  limitId: string | null;
  limitName: string | null;
  primary: CodexRateLimitWindow | null;
  secondary: CodexRateLimitWindow | null;
}

export interface CodexGetAccountRateLimitsResponse {
  ordinaryUsageAllowed: boolean | null;
  rateLimits: CodexRateLimitSnapshot | null;
  rateLimitsByLimitId: Record<string, CodexRateLimitSnapshot | undefined> | null;
}

export interface CodexCommandApprovalParams {
  threadId: string;
  turnId: string;
  itemId: string;
  command?: string | null;
  cwd?: string | null;
  reason?: string | null;
}

export interface CodexFileChangeApprovalParams {
  threadId: string;
  turnId: string;
  itemId: string;
  reason?: string | null;
  grantRoot?: string | null;
}

export interface CodexAgentMessageDelta {
  threadId: string;
  turnId: string;
  itemId: string;
  delta: string;
}

export interface CodexReasoningDelta {
  threadId: string;
  turnId: string;
  itemId: string;
  delta: string;
}

export interface CodexThreadItem {
  type: string;
  id: string;
  command?: string;
  status?: string;
  aggregatedOutput?: string | null;
  changes?: Array<{ path: string; diff?: string }>;
  server?: string;
  tool?: string;
  savedPath?: string;
  path?: string;
  [key: string]: unknown;
}

export interface CodexItemNotification {
  threadId: string;
  turnId: string;
  item: CodexThreadItem;
}

export interface CodexTokenUsageNotification {
  threadId: string;
  turnId: string;
  tokenUsage: {
    total: { totalTokens: number };
    last: { totalTokens: number };
    modelContextWindow: number | null;
  };
}

export interface CodexTurnCompletedNotification {
  threadId: string;
  turn: {
    id: string;
    status: string;
    error: { message: string } | null;
  };
}

export interface CodexErrorNotification {
  threadId: string;
  turnId?: string;
  willRetry?: boolean;
  error: { message: string };
}
