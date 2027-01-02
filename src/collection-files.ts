import { sameBytes } from "./bytes";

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
  /** `patient` waits for another program that holds the file for a moment, where there is a disk. */
  read(path: string, patient?: boolean): Uint8Array;
  /** The name that its folder lists for what is at a path. Only a disk needs it, for the short names of Windows. */
  realName?(path: string): string;
}

/** The order of the entries that a folder lists, by code units: each disk lists them in an order of its own. */
export const byName = (left: Pick<Entry, "name">, right: Pick<Entry, "name">) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0);

/**
 * The files of a folder with a change over them that is not written yet, for artifacts as well as notes: new files,
 * files with another content, and `removed` ones. Each path is the one that its folder lists. As on a disk, a folder
 * stays when its last file goes.
 */
export function withFiles(base: CollectionFiles, added: MemoryFiles, removed: Iterable<string> = []): CollectionFiles {
  const isFolder = (files: CollectionFiles, path: string) => files.exists(path) && (path === "" || files.kind(path) === "folder");
  const gone = new Set(removed);
  const places = new Set([...gone].map(folded));
  const isListed = (path: string) => {
    const segments = path.split("/");
    return segments.every((name, index) => {
      const folder = segments.slice(0, index).join("/");
      return isFolder(base, folder) && base.list(folder).some((entry) => entry.name === name);
    });
  };
  // A disk that ignores case finds a file under another name too, and that name finds nothing after the file is gone.
  const isGone = (path: string) => gone.size > 0 && (gone.has(path) || (places.has(folded(path)) && !isListed(path)));
  return {
    exists: (path) => added.exists(path) || (!isGone(path) && base.exists(path)),
    kind: (path) => added.kind(path) ?? (isGone(path) ? undefined : base.kind(path)),
    list: (folder) => {
      const isNew = isFolder(added, folder);
      const present = isNew && !isFolder(base, folder) ? [] : base.list(folder).filter(({ name }) => !isGone(folder ? `${folder}/${name}` : name));
      const entries = new Map(present.map((entry) => [entry.name, entry]));
      for (const entry of isNew ? added.list(folder) : []) if (!entries.has(entry.name)) entries.set(entry.name, entry);
      return [...entries.values()].sort(byName);
    },
    read: (path, patient) => {
      if (added.has(path)) return added.read(path);
      // On a disk that ignores case, a changed file has its new text under each of its names.
      if (added.kind(path) === "file" && (isGone(path) || !isListed(path))) return added.read(path);
      if (isGone(path)) throw failure(MISSING, "open", path);
      return base.read(path, patient);
    },
    ...(base.realName ? { realName: (path: string) => base.realName!(path) } : {}),
  };
}

/**
 * The form in which a disk without case compares a name: letter by letter. No disk writes `ß` as `SS`, or finds a name
 * in ASCII under another letter. For a rare letter a disk can differ. Then a place counts as taken here, so a plan
 * stops and writes over nothing.
 */
const folded = (name: string) =>
  /^[\0-\x7f]*$/.test(name)
    ? name.toUpperCase()
    : name.replace(/./gsu, (letter) => {
        const upper = letter.toUpperCase();
        return upper.length === letter.length && (letter < "\x80" || upper >= "\x80") ? upper : letter;
      });

/** A link. Nobody follows it, so only its place is known. */
const LINK = Symbol("link");
/** A file of which only the name is known. */
const NAMED = Symbol("file");
type Held = Folder | Uint8Array | typeof LINK | typeof NAMED;

class Folder {
  readonly entries = new Map<string, Held>();
  /** The caller said that the folder is there, so it stays without a file in it. */
  stays = false;
  /** Nobody said what is in the folder. */
  unlisted = false;
  /** The names by their form without case, for a disk that ignores it. */
  #folded: Map<string, string> | undefined;
  constructor(readonly ignoresCase = false) {}
  /** What a name finds here: the entry itself, or else one in another case. */
  find(name: string): Held | undefined {
    const own = this.entries.get(name);
    if (own || !this.ignoresCase) return own;
    this.#folded ??= new Map([...this.entries.keys()].reverse().map((other) => [folded(other), other]));
    const other = this.#folded.get(folded(name));
    return other === undefined ? undefined : this.entries.get(other);
  }
  set(name: string, entry: Held): void {
    if (!this.entries.has(name)) this.#folded = undefined;
    this.entries.set(name, entry);
  }
  delete(name: string): void {
    this.entries.delete(name);
    this.#folded = undefined;
  }
}
const kindOf = (held: Held): EntryKind => (held instanceof Folder ? "folder" : held === LINK ? "link" : "file");
/** An error in the form of the one of a disk, so that a caller gives it as a reason and not as a defect. */
const failure = ([code, reason]: readonly [string, string], syscall: string, path: string) =>
  Object.assign(new Error(`${code}: ${reason}, ${syscall} '${path || "."}'`), { code, syscall, path });
const NOT_A_FOLDER = ["ENOTDIR", "not a directory"] as const;
const NO_CONTENT = ["ENODATA", "nobody gave its content"] as const;
const IS_A_FOLDER = ["EISDIR", "illegal operation on a directory"] as const;
const MISSING = ["ENOENT", "no such file or directory"] as const;
const UNKNOWN = ["EACCES", "nobody gave what is in it"] as const;
const UNFOLLOWED = ["EACCES", "it is a link, and files in memory do not say what is behind one"] as const;
const segmentsOf = (path: string): string[] => {
  const segments = path.split("/");
  if (segments.some((segment) => ["", ".", ".."].includes(segment))) throw failure(["EINVAL", "invalid argument"], "open", path);
  return segments;
};

