import { type Dirent, existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type EntryKind = "file" | "folder" | "link" | "other";
export interface Entry {
  readonly name: string;
  readonly kind: EntryKind;
}

/**
 * The files of a collection for a reader of the model, by path from its root with forward slashes;
 * the root itself is the empty path. The model asks for nothing else, so a caller can hold the
 * files in memory and needs no disk.
 */
export interface CollectionFiles {
  /** Whether something can be opened at a path: a link that leads nowhere is nothing. */
  exists(path: string): boolean;
  /** What is at a path itself, without following a link there. */
  kind(path: string): EntryKind | undefined;
  /** The entries of a folder by name, so that no result depends on the order of a disk. */
  list(folder: string): Entry[];
  read(path: string): Uint8Array;
}

const byName = (left: Entry, right: Entry) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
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

/** The files on the disk, as they are at each question. */
export function diskFiles(root: string): CollectionFiles {
  const at = (path: string) => (path ? join(root, path) : root);
  return {
    exists: (path) => existsSync(at(path)),
    kind: (path) => {
      try {
        const entry = lstatSync(at(path), { throwIfNoEntry: false });
        return entry && kindOf(entry);
      } catch (error) {
        // Below a file there is nothing. Windows says so without an error.
        if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
        throw error;
      }
    },
    list: (folder) =>
      readdirSync(at(folder), { withFileTypes: true })
        .map((entry) => new DiskEntry(at(folder), entry))
        .sort(byName),
    read: (path) => readFileSync(at(path)),
  };
}

/** The files of a folder with new ones beside them, which are not written yet. */
export function withFiles(base: CollectionFiles, added: MemoryFiles): CollectionFiles {
  const isFolder = (files: CollectionFiles, path: string) => files.exists(path) && (path === "" || files.kind(path) === "folder");
  return {
    exists: (path) => added.exists(path) || base.exists(path),
    kind: (path) => added.kind(path) ?? base.kind(path),
    list: (folder) => {
      const isNew = isFolder(added, folder);
      const entries = new Map((isNew && !isFolder(base, folder) ? [] : base.list(folder)).map((entry) => [entry.name, entry]));
      for (const entry of isNew ? added.list(folder) : []) if (!entries.has(entry.name)) entries.set(entry.name, entry);
      return [...entries.values()].sort(byName);
    },
    read: (path) => (added.has(path) ? added : base).read(path),
  };
}

const NOTHING = new Uint8Array();
/**
 * The form in which a disk without case compares a name. The format has only names in ASCII, and only those are
 * looked up in a form that no list gave. The rules of JavaScript for other letters are not the ones of a disk.
 */
const folded = (name: string) => name.replace(/[a-z]+/g, (letters) => letters.toUpperCase());

class Folder {
  readonly entries = new Map<string, Folder | Uint8Array>();
  /** The names by their form without case, for a disk that ignores it. */
  #folded: Map<string, string> | undefined;
  constructor(readonly ignoresCase = false) {}
  /** What a name finds here: the entry itself, or else one in another case. */
  find(name: string): Folder | Uint8Array | undefined {
    const own = this.entries.get(name);
    if (own || !this.ignoresCase) return own;
    this.#folded ??= new Map([...this.entries.keys()].reverse().map((other) => [folded(other), other]));
    const other = this.#folded.get(folded(name));
    return other === undefined ? undefined : this.entries.get(other);
  }
  set(name: string, entry: Folder | Uint8Array): void {
    if (!this.entries.has(name)) this.#folded = undefined;
    this.entries.set(name, entry);
  }
  delete(name: string): void {
    this.entries.delete(name);
    this.#folded = undefined;
  }
}
/** An error in the form of the one of a disk, so that a caller gives it as a reason and not as a defect. */
const failure = ([code, reason]: readonly [string, string], syscall: string, path: string) =>
  Object.assign(new Error(`${code}: ${reason}, ${syscall} '${path || "."}'`), { code, syscall, path });
const NOT_A_FOLDER = ["ENOTDIR", "not a directory"] as const;
const IS_A_FOLDER = ["EISDIR", "illegal operation on a directory"] as const;
const MISSING = ["ENOENT", "no such file or directory"] as const;

/**
 * Files in memory. Of a file that is no Markdown only the path counts, because no rule reads what
 * is in it, so a caller can leave its content out. `ignoresCase` says whether the disk that they
 * come from finds a name in another case, as the disks of Windows and macOS do. That is for reading: `set` and
 * `delete` take a path as its folders list it, and two names that a folder lists are two files.
 */
export class MemoryFiles implements CollectionFiles {
  readonly #root: Folder;
  constructor(
    files: Iterable<readonly [path: string, content?: Uint8Array]> = [],
    readonly options: { ignoresCase?: boolean; folders?: Iterable<string> } = {},
  ) {
    this.#root = new Folder(options.ignoresCase);
    for (const folder of options.folders ?? []) this.#folder(folder.split("/"));
    for (const [path, content] of files) this.set(path, content);
  }

  /** The content of a new file or of one that changed. */
  set(path: string, content: Uint8Array = NOTHING): void {
    const segments = path.split("/");
    if (segments.some((segment) => ["", ".", ".."].includes(segment))) throw failure(["EINVAL", "invalid argument"], "open", path);
    const name = segments.pop()!;
    const folder = this.#folder(segments);
    if (folder.entries.get(name) instanceof Folder) throw failure(IS_A_FOLDER, "open", path);
    folder.set(name, content);
  }

  /** Take a file away, or a folder with everything in it. Folders that get empty go too. Whether there was one. */
  delete(path: string): boolean {
    const chain: Array<[Folder, string]> = [];
    let found: Folder | Uint8Array | undefined = this.#root;
    for (const segment of path.split("/")) {
      if (!(found instanceof Folder) || !found.entries.has(segment)) return false;
      chain.push([found, segment]);
      found = found.entries.get(segment);
    }
    for (const [parent, name] of chain.reverse()) {
      parent.delete(name);
      if (parent.entries.size) break;
    }
    return true;
  }

  /** Whether there is a file with exactly this path. */
  has(path: string): boolean {
    const segments = path.split("/");
    let found: Folder | Uint8Array | undefined = this.#root;
    for (const segment of segments) found = found instanceof Folder ? found.entries.get(segment) : undefined;
    return found !== undefined && !(found instanceof Folder);
  }
  exists(path: string): boolean {
    return this.#at(path) !== undefined;
  }
  kind(path: string): EntryKind | undefined {
    const found = this.#at(path);
    return found && (found instanceof Folder ? "folder" : "file");
  }
  list(folder: string): Entry[] {
    const found = this.#at(folder);
    if (!(found instanceof Folder)) throw failure(found ? NOT_A_FOLDER : MISSING, "scandir", folder);
    return [...found.entries].map(([name, entry]) => ({ name, kind: entry instanceof Folder ? ("folder" as const) : ("file" as const) })).sort(byName);
  }
  read(path: string): Uint8Array {
    const found = this.#at(path);
    if (!found || found instanceof Folder) throw failure(found ? IS_A_FOLDER : MISSING, "open", path);
    return found;
  }

  #at(path: string): Folder | Uint8Array | undefined {
    let found: Folder | Uint8Array | undefined = this.#root;
    for (const segment of path ? path.split("/") : []) found = found instanceof Folder ? found.find(segment) : undefined;
    return found;
  }
  #folder(segments: readonly string[]): Folder {
    let folder = this.#root;
    for (const segment of segments) {
      const found = folder.entries.get(segment);
      if (found && !(found instanceof Folder)) throw failure(NOT_A_FOLDER, "mkdir", segments.join("/"));
      const next = found ?? new Folder(this.options.ignoresCase);
      if (!found) folder.set(segment, next);
      folder = next;
    }
    return folder;
  }
}
