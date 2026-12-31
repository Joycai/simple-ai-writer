/** An open, even of the same path, starts a new lifetime for deferred UI work. */
export interface ProjectSession {
  projectPath: string | null;
  projectSession: number;
}

export function ownsProject(session: ProjectSession, active: ProjectSession): boolean {
  return !!session.projectPath && session.projectPath === active.projectPath
    && session.projectSession === active.projectSession;
}

interface FileDestination extends ProjectSession {
  refreshFileTree(): Promise<void>;
  setActiveFilePath(path: string): void;
}

/** Disk work can finish for the original project. Only its session may navigate. */
export async function revealProjectResult(
  session: ProjectSession, get: () => FileDestination, path: string,
): Promise<boolean> {
  if (!ownsProject(session, get())) return false;
  await get().refreshFileTree();
  if (!ownsProject(session, get())) return false;
  get().setActiveFilePath(path);
  return true;
}
