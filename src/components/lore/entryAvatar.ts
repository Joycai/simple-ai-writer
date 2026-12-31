import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { type LoreEntity, clearEntityAvatar, setEntityAvatar } from "../../lib/lore";
import { IMAGE_EXTENSIONS, readImageBytes } from "../../lib/fs/images";
import { useLoreStore } from "../../stores/loreStore";
import { useProjectStore } from "../../stores/projectStore";
import { ownsProject } from "../../stores/projectSession";

interface AvatarActions {
  projectPath: string | null;
  busy: boolean;
  setActive: (entity: LoreEntity | null) => void;
  changed?: () => void;
}

/** The wall and detail share the same dialog and write. Keep an old project
 * dialog or a delayed thumbnail refresh out of a newly opened session. */
export function entryAvatar({ projectPath, busy, setActive, changed }: AvatarActions) {
  async function edit(entity: LoreEntity, remove: boolean) {
    if (!projectPath || busy) return;
    const session = useProjectStore.getState();
    const current = () => ownsProject(session, useProjectStore.getState());
    if (session.projectPath !== projectPath) return;
    const picked = remove ? null : await openDialog({
      multiple: false,
      filters: [{ name: "Images", extensions: [...IMAGE_EXTENSIONS] }],
    });
    if ((!remove && typeof picked !== "string") || !current()) return;
    setActive(entity);
    try {
      if (typeof picked === "string") {
        const { bytes, ext } = await readImageBytes(picked);
        if (!current()) return;
        await setEntityAvatar(entity.dirPath, bytes, ext);
      } else {
        await clearEntityAvatar(entity.dirPath);
      }
      if (!current()) return;
      await useLoreStore.getState().refreshEntities(projectPath, [entity], current);
      // A replacement can reuse the same path and still need a new thumbnail.
      if (current()) changed?.();
    } finally {
      setActive(null);
    }
  }
  return {
    handleAvatarPick: (entity: LoreEntity) => edit(entity, false),
    handleAvatarRemove: (entity: LoreEntity) => edit(entity, true),
  };
}
