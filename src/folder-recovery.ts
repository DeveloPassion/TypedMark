import { closeSync, ftruncateSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { sameBytes } from "./bytes";
import { diskFiles } from "./disk-files";
import { InputError } from "./errors";
import { type Recovery as FileRecovery, recoverFiles } from "./journal";
import { occupied } from "./names-on-disk";
import { DONE, INTERRUPTED, WORK } from "./paths";
import { dirname } from "./posix-path";
import { examine, isOfVault, notBack, notGone, putBack, setAside, type VaultFiles, vaultName } from "./vault-write";
import { interruption, retry, takeOver, token } from "./work-folder";

/**
 * What could not go back, by the kind of the interrupted write. `half` names each note in which it stopped in the middle of the text.
 * `complete` says that the write was complete and that only its folder was left, so the new files stay.
 */
export type FolderRecovery = Partial<FileRecovery> & { half?: string[]; complete?: true };

/** Put the old files of an interrupted write back, whichever writer it was: a command, or an app in a vault. */
export async function recoverFolder(root: string): Promise<FolderRecovery> {
  const files = vaultOnDisk(root);
  if (!(await isOfVault(files))) return recoverFiles(root);
  // What stops the recovery comes before the lock, so the lock keeps the name of the app, and the app can still go back too.
  if (interruption(root) === INTERRUPTED) await wayBack(files);
  takeOver(root);
  const found = await wayBack(files);
  await putBack(files, found);
  const late = await setAside(files, `${WORK}-${token()}`, found.write).catch(async (error: unknown) => {
    // An MCP server lives on, so it says that it is done.
    await files.create(`${WORK}/${DONE}`, new Uint8Array()).catch(() => false);
    throw notGone(error instanceof Error ? error.message : String(error));
  });
  if (late) throw notBack(late);
  const { half, missing, lost } = found.recovery;
  return found.state === "complete" ? { complete: true } : { half: half.map(({ path }) => path), missing, lost };
}

/** The way back, when nothing of somebody else is in it. */
async function wayBack(files: VaultFiles) {
  const found = await examine(files, process.platform === "win32");
  const { edited, taken } = found.recovery;
  const blocked = [...edited.map(({ path }) => path), ...taken];
  if (!blocked.length) return found;
  throw new InputError(
    `These files changed after the interrupted write: ${blocked.join(", ")}. Move each one out of the collection, recover again, and then bring your changes back; nothing was restored`,
  );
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
    // Another program that holds the file can save a new text before it lets go, so each try compares again.
    replace: async (path, old, next) =>
      retry(() => {
        if (!there(path)) return false;
        const file = openSync(at(path), "r+");
        try {
          if (!sameBytes(readFileSync(file), old)) return false;
          // `writeFileSync` of Bun cuts the file only at its end. A stop would leave a text with the end of the other one, and nobody could tell what that is.
          ftruncateSync(file);
          for (let done = 0; done < next.length; ) done += writeSync(file, next, done, next.length - done, done);
          return true;
        } finally {
          closeSync(file);
        }
      }),
    move: async (from, to) =>
      retry(() => {
        if (there(to)) return false;
        renameSync(at(from), at(to));
        return true;
      }),
    remove: async (path) => retry(() => unlinkSync(at(path))),
    removeFolder: async (path) => rmdirSync(at(path)),
    makeFolder: async (path) => void mkdirSync(at(path), { recursive: true }),
  };
}