/**
 * Files in memory. Of a file that is no Markdown only the path counts for a model, because no rule reads what
 * is in it, so a caller can leave its content out. A plan also reads each canvas and each base. To read a file whose
 * content nobody gave is an error, and no empty file. `ignoresCase` says whether the disk that they
 * come from finds a name in another case, as the disks of Windows and macOS do. That is for reading: `set` and
 * `delete` take a path as its folders list it, and two names that a folder lists are two files.
 *
 * A model needs only the files. A plan also asks what is at the place of a new file, so its caller marks the
 * folders and the links too. What is below a link or an unlisted folder is left out.
 */
export class MemoryFiles implements CollectionFiles {
  readonly #root: Folder;
  constructor(
    files: Iterable<readonly [path: string, content?: Uint8Array]> = [],
    readonly options: { ignoresCase?: boolean } = {},
  ) {
    this.#root = new Folder(options.ignoresCase);
    for (const [path, content] of files) this.set(path, content);
  }

  /** The content of a new file or of one that changed. */
  set(path: string, content?: Uint8Array): void {
    const segments = segmentsOf(path);
    const name = segments.pop()!;
    const folder = this.#folder(segments);
    if (folder?.entries.get(name) instanceof Folder) throw failure(IS_A_FOLDER, "open", path);
    folder?.set(name, content ?? NAMED);
  }

  /**
   * Say what is at a path that has no file now. A `folder` stays until `delete` takes it away, also when it gets
   * empty. Of an `unlisted` one only the name is known, such as of an excluded folder that nobody walks.
   */
  mark(path: string, kind: "folder" | "unlisted" | "link"): void {
    const segments = segmentsOf(path);
    const name = segments.pop()!;
    const parent = this.#folder(segments);
    if (!parent) return;
    if (kind === "link") return parent.set(name, LINK);
    const found = parent.entries.get(name);
    const folder = found instanceof Folder && kind === "folder" ? found : new Folder(this.options.ignoresCase);
    folder.stays = true;
    folder.unlisted = kind === "unlisted";
    if (folder !== found) parent.set(name, folder);
  }

  /** Take a file or a link away, or a folder with everything in it. A folder that nobody marked goes with its last file. Whether there was one. */
  delete(path: string): boolean {
    const chain: Array<[Folder, string]> = [];
    let found: Held | undefined = this.#root;
    for (const segment of path.split("/")) {
      if (!(found instanceof Folder) || !found.entries.has(segment)) return false;
      chain.push([found, segment]);
      found = found.entries.get(segment);
    }
    for (const [parent, name] of chain.reverse()) {
      parent.delete(name);
      if (parent.entries.size || parent.stays) break;
    }
    return true;
  }

  /** Whether there is a file with exactly this path. */
  has(path: string): boolean {
    const found = this.#own(path);
    return found !== undefined && kindOf(found) === "file";
  }
  /** Whether this is what the file with exactly this path has, or that nobody gave it. */
  holds(path: string, content: Uint8Array | undefined): boolean {
    const found = this.#own(path);
    return found instanceof Uint8Array ? content !== undefined && sameBytes(found, content) : found === NAMED && !content;
  }
  #own(path: string): Held | undefined {
    const segments = path.split("/");
    let found: Held | undefined = this.#root;
    for (const segment of segments) found = found instanceof Folder ? found.entries.get(segment) : undefined;
    return found;
  }
  exists(path: string): boolean {
    return this.#at(path) !== undefined;
  }
  kind(path: string): EntryKind | undefined {
    const found = this.#at(path);
    return found && kindOf(found);
  }
  list(folder: string): Entry[] {
    const found = this.#at(folder);
    if (found === LINK) throw failure(UNFOLLOWED, "scandir", folder);
    if (found instanceof Folder && found.unlisted) throw failure(UNKNOWN, "scandir", folder);
    if (!(found instanceof Folder)) throw failure(found ? NOT_A_FOLDER : MISSING, "scandir", folder);
    return [...found.entries].map(([name, entry]) => ({ name, kind: kindOf(entry) })).sort(byName);
  }
  read(path: string): Uint8Array {
    const found = this.#at(path);
    if (found === LINK) throw failure(UNFOLLOWED, "open", path);
    if (found === NAMED) throw failure(NO_CONTENT, "open", path);
    if (!found || found instanceof Folder) throw failure(found ? IS_A_FOLDER : MISSING, "open", path);
    return found;
  }

  #at(path: string): Held | undefined {
    let found: Held | undefined = this.#root;
    for (const segment of path ? path.split("/") : []) found = found instanceof Folder ? found.find(segment) : undefined;
    return found;
  }
  /** The folder at a path, a new one when there is none. Undefined below a place whose content nobody gives. */
  #folder(segments: readonly string[]): Folder | undefined {
    let folder = this.#root;
    for (const segment of segments) {
      const found = folder.entries.get(segment);
      if (found === LINK || (found instanceof Folder && found.unlisted)) return undefined;
      if (found && !(found instanceof Folder)) throw failure(NOT_A_FOLDER, "mkdir", segments.join("/"));
      const next = found ?? new Folder(this.options.ignoresCase);
      if (!found) folder.set(segment, next);
      folder = next;
    }
    return folder;
  }
}

/** One state of the files of a folder. Two states with one fingerprint give one model. */
export interface FolderState {
  files: () => MemoryFiles;
  blockedPaths: ReadonlySet<string>;
  fingerprint: string;
}
