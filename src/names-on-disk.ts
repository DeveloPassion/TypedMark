import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { diskFiles, kindAt } from "./disk-files";
import { type NamesOnDisk, namesOf } from "./names";

/** The names of the files in a folder on the disk. */
export const namesOnDisk = (root: string): NamesOnDisk => namesOf(diskFiles(root));

/** Whether something has this path, also a link that leads nowhere. */
export const occupied = (path: string): boolean => kindAt(path) !== undefined;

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
