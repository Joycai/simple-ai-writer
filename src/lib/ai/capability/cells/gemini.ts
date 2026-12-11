/** GenerateContent model-specific behavior, not a promise about other protocols.
 * Google documentation checked 2026-10-27 (Argon) and 2026-12-09 (Carbon / Neon / Hydrogen);
 * gemini-plan.md §9. Carbon / Neon / Hydrogen live-tested on Vertex v1beta1 2026-12-11 (§11):
 * thinking ladders and the temperature stance are unchanged by those measurements.
 */
import { canonicalModelId } from "../modelId";
import type { ProtocolFamily } from "../../types";

interface GeminiProfile {
  /** Total generation budget across continuation hops; the default stays one hop. */
  defaultMaxOutput: number;
  readTimeoutMs: number;
  temperature: false;
}

const GEMINI_4: GeminiProfile = { defaultMaxOutput: 65_536, readTimeoutMs: 1_200_000, temperature: false };

const PROFILES: Partial<Record<ProtocolFamily, readonly { match: RegExp; profile: GeminiProfile }[]>> = {
  gemini: [{ match: /^gemini-4-(?:argon|carbon|neon|hydrogen)(?:$|-)/, profile: GEMINI_4 }],
  gemini_interactions: [{ match: /^gemini-4-(?:argon|carbon|neon|hydrogen)(?:$|-)/, profile: GEMINI_4 }],
};

export function geminiProfile(family: ProtocolFamily, modelId: string | undefined): GeminiProfile | undefined {
  const key = canonicalModelId(modelId);
  return PROFILES[family]?.find((row) => row.match.test(key))?.profile;
}
