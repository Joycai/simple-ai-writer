import { useEffect, useState, useSyncExternalStore } from "react";
import { workflowBriefingSection } from "../../lib/workflow";
import { subscribeWorkflowWrites, workflowRevision } from "../../lib/workflow/write";
import { useProjectStore } from "../../stores/projectStore";

/** undefined = pending, null = failed, empty string = no roster. */
export function useWorkflowRoster(enabled: boolean, language: string) {
  const path = useProjectStore(s => s.projectPath);
  const session = useProjectStore(s => s.projectSession);
  const revision = useSyncExternalStore(subscribeWorkflowWrites, workflowRevision);
  const [loaded, setLoaded] = useState<{ session: number; language: string; revision: number; text: string | null }>();
  useEffect(() => {
    if (!enabled || !path) return;
    let current = true;
    void workflowBriefingSection(path).catch(() => null).then(text => {
      if (current) setLoaded({ session, language, revision, text });
    });
    return () => { current = false; };
  }, [path, session, enabled, language, revision]);
  if (!enabled || !path) return "";
  return loaded?.session === session && loaded.language === language && loaded.revision === revision
    ? loaded.text : undefined;
}
