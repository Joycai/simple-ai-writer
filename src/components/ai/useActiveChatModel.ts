import { chatModels } from "../../lib/ai/configDb";
import { resolveModelSelection } from "../../lib/ai/modelGroups";
import { useAiStore } from "../../stores/aiStore";

/** The first usable member supplies the pre-run capabilities and limits. */
export function useActiveChatModel() {
  return useAiStore((state) => resolveModelSelection(state.activeModelId, chatModels(state.models), state.modelGroups)[0]);
}
