import { mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sameBytes } from "./bytes";
import { diskFiles } from "./disk-files";
import { InputError } from "./errors";
import { type Recovery as FileRecovery, recoverFiles } from "./journal";
import { occupied } from "./names-on-disk";
import { WORK } from "./paths";
import { dirname } from "./posix-path";
import { examine, isVaultJournal, putBack, type VaultFiles, vaultName } from "./vault-write";
import { release, retry, takeOver } from "./work-folder";

/** What could not go back, by the kind of the interrupted write. `half` names each note in which it stopped in the middle of the text. */
export type FolderRecovery = Partial<FileRecovery> & { half?: string[] };

/** Put the old files of an interrupted write back, whichever writer it was: a command, or an app in a vault. */
export async function recoverFolder(root: string): Promise<FolderRecovery> {
  takeOver(root);
  const journal = join(root, WORK, "journal.json");
  if (!occupied(journal) || !isVaultJournal(readFileSync(journal))) return recoverFiles(root);
  const files = vaultOnDisk(root);
  const { recovery, undo } = await examine(files);
  const { half, edited, taken, missing, lost } = recovery;
  const blocked = [...edited.map(({ path }) => path), ...taken];
  if (blocked.length)
    throw new InputError(
      `These files changed after the interrupted write: ${blocked.join(", ")}. Move each one out of the collection, recover again, and then bring your changes back; nothing was restored`,
    );
  await putBack(files, undo);
  retry(() => rmSync(journal));
  release(root);
  return { half: half.map(({ path }) => path), missing, lost };
}

/** The files of a folder for the recovery of a vault. A disk can keep another form of a name than the app gave. */
export function vaultOnDisk(root: string): VaultFiles {
  const files = diskFiles(root);
  /** The path as the folders list it. A name that no folder has stays as it is. */
  const listed = (path: string): string => {
    if (!path || occupied(join(root, path))) return path;
    const parent = dirname(path) === "." ? "" : listed(dirname(path));
    const name = path.slice(path.lastIndexOf("/") + 1);
    const found = files.kind(parent) === "folder" ? files.list(parent).find((entry) => vaultName(entry.name) === vaultName(name)) : undefined;
    return `${parent && `${parent}/`}${found?.name ?? name}`;
  };
  const at = (path: string) => join(root, listed(path));
  const there = (path: string) => occupied(at(path));
  return {
    list: async (folder) => (there(folder) ? files.list(listed(folder)) : undefined),
    read: async (path) => (there(path) ? new Uint8Array(files.read(listed(path), true)) : undefined),
    stat: async (path) => {
      const seen = statSync(at(path), { throwIfNoEntry: false });
      return seen && { mtime: seen.mtimeMs, size: seen.size };
    },
    create: async (path, content) => {
      if (there(path)) return false;
      writeFileSync(at(path), content, { flag: "wx" });
      return true;
    },
    replace: async (path, old, next) => {
      if (!there(path) || !sameBytes(readFileSync(at(path)), old)) return false;
      retry(() => writeFileSync(at(path), next));
      return true;
    },
    move: async (from, to) => {
      if (there(to)) return false;
      retry(() => renameSync(at(from), at(to)));
      return true;
    },
    remove: async (path) => retry(() => rmSync(at(path))),
    removeFolder: async (path) => rmdirSync(at(path)),
    makeFolder: async (path) => void mkdirSync(at(path), { recursive: true }),
  };
}
