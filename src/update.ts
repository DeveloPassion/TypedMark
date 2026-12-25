import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getCapabilities } from "./adapter";
import { plainData, readArtifact, sameData } from "./canonical";
import type { CollectionModel, ManagedNote } from "./collection-model";
import { checkPathCase, checkTemplates, CONCATENATED, KEYED, listEntries, nfc, serialize, type Entry, type Source } from "./compose";
import { applyEdit, EditError, editFrontmatter, exactFrontmatter, hasFrontmatter, planEdit, renameFrontmatterKey, type EditIssue } from "./edits";
import { parseExpansions } from "./expansion-markers";
import { classifyConversion, isMapping, validateManagedFieldConstraints, type FieldDefinition } from "./field-values";
import { parseMarkdown } from "./frontmatter";
import { compareReleaseVersions } from "./history";
import { generate } from "./materialization";
import { linkedNotePath, redirectedLinks } from "./note-links";
import { namesOnDisk, sharedPaths, type NamesOnDisk } from "./names-on-disk";
import { exclusionPatterns } from "./paths";
import { composeState, distinct, excludedSets, mergedEntries, mergedList, mergeList, sameText, typeOf, without, type State, type StateFile } from "./recompose";
import { readStableCollection } from "./snapshot";
import { checkStoragePath, inNoteFolder, namePart, resolveStoragePath, type StorageDefinition } from "./storage";
import { prepareSystem } from "./system-import";
import { mandatoryTags } from "./templates";
import { readCollectionModel } from "./validator";

type Data = Record<string, any>;
export type Files = Map<string, Buffer>;
type Prepared = ReturnType<typeof prepareSystem>;

export interface UpdateOptions {
  /** Files and `typedmark.md#key` entries changed on both sides: keep the collection's version. */
  keep?: string[];
  /** The same, taking the new release's version. */
  take?: string[];
  /** Reviewed contents for governed files, for a merge by hand or a local file the release breaks. */
  replace?: Record<string, Buffer>;
  /** `type.field` values the update may remove (ME-15). */
  drop?: string[];
  /** `type.field` values for requirements no default satisfies (MN-306). */
  values?: Data;
}
export type ArtifactAction = "add" | "replace" | "remove" | "keep" | "reviewed" | "conflict";
export interface UpdatePlan {
  source: string;
  from: string;
  to: string;
  /** Governed files and configuration keys that the release or the collection changed (SCE-112). */
  artifacts: Array<{
    path: string;
    action: ArtifactAction;
    /** The source that wins, when it is not the updated one (SCE-68). */
    source?: string;
    /** The entries of a list that change; the others stay. */
    added?: unknown[];
    removed?: unknown[];
    /** Vendor keys of another source that have no effect after the update (EXT-27). */
    lost_vendor_keys?: string[];
  }>;
  /** Default property sets that the update newly keeps away from a type (SCE-61, SCE-63). */
  exclusions: Array<{ note_type: string; property_set: string; default_of: string[] }>;
  /** Default property sets that a type gets, because it no longer excludes them. */
  inclusions: Array<{ note_type: string; property_set: string }>;
  /** History operations between the releases, in order, with the notes each one changes (SCE-114). */
  operations: Array<Data & { version: string; notes: number }>;
  moves: Array<{ from: string; to: string }>;
  leftBehind: string[];
  /** Starter notes that only the new release has; an update does not create them. */
  newStarters: string[];
  /** Findings below error severity that the update introduces. */
  warnings: string[];
  unresolved: EditIssue[];
  /** Every file to write; `before` is the digest it must still have, absent for a new file. */
  files: Array<{ path: string; content: Buffer; before?: string }>;
  removed: Array<{ path: string; before: string }>;
}

export const CONFIG = "typedmark.md";
/** Identity and publishing fields belong to each collection (SCE-67, SCE-151). */
const OWN_KEYS = new Set(["name", "description", "version", "scaffold", "composition"]);
/** Publishing fields that only instantiation copies; a composition authors its own (SCE-67). */
const PUBLISHING = new Set(["label", "keywords", "audiences", "publisher", "license"]);
const UNSUPPORTED = new Set(["rename_note_type", "add_property_set", "remove_property_set", "rename_property_set"]);
/** Schema blocks with an operation of their own; `change_note_type` records every other key. */
const BLOCKS = new Set(["storage", "headings", "relationships", "template"]);
/** Keys that change no structure, so a release can change them without an operation. */
const DESCRIPTIVE = new Set(["label", "description", "icon", "guidance", "specification_version"]);
/** Holds the new files, the old files, and the journal while an update is written. */
export const WORK = ".typedmark-update";

const digest = (content: Buffer) => createHash("sha256").update(content).digest("hex");
// A checkout can change line endings; that is not a local change.
const text = (content: Buffer | undefined) => content?.toString("latin1").replace(/\r\n/gu, "\n");
export const frontmatter = (content: Buffer | undefined): Data => (content ? parseMarkdown(content).data : {});
const empty = (value: unknown) =>
  value === undefined || value === null || value === "" || (Array.isArray(value) && !value.length) || (isMapping(value) && !Object.keys(value).length);
const branch = (schema: Data | undefined, values: Data): StorageDefinition | undefined =>
  values.archived === true && schema?.storage?.archive ? schema.storage.archive : schema?.storage;

/**
 * Plan moving a collection to a newer release of one of its source systems
 * (SCE-109 to SCE-120). All sources are composed twice, with the old and with the
 * new release, which tells local changes from source changes (SCE-73, SCE-111).
 * Everything runs on a snapshot; the collection itself is only read.
 */
