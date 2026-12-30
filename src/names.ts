import { textOf } from "./bytes";
import type { CollectionFiles } from "./collection-files";
import { InputError } from "./errors";
import { basename, normalize } from "./posix-path";

type Kind = "file" | "folder";

export interface NamesOnDisk {
  /** Every file (or folder) that a normalized path stands for. For a path that is free, the one where a new file goes. */
  forms(path: string, kind?: Kind): string[];
  /** The one path on the disk; it throws when the path stands for several files. */
  of(path: string): string;
}

/**
 * From the normalized paths of the collection model to the names of the files.
 * Many file systems keep the Unicode form of a name, so a normalized path is not
 * always the name of the file. A new name is NFC, inside the folders that exist.
 * Each folder on the way is listed once, at the first question about it.
 *
 * The model reads neither links nor nested collections. When a name has several
 * forms, those count only if nothing of the collection has the name.
 */
export function namesOf(files: CollectionFiles): NamesOnDisk {
  const folders = new Map<string, Map<string, string[]>>();
  const names = (folder: string): Map<string, string[]> => {
    let known = folders.get(folder);
    if (known) return known;
    known = new Map();
    for (const name of listed(files, folder.slice(0, -1))) {
      const key = name.normalize("NFC");
      const others = known.get(key);
      if (!others) known.set(key, [name]);
      // The normalized form comes first, so that a new file goes there when a folder has both.
      else if (name === key) others.unshift(name);
      else others.push(name);
    }
    folders.set(folder, known);
    return known;
  };
  const present = (folder: string, segment: string): string[] => {
    const listing = names(folder).get(segment);
    if (listing) return listing;
    // A disk that ignores case finds a name that the listing has in another case, but only in the form of that name.
    const decomposed = segment.normalize("NFD");
    return decomposed !== segment && files.exists(`${folder}${decomposed}`) ? [decomposed] : [];
  };
  const forms = (path: string, kind: Kind = "file"): string[] => {
    const segments = path.normalize("NFC").split("/");
    let found = [""];
    segments.forEach((segment, index) => {
      const next = found.flatMap((folder) => present(folder, segment).map((name) => `${folder}${name}/`));
      const wanted = index < segments.length - 1 ? "folder" : kind;
      const own = next.length > 1 ? next.filter((entry) => kindOf(files, entry.slice(0, -1)) === wanted) : next;
      found = own.length ? own : next.length ? next : [`${found[0]}${segment}/`];
    });
    return found.map((entry) => entry.slice(0, -1));
  };
  return {
    forms,
    of(path) {
      const found = forms(path);
      if (found.length > 1) throw new InputError(severalFiles(path, found.length));
      return found[0]!;
    },
  };
}

export const severalFiles = (path: string, count: number) =>
  `${path} is the path of ${count} files, whose names differ only in their Unicode form; rename or remove all but one first`;

/** Each logical path that several files have, in order, from the names of the files on the disk (CM-550, CM-622). */
export function pathsOfSeveralFiles(files: Iterable<string>): string[] {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const name of files) {
    const path = name.normalize("NFC");
    if (seen.has(path)) shared.add(path);
    seen.add(path);
  }
  return [...shared].sort();
}

/** Paths of notes that stand for several files. No writer can tell which one a link or an edit means, so each stops. */
export function sharedPaths(names: NamesOnDisk, documents: ReadonlyArray<{ path: string }>): string[] {
  return [...new Set(documents.map(({ path }) => path))].flatMap((path) => {
    const { length } = names.forms(path);
    return length > 1 ? [severalFiles(path, length)] : [];
  });
}

/** The same for a model that was read already, without another look at the files: such a path has several documents. */
export function sharedNotes(documents: ReadonlyArray<{ path: string }>): string[] {
  const counts = new Map<string, number>();
  for (const { path } of documents) counts.set(path, (counts.get(path) ?? 0) + 1);
  return [...counts].flatMap(([path, count]) => (count > 1 ? [severalFiles(path, count)] : []));
}

/** The normalized path that a caller means, such as `A.md` for `./A.md`. Windows takes both separators, and elsewhere a backslash is part of a name. */
export const logicalPath = (path: string, { windows }: { windows: boolean }): string => normalize(windows ? path.replaceAll("\\", "/") : path).normalize("NFC");

/** The folder of a path, which is empty for the root. */
const folderOf = (path: string) => path.slice(0, Math.max(path.lastIndexOf("/"), 0));
const caseless = (name: string) => name.normalize("NFC").toLowerCase();

/** The name that Obsidian gives to a file: composed letters, and a normal space for one that does not break. */
export const NO_BREAK = /[\u00A0\u202F]/gu;
export const vaultName = (path: string): string => path.replace(NO_BREAK, " ").normalize("NFC");

/**
 * Why a file cannot go to a path: a folder on the way takes it out of the
 * collection, is no folder, or has another name on a disk that ignores case.
 * `named` gives the name of each folder on the disk. Each folder is looked at once.
 */
