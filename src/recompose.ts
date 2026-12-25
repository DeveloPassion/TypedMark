import { basename, dirname } from "node:path";
import { readArtifact, sameData, type Data } from "./canonical";
import { contributedFiles, governedFolder, listEntries, nfc, serialize, type Source, type Unresolved } from "./compose";

/** One governed or license file of a composed state, before the default property sets are scoped. */
export interface StateFile {
  path: string;
  /** What is written when this version wins. */
  content: Buffer;
  /** Every text in which the tools leave this content on the disk. */
  forms: Buffer[];
  data?: Data;
  body: string;
  /** The source whose version wins, and every source that brings the same content (SCE-57). */
  winner: string;
  same: string[];
  /** Vendor keys to which the sources give different values (EXT-28). */
  vendor: string[];
  /** Vendor keys that only a version without effect has (EXT-27). */
  lost: string[];
  /** Default property sets kept away from this type (SCE-61). */
  scoped: string[];
}
/** What a collection holds when nobody changed it: its sources, merged in order (SCE-73). */
export interface State {
  files: Map<string, StateFile>;
  /** Every version of a file, in the order of the sources. */
  versions: Map<string, StateFile[]>;
  sources: Source[];
  defaults: string[];
}

/**
 * Compose the sources in memory (SCE-111). `rooted` names the source from which
 * the collection was instantiated: its files keep their bytes and their place.
 * Two sources that disagree are no error here, because the collection settled it.
 */
export function composeState(sources: Source[], rooted: string | undefined, metadataDirectory: string, unresolved: Unresolved): State {
  const versions = new Map<string, StateFile[]>();
  for (const source of sources)
    for (const file of source.name === rooted ? instantiatedFiles(source, metadataDirectory) : composedFiles(source, metadataDirectory, unresolved))
      versions.set(file.path, [...(versions.get(file.path) ?? []), file]);
  const files = new Map<string, StateFile>();
  for (const [path, all] of versions) {
    const winner = all.at(-1)!;
    const equal = all.filter((file) => file === winner || file.forms.some((form) => winner.forms.some((other) => sameText(form, other))));
    const vendor = Object.keys(winner.data ?? {}).filter(
      (key) => key.startsWith("x_") && all.some((file) => Object.hasOwn(file.data ?? {}, key) && !sameData(file.data![key], winner.data![key])),
    );
    const lost = [...new Set(all.flatMap((file) => Object.keys(file.data ?? {})))].filter(
      (key) => key.startsWith("x_") && !Object.hasOwn(winner.data ?? {}, key),
    );
    files.set(path, { ...winner, forms: equal.flatMap((file) => file.forms), same: equal.map((file) => file.winner), vendor, lost });
  }
  const own = (source: Source): string[] => source.config.default_property_sets ?? [];
  const defaults = [...new Set(sources.flatMap(own))];
  for (const [path, all] of versions)
    for (const file of [...all, files.get(path)!]) {
      if (typeOf(path, metadataDirectory) === undefined || !file.data || file.data.abstract === true) continue;
      // Sources that bring the same schema all contribute it, so the defaults of each apply.
      const theirs = sources.filter(({ name }) => name === file.winner || file.same.includes(name)).flatMap(own);
      const excluded = excludedSets(file.data);
      file.scoped = defaults.filter((set) => !theirs.includes(set) && !excluded.includes(set));
    }
  return { files, versions, sources, defaults };
}

/** The note type that a schema path declares. */
export const typeOf = (path: string, metadataDirectory: string): string | undefined =>
  dirname(path) === `${metadataDirectory}/schemas` && path.endsWith(".md") ? basename(path, ".md") : undefined;
export const excludedSets = (data: Data | undefined): string[] => (Array.isArray(data?.exclude_property_sets) ? data.exclude_property_sets : []);
/** A checkout can change line endings; that is not a change. */
export const sameText = (left: Buffer, right: Buffer): boolean => {
  const lines = (content: Buffer) => content.toString("latin1").replace(/\r\n/gu, "\n");
  return left.equals(right) || lines(left) === lines(right);
};