export function planUpdate(input: {
  collectionRoot: string;
  fromRoot: string;
  toRoot: string;
  /** The other source systems of the collection, at their recorded versions. */
  sourceRoots?: string[];
  schemaDirectory: string;
  options?: UpdateOptions;
}): UpdatePlan {
  const { collectionRoot, schemaDirectory, options = {} } = input;
  const plan: UpdatePlan = {
    source: "",
    from: "",
    to: "",
    artifacts: [],
    exclusions: [],
    inclusions: [],
    operations: [],
    moves: [],
    leftBehind: [],
    newStarters: [],
    warnings: [],
    unresolved: [],
    files: [],
    removed: [],
  };
  // Both states read the other sources, so one problem can come up twice.
  const unresolved = (rule: string, message: string) => {
    if (!plan.unresolved.some((issue) => issue.rule === rule && issue.message === message)) plan.unresolved.push({ rule, message });
  };
  if (existsSync(join(collectionRoot, WORK))) {
    unresolved("SCE-115", `An earlier update was interrupted; put the old files back with update <collection> --recover`);
    return plan;
  }
  const release = (root: string, name: string): Source | undefined => {
    try {
      const prepared = prepareSystem(root, schemaDirectory);
      return { ...prepared, name: prepared.source.name, config: plainData(prepared.configuration) };
    } catch (error) {
      unresolved("SCE-42", `The ${name} cannot be used: ${message(error)}`);
      return undefined;
    }
  };
  const old = release(input.fromRoot, "old release"),
    next = release(input.toRoot, "new release"),
    others = (input.sourceRoots ?? []).flatMap((root) => release(root, `source ${root}`) ?? []);
  if (!old || !next || plan.unresolved.length) return plan;
  Object.assign(plan, { source: next.source.name, from: old.source.version, to: next.source.version });
  const starters = new Set(old.notes.map((note) => note.path));
  plan.newStarters = next.notes.map((note) => note.path).filter((path) => !starters.has(path));

  const includePaths = [...new Set([old, next, ...others].flatMap((source) => [...source.files.keys()]))].filter(
    (path) => !path.startsWith(`${old.metadataDirectory}/`),
  );
  return readStableCollection(
    collectionRoot,
    (stage, info) => {
      const read = stageReader(stage, schemaDirectory, info.blockedPaths);
      const before = read();
      if (!conformsBefore(before, unresolved)) return plan;
      for (const issue of sharedPaths(namesOnDisk(stage), before.documents)) unresolved("ER-14", issue);
      const local = exactFrontmatter(readFileSync(join(stage, CONFIG), "utf8"));
      if (!local) unresolved("SCE-54", `${CONFIG} cannot be read for a merge`);
      else checkLineage(local, old, next, others, unresolved);
      if (plan.unresolved.length) return plan;
      const changes = classifiedChanges(old, next, unresolved);
      if (plan.unresolved.length) return plan;

      const original = tree(stage);
      const states = recompose(local!, original, old, next, others, unresolved);
      if (plan.unresolved.length) return plan;
      const kept = installArtifacts(stage, original, local!, states, old, next, options, plan, unresolved);
      if (plan.unresolved.length) return plan;
      const after = read();
      if (!interpretable(after, plan, unresolved)) return plan;

      plan.operations = changes.map((change) => ({ ...change, notes: 0 }));
      const sources = new RegExp(`^${old.metadataDirectory.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}/(views|datasets)/`, "u");
      if (
        plan.artifacts.some(({ path, action }) => sources.test(path) && !["add", "keep"].includes(action)) &&
        before.documents.some((note) => parseExpansions(note.body).expansions.length)
      )
        unresolved("ME-30", "The release changes or removes a view or dataset, and notes contain generated content; this tool does not refresh it");
      // The snapshot holds what the old exclusions let through, so newly admitted files would go unchecked.
      const patterns = new Set(exclusionPatterns(after.config.exclude_paths));
      for (const pattern of exclusionPatterns(before.config.exclude_paths))
        if (!patterns.has(pattern)) unresolved("SCE-119", `The release stops excluding ${pattern}; this tool cannot check the files that this adds`);
      for (const name of [...(options.drop ?? []), ...Object.keys(options.values ?? {})]) {
        const [type, field] = name.split(/\.(.*)/su) as [string, string | undefined];
        const known = [before, after].some((model) =>
          model.notes.some((note) => note.noteType === type && (Object.hasOwn(note.fields, field ?? "") || Object.hasOwn(note.stored, field ?? ""))),
        );
        if (!known && !changes.some((change) => change.note_type === type && [change.field, change.from, change.to].includes(field)))
          unresolved("SCE-113", `${name} names no field of a note in the collection`);
      }
      const migrated = new Map(after.notes.map((note) => [note.path, note]));
      const disk = namesOnDisk(stage);
      for (const note of before.notes)
        editing(note.path, unresolved, () => migrateNote(stage, disk, note, migrated.get(note.path), before, after, kept, options, plan, unresolved));
      if (plan.unresolved.length) return plan;

      refile(stage, schemaDirectory, before, read, plan, unresolved);
      if (plan.unresolved.length) return plan;

      compareFindings(before, read(), plan, unresolved);
      if (!plan.unresolved.length) collectChanges(original, tree(stage), plan);
      return plan;
    },
    { includePaths, rejectMetadataLinks: true },
  );
}

type Unresolved = (rule: string, message: string) => void;

/** Run an edit; a file that the editor cannot change safely is a point to settle by hand, with its name. */
export function editing(path: string, unresolved: Unresolved, action: () => void): void {
  try {
    action();
  } catch (error) {
    if (!(error instanceof EditError)) throw error;
    unresolved(error.rule_id, `${path}: ${error.message.slice(error.rule_id.length + 2)}`);
  }
}
/** Reads the staged copy of a collection as it is at the time of the call. */
export const stageReader = (stage: string, schemaDirectory: string, blockedPaths: ReadonlySet<string>) => () =>
  readCollectionModel(
    { collectionRoot: stage, schemaDirectory, mode: "instantiated_collection", supportedExtensions: getCapabilities().extensions },
    { blockedPaths },
  );
export function conformsBefore({ report, configurationIssue }: CollectionModel, unresolved: Unresolved): boolean {
  // A collection that still has no concrete type can get its first one from the system (FND-76).
  const errors = report.results.filter((result) => result.severity === "error" && (configurationIssue || result.rule_id !== "FND-76"));
  if (!errors.length && report.evaluation === "complete") return true;
  const first = errors[0];
  unresolved("SCE-119", `The collection does not conform before the update${first ? `: ${first.path}: ${first.message}` : ""}`);
  return false;
}
/** A broken configuration or schema makes every later step meaningless. */
export function interpretable(after: CollectionModel, plan: Pick<UpdatePlan, "unresolved">, unresolved: Unresolved): boolean {
  if (!after.configurationIssue && !after.associationIssue && !after.schemaIssues?.size) return true;
  for (const result of after.report.results) if (result.severity === "error") unresolved(result.rule_id, `${result.path}: ${result.message}`);
  if (!plan.unresolved.length) unresolved("SCE-119", "The updated configuration or schemas cannot be interpreted");
  return false;
}
/** Every error stops the change; a finding below error severity is reported when it is new. */
export function compareFindings(before: CollectionModel, after: CollectionModel, plan: Pick<UpdatePlan, "warnings">, unresolved: Unresolved): void {
  const known = new Set(before.report.results.map((result) => `${result.path}: ${result.message}`));
  for (const result of after.report.results) {
    const line = `${result.path}: ${result.message}`;
    if (result.severity === "error") unresolved(result.rule_id, line);
    else if (!known.has(line)) plan.warnings.push(`${result.rule_id} ${line}`);
  }
  if (after.report.evaluation !== "complete") unresolved("SCE-119", "The updated collection cannot be fully validated");
}
/** The files that differ between the collection and its changed copy. */
export function collectChanges(original: Files, result: Files, plan: Pick<UpdatePlan, "files" | "removed">): void {
  for (const [path, content] of result) {
    const previous = original.get(path);
    if (!previous?.equals(content)) plan.files.push({ path, content, ...(previous ? { before: digest(previous) } : {}) });
  }
  for (const [path, content] of original) if (!result.has(path)) plan.removed.push({ path, before: digest(content) });
}

interface Journal {
  /** Every path the update touches, with its content digests before and after. */
  entries: Array<{ path: string; before?: string; after?: string; mode?: number }>;
  folders: string[];
}

/**
 * Apply a plan with nothing unresolved, all or nothing. The new and old contents
 * and a journal go to a work folder first; a failure restores from it, and so
 * does `recoverUpdate` after an interrupted process.
 */
export function applyUpdate(collectionRoot: string, plan: Pick<UpdatePlan, "unresolved" | "files" | "removed">): void {
  if (plan.unresolved.length) throw new Error("The update plan has unresolved requirements");
  const at = (path: string) => join(collectionRoot, path);
  const work = at(WORK);
  if (existsSync(work)) throw new Error("An earlier update was interrupted; recover it first");
  // The plan has the names on the disk, but its snapshot has no hidden files, so a new file looks for its place again.
  const disk = namesOnDisk(collectionRoot);
  const files = plan.files.map((file) => (file.before === undefined ? { ...file, path: disk.of(file.path) } : file));
  const leaving = [...files, ...plan.removed].filter((file) => file.before !== undefined);
  for (const { path, before } of leaving)
    if (!existsSync(at(path)) || digest(readFileSync(at(path))) !== before)
      throw new Error(`${path} changed after the update was planned; nothing was written`);
  // On a case-insensitive disk, a file that only changes case finds itself at its target.
  const freed = new Set(plan.removed.map(({ path }) => path.toLowerCase()));
  const written = new Set(files.map(({ path }) => path.toLowerCase()));
  for (const { path, before } of files)
    if (before === undefined && existsSync(at(path)) && !freed.has(path.toLowerCase())) throw new Error(`${path} is taken; nothing was written`);

  const folders = new Set<string>();
  for (const { path } of files) for (let folder = dirname(path); folder !== "." && !existsSync(at(folder)); folder = dirname(folder)) folders.add(folder);
  const journal: Journal = {
    entries: [...files.map(({ path, content, before }) => ({ path, before, after: digest(content) })), ...plan.removed].map((entry) => ({
      ...entry,
      ...(entry.before === undefined ? {} : { mode: statSync(at(entry.path)).mode }),
    })),
    folders: [...folders].sort((left, right) => right.length - left.length),
  };
  mkdirSync(work);
  try {
    files.forEach(({ content }, index) => writeFileSync(join(work, `${index}.new`), content));
    journal.entries.forEach(({ path, before }, index) => before !== undefined && writeFileSync(join(work, `${index}.old`), readFileSync(at(path))));
    // Nothing in the collection changes before the journal is complete.
    writeFileSync(join(work, "journal.tmp"), JSON.stringify(journal));
    renameSync(join(work, "journal.tmp"), join(work, "journal.json"));
    for (const { path } of plan.removed) if (written.has(path.toLowerCase())) remove(at(path));
    files.forEach(({ path }, index) => {
      mkdirSync(dirname(at(path)), { recursive: true });
      const { mode } = journal.entries[index]!;
      // A rename replaces the old file in one step, so the path is never missing. Windows refuses a read-only target.
      if (mode !== undefined) chmodSync(at(path), mode | 0o200);
      retry(() => renameSync(join(work, `${index}.new`), at(path)));
      if (mode !== undefined) chmodSync(at(path), mode);
    });
    for (const { path } of plan.removed) if (!written.has(path.toLowerCase())) remove(at(path));
  } catch (error) {
    try {
      recoverUpdate(collectionRoot);
    } catch (failure) {
      throw new Error(`${message(error)}; ${message(failure)}`, { cause: error });
    }
    throw error;
  }
  finish(work);
  removeEmptied(
    collectionRoot,
    plan.removed.map(({ path }) => path),
  );
}

