import { convertProjectFile, importDocumentsDialog } from "../lib/import";
import { beginConvert, endConvert } from "./convertJobs";
import { ownsProject, revealProjectResult, type ProjectSession } from "./projectSession";
import { useProjectStore } from "./projectStore";

const project = () => useProjectStore.getState();

/** A dialog can outlive the project that opened it. Only reveal the result there. */
export async function importProjectDocuments(session: ProjectSession, folder: string, label: string) {
  if (!ownsProject(session, project())) return;
  const outcome = await importDocumentsDialog(folder, label);
  if (!outcome || !ownsProject(session, project())) return;
  const first = outcome.imported[0];
  if (first && !await revealProjectResult(session, project, first.path)) return;
  return outcome.failures;
}

/** Both entry points claim the destination directory before choosing a name.
 * Only the toolbar retains the failure for a later visit to the source file. */
export async function convertAndReveal(session: ProjectSession, path: string, origin: "toolbar" | "tree") {
  if (!ownsProject(session, project()) || !beginConvert(path)) return;
  let failure: string | undefined;
  try {
    const target = await convertProjectFile(path);
    if (await revealProjectResult(session, project, target)) return { target };
  } catch (error) {
    if (!ownsProject(session, project())) return;
    failure = error instanceof Error ? error.message : String(error);
    return { failure };
  } finally {
    endConvert(path, origin === "toolbar" ? failure : undefined);
  }
}
