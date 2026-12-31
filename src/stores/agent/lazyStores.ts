/** These entry points pull in the app's DOM-dependent theme initialization.
 * Resolve only when a job needs them. Sharing the loaders keeps the list of
 * deferred store boundaries explicit without caching a project snapshot. */
export function loadProjectModule() { return import("../projectStore"); }
export function loadAppModule() { return import("../appStore"); }
export function loadDocumentModule() { return import("../openDocument"); }
export function loadMemoryModule() { return import("../memoryStore"); }

/**
 * What `applyProposal` reads from the app (lib/agent/proposalApply). projectStore
 * stays a lazy import here for the reason the module doc gives.
 */
export async function loadProjectPath(): Promise<string | null> {
  const { useProjectStore } = await loadProjectModule();
  return useProjectStore.getState().projectPath;
}