/** Put the old files of an interrupted update back. Files edited since are never overwritten. */
export function recoverUpdate(collectionRoot: string): void {
  const at = (path: string) => join(collectionRoot, path);
  const work = at(WORK);
  if (!existsSync(work)) throw new Error("There is no interrupted update to recover");
  if (existsSync(join(work, "journal.json"))) {
    const journal = JSON.parse(readFileSync(join(work, "journal.json"), "utf8")) as Journal;
    const problems: string[] = [];
    const attempt = (path: string, action: () => void) => {
      try {
        retry(action);
      } catch (error) {
        problems.push(`${path}: ${message(error)}`);
      }
    };
    const known = new Set(journal.entries.flatMap((entry) => [entry.before, entry.after]));
    const edited = journal.entries.filter(({ path }) => existsSync(at(path)) && !known.has(digest(readFileSync(at(path)))));
    if (edited.length)
      throw new Error(`These files changed after the interrupted update; ${WORK} keeps the old contents: ${edited.map((entry) => entry.path).join(", ")}`);
    const lost = journal.entries.filter(({ before }, index) => before !== undefined && !existsSync(join(work, `${index}.old`)));
    if (lost.length) throw new Error(`${WORK} no longer holds the old contents of ${lost.map((entry) => entry.path).join(", ")}; nothing was restored`);
    // A new file goes first: when only its case differs from an old name, the old name comes back with the copy.
    for (const { path, before } of journal.entries) if (before === undefined && existsSync(at(path))) attempt(path, () => remove(at(path)));
    journal.entries.forEach(({ path, before, mode }, index) => {
      if (before === undefined || (existsSync(at(path)) && digest(readFileSync(at(path))) === before)) return;
      attempt(path, () => {
        mkdirSync(dirname(at(path)), { recursive: true });
        if (existsSync(at(path))) chmodSync(at(path), statSync(at(path)).mode | 0o200);
        writeFileSync(at(path), readFileSync(join(work, `${index}.old`)));
        if (mode !== undefined) chmodSync(at(path), mode);
      });
    });
    if (problems.length)
      throw new Error(`Some files are not restored; ${WORK} keeps their old contents, and update --recover tries again: ${problems.join("; ")}`);
    for (const folder of journal.folders) if (existsSync(at(folder)) && !readdirSync(at(folder)).length) rmdirSync(at(folder));
  }
  finish(work);
}

