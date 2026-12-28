import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type EntryKind = "file" | "folder" | "link" | "other";
export interface Entry {
  name: string;
  kind: EntryKind;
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

/** The files on the disk, as they are at each question. */
export function diskFiles(root: string): CollectionFiles {
  const at = (path: string) => (path ? join(root, path) : root);
  return {
    exists: (path) => existsSync(at(path)),
    kind: (path) => {
      const entry = lstatSync(at(path), { throwIfNoEntry: false });
      return entry && kindOf(entry);
    },
    list: (folder) =>
      readdirSync(at(folder), { withFileTypes: true })
        .map((entry) => {
          const kind = kindOf(entry);
          // Windows lists a junction as a folder, and only its own entry says that it is a link.
          const link = kind === "folder" && lstatSync(join(at(folder), entry.name), { throwIfNoEntry: false })?.isSymbolicLink();
          return { name: entry.name, kind: link ? ("link" as const) : kind };
        })
        .sort(byName),
    read: (path) => readFileSync(at(path)),
  };
}

const NOTHING = new Uint8Array();
class Folder {
  readonly entries = new Map<string, Folder | Uint8Array>();
  /** The name of each entry by its lowercase form, for a disk that ignores case. */
  readonly #lower: Map<string, string> | undefined;
  constructor(ignoresCase = false) {
    if (ignoresCase) this.#lower = new Map();
  }
  /** The name that a segment finds here. */
  name(segment: string): string | undefined {
    return this.entries.has(segment) ? segment : this.#lower?.get(segment.toLowerCase());
  }
  set(name: string, entry: Folder | Uint8Array): void {
    this.entries.set(name, entry);
    this.#lower?.set(name.toLowerCase(), name);
  }
  delete(name: string): void {
    this.entries.delete(name);
    this.#lower?.delete(name.toLowerCase());
  }
}
const failure = (code: string, path: string) => Object.assign(new Error(`${code}: ${path || "."}`), { code, path });

/**
 * Files in memory. Of a file that is no Markdown only the path counts, because no rule reads what
 * is in it, so a caller can leave its content out. `ignoresCase` says whether the disk that they
 * come from finds a name in another case, as the disks of Windows and macOS do.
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
    const name = segments.pop()!;
    if (!name || segments.some((segment) => ["", ".", ".."].includes(segment)) || [".", ".."].includes(name)) throw failure("EINVAL", path);
    const folder = this.#folder(segments);
    const known = folder.name(name) ?? name;
    if (folder.entries.get(known) instanceof Folder) throw failure("EISDIR", path);
    folder.set(known, content);
  }

  /** Take a file away, or a folder with everything in it. Folders that get empty go too. Whether there was one. */
  delete(path: string): boolean {
    const chain: Array<[Folder, string]> = [];
    let folder: Folder | Uint8Array | undefined = this.#root;
    for (const segment of path.split("/")) {
      const name: string | undefined = folder instanceof Folder ? folder.name(segment) : undefined;
      if (name === undefined) return false;
      chain.push([folder as Folder, name]);
      folder = (folder as Folder).entries.get(name);
    }
    for (const [parent, name] of chain.reverse()) {
      parent.delete(name);
      if (parent.entries.size) break;
    }
    return true;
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
    if (!(found instanceof Folder)) throw failure(found ? "ENOTDIR" : "ENOENT", folder);
    return [...found.entries].map(([name, entry]) => ({ name, kind: entry instanceof Folder ? ("folder" as const) : ("file" as const) })).sort(byName);
  }
  read(path: string): Uint8Array {
    const found = this.#at(path);
    if (!found || found instanceof Folder) throw failure(found ? "EISDIR" : "ENOENT", path);
    return found;
  }

  #at(path: string): Folder | Uint8Array | undefined {
    let found: Folder | Uint8Array | undefined = this.#root;
    for (const segment of path ? path.split("/") : []) {
      const name: string | undefined = found instanceof Folder ? found.name(segment) : undefined;
      if (name === undefined) return undefined;
      found = (found as Folder).entries.get(name);
    }
    return found;
  }
  #folder(segments: string[]): Folder {
    let folder = this.#root;
    for (const segment of segments) {
      const name = folder.name(segment) ?? segment;
      const found = folder.entries.get(name);
      if (found && !(found instanceof Folder)) throw failure("ENOTDIR", segments.join("/"));
      const next = found ?? new Folder(this.options.ignoresCase);
      if (!found) folder.set(name, next);
      folder = next;
    }
    return folder;
  }
}
