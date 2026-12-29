import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { diskFiles } from "./disk-files";
import { type NamesOnDisk, namesOf, normalizedPath, severalFiles } from "./names";

/** The names of the files in a folder on the disk. */
export const namesOnDisk = (root: string): NamesOnDisk => namesOf(diskFiles(root));

/** Paths of notes that stand for several files. No writer can tell which one a link or an edit means, so each stops. */
export function sharedPaths(disk: NamesOnDisk, documents: ReadonlyArray<{ path: string }>): string[] {
  return [...new Set(documents.map(({ path }) => path))].flatMap((path) => {
    const { length } = disk.forms(path);
    return length > 1 ? [severalFiles(path, length)] : [];
  });
}

/** The same for a model that was read already, without another look at the disk: such a path has several documents. */
export function sharedNotes(documents: ReadonlyArray<{ path: string }>): string[] {
  const counts = new Map<string, number>();
  for (const { path } of documents) counts.set(path, (counts.get(path) ?? 0) + 1);
  return [...counts].flatMap(([path, count]) => (count > 1 ? [severalFiles(path, count)] : []));
}

/** The normalized path that a caller means. Windows takes both separators, and elsewhere a backslash is part of a name. */
export const logicalPath = (path: string): string => normalizedPath(sep === "\\" ? path.replaceAll("\\", "/") : path);

/** Whether something has this path, also a link that leads nowhere. */
export const occupied = (path: string): boolean => entryAt(path) !== undefined;

/**
 * Why a file cannot go to a path: a folder on the way takes it out of the
 * collection, is no folder, or has another name on a disk that ignores case.
 * `named` gives the name of each folder on the disk. Each folder is looked at once.
 */
export function obstacles(root: string, named = (folder: string) => folder): (path: string) => string | undefined {
  const known = new Map<string, string | undefined>();
  const look = (folder: string): string | undefined => {
    const name = join(root, named(folder));
    const entry = entryAt(name);
    if (!entry) return undefined;
    if (entry.isSymbolicLink()) return `${folder} is a link to another folder`;
    if (!entry.isDirectory()) return `${folder} is a file`;
    if (existsSync(join(name, "typedmark.md"))) return `${folder} is a collection of its own`;
    // The model has the name of the listing, so no link would reach a note under another spelling. Windows also has short names.
    if (listed(dirname(name)).includes(basename(name))) return undefined;
    return `the name of the folder ${folder} on the disk is ${basename(realpathSync.native(name))}`;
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
export function listedName(path: string): string | undefined {
  const [names, name] = [listed(dirname(path)), basename(path)];
  if (names.includes(name)) return name;
  const same = names.filter((other) => other.normalize("NFC").toLowerCase() === name.normalize("NFC").toLowerCase());
  return same.length === 1 && occupied(path) ? same[0] : undefined;
}

/** The configuration in any case. Without the flag `u`, no letter outside ASCII is equal to one of these. */
export const CONFIGURATION = /^typedmark\.md$/i;

/** Whether the disk of a collection finds a file under its name in another case. The configuration is the file that is there. */
export function ignoresCase(root: string): boolean {
  const names = listed(root);
  const own = names.find((name) => CONFIGURATION.test(name));
  const other = own === "typedmark.md" ? "TYPEDMARK.MD" : "typedmark.md";
  return own !== undefined && !names.includes(other) && occupied(join(root, other));
}

function entryAt(path: string) {
  try {
    return lstatSync(path, { throwIfNoEntry: false });
  } catch (error) {
    // Below a file there is nothing.
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
    throw error;
  }
}

function listed(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch {
    // A new folder, or a file in its place: the names in it are taken as they are given.
    return [];
  }
}

/** The folders and files of the metadata directory that the format names. */
const FORMAT_NAMES = ["schemas", "property-sets", "automations", "datasets", "views", "translations", "templates", "licenses", "history.md"];

/**
 * Between the names on the disk and the names of the format, for `typedmark.md` and what it
 * names in the metadata directory. A disk that ignores case finds `schemas` in a folder
 * `Schemas`, and so does the validator; a writer must know it for the same folder, or it takes
 * the file of the user for a new one. On any other disk, that folder is not one of the format,
 * and nothing changes. Both directions leave every other part of a path as it is.
 */
export function formatPaths(root: string, metadata: string) {
  const folder = listed(root).find((name) => name.normalize("NFC") === metadata) ?? metadata;
  const logical = new Map<string, string>();
  const disk = new Map<string, string>();
  for (const [parent, name] of [["", "typedmark.md"] as const, ...FORMAT_NAMES.map((name) => [folder, name] as const)]) {
    if (!existsSync(join(root, parent, name))) continue;
    const present = listed(join(root, parent));
    const found = present.includes(name) ? name : present.find((other) => other.toLowerCase() === name);
    if (found === undefined || found === name) continue;
    const prefix = parent && `${metadata}/`;
    logical.set(`${prefix}${found}`, `${prefix}${name}`);
    disk.set(`${prefix}${name}`, parent ? `${parent}/${found}` : found);
  }
  const start = /^(?:[^/]+\/)?[^/]+/u;
  // A name in the root is one segment, and a name of the metadata directory two.
  const replaced = (names: Map<string, string>) => (path: string) => {
    // The metadata directory can have another Unicode form on the disk than in the configuration.
    const known = (first: string) => names.get(first.normalize("NFC")) ?? first;
    const whole = path.replace(start, known);
    return whole === path ? path.replace(/^[^/]+/u, known) : whole;
  };
  return { logical: replaced(logical), disk: replaced(disk) };
}
