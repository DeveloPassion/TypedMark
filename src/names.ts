import type { CollectionFiles } from "./collection-files";
import { InputError } from "./errors";
import { normalize } from "./posix-path";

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

/** The normalized path that a caller means, such as `A.md` for `./A.md`. */
export const normalizedPath = (path: string): string => normalize(path).normalize("NFC");

/** What the collection has at a path: nothing for a link and for a folder that is a collection of its own. */
function kindOf(files: CollectionFiles, path: string): Kind | undefined {
  const kind = files.kind(path);
  if (kind === undefined || kind === "link") return undefined;
  if (kind !== "folder") return "file";
  return files.exists(`${path}/typedmark.md`) ? undefined : "folder";
}

function listed(files: CollectionFiles, folder: string): string[] {
  try {
    return files.list(folder).map(({ name }) => name);
  } catch {
    // A new folder, or a file in its place: the names in it are taken as they are given.
    return [];
  }
}
