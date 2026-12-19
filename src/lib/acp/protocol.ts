/** Minimal ACP (Agent Client Protocol) types used by the agy integration. */

export interface AcpInitializeParams {
  protocolVersion: number;
  clientCapabilities: {
    fs: { readTextFile: boolean; writeTextFile: boolean };
    terminal: boolean;
  };
  clientInfo: { name: string; version: string };
}

export interface AcpAgentInfo {
  name: string;
  version: string;
}

export interface AcpInitializeResult {
  protocolVersion: number;
  agentCapabilities?: {
    promptCapabilities?: {
      image?: boolean;
      audio?: boolean;
      embeddedContext?: boolean;
    };
    [key: string]: unknown;
  };
  agentInfo?: AcpAgentInfo;
  authMethods?: Array<{ id: string; name?: string; description?: string }>;
}

interface AcpModelInfo {
  modelId: string;
  name: string;
}

export interface AcpConfigOptionValue {
  value: string;
  name: string;
  description?: string;
}

export interface AcpConfigOption {
  id: string;
  name: string;
  category?: string;
  type?: string;
  currentValue: string;
  options: AcpConfigOptionValue[];
}

export interface AcpSetConfigOptionResult {
  configOptions?: AcpConfigOption[];
}

export interface AcpSessionNewResult {
  sessionId: string;
  models?: {
    availableModels?: AcpModelInfo[];
    currentModelId?: string;
  };
  modes?: {
    currentModeId?: string;
    availableModes?: Array<{ id: string; name: string; description?: string }>;
  };
  configOptions?: AcpConfigOption[];
}

export interface AcpSessionLoadResult {
  models?: AcpSessionNewResult["models"];
  modes?: AcpSessionNewResult["modes"];
  configOptions?: AcpConfigOption[];
}

interface AcpTextContentBlock {
  type: "text";
  text: string;
}

interface AcpImageContentBlock {
  type: "image";
  data: string;
  mimeType: string;
  uri?: string;
}

export type AcpPromptBlock = AcpTextContentBlock | AcpImageContentBlock;

export interface AcpContentBlock {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
  [key: string]: unknown;
}

interface AcpToolLocation {
  path: string;
  line?: number;
}

export interface AcpToolCallContent {
  type: string;
  content?: AcpContentBlock;
  text?: string;
  data?: string;
  mimeType?: string;
  [key: string]: unknown;
}

type AcpToolCallStatus = "pending" | "in_progress" | "completed" | "failed" | string;

export interface AcpSessionUpdatePayload {
  sessionUpdate:
    | "agent_message_chunk"
    | "agent_thought_chunk"
    | "tool_call"
    | "tool_call_update"
    | "plan"
    | "usage_update"
    | "available_commands_update"
    | "current_mode_update"
    | "config_option_update"
    | string;
  content?: AcpContentBlock | AcpToolCallContent[];
  configOptions?: AcpConfigOption[];
  used?: number;
  size?: number;
  currentModeId?: string;
  toolCallId?: string;
  title?: string;
  kind?: string;
  status?: AcpToolCallStatus;
  locations?: AcpToolLocation[];
  rawInput?: unknown;
  rawOutput?: unknown;
  [key: string]: unknown;
}

export interface AcpSessionUpdateParams {
  sessionId: string;
  update: AcpSessionUpdatePayload;
}

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always" | string;
}

export interface AcpRequestPermissionParams {
  sessionId: string;
  toolCall?: {
    toolCallId?: string;
    title?: string;
    kind?: string;
    locations?: AcpToolLocation[];
    [key: string]: unknown;
  };
  options: AcpPermissionOption[];
}

export type AcpRequestPermissionResult =
  | { outcome: { outcome: "selected"; optionId: string } }
  | { outcome: { outcome: "cancelled" } };

export type AcpSpawnEvent =
  | { type: "line"; text: string }
  | { type: "stderr"; text: string }
  | { type: "exit"; code: number | null };