/** Without its journal the work folder restores nothing, so removing the journal commits the result. */
function finish(work: string): void {
  retry(() => rmSync(join(work, "journal.json"), { force: true }));
  retry(() => rmSync(work, { recursive: true, force: true }));
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Sync tools, editors, and virus scanners hold files for a moment on Windows. */
function retry(action: () => void): void {
  for (let attempt = 0; ; attempt++) {
    try {
      return action();
    } catch (error) {
      if (attempt === 5 || !["EPERM", "EBUSY", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 << attempt);
    }
  }
}

function remove(path: string): void {
  chmodSync(path, statSync(path).mode | 0o200);
  retry(() => rmSync(path));
}

/** Folders that the moves emptied go too, up to the collection root. */
function removeEmptied(root: string, paths: string[]): void {
  for (const path of paths)
    for (let folder = dirname(path); folder !== "." && existsSync(join(root, folder)) && !readdirSync(join(root, folder)).length; folder = dirname(folder))
      rmdirSync(join(root, folder));
}

function checkLineage(config: Data, old: Source, next: Source, others: Source[], unresolved: Unresolved): void {
  const sources: Array<{ name: string; version: string }> = config.composition?.sources ?? [];
  if (!sources.length) return unresolved("SCE-109", "The collection has no source system");
  const list = (entries: Array<{ name: string; version: string }>) => entries.map(({ name, version }) => `${name} ${version}`).join(", ");
  const source = sources.find(({ name }) => name === old.name);
  if (!source || old.source.version !== source.version)
    unresolved("SCE-50", `The collection comes from ${list(sources)}, but the old release is ${list([old.source])}`);
  if (next.name !== old.name) unresolved("SCE-50", `The new release is ${next.name}, not ${old.name}`);
  else if (compareReleaseVersions(next.source.version, old.source.version) <= 0)
    unresolved("SCE-110", `Version ${next.source.version} is not newer than ${old.source.version}`);
  for (const [index, { source: given }] of others.entries()) {
    if (given.name === old.name || others.findIndex(({ name }) => name === given.name) < index)
      unresolved("CM-130", `${given.name} is given twice; --source names each other source system once`);
    else if (!sources.some(({ name, version }) => name === given.name && version === given.version))
      unresolved("SCE-50", `The collection comes from ${list(sources)}, but --source gives ${list([given])}`);
  }
  // Without them, a file that two sources share looks like a file of the updated one.
  for (const needed of sources)
    if (needed.name !== old.name && !others.some(({ name }) => name === needed.name))
      unresolved("SCE-50", `The collection also comes from ${list([needed])}; name the folder of that release with --source`);
  const metadata = new Set([old, next, ...others].map((system) => nfc(system.metadataDirectory)).concat(nfc(config.metadata_directory ?? ".typedmark")));
  if (metadata.size > 1) unresolved("SCE-58", `The metadata directories differ: ${[...metadata].join(", ")}`);
}

interface States {
  base: State;
  target: State;
  metadataDirectory: string;
  /** The source from which the collection was instantiated, if any. */
  root: string | undefined;
}
/** The state that the sources give with the old release and with the new one (SCE-111). */
function recompose(local: Data, original: Files, old: Source, next: Source, others: Source[], unresolved: Unresolved): States {
  const metadataDirectory = nfc(old.metadataDirectory);
  const names: string[] = local.composition.sources.map(({ name }: Data) => name);
  const present = new Set([...original.keys()].map(nfc));
  // `compose` and `add` give each source a license folder; instantiation keeps the files of the first one in place.
  const licenses = `${metadataDirectory}/licenses/${nfc(names[0]!)}/`;
  const root = [...present].some((path) => path.startsWith(licenses)) ? undefined : names[0];
  const state = (updated: Source) =>
    composeState(
      names.map((name) => (name === old.name ? updated : others.find((source) => source.name === name)!)),
      root,
      metadataDirectory,
      unresolved,
    );
  const [base, target] = [state(old), state(next)];
  const history = `${metadataDirectory}/history.md`;
  if (!present.has(history)) for (const { files } of [base, target]) files.delete(history);
  return { base, target, metadataDirectory, root };
}

/** The physically declared definitions of each note type, and the other keyed artifacts (SCE-106, SCE-147). */
function inventory(system: Prepared) {
  const documents = (folder: string) =>
    new Map(
      [...system.files]
        .filter(([path]) => path.startsWith(`${system.metadataDirectory}/${folder}/`) && path.endsWith(".md"))
        .map(([path, content]) => [basename(path, ".md"), frontmatter(content)] as const),
    );
  const schemas = documents("schemas");
  const types = new Map([...schemas].map(([type, schema]) => [type, new Map<string, Data>(Object.entries(schema.frontmatter ?? {}))]));
  return {
    schemas,
    types,
    keyed: { view: documents("views"), dataset: documents("datasets"), automation: documents("automations") } as Record<string, Map<string, Data>>,
  };
}

const structural = (value: Data | null | undefined): Data =>
  Object.fromEntries(Object.entries(value ?? {}).filter(([key]) => !DESCRIPTIVE.has(key) && !key.startsWith("x_")));
/** The structural part of a field definition at every level. */
const constraints = (definition: Data | null | undefined): Data => {
  const own = structural(definition);
  if (isMapping(own.fields)) own.fields = Object.fromEntries(Object.entries(own.fields as Data).map(([name, child]) => [name, constraints(child)]));
  if (isMapping(own.items)) own.items = constraints(own.items as Data);
  return own;
};
/** Names of nested fields, which no supported operation migrates. */
const nested = (definition: Data | null | undefined, prefix = ""): string[] => [
  ...Object.entries((definition?.fields ?? {}) as Data).flatMap(([name, child]) => [prefix + name, ...nested(child, `${prefix}${name}.`)]),
  ...(definition?.items ? nested(definition.items, `${prefix}[].`) : []),
];
/** Stands for the definition of a field added between the releases, which only the new release shows. */
const ADDED: Data = {};

/**
 * The operations between the two releases. They must explain every structural
 * difference, so no rename or removal is ever guessed (SCE-105, SCE-117, SCE-156).
 */
function classifiedChanges(old: Prepared, next: Prepared, unresolved: (rule: string, message: string) => void): Array<Data & { version: string }> {
  const history: Array<{ version: string; changes: Data[] }> = frontmatter(next.files.get(`${next.metadataDirectory}/history.md`)).history ?? [];
  if (!history.some((entry) => compareReleaseVersions(entry.version, old.source.version) === 0)) {
    unresolved("SCE-156", `The new release has no change history from ${old.source.version} to ${next.source.version}`);
    return [];
  }
  const changes = history
    .filter((entry) => compareReleaseVersions(entry.version, old.source.version) > 0)
    .flatMap((entry) => entry.changes.map((change) => ({ ...change, version: entry.version }) as Data & { version: string }));
  for (const change of changes) {
    if (UNSUPPORTED.has(change.op) || Object.hasOwn(change, "property_set"))
      unresolved("SCE-120", `${change.version} ${change.op} is not supported by this tool yet`);
    else if ([change.field, change.from].some((field) => typeof field === "string" && field.includes(".")))
      unresolved("SCE-120", `${change.version} ${change.op} on the nested field ${change.field ?? change.from} is not supported by this tool yet`);
  }
  const sets = (system: Prepared) =>
    JSON.stringify(
      [...system.files]
        .filter(([path]) => path.startsWith(`${system.metadataDirectory}/property-sets/`))
        .map(([path, bytes]) => [path, text(bytes)])
        .sort(),
    );
  if (sets(old) !== sets(next)) unresolved("SCE-120", "Changes to property sets are not supported by this tool yet");

  const state = inventory(old),
    goal = inventory(next);
  const diverges = (text: string) => unresolved("SCE-156", `The change history is incomplete: ${text}`);
  // Changed blocks and definitions that an operation records; fields follow their later renames.
  const recorded = new Set<string>();
  const appeared = new Set<string>();
  for (const change of changes) {
    const [verb, kind] = [change.op.split("_")[0], change.op.split("_").slice(1).join("_")];
    const where = `${change.version} ${change.op}`;
    if (kind === "note_type" && verb !== "change") {
      const present = state.types.has(change.note_type);
      if (present === (verb === "add")) diverges(`${where} ${change.note_type} does not apply`);
      if (verb === "add") state.types.set(change.note_type, new Map()), appeared.add(change.note_type);
      else state.types.delete(change.note_type);
    } else if (kind === "field") {
      const fields = state.types.get(change.note_type);
      const name = change.field ?? change.from;
      if (!fields || fields.has(name) === (verb === "add") || (verb === "rename" && fields.has(change.to))) {
        diverges(`${where} ${change.note_type}.${name} does not apply`);
        continue;
      }
      const key = `field ${change.note_type}.`;
      const definition = fields.get(name);
      if (verb === "add") fields.set(name, ADDED);
      if (verb === "change") recorded.add(key + name);
      if (verb === "retype" && definition !== ADDED) {
        if (definition?.type !== undefined && definition.type !== change.from_type)
          diverges(`${where} ${change.note_type}.${name} starts from ${change.from_type}, but the field is ${definition.type}`);
        fields.set(name, { ...definition, type: change.to_type });
        recorded.add(key + name);
      }
      if (verb === "rename") {
        fields.set(change.to, definition!);
        if (recorded.delete(key + name)) recorded.add(key + change.to);
      }
      if (verb === "remove" || verb === "rename") fields.delete(name);
      if (verb === "remove") recorded.delete(key + name);
    } else if (state.keyed[kind] && verb !== "change") {
      const set = state.keyed[kind]!;
      if (set.has(change[kind]) === (verb === "add")) diverges(`${where} ${change[kind]} does not apply`);
      if (verb === "add") set.set(change[kind], ADDED);
      else set.delete(change[kind]);
    } else recorded.add(`${kind} ${change[kind] ?? change.note_type ?? ""}`.trim());
  }
  const compare = (kind: string, actual: Iterable<string>, expected: Iterable<string>, prefix = "") => {
    const left = new Set(actual),
      right = new Set(expected);
    for (const name of right) if (!left.has(name)) diverges(`no operation adds the ${kind} ${prefix}${name}`);
    for (const name of left) if (!right.has(name)) diverges(`no operation removes or renames the ${kind} ${prefix}${name}`);
  };
  const same = isDeepStrictEqual;
  compare("note type", state.types.keys(), goal.types.keys());
  for (const [type, fields] of goal.types) {
    const replayed = state.types.get(type);
    if (!replayed) continue;
    compare("field", replayed.keys(), fields.keys(), `${type}.`);
    for (const [field, definition] of fields) {
      const source = replayed.get(field);
      if (!source || source === ADDED) continue;
      if (source.type !== definition?.type) diverges(`no operation changes ${type}.${field} from ${source.type} to ${definition?.type}`);
      else if (!same(nested(source).sort(), nested(definition).sort()))
        unresolved("SCE-120", `Changes to the nested fields of ${type}.${field} are not supported by this tool yet`);
      else if (!same(constraints(source), constraints(definition)) && !recorded.has(`field ${type}.${field}`))
        diverges(`no operation records the change to ${type}.${field}`);
    }
    const left = state.schemas.get(type);
    if (!left || appeared.has(type)) continue;
    const right = goal.schemas.get(type)!;
    for (const key of new Set([...Object.keys(structural(left)), ...Object.keys(structural(right))])) {
      if (key === "frontmatter" || same(left[key], right[key])) continue;
      const kind = BLOCKS.has(key) ? key : "note_type";
      if (!recorded.has(`${kind} ${type}`)) diverges(`no change_${kind} operation records the change to ${key} of ${type}`);
    }
    const template = (system: Prepared, schema: Data) =>
      text(system.files.get(`${system.metadataDirectory}/templates/${schema.template?.file ?? `${type}.md`}`));
    if (template(old, left) !== template(next, right) && !recorded.has(`template ${type}`))
      diverges(`no change_template operation records the change to the template of ${type}`);
  }
  for (const kind of Object.keys(goal.keyed)) {
    compare(kind, state.keyed[kind]!.keys(), goal.keyed[kind]!.keys());
    for (const [name, content] of goal.keyed[kind]!) {
      const source = state.keyed[kind]!.get(name);
      if (source && source !== ADDED && !same(structural(source), structural(content)) && !recorded.has(`${kind} ${name}`))
        diverges(`no change_${kind} operation records the change to ${name}`);
    }
  }
  const configuration = [old, next].map((system) => {
    const data = structural(system.configuration.toJS() as Data);
    for (const key of [...OWN_KEYS, "keywords", "audiences", "publisher", "license"]) delete data[key];
    return data;
  });
  if (!same(configuration[0], configuration[1]) && !recorded.has("collection")) diverges("no change_collection operation records the change to typedmark.md");
  return changes;
}

/**
 * Three-way comparison of every governed file, then of each configuration key.
 * A file replaces another whole (SCE-57). Returns the note types that the
 * operations of the updated source do not reach, because its schema does not
 * win in the collection (SCE-116).
 */
function installArtifacts(
  stage: string,
  original: Files,
  local: Data,
  { base, target, metadataDirectory, root }: States,
  old: Source,
  next: Source,
  options: UpdateOptions,
  plan: UpdatePlan,
  unresolved: Unresolved,
): Set<string> {
  const keep = new Set(options.keep?.map(nfc)),
    take = new Set(options.take?.map(nfc)),
    replace = new Map(Object.entries(options.replace ?? {}).map(([path, content]) => [nfc(path), content]));
  const used = new Set<string>(),
    kept = new Set<string>();
  interface Sides {
    present: boolean;
    removes: boolean;
    localIsBase: boolean;
    localIsTarget: boolean;
    baseIsTarget: boolean;
    /** Why the choice is with the user although only one side changed. */
    question?: string;
    detail?: Omit<UpdatePlan["artifacts"][number], "path" | "action">;
  }
  /** Whether the new version wins; false too when nobody chose between two changes. */
  const settle = (path: string, sides: Sides): boolean => {
    const { present, removes, localIsBase, localIsTarget, baseIsTarget, question, detail } = sides;
    const change: ArtifactAction = removes ? "remove" : present ? "replace" : "add";
    if (baseIsTarget || localIsTarget) {
      if (!localIsBase && baseIsTarget) plan.artifacts.push({ path, action: "keep" });
      return false;
    }
    if (localIsBase && !question) {
      plan.artifacts.push({ path, action: change, ...detail });
      return true;
    }
    used.add(path);
    if (keep.has(path) === take.has(path)) {
      plan.artifacts.push({ path, action: "conflict", ...detail });
      const how =
        question ??
        (!present
          ? "The collection removed it and the release changed it"
          : removes
            ? "The collection changed it and the release removed it"
            : "Both the collection and the release changed it");
      unresolved("SCE-112", `${path}: ${how}; choose --keep or --take`);
      return false;
    }
    if (keep.has(path)) kept.add(path);
    plan.artifacts.push({ path, action: keep.has(path) ? "keep" : change, ...(keep.has(path) ? {} : detail) });
    return take.has(path);
  };
  const values = (key: string, mine: unknown, from: unknown, to: unknown, extra: Pick<Sides, "question" | "detail"> = {}) => {
    const same = (left: unknown, right: unknown) => (left === undefined) === (right === undefined) && sameData(left, right);
    return settle(`${CONFIG}#${key}`, {
      present: mine !== undefined,
      removes: to === undefined,
      localIsBase: same(mine, from),
      localIsTarget: same(mine, to),
      baseIsTarget: same(from, to),
      ...extra,
    });
  };

  const present = new Map([...original].map(([path, content]) => [nfc(path), { path, content }]));
  const place = namesOnDisk(stage).of;
  // The configuration comes first, because the default property sets decide what a type leaves out.
  const changes = mergeConfiguration(local, base, target, old, next, root, { settle: values, keep, take, used }, plan, unresolved);
  const configured = plan.artifacts.splice(0);
  const localDefaults: string[] = local.default_property_sets ?? [];
  const defaults: string[] = (Object.hasOwn(changes, "default_property_sets") ? (changes.default_property_sets as string[] | undefined) : localDefaults) ?? [];
  /** Defaults that the collection declares itself; they apply to every type (SCE-62). */
  const ownDefaults = without(localDefaults, base.defaults);
  const dropped = without(localDefaults, defaults);
  /** Defaults that the release brings; they stay away from the types of the collection (SCE-61). */
  const arriving = without(without(defaults, localDefaults), base.defaults) as string[];
  const writes: Array<[string, Buffer]> = [];
  const removals = new Set<string>();
  /** The files that decide which template a type gets; a choice of the user answers for every source. */
  const entries = new Map<string, Entry>();
  const everyone = target.sources.map(({ name }) => name);
  for (const path of [...new Set([...base.files.keys(), ...target.files.keys(), ...replace.keys()])].sort()) {
    const mine = present.get(path),
      type = typeOf(path, metadataDirectory);
    // Which defaults a type leaves out is merged by itself; it is no change to the schema.
    const mineSets = mine && type ? excludedSets(readData(mine.content)) : [];
    const compared = (file: StateFile | undefined) => {
      if (!mine || !file) return !mine && !file;
      if (!type) return file.forms.some((form) => sameText(form, mine.content));
      const expected = [...excludedSets(file.data), ...file.scoped];
      const known = new Set([...base.defaults, ...target.defaults, ...localDefaults]);
      const differing = [...without(mineSets, expected), ...without(expected, mineSets)] as string[];
      return differing.every((set) => known.has(set)) && file.forms.some((form) => sameText(withoutSets(form), withoutSets(mine.content)));
    };
    let from = base.files.get(path),
      to = target.files.get(path);
    // The collection can hold the version of the updated source although a later source has one too: that choice of the user stays.
    const chosen = mine && !compared(from) ? base.versions.get(path)?.find((file) => file.winner === next.name && compared(file)) : undefined;
    if (chosen) {
      from = chosen;
      to = target.versions.get(path)?.find((file) => file.winner === next.name) ?? to;
    }
    if (to) entries.set(path, { path, content: to.content, data: to.data, body: to.body, winner: to.winner, same: to.same });
    // The operations tell nothing about a schema that another source wrote.
    if (type && [from, to].some((file) => file && file.winner !== next.name)) kept.add(path);
    const reviewed = replace.get(path);
    if (reviewed) {
      if (!path.startsWith(`${metadataDirectory}/`) || path.split("/").includes("..")) {
        unresolved("SCE-113", `${path}: only a file under ${metadataDirectory} can be replaced`);
        continue;
      }
      if (!mine && !to) {
        unresolved("SCE-113", `${path} is not a file of the collection or of the new release`);
        continue;
      }
      plan.artifacts.push({ path, action: "reviewed" });
      if (to) entries.get(path)!.same = everyone;
      const content = type ? scope(path, type, reviewed, scopedSets(reviewed, from, to, mine && mineSets, true)) : reviewed;
      writes.push([mine?.path ?? place(path), content]);
      continue;
    }
    const equal = !from || !to ? !from && !to : sameText(from.content, to.content);
    const changedHands =
      from && to && from.winner !== to.winner && !from.forms.some((form) => to!.forms.some((other) => sameText(form, other)))
        ? `It comes from ${from.winner}, and after the update from ${to.winner}, and no history connects the two`
        : undefined;
    const disputed = to?.vendor.find((key) => !from?.vendor.includes(key));
    const lost = without(to?.lost ?? [], from?.lost ?? []) as string[];
    if (lost.length && equal) plan.warnings.push(`EXT-27 ${path}: ${lost.join(", ")} of the release has no effect, because the version of ${to!.winner} wins`);
    if (disputed && equal) plan.warnings.push(`EXT-28 ${path}: two sources now give ${disputed} different values; the collection keeps that of ${to!.winner}`);
    const wins = settle(path, {
      present: mine !== undefined,
      removes: !to,
      localIsBase: compared(from),
      localIsTarget: compared(to),
      baseIsTarget: equal,
      question: changedHands ?? (disputed && !equal ? `Two sources give ${disputed} different values` : undefined),
      detail: { ...(to && to.winner !== next.name ? { source: to.winner } : {}), ...(lost.length ? { lost_vendor_keys: lost } : {}) },
    });
    if (wins && !to) {
      removals.add(mine!.path);
      continue;
    }
    if (to && !wins && !compared(to)) entries.get(path)!.same = everyone;
    const content = wins ? to!.content : mine?.content;
    if (!content) continue;
    const settled =
      type && readData(content) ? scope(path, type, content, scopedSets(content, from, wins || from ? to : undefined, mine && mineSets, false)) : content;
    if (!wins && settled.equals(content)) continue;
    if (!plan.artifacts.some((artifact) => artifact.path === path)) plan.artifacts.push({ path, action: "replace" });
    writes.push([mine?.path ?? place(path), settled]);
  }
  // The types that only the collection has.
  if (arriving.length || dropped.length)
    for (const [path, file] of present) {
      const type = typeOf(path, metadataDirectory);
      if (!type || base.files.has(path) || target.files.has(path) || replace.has(path) || !readData(file.content)) continue;
      const content = scope(path, type, file.content, scopedSets(file.content, undefined, undefined, excludedSets(readData(file.content)), false));
      if (content.equals(file.content)) continue;
      plan.artifacts.push({ path, action: "replace" });
      writes.push([file.path, content]);
    }

  /**
   * The exclusions of a schema after the update: those of the collection, with what the sources changed.
   * Without a version of the new release, the type belongs to the collection.
   */
  function scopedSets(content: Buffer, from: StateFile | undefined, to: StateFile | undefined, mine: string[] | undefined, reviewed: boolean): string[] {
    const data = readData(content);
    const written = excludedSets(data);
    const lasting = (sets: unknown[]) => without(sets, dropped) as string[];
    if (data?.abstract === true) return lasting(written);
    const all = (file: StateFile) => [...excludedSets(file.data), ...(without(file.scoped, ownDefaults) as string[])];
    let sets: string[];
    if (mine && from && to) {
      const [before, after] = [all(from), all(to)];
      sets = [...(without(mine, without(before, after)) as string[]), ...(without(after, before) as string[])];
    } else if (to) sets = all(to);
    else sets = mine ? [...mine, ...arriving] : written;
    // An exclusion must name a default (CM-166).
    sets = distinct(sets).filter((set) => defaults.includes(set as string)) as string[];
    return reviewed ? (distinct([...lasting(written), ...sets]) as string[]) : sets;
  }
  function scope(path: string, type: string, content: Buffer, sets: string[]): Buffer {
    const written = excludedSets(readData(content));
    const known = present.get(path);
    const previous = known ? excludedSets(readData(known.content)) : [];
    for (const set of without(sets, [...previous, ...written]) as string[])
      plan.exclusions.push({
        note_type: type,
        property_set: set,
        default_of: target.sources.filter(({ config }) => (config.default_property_sets ?? []).includes(set)).map(({ name }) => name),
      });
    for (const set of without(previous, sets) as string[]) if (defaults.includes(set)) plan.inclusions.push({ note_type: type, property_set: set });
    if (!without(sets, written).length && !without(written, sets).length) return content;
    let result = content;
    editing(path, unresolved, () => void (result = withSets(content, sets)));
    return result;
  }

  const templates: EditIssue[] = [];
  const known = new Set<string>();
  const baseline = new Map([...base.files].map(([path, file]) => [path, { ...file } as Entry]));
  checkTemplates(baseline, [], metadataDirectory, (_, text) => void known.add(text));
  checkTemplates(entries, [], metadataDirectory, (rule, message) => void templates.push({ rule, message }));
  for (const { rule, message } of templates) if (!known.has(message)) unresolved(rule, `${message}; settle it with --replace`);
  if (target.sources.length > 1) {
    const paths = writes.map(([path]) => path).filter((path) => !original.has(path));
    checkPathCase(
      paths,
      unresolved,
      [...original.keys()].filter((path) => !removals.has(path)),
    );
  }

  const write = (path: string, content: Buffer) => {
    mkdirSync(dirname(join(stage, path)), { recursive: true });
    writeFileSync(join(stage, path), content);
  };
  // Removals come first: a name that only changes case is one file on Windows.
  for (const path of removals) rmSync(join(stage, path), { force: true });
  for (const [path, content] of writes) write(path, content);

  changes.composition = {
    ...local.composition,
    sources: local.composition.sources.map((source: Data) => (source.name === next.name ? { ...source, version: next.source.version } : source)),
  };
  const bytes = original.get(CONFIG)!;
  let content = bytes.toString("utf8");
  editing(CONFIG, unresolved, () => void (content = editFrontmatter(content, changes, [...Object.keys(next.config), "composition"])));
  // Only instantiation copies the body.
  const normal = (value: string) => value.replace(/\r\n?/gu, "\n").trimEnd();
  if (root === next.name && values("body", normal(parseMarkdown(bytes).body), normal(old.body), normal(next.body))) {
    const parts = /^(\uFEFF?---(?:\r\n|\r|\n)[\s\S]*?(?:\r\n|\r|\n)(?:---|\.\.\.)(?:\r\n|\r|\n|$))/u.exec(content)!;
    content = parts[1]! + next.body;
  }
  write(CONFIG, Buffer.from(content, "utf8"));
  plan.artifacts.push(...configured);

  for (const choice of new Set([...keep, ...take])) if (!used.has(choice)) unresolved("SCE-113", `${choice} is not a conflict; remove its --keep or --take`);
  return new Set([...kept].flatMap((path) => typeOf(path, metadataDirectory) ?? []));
}

/** The frontmatter of a governed file; undefined when it cannot be read, which is a finding of the validator. */
function readData(content: Buffer): Data | undefined {
  try {
    return frontmatter(content);
  } catch {
    return undefined;
  }
}
/** A schema with these excluded property sets. A canonical file stays canonical; any other keeps every other byte. */
function withSets(content: Buffer, sets: string[]): Buffer {
  if (sameData(excludedSets(readData(content)), sets)) return content;
  const value = sets.length ? sets : undefined;
  try {
    const { data, body } = readArtifact(content);
    if (data && serialize("schemas", data, body).equals(content)) {
      const { exclude_property_sets: _, ...rest } = data;
      return serialize("schemas", value ? { ...rest, exclude_property_sets: value } : rest, body);
    }
  } catch {
    // Without a canonical form, the file is not canonical.
  }
  return Buffer.from(editFrontmatter(content.toString("utf8"), { exclude_property_sets: value }));
}
/** The text of a schema apart from its excluded property sets, wherever that key is. Comments at that key still count. */
function withoutSets(content: Buffer): Buffer {
  try {
    const text = content.toString("utf8").replace(/\r\n/gu, "\n");
    const rest = editFrontmatter(text, { exclude_property_sets: undefined });
    const lines = rest.split("\n");
    const comments = text.split("\n").filter((line) => {
      const index = lines.indexOf(line);
      if (index >= 0) lines.splice(index, 1);
      return index < 0 && line.includes("#");
    });
    return Buffer.from([rest, ...comments].join("\n"));
  } catch {
    return content;
  }
}

function listChange(mine: unknown[], next: unknown[]): { added?: unknown[]; removed?: unknown[] } {
  const [added, removed] = [without(next, mine), without(mine, next)];
  return { ...(added.length ? { added } : {}), ...(removed.length ? { removed } : {}) };
}

type SettleValue = (
  key: string,
  mine: unknown,
  from: unknown,
  to: unknown,
  extra?: { question?: string; detail?: Omit<UpdatePlan["artifacts"][number], "path" | "action"> },
) => boolean;
/** The keys of `typedmark.md` that change (SCE-59, SCE-65, SCE-66, SCE-143, SCE-153). */
function mergeConfiguration(
  local: Data,
  base: State,
  target: State,
  old: Source,
  next: Source,
  root: string | undefined,
  { settle, keep, take, used }: { settle: SettleValue; keep: ReadonlySet<string>; take: ReadonlySet<string>; used: Set<string> },
  plan: UpdatePlan,
  unresolved: Unresolved,
): Data {
  const changes: Data = {};
  const [from, to] = [base, target].map((state) => state.sources.map(({ config }) => config)) as [Data[], Data[]];

  for (const key of CONCATENATED) {
    const [before, after] = [mergedList(key, from), mergedList(key, to)];
    if (!before && !after) continue;
    const implied = distinct(listEntries(key, {}));
    // A collection that no source created relied on the default itself, so the default is its own.
    const [was, becomes] = [before ?? (root === undefined ? [] : implied), after ?? implied];
    const mine = distinct(listEntries(key, local));
    const path = `${CONFIG}#${key}`;
    if (sameData(was, becomes)) {
      if (!sameData(mine, was)) plan.artifacts.push({ path, action: "keep" });
      continue;
    }
    if (sameData(mine, becomes)) continue;
    let merged = mergeList(mine, was, becomes);
    if (!sameData(mine, was)) {
      const [arrives, goes] = [without(becomes, was), without(was, becomes)];
      const matcher = (rule: unknown) => ({ ...(rule as Data), note_type: undefined });
      const question = !merged
        ? "The release changes the order of a list that the collection changed"
        : arrives.length && without(goes, mine).length
          ? "Both the collection and the release replaced an entry"
          : key === "note_type_mappings" && arrives.some((rule) => without(mine, was).some((own) => sameData(matcher(own), matcher(rule))))
            ? "The collection and the release have different rules for the same notes"
            : undefined;
      const [stays, goesIn] = [keep.has(path), take.has(path)];
      used.add(path);
      if ((question && stays === goesIn) || (stays && goesIn)) {
        plan.artifacts.push({ path, action: "conflict", ...listChange(mine, becomes) });
        unresolved("SCE-112", `${path}: ${question ?? "both --keep and --take name it"}; choose --keep or --take`);
        continue;
      }
      if (stays) {
        plan.artifacts.push({ path, action: "keep" });
        continue;
      }
      if (goesIn) merged = becomes;
    }
    if (sameData(merged, mine)) continue;
    changes[key] = !after && sameData(merged, implied) ? undefined : merged;
    plan.artifacts.push({
      path,
      action: changes[key] === undefined ? "remove" : Object.hasOwn(local, key) ? "replace" : "add",
      ...listChange(mine, merged!),
    });
  }

  for (const [index, source] of target.sources.entries())
    for (const [extension, version] of Object.entries((source.config.extensions ?? {}) as Data)) {
      const other = target.sources.slice(0, index).find(({ config }) => Object.hasOwn(config.extensions ?? {}, extension));
      if (other && other.config.extensions[extension] !== version)
        unresolved("SCE-154", `${other.name} requires ${extension} ${other.config.extensions[extension]}, and ${source.name} requires ${version}`);
    }
  for (const key of [...KEYED, "extensions"]) {
    const [before, after] = [mergedEntries(key, from), mergedEntries(key, to)];
    const merged: Data = { ...local[key] };
    for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const mine = local[key]?.[name];
      let [was, becomes] = [before[name], after[name]];
      // As for files, a collection that chose the value of the updated source follows that source.
      if (mine !== undefined && !sameData(mine, was) && sameData(mine, old.config[key]?.[name])) {
        was = mine;
        becomes = next.config[key]?.[name] ?? becomes;
      }
      if (!settle(`${key}.${name}`, mine, was, becomes)) continue;
      if (becomes === undefined) delete merged[name];
      else merged[name] = becomes;
    }
    if (!sameData(merged, { ...local[key] })) changes[key] = Object.keys(merged).length ? merged : undefined;
  }

  // The rest has no merge rule, so only a change of the updated source counts, and another source that disagrees makes it a question.
  const handled = new Set([...OWN_KEYS, ...CONCATENATED, ...KEYED, "extensions", ...(root === next.name ? [] : PUBLISHING)]);
  const others = target.sources.filter((source) => source !== next);
  for (const key of new Set([...Object.keys(old.config), ...Object.keys(next.config)])) {
    if (handled.has(key)) continue;
    const declaring = PUBLISHING.has(key) ? [] : others.filter(({ config }) => Object.hasOwn(config, key));
    if (!Object.hasOwn(next.config, key) && declaring.length) continue;
    const against = declaring.find(({ config }) => !sameData(config[key], next.config[key]));
    const question = against && `${next.name} and ${against.name} give it different values, and it has no merge rule`;
    if (settle(key, local[key], old.config[key], next.config[key], { question })) changes[key] = next.config[key];
  }
  return changes;
}

/** Set or remove one frontmatter field of a note. A note typed by its path can have no frontmatter yet. */
export function setNoteField(content: string, field: string, value: unknown, order: string[]): string {
  const eol = /\r\n|\r|\n/u.exec(content)?.[0] ?? "\n";
  const text = hasFrontmatter(content) ? content : content.replace(/^(\uFEFF?)/u, `$1---${eol}---${eol}`);
  return editFrontmatter(text, { [field]: value }, order);
}
/** The tags of a note with the newly mandatory ones at the end; undefined when none is missing. `source` is the schema it had before, if any. */
export function withMandatoryTags(
  note: ManagedNote,
  source: Data | undefined,
  before: CollectionModel,
  after: CollectionModel,
  unresolved: Unresolved,
): unknown[] | undefined {
  const { stored, values } = note;
  if (!empty(stored.tags) && !Array.isArray(stored.tags)) {
    unresolved("ME-23", `${note.path}: tags is not a list, so the mandatory tags cannot be checked`);
    return undefined;
  }
  const normal = (tag: unknown) => String(tag).normalize("NFC");
  const previous = new Set(source ? mandatoryTags(source as never, before.config as never).map(normal) : []);
  const tags: unknown[] = Array.isArray(stored.tags) ? stored.tags : Array.isArray(values.tags) ? values.tags : [];
  const present = new Set(tags.map(normal));
  const missing = mandatoryTags(after.schemas.get(note.noteType)! as never, after.config as never).filter(
    (tag) => !previous.has(normal(tag)) && !present.has(normal(tag)),
  );
  return missing.length ? [...tags, ...missing] : undefined;
}

/** Apply the operations of one note's type to its stored frontmatter (ME-3 to ME-7, ME-20 to ME-23). */
function migrateNote(
  stage: string,
  disk: NamesOnDisk,
  note: ManagedNote,
  target: ManagedNote | undefined,
  before: CollectionModel,
  after: CollectionModel,
  kept: ReadonlySet<string>,
  options: UpdateOptions,
  plan: UpdatePlan,
  unresolved: (rule: string, message: string) => void,
): void {
  const type = note.noteType;
  if (target?.noteType !== type)
    return unresolved(
      "ME-15",
      `${note.path}: it is a ${type} note, and the release ${target ? `makes it a ${target.noteType} note` : `leaves it without a type`}`,
    );
  const fields = target.fields;
  const timezone = String(after.config.timezone ?? "UTC");
  const stored: Data = { ...note.stored };
  /** The definition each stored value was written under, following renames. */
  const definitions: Record<string, FieldDefinition | undefined> = { ...note.fields };
  const added = new Map<string, Data>();
  const drop = new Set(options.drop);
  const file = join(stage, disk.of(note.path));
  let content = readFileSync(file, "utf8");
  const start = content;
  const assign = (field: string, value: unknown) => {
    content = setNoteField(content, field, value, Object.keys(fields));
    if (value === undefined) delete stored[field];
    else stored[field] = value;
  };
  const discard = (field: string, rule: string, reason: string): boolean => {
    if (!empty(stored[field]) && !drop.has(`${type}.${field}`)) {
      unresolved(rule, `${note.path}: ${reason}; use --drop ${type}.${field} to delete the value`);
      return false;
    }
    if (Object.hasOwn(stored, field)) assign(field, undefined);
    return true;
  };

  const own = kept.has(type) ? [] : plan.operations.filter((operation) => operation.note_type === type);
  for (const [index, operation] of own.entries()) {
    const { op, field, from, to } = operation;
    if (op === "add_field") added.set(field, operation);
    if (op === "remove_field") {
      added.delete(field);
      // A later operation can use the name again; the old value is not that field's value.
      const reused = own
        .slice(index + 1)
        .some((later) => (later.op === "add_field" && later.field === field) || (later.op === "rename_field" && later.to === field));
      // A field that a parent, a property set, or the Core still declares keeps its value (SCE-147).
      if (Object.hasOwn(stored, field) && (reused || !Object.hasOwn(fields, field))) {
        if (discard(field, "ME-4", `${operation.version} removes ${field}, which holds a value`)) operation.notes++;
      }
      delete definitions[field];
    }
    if (op === "rename_field") {
      const pending = added.get(from);
      if (pending) added.set(to, pending), added.delete(from);
      if (Object.hasOwn(stored, from)) {
        if (Object.hasOwn(stored, to)) {
          unresolved("ME-5", `${note.path}: ${from} becomes ${to}, but the note already stores ${to}`);
          continue;
        }
        content = renameFrontmatterKey(content, from, to);
        stored[to] = stored[from];
        delete stored[from];
        operation.notes++;
      }
      definitions[to] = definitions[from];
      delete definitions[from];
    }
    if (op === "retype_field" && Object.hasOwn(stored, field)) operation.notes++;
  }

  // Conversions keep the parsed value; only its definition changes (FDR-254, ME-36 to ME-41).
  for (const [field, value] of Object.entries(stored)) {
    const source = definitions[field],
      definition = fields[field];
    if (!source) continue;
    if (!definition) {
      discard(field, "ME-15", `${field} is no longer declared for ${type}, and no operation on ${type} explains it`);
      continue;
    }
    if (value === null || source.type === definition.type) continue;
    const failure = validateManagedFieldConstraints(value, definition, timezone, after.config.vocabularies);
    if (classifyConversion(source, definition) !== "incompatible" && !failure) continue;
    const reason = `${field} cannot change from ${source.type} to ${definition.type}${failure ? `: ${failure.message}` : ""}`;
    if (discard(field, "ME-17", reason)) added.set(field, {});
  }

  // New fields, and values the caller supplies for unmet requirements (ME-3, MN-306).
  for (const [field, definition] of Object.entries(fields)) {
    const operation = added.get(field);
    const supplied = options.values && Object.hasOwn(options.values, `${type}.${field}`);
    const refused = stored[field] === null && !definition.nullable;
    if ((Object.hasOwn(stored, field) && !refused) || Object.hasOwn(definition, "computed")) continue;
    if (supplied && (operation || refused || (!definition.nullable && !Object.hasOwn(definition, "default_value"))))
      assign(field, options.values![`${type}.${field}`]);
    else if (refused) {
      unresolved("MN-99", `${note.path}: ${field} no longer accepts null; use --value ${type}.${field}=<yaml>`);
      continue;
    } else if (field === "title") {
      // The name was the title; a new default must not replace it, or rename the note.
      const defaulted = Object.hasOwn(definition, "default_value") && !Object.hasOwn(note.fields.title ?? {}, "default_value");
      if ((!operation && !defaulted) || typeof note.values.title !== "string") continue;
      assign(field, note.values.title);
    } else if (!operation || (field === "id" && !definition.generated)) continue;
    else if (definition.generated) {
      try {
        assign(field, generate(definition, timezone));
      } catch (error) {
        unresolved("ME-3", `${note.path}: ${field}: ${error instanceof Error ? error.message : String(error)}; use --value ${type}.${field}=<yaml>`);
        continue;
      }
    } else if (Object.hasOwn(definition, "default_value")) assign(field, structuredClone(definition.default_value));
    else if (definition.nullable) assign(field, null);
    else {
      unresolved("MN-306", `${note.path}: ${field} needs a value; use --value ${type}.${field}=<yaml>`);
      continue;
    }
    if (operation && Object.hasOwn(operation, "notes")) operation.notes++;
  }

  // Tags that the release makes mandatory are appended; stored tags stay (ME-20 to ME-22).
  const tags = withMandatoryTags({ ...target, stored }, before.schemas.get(type), before, after, unresolved);
  if (tags) assign("tags", tags);
  if (content !== start) writeFileSync(file, content);
}

/** Move notes whose storage rules or path values changed, rewriting links through the edit planner (ME-9). */
function refile(
  stage: string,
  schemaDirectory: string,
  before: CollectionModel,
  read: () => CollectionModel,
  plan: UpdatePlan,
  unresolved: (rule: string, message: string) => void,
): void {
  const timezone = before.config.timezone ?? "UTC";
  const model = read();
  const previous = new Map(before.notes.map((note) => [note.path, note]));
  const targets = new Map<string, string>();
  const linked = (note: ManagedNote) => {
    const resolve = linkedNotePath(model, note);
    return (field: string, value: unknown) => {
      const target = resolve(field, value);
      return target === undefined ? undefined : (targets.get(target) ?? target);
    };
  };
  for (const note of model.notes) {
    const source = previous.get(note.path);
    if (!source || isDeepStrictEqual(source.fields, note.fields)) continue;
    for (const { target, from, to } of redirectedLinks(before, source, model, note))
      unresolved("ER-10", `${note.path}: the link to ${target} would go to ${to} instead of ${from}; give it the full path of the note first`);
  }
  const contracts = model.notes.flatMap((note) => {
    const source = previous.get(note.path);
    const filedBy = source && branch(before.schemas.get(source.noteType), source.values);
    const storage = branch(model.schemas.get(note.noteType), note.values);
    if (!source || !filedBy || !storage) return [];
    const link = linkedNotePath(before, source);
    const current = checkStoragePath(filedBy, source.path, source.values, source.fields, timezone, link);
    if (!("path" in current) || current.path !== source.path) return [];
    // The free name is judged under the old contract, so an old affix does not stay in it (NTS-183).
    const part = namePart(filedBy, source.path, source.values, source.fields, timezone, link);
    const carried = {
      prefix: part.prefix && storage.note_name_prefix?.optional === true,
      suffix: part.suffix && storage.note_name_suffix?.optional === true,
      folder: filedBy.note_folder !== undefined && inNoteFolder(source.path, part.name),
    };
    return [{ note, storage, name: part.name, carried }];
  });
  // A note stored beside another follows it, so targets are resolved until none changes.
  for (let changed = true, rounds = 0; changed; rounds++) {
    if (rounds > contracts.length + 1) return unresolved("ME-9", "The notes do not settle under the new storage rules");
    changed = false;
    for (const { note, storage, name, carried } of contracts) {
      const resolution = resolveStoragePath(storage, note.values, note.fields, model.config.timezone ?? "UTC", name, linked(note), carried);
      if ("failure" in resolution) return unresolved(resolution.failure.rule, `${note.path}: ${resolution.failure.message}`);
      if (resolution.path === (targets.get(note.path) ?? note.path)) continue;
      targets.set(note.path, resolution.path);
      changed = true;
    }
  }
  const renames = [...targets].filter(([from, to]) => from !== to).map(([from, to]) => ({ from, to }));
  for (const { from, to } of renames)
    if (from.toLowerCase() === to.toLowerCase()) unresolved("ME-9", `${from} would become ${to}; a path that only changes case is not supported by this tool`);
  // Two names that differ only in case are one file on many disks.
  const taken = new Map<string, string>();
  for (const { path: from } of before.documents) {
    const path = targets.get(from) ?? from;
    const other = taken.get(path.toLowerCase());
    if (other !== undefined && other !== path && renames.some(({ to }) => to === other || to === path))
      unresolved("ER-14", `${other} and ${path} would differ only in case`);
    taken.set(path.toLowerCase(), path);
  }
  if (!renames.length || plan.unresolved.length) return;
  const [first, ...rest] = renames;
  const edit = planEdit(stage, schemaDirectory, { path: first!.from, renameTo: first!.to, alsoRename: rest });
  for (const issue of edit.unresolved) unresolved(issue.rule, issue.message);
  const leaving = new Set(edit.carried.map((move) => move.from));
  for (const { to } of edit.carried) if (leaving.has(to)) unresolved("ME-9", `${to} is replaced by a file of another note folder; this tool cannot swap them`);
  if (plan.unresolved.length) return;
  applyEdit(stage, edit);
  plan.moves = edit.moves;
  plan.leftBehind = edit.leftBehind;
}

/** Every file below a folder, by its path with forward slashes. */
export function tree(root: string): Files {
  const files: Files = new Map();
  const visit = (directory: string, prefix: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) visit(join(directory, entry.name), `${prefix}${entry.name}/`);
      else if (entry.isFile()) files.set(prefix + entry.name, readFileSync(join(directory, entry.name)));
    }
  };
  visit(root, "");
  return files;
}
