import { readFile } from "../fs/fileio";
import { isSamePath } from "../paths";
import type { FileNode } from "../project";
import { resolveVolumes } from "./outline";

interface Opening {
  openingMode: "bridge" | "standalone";
  bridgePath: string | null;
}

/**
 * Build the accepted prefix from the same library order and saved opening
 * choices as Generate. Looking it up on demand makes an edit (or undo) in any
 * predecessor invalidate the downstream reader's prefix hash on the next run.
 */
export async function acceptedWritingPrefix(
  projectPath: string, fileTree: FileNode[], activeFilePath: string, localPrefix: string,
  firstBridge: string | null | undefined, openingFor: (path: string) => Opening,
  signal: AbortSignal,
): Promise<{ text: string; incomplete: boolean }> {
  if (firstBridge === null) return { text: localPrefix, incomplete: false };
  const pieces = [localPrefix];
  try {
    const chapters = (await resolveVolumes(projectPath, fileTree)).flatMap((v) => v.chapters);
    let index = chapters.findIndex((ch) => isSamePath(ch.path, activeFilePath));
    let chosen = firstBridge;
    while (index > 0) {
      signal.throwIfAborted();
      const opening = openingFor(chapters[index].path);
      if (chosen === undefined && opening.openingMode === "standalone") break;
      const wanted = chosen ?? opening.bridgePath;
      const manual = wanted ? chapters.findIndex((ch) => isSamePath(ch.path, wanted)) : -1;
      index = manual >= 0 && manual < index ? manual : index - 1;
      pieces.push(await readFile(chapters[index].path));
      chosen = undefined;
    }
    return { text: pieces.reverse().join("\n\n"), incomplete: false };
  } catch {
    signal.throwIfAborted();
    // Only the suffix after the unreadable predecessor is authoritative.
    return { text: pieces.reverse().join("\n\n"), incomplete: true };
  }
}
