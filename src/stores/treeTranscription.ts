import { ownsProject, type ProjectSession } from "./projectSession";

/** Each confirmation is consumed synchronously, before any credential or network await. */
export function transcriptionApproval(session: ProjectSession, active: () => ProjectSession) {
  let pending = true;
  return {
    cancel() { pending = false; },
    claim() {
      if (!pending || !ownsProject(session, active())) return false;
      pending = false;
      return true;
    },
  };
}
