import { readFile } from "../fs/fileio";
import { isSamePath } from "../paths";
import { FOLDER_NOTE_FILE, parseFolderNote, readFolderNote, type FolderNote } from "../fs/folderNote";

export interface WritingFileSnapshot {
  path: string;
  text: string;
}

export function readWritingText(path: string, snapshot?: WritingFileSnapshot): Promise<string> {
  return snapshot && isSamePath(path, snapshot.path) ? Promise.resolve(snapshot.text) : readFile(path);
}

export function readWritingFolderNote(dir: string, snapshot?: WritingFileSnapshot): Promise<FolderNote | null> {
  return snapshot && isSamePath(`${dir}/${FOLDER_NOTE_FILE}`, snapshot.path)
    ? Promise.resolve(parseFolderNote(snapshot.text)) : readFolderNote(dir);
}