function instantiatedFiles(source: Source, metadataDirectory: string): StateFile[] {
  return [...source.files].map(([original, content]) => {
    const path = nfc(original);
    const folder = path.startsWith(`${metadataDirectory}/`) ? governedFolder(path.slice(metadataDirectory.length + 1)) : undefined;
    const file: StateFile = { path, content, forms: [content], body: "", winner: source.name, same: [], vendor: [], lost: [], scoped: [] };
    if (!folder) return file;
    try {
      const { data, body } = readArtifact(content);
      return { ...file, data, body, forms: [content, serialize(folder, data, body)] };
    } catch {
      // Without a canonical form, only the same bytes are the same content.
      return file;
    }
  });
}
function composedFiles(source: Source, metadataDirectory: string, unresolved: Unresolved): StateFile[] {
  const originals = new Map([...source.files].map(([path, content]) => [nfc(path), content]));
  return contributedFiles(source, metadataDirectory, unresolved).map(({ path, content, folder, data, body }) => {
    const original = folder && originals.get(path);
    return { path, content, forms: original ? [content, original] : [content], data, body, winner: source.name, same: [], vendor: [], lost: [], scoped: [] };
  });
}

/** The merged value of a list; undefined when no source declares it (SCE-59, SCE-65, SCE-143). */
export function mergedList(key: string, configs: Data[]): unknown[] | undefined {
  return configs.some((config) => Object.hasOwn(config, key)) ? distinct(configs.flatMap((config) => listEntries(key, config))) : undefined;
}
const entry = (value: unknown) => (typeof value === "string" ? nfc(value) : value);
const holds = (values: unknown[], value: unknown) => values.some((other) => sameData(entry(other), entry(value)));
export const distinct = (values: unknown[]): unknown[] =>
  values.reduce<unknown[]>((kept, value) => {
    if (!holds(kept, value)) kept.push(value);
    return kept;
  }, []);
export const without = (values: unknown[], others: unknown[]) => values.filter((value) => !holds(others, value));

/** The entries of one keyed mapping over all sources; a later source wins (SCE-66). */
export const mergedEntries = (key: string, configs: Data[]): Data => Object.assign({}, ...configs.map((config) => config[key] ?? {}));

/**
 * Bring the changes between two merged lists into the list of the collection.
 * A new entry goes beside its neighbor in the new list, because mapping rules
 * and default property sets depend on order. Undefined when the release
 * reorders entries of a list that the collection changed too.
 */
export function mergeList(local: unknown[], base: unknown[], target: unknown[]): unknown[] | undefined {
  if (sameData(local.map(entry), base.map(entry))) return target;
  const stay = (values: unknown[], others: unknown[]) => values.filter((value) => holds(others, value)).map(entry);
  if (!sameData(stay(base, target), stay(target, base))) return sameData(local.map(entry), target.map(entry)) ? target : undefined;
  const result = without(local, without(base, target));
  const at = (value: unknown) => result.findIndex((other) => sameData(entry(other), entry(value)));
  for (const [index, value] of target.entries()) {
    if (holds(base, value) || holds(result, value)) continue;
    const previous = target.slice(0, index).findLast((other) => at(other) >= 0);
    const following = target.slice(index + 1).find((other) => at(other) >= 0);
    result.splice(previous !== undefined ? at(previous) + 1 : following !== undefined ? at(following) : result.length, 0, value);
  }
  return result;
}

/** Where a new path goes: into the folders that exist, whose names can have another Unicode form on the disk. */
export function onDisk(paths: Iterable<string>): (path: string) => string {
  const folders = new Map<string, string>();
  for (const path of paths)
    for (let folder = dirname(path).replaceAll("\\", "/"); folder !== "." && !folders.has(nfc(folder)); folder = dirname(folder))
      folders.set(nfc(folder), folder);
  return (path) => {
    for (let folder = dirname(path); folder !== "."; folder = dirname(folder)) {
      const known = folders.get(nfc(folder));
      if (known !== undefined) return known + path.slice(folder.length);
    }
    return path;
  };
}
