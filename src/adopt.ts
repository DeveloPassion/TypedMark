import { existsSync, lstatSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { diskFiles } from "./disk-files";
import { readCollectionModel } from "./folder";
import { getCapabilities } from "./adapter";
import { checkLinks } from "./add-system";
import { byName, MemoryFiles, withFiles } from "./collection-files";
import type { CollectionModel } from "./collection-model";
import { collectionState } from "./collection-state";
import { composeSystems, CompositionError, nfc, type CompositionResult } from "./compose";
import type { EditIssue } from "./edits";
import { interruption } from "./journal";
import { namesOnDisk, occupied } from "./names-on-disk";
import { compareUnicodeCodePoints } from "./order";
import { exclusionPatterns, isSubtreeExcluded } from "./paths";
import { summarizeFindings, type FindingCounts, type FindingGroup } from "./read";
import { removeTemporary } from "./removal";
import { applyUpdate, checkPlaces, CONFIG, frontmatter, type UpdatePlan, tree } from "./update";

export interface AdoptInput {
  /** A folder that is no collection yet, with or without notes. */
  folder: string;
  systemRoots: readonly string[];
  collectionName: string;
  description: string;
  schemaDirectory: string;
  /** Create the starter notes of the systems too. */
  starters?: boolean;
}
export interface AdoptPlan extends Pick<UpdatePlan, "files" | "removed" | "state"> {
  sources: Array<{ name: string; version: string }>;
  /** What the systems settle among themselves, as for a new collection. */
  collisions: CompositionResult["collisions"];
  starters: Array<{ path: string; action: "create" | "taken" | "left_out" }>;
  notes: {
    /** The notes of the folder that are in the collection. */
    total: number;
    /** How many have a type already, by the mappings of the systems. */
    typed: Record<string, number>;
    untyped: number;
    /** Notes that a system excludes, so that the collection does not see them. */
    excluded: string[];
  };
  /** What the folder does not meet yet. It never stops the adoption, because no note changes. */
  findings: { counts: FindingCounts; problems: FindingGroup[] };
  warnings: string[];
  unresolved: EditIssue[];
}

/**
 * Plan making a folder of notes a collection, in place (SCE-45, SCE-49). The collection is first made
 * from its systems in a temporary folder, as `compose` makes a new one, and its governed files then go
 * beside the notes. Only new files are written: no note changes, whatever its findings are.
 */
export async function planAdoption(input: AdoptInput): Promise<AdoptPlan> {
  const { schemaDirectory } = input;
  const folder = resolve(input.folder);
  const plan: AdoptPlan = {
    sources: [],
    collisions: [],
    starters: [],
    notes: { total: 0, typed: {}, untyped: 0, excluded: [] },
    findings: { counts: { error: 0, warn: 0, info: 0 }, problems: [] },
    warnings: [],
    unresolved: [],
    files: [],
    removed: [],
    state: undefined,
  };
  const unresolved = (rule: string, message: string) => void plan.unresolved.push({ rule, message });
  const interrupted = interruption(folder);
  if (interrupted) unresolved("ER-14", interrupted);
  else if (occupied(join(folder, CONFIG))) unresolved("CM-1", `${folder} has a typedmark.md already, so it is a collection. Use add to bring a system into it`);
  else if (lstatSync(folder).isSymbolicLink()) unresolved("CM-547", `${folder} is a link, and no collection is read behind one. Give the folder itself`);
  if (plan.unresolved.length) return plan;

  plan.state = collectionState(diskFiles(folder));
  const work = mkdtempSync(join(tmpdir(), "typedmark-adopt-"));
  try {
    const made = join(work, "collection");
    try {
      const { sources, collisions } = await composeSystems({ ...input, sourceRoots: [...input.systemRoots], targetRoot: made, alone: true });
      Object.assign(plan, { sources, collisions });
    } catch (error) {
      if (!(error instanceof CompositionError)) throw error;
      plan.unresolved.push(...error.issues);
      return plan;
    }
    // In one order on each disk.
    const built = new Map([...tree(made)].sort(([one], [other]) => compareUnicodeCodePoints(one, other)));
    const metadata = nfc(String(frontmatter(built.get(CONFIG)).metadata_directory ?? ".typedmark"));
    const disk = namesOnDisk(folder);
    const present = disk.forms(metadata, "folder").find((name) => occupied(join(folder, name)));
    if (present !== undefined && !isEmptyFolder(join(folder, present))) {
      unresolved("SCE-43", `${metadata} exists already in the folder, and no typedmark.md says what it is. Move it away, or bring its typedmark.md back`);
      return plan;
    }
    const isStarter = (path: string) => path !== CONFIG && !path.startsWith(`${metadata}/`);
    const taken = (path: string) => disk.forms(path).some((name) => occupied(join(folder, name)));
    plan.starters = [...built.keys()].filter(isStarter).map((path) => ({ path, action: !input.starters ? "left_out" : taken(path) ? "taken" : "create" }));
    const created = new Set(plan.starters.filter(({ action }) => action === "create").map(({ path }) => path));
    for (const [path, content] of built) if (!isStarter(path) || created.has(path)) plan.files.push({ path, content });
    // A starter can also need a folder where the disk has a file, or a link.
    checkPlaces(folder, plan, unresolved);
    if (plan.unresolved.length) return plan;

    const read = (files: AdoptPlan["files"]): CollectionModel =>
      readCollectionModel(
        { collectionRoot: folder, schemaDirectory, mode: "instantiated_collection", supportedExtensions: getCapabilities().extensions },
        { files: withFiles(diskFiles(folder), new MemoryFiles(files.map(({ path, content }) => [path, content] as const))) },
      );
    const alone = read(plan.files.filter(({ path }) => !created.has(path)));
    const after = created.size ? read(plan.files) : alone;
    // The files of the systems were valid alone. What is wrong with them here comes from the folder.
    for (const { path, rule_id: rule, severity, message } of after.report.results)
      if (severity === "error" && (path === CONFIG || path.startsWith(`${metadata}/`))) unresolved(rule, `${path}: ${message}`);
    if (created.size) checkLinks(alone, after, (rule, message) => unresolved(rule, `${message}, or adopt the folder without --starters`));
    report(plan, after, created);
    for (const inner of innerCollections(folder, metadata, after))
      plan.warnings.push(`CM-546 ${inner} makes its folder a collection of its own, so the collection does not see the notes there`);
    const parent = parentCollection(folder);
    if (parent) plan.warnings.push(`CM-546 The folder is inside the collection ${parent}, which does not see the notes of the folder any more after this`);
    return plan;
  } finally {
    // Only the temporary folder that this call made.
    removeTemporary(work);
  }
}

/** Write a plan with nothing unresolved, all or nothing. */
export function applyAdoption(folder: string, plan: AdoptPlan): void {
  applyUpdate(resolve(folder), plan);
}

/** What the collection says about the notes that were in the folder. */
function report({ notes, findings, state }: AdoptPlan, after: CollectionModel, created: ReadonlySet<string>): void {
  const own = after.documents.filter(({ path }) => !created.has(path));
  const typed = after.notes.filter(({ path }) => !created.has(path));
  notes.total = own.length;
  notes.untyped = own.length - typed.length;
  for (const type of typed.map(({ noteType }) => noteType).sort()) notes.typed[type] = (notes.typed[type] ?? 0) + 1;
  const seen = new Set(own.map(({ path }) => path));
  notes.excluded = [...state!.keys()].filter((path) => path.endsWith(".md") && !seen.has(path)).sort();
  Object.assign(findings, summarizeFindings(after.report));
}

const isEmptyFolder = (path: string) => lstatSync(path).isDirectory() && readdirSync(path).length === 0;

/** The configurations below a folder, by their names on the disk. On a disk that ignores case, a note `TypedMark.md` is one too. */
function innerCollections(folder: string, metadata: string, { config }: CollectionModel): string[] {
  const excludes = exclusionPatterns(config.exclude_paths);
  const visit = (inner: string): string[] =>
    readdirSync(join(folder, inner), { withFileTypes: true })
      .sort(byName)
      .flatMap((entry) => {
        const path = inner + entry.name;
        if (!entry.isDirectory() || path.normalize("NFC") === metadata || isSubtreeExcluded(path, excludes)) return [];
        if (!existsSync(join(folder, path, CONFIG))) return visit(`${path}/`);
        return [`${path}/${readdirSync(join(folder, path)).find((name) => name.toLowerCase() === CONFIG) ?? CONFIG}`];
      });
  return visit("");
}

/** The collection around a folder, if there is one. */
function parentCollection(folder: string): string | undefined {
  for (let last = folder, parent = dirname(folder); parent !== last; last = parent, parent = dirname(parent))
    if (existsSync(join(parent, CONFIG))) return parent;
  return undefined;
}
