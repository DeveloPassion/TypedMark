import { type Dirent, existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { byName, type CollectionFiles, type Entry, type EntryKind } from "./collection-files";
import { retry } from "./work-folder";

const kindOf = (entry: { isSymbolicLink(): boolean; isDirectory(): boolean; isFile(): boolean }): EntryKind =>
  entry.isSymbolicLink() ? "link" : entry.isDirectory() ? "folder" : entry.isFile() ? "file" : "other";

/** One entry of a folder. Its kind can need another look at the disk, and most readers ask only for the one with their name. */
class DiskEntry implements Entry {
  readonly name: string;
  readonly #folder: string;
  readonly #entry: Dirent;
  constructor(folder: string, entry: Dirent) {
    this.name = entry.name;
    this.#folder = folder;
    this.#entry = entry;
  }
  get kind(): EntryKind {
    const kind = kindOf(this.#entry);
    // Windows lists a junction as a folder, and only its own entry says that it is a link.
    const link = kind === "folder" && lstatSync(join(this.#folder, this.name), { throwIfNoEntry: false })?.isSymbolicLink();
    return link ? "link" : kind;
  }
}

/** What is at a path of the disk itself, without following a link there. */
export function kindAt(path: string): EntryKind | undefined {
  try {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    return entry && kindOf(entry);
  } catch (error) {
    // Below a file there is nothing. Windows says so without an error.
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
    throw error;
  }
}

/** The names in a folder, in the same order on each system. */
export const namesIn = (folder: string): string[] => readdirSync(folder).sort();

/** The files on the disk, as they are at each question. */
export function diskFiles(root: string): CollectionFiles {
  const at = (path: string) => (path ? join(root, path) : root);
  return {
    exists: (path) => existsSync(at(path)),
    kind: (path) => kindAt(at(path)),
    list: (folder) =>
      readdirSync(at(folder), { withFileTypes: true })
        .map((entry) => new DiskEntry(at(folder), entry))
        .sort(byName),
    read: (path, patient) => (patient ? retry(() => readFileSync(at(path))) : readFileSync(at(path))),
    realName: (path) => basename(realpathSync.native(at(path))),
  };
}
