/**
 * Central registry of external subagent drivers.
 *
 * Adding a new external agent means implementing `ExternalAgentDriver` and
 * adding it to `EXTERNAL_AGENTS` below.
 */

import { agyDriver } from "./drivers/agy/driver";
import { codexDriver } from "./drivers/codex/driver";
import type { ExternalAgentDriver, ExternalAgentId } from "./types";

const EXTERNAL_AGENTS: readonly ExternalAgentDriver[] = [agyDriver, codexDriver];

const BY_ID: Readonly<Record<ExternalAgentId, ExternalAgentDriver>> = {
  agy: agyDriver,
  codex: codexDriver,
};

export function listExternalAgents(): readonly ExternalAgentDriver[] {
  return EXTERNAL_AGENTS;
}

export function readyExternalAgents(): ExternalAgentDriver[] {
  return EXTERNAL_AGENTS.filter((d) => d.isReady());
}

export function isExternalAgentId(value: unknown): value is ExternalAgentId {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(BY_ID, value);
}

export function getExternalAgent(id: ExternalAgentId): ExternalAgentDriver {
  return BY_ID[id];
}

export async function shutdownAllExternalAgents(): Promise<void> {
  await Promise.allSettled(EXTERNAL_AGENTS.map((d) => d.shutdown()));
}
