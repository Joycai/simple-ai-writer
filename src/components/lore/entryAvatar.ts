import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { type LoreEntity, clearEntityAvatar, setEntityAvatar } from "../../lib/lore";
import { useLoreStore } from "../../stores/loreStore";
import { IMAGE_EXTENSIONS, readImageBytes } from "../../lib/fs/images";

interface EntryAvatarProps {
  projectPath: string | null;
  busy: boolean;
  setBusy: React.Dispatch<React.SetStateAction<boolean>>;
  entity: LoreEntity;
  refreshEntity: ReturnType<typeof useLoreStore.getState>["refreshEntity"];
  setAvatarVersion: React.Dispatch<React.SetStateAction<number>>;
}

export function entryAvatar({
  projectPath, busy, setBusy, entity, refreshEntity, setAvatarVersion,
}: EntryAvatarProps) {
  // Same flow as the wall cards: pick a local image, replace avatar.<ext>,
  // re-scan, then bump the version so the unchanged path still re-reads.
  const handleAvatarPick = async () => {
    if (!projectPath || busy) return;
    const picked = await openDialog({
      multiple: false,
      // `IMAGE_EXTENSIONS` rather than a list written out here: four pickers
      // each kept their own, no two the same, and adding a format meant
      // finding all four — the one that got missed would not error, it would
      // just quietly fail to offer the file.
      filters: [{ name: "Images", extensions: [...IMAGE_EXTENSIONS] }],
    });
    if (typeof picked !== "string") return;
    setBusy(true);
    try {
      const { bytes, ext } = await readImageBytes(picked);
      await setEntityAvatar(entity.dirPath, bytes, ext);
      await refreshEntity(projectPath, entity);
      setAvatarVersion((v) => v + 1);
    } finally {
      setBusy(false);
    }
  };

  // 在它之前头像只能换不能摘：作者设错一次就再也回不到「这条没有头像」，而卡片会
  // 一直挂着那张错的图。
  const handleAvatarRemove = async () => {
    if (!projectPath || busy) return;
    setBusy(true);
    try {
      await clearEntityAvatar(entity.dirPath);
      await refreshEntity(projectPath, entity);
      setAvatarVersion((v) => v + 1);
    } finally {
      setBusy(false);
    }
  };
  return { handleAvatarPick, handleAvatarRemove };
}
