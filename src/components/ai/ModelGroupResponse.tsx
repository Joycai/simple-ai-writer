import { useTranslation } from "react-i18next";
import type { AgentEvent } from "../../lib/agent/events";
import styles from "./ModelGroupResponse.module.css";

export function ModelGroupResponse({ log, running = false }: { log: readonly AgentEvent[]; running?: boolean }) {
  const { t } = useTranslation();
  for (let index = log.length - 1; index >= 0; index--) {
    const event = log[index];
    if (event.kind !== "model-group-attempt" || event.attempt.state === "skipped") continue;
    const { groupName, modelName, state } = event.attempt;
    if (state !== "completed" && !(running && state === "trying")) return null;
    return <span className={styles.response} role={running ? "status" : undefined}>
      {groupName} · {t(state === "trying" ? "ai.modelPicker.modelGroupRequesting" : "ai.modelPicker.modelGroupResponse", { model: modelName })}
    </span>;
  }
  return null;
}