export function obstacles(files: CollectionFiles, named = (folder: string) => folder): (path: string) => string | undefined {
  const known = new Map<string, string | undefined>();
  const look = (folder: string): string | undefined => {
    const path = named(folder);
    const kind = files.kind(path);
    if (!kind) return undefined;
    if (kind === "link") return `${folder} is a link to another folder`;
    if (kind !== "folder") return `${folder} is a file`;
    if (isCollection(files, path)) return `${folder} is a collection of its own`;
    // The model has the name of the listing, so no link would reach a note under another spelling. Windows also has short names.
    const [names, name] = [listed(files, folderOf(path)), basename(path)];
    if (names.includes(name)) return undefined;
    return `the name of the folder ${folder} on the disk is ${files.realName?.(path) ?? names.find((other) => caseless(other) === caseless(name))}`;
  };
  return (path) => {
    const segments = path.split("/");
    for (let length = 1; length < segments.length; length++) {
      const folder = segments.slice(0, length).join("/");
      if (!known.has(folder)) known.set(folder, look(folder));
      if (known.get(folder)) return known.get(folder);
    }
    return undefined;
  };
}

export interface Recased {
  from: string;
  to: string;
}
/** Whether two names differ at most in their case and in their Unicode form, so that some disk or app takes them for one. */
export const isSameName = (one: string, other: string): boolean => caseless(vaultName(one)) === caseless(vaultName(other));

/** Why a folder of the root cannot get another name with everything in it. `from` is the name that the root lists. */
export function folderObstacle(files: CollectionFiles, { from, to }: Recased): string | undefined {
  const entries = files.list("");
  const kind = entries.find(({ name }) => name === from)?.kind;
  if (kind !== "folder") return kind ? `${from} is a ${kind === "link" ? "link to another folder" : "file"}` : `the collection has no folder ${from}`;
  const taken = entries.find(({ name }) => name !== from && isSameName(name, to));
  // The disk can find something that the root lists under another name, such as by the short names of Windows.
  if (!taken && (isSameName(from, to) || !files.kind(to))) return undefined;
  return `${taken && taken.name !== to ? `${to} is taken by ${taken.name}` : `${to} is taken`}`;
}
/** From a path in folders that change only their case to the path that they have now. */
export function beforeRecasing(recased: readonly Recased[]): (path: string) => string {
  const known = new Map(recased.map(({ from, to }) => [to, from]));
  return (path) => {
    for (let end = path.length; end > 0; end = path.lastIndexOf("/", end - 1)) {
      const from = known.get(path.slice(0, end));
      if (from !== undefined) return from + path.slice(end);
    }
    return path;
  };
}

/** The name that a folder lists for the file at a path. On a disk that ignores case, it can differ from the path. */
export function listedName(files: CollectionFiles, path: string): string | undefined {
  const [names, name] = [listed(files, folderOf(path)), basename(path)];
  if (names.includes(name)) return name;
  const same = names.filter((other) => caseless(other) === caseless(name));
  return same.length === 1 && files.kind(path) ? same[0] : undefined;
}

/** The configuration in any case. Without the flag `u`, no letter outside ASCII is equal to one of these. */
export const CONFIGURATION = /^typedmark\.md$/i;

/** The key of a configuration in the frontmatter, also when the YAML has a mistake. */
const HAS_VERSION = /^\uFEFF?---[ \t]*\r?\n(?:(?!---[ \t]*\r?\n).*\r?\n)*?specification_version[ \t]*:/u;
/** Whether a file such as `TypedMark.md` is a configuration. When nobody can read it, it counts as one, so its folder is left alone. */
export const isConfiguration = (content: Uint8Array | undefined): boolean => !content || HAS_VERSION.test(textOf(content));

/**
 * Whether a folder is a collection of its own (CM-545). A disk that ignores case also finds a note such as
 * `TypedMark.md`, which can be about anything. It counts only when its frontmatter has the key of a configuration.
 */
export function isCollection(files: CollectionFiles, folder: string): boolean {
  const at = (name: string) => (folder ? `${folder}/${name}` : name);
  if (!files.exists(at("typedmark.md"))) return false;
  const names = listed(files, folder);
  const other = names.includes("typedmark.md") ? undefined : names.find((name) => CONFIGURATION.test(name));
  if (!other) return true;
  try {
    return isConfiguration(files.read(at(other)));
  } catch {
    return isConfiguration(undefined);
  }
}

/** Whether the disk of a collection finds a file under its name in another case. The configuration is the file that is there. */
export function ignoresCase(files: CollectionFiles): boolean {
  const names = listed(files, "");
  const own = names.find((name) => CONFIGURATION.test(name));
  const other = own === "typedmark.md" ? "TYPEDMARK.MD" : "typedmark.md";
  return own !== undefined && !names.includes(other) && files.kind(other) !== undefined;
}

/** What the collection has at a path: nothing for a link and for a folder that is a collection of its own. */
function kindOf(files: CollectionFiles, path: string): Kind | undefined {
  const kind = files.kind(path);
  if (kind === undefined || kind === "link") return undefined;
  if (kind !== "folder") return "file";
  return isCollection(files, path) ? undefined : "folder";
}

function listed(files: CollectionFiles, folder: string): string[] {
  try {
    return files.list(folder).map(({ name }) => name);
  } catch {
    // A new folder, or a file in its place: the names in it are taken as they are given.
    return [];
  }
}
