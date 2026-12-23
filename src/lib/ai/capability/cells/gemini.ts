/** GenerateContent model-specific behavior, not a promise about other protocols.
 * Rows are defined via `byProtocol` in `models/*.json` (and user overrides in
 * `<appDataDir>/models/*.json`).
 */
import { currentModelRegistry, type CompiledGeminiProfile } from "../../modelCatalog";
import type { ProtocolFamily } from "../../types";

export function geminiProfile(family: ProtocolFamily, modelId: string | undefined): CompiledGeminiProfile | undefined {
  return currentModelRegistry().findGeminiProfile(family, modelId);
}
