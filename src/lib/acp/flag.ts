/**
 * 外部子代理（ACP / agy）开关与本机配置（设置 → AI 配置 → 实验室）。
 *
 * 独立模块，理由与 `lib/cli/flag` 一样：设置面板、agentStore 和对话组件各自
 * 读它，其中部分在 React 之外。仅在直销桌面渠道提供；商店版 `terminalAvailable()`
 * 为假时功能完全缺席。
 */

import { readPref, writePref } from "../prefs";
import { terminalAvailable } from "../distribution";

const BETA_KEY = "app:acpBeta";
const PATH_KEY = "app:acpAgyPath";
const SANDBOX_KEY = "app:acpSandbox";

export function isAcpEnabled(): boolean {
  return terminalAvailable() && readPref(BETA_KEY) === "1";
}

export function setAcpEnabled(enabled: boolean): void {
  if (!terminalAvailable()) return;
  writePref(BETA_KEY, enabled ? "1" : "0");
}

export function getAgyPath(): string {
  return (readPref(PATH_KEY) ?? "").trim();
}

export function setAgyPath(path: string): void {
  if (!terminalAvailable()) return;
  writePref(PATH_KEY, path.trim());
}

/** Absent counts as on so agy runs sandboxed by default. */
export function isAcpSandbox(): boolean {
  return readPref(SANDBOX_KEY) !== "0";
}

export function setAcpSandbox(sandbox: boolean): void {
  if (!terminalAvailable()) return;
  writePref(SANDBOX_KEY, sandbox ? "1" : "0");
}

export function acpReady(): boolean {
  return isAcpEnabled() && getAgyPath().length > 0;
}
