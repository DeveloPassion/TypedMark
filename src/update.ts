import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getCapabilities } from "./adapter";
import type { CollectionModel, ManagedNote } from "./collection-model";
import { applyEdit, EditError, editFrontmatter, hasFrontmatter, planEdit, renameFrontmatterKey, type EditIssue } from "./edits";
import { parseExpansions } from "./expansion-markers";
import { classifyConversion, isMapping, validateManagedFieldConstraints, type FieldDefinition } from "./field-values";
import { parseMarkdown } from "./frontmatter";
import { compareReleaseVersions } from "./history";
import { generate } from "./materialization";
import { linkedNotePath } from "./note-links";
import { exclusionPatterns } from "./paths";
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
  artifacts: Array<{ path: string; action: ArtifactAction }>;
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
/** Configuration mappings that merge entry by entry (SCE-66, SCE-153). */
const KEYED = new Set(["validation_defaults", "automation_defaults", "vocabularies", "extensions"]);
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
 * Plan moving a collection to a newer release of its one source system
 * (SCE-109 to SCE-120). The old release tells local changes from source changes.
 * Everything runs on a snapshot; the collection itself is only read.
 */
export function planUpdate(input: { collectionRoot: string; fromRoot: string; toRoot: string; schemaDirectory: string; options?: UpdateOptions }): UpdatePlan {
  const { collectionRoot, schemaDirectory, options = {} } = input;
  const plan: UpdatePlan = {
    source: "",
    from: "",
    to: "",
    artifacts: [],
    operations: [],
    moves: [],
    leftBehind: [],
    newStarters: [],
    warnings: [],
    unresolved: [],
    files: [],
    removed: [],
  };
  const unresolved = (rule: string, message: string) => void plan.unresolved.push({ rule, message });
  if (existsSync(join(collectionRoot, WORK))) {
    unresolved("SCE-115", `An earlier update was interrupted; put the old files back with update <collection> --recover`);
    return plan;
  }
  const release = (root: string, name: string): Prepared | undefined => {
    try {
      return prepareSystem(root, schemaDirectory);
    } catch (error) {
      unresolved("SCE-42", `The ${name} release cannot be used: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  };
  const old = release(input.fromRoot, "old"),
    next = release(input.toRoot, "new");
  if (!old || !next) return plan;
  Object.assign(plan, { source: next.source.name, from: old.source.version, to: next.source.version });
  const starters = new Set(old.notes.map((note) => note.path));
  plan.newStarters = next.notes.map((note) => note.path).filter((path) => !starters.has(path));

  const includePaths = [...new Set([...old.files.keys(), ...next.files.keys()])].filter((path) => !path.startsWith(`${old.metadataDirectory}/`));
  return readStableCollection(
    collectionRoot,
    (stage, info) => {
      const read = stageReader(stage, schemaDirectory, info.blockedPaths);
      const before = read();
      if (!conformsBefore(before, unresolved)) return plan;
      checkLineage(before.config, old, next, unresolved);
      if (plan.unresolved.length) return plan;
      const changes = classifiedChanges(old, next, unresolved);
      if (plan.unresolved.length) return plan;

      const original = tree(stage);
      const kept = installArtifacts(stage, original, old, next, options, plan, unresolved);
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
      for (const note of before.notes)
        editing(note.path, unresolved, () => migrateNote(stage, note, migrated.get(note.path), before, after, kept, options, plan, unresolved));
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
export function conformsBefore({ report }: CollectionModel, unresolved: Unresolved): boolean {
  if (report.valid && report.evaluation === "complete") return true;
  const first = report.results.find((result) => result.severity === "error");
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
  const leaving = [...plan.files, ...plan.removed].filter((file) => file.before !== undefined);
  for (const { path, before } of leaving)
    if (!existsSync(at(path)) || digest(readFileSync(at(path))) !== before)
      throw new Error(`${path} changed after the update was planned; nothing was written`);
  // On a case-insensitive disk, a file that only changes case finds itself at its target.
  const freed = new Set(plan.removed.map(({ path }) => path.toLowerCase()));
  const written = new Set(plan.files.map(({ path }) => path.toLowerCase()));
  for (const { path, before } of plan.files)
    if (before === undefined && existsSync(at(path)) && !freed.has(path.toLowerCase())) throw new Error(`${path} is taken; nothing was written`);

  const folders = new Set<string>();
  for (const { path } of plan.files) for (let folder = dirname(path); folder !== "." && !existsSync(at(folder)); folder = dirname(folder)) folders.add(folder);
  const journal: Journal = {
    entries: [...plan.files.map(({ path, content, before }) => ({ path, before, after: digest(content) })), ...plan.removed].map((entry) => ({
      ...entry,
      ...(entry.before === undefined ? {} : { mode: statSync(at(entry.path)).mode }),
    })),
    folders: [...folders].sort((left, right) => right.length - left.length),
  };
  mkdirSync(work);
  try {
    plan.files.forEach(({ content }, index) => writeFileSync(join(work, `${index}.new`), content));
    journal.entries.forEach(({ path, before }, index) => before !== undefined && writeFileSync(join(work, `${index}.old`), readFileSync(at(path))));
    // Nothing in the collection changes before the journal is complete.
    writeFileSync(join(work, "journal.tmp"), JSON.stringify(journal));
    renameSync(join(work, "journal.tmp"), join(work, "journal.json"));
    for (const { path } of plan.removed) if (written.has(path.toLowerCase())) remove(at(path));
    plan.files.forEach(({ path }, index) => {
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

function checkLineage(config: Data, old: Prepared, next: Prepared, unresolved: (rule: string, message: string) => void): void {
  const sources: Array<{ name: string; version: string }> = config.composition?.sources ?? [];
  if (sources.length !== 1) return unresolved("SCE-109", `The collection has ${sources.length} source systems; this tool updates collections with exactly one`);
  const source = sources[0]!;
  if (old.source.name !== source.name || old.source.version !== source.version)
    unresolved("SCE-50", `The collection comes from ${source.name} ${source.version}, but the old release is ${old.source.name} ${old.source.version}`);
  if (next.source.name !== source.name) unresolved("SCE-50", `The new release is ${next.source.name}, not ${source.name}`);
  else if (compareReleaseVersions(next.source.version, source.version) <= 0)
    unresolved("SCE-110", `Version ${next.source.version} is not newer than ${source.version}`);
  const metadata = new Set([old, next].map((system) => system.metadataDirectory).concat(config.metadata_directory ?? ".typedmark"));
  if (metadata.size > 1) unresolved("SCE-58", `The metadata directories differ: ${[...metadata].join(", ")}`);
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
 * A file replaces another whole (SCE-57). Returns the note types whose schema
 * stays the collection's own despite a source change (SCE-116).
 */
function installArtifacts(
  stage: string,
  original: Files,
  old: Prepared,
  next: Prepared,
  options: UpdateOptions,
  plan: UpdatePlan,
  unresolved: (rule: string, message: string) => void,
): Set<string> {
  const keep = new Set(options.keep),
    take = new Set(options.take),
    replace = new Map(Object.entries(options.replace ?? {}));
  const used = new Set<string>(),
    kept = new Set<string>();
  /** Which side wins; undefined when both changed it and nobody chose. */
  const settle = (path: string, local: unknown, base: unknown, target: unknown, present: boolean): boolean => {
    const same = isDeepStrictEqual;
    if (same(base, target) || same(local, target)) {
      if (!same(local, base) && same(base, target)) plan.artifacts.push({ path, action: "keep" });
      return false;
    }
    if (same(local, base)) {
      plan.artifacts.push({ path, action: target === undefined ? "remove" : present ? "replace" : "add" });
      return true;
    }
    used.add(path);
    if (keep.has(path) === take.has(path)) {
      plan.artifacts.push({ path, action: "conflict" });
      const how =
        local === undefined
          ? "The collection removed it and the release changed it"
          : target === undefined
            ? "The collection changed it and the release removed it"
            : "Both the collection and the release changed it";
      unresolved("SCE-112", `${path}: ${how}; choose --keep or --take`);
      return false;
    }
    plan.artifacts.push({ path, action: keep.has(path) ? "keep" : target === undefined ? "remove" : present ? "replace" : "add" });
    if (keep.has(path)) kept.add(path);
    return take.has(path);
  };
  const writes: Array<[string, Buffer]> = [];
  const write = (path: string, content: Buffer) => {
    mkdirSync(dirname(join(stage, path)), { recursive: true });
    writeFileSync(join(stage, path), content);
  };
  for (const path of [...new Set([...old.files.keys(), ...next.files.keys(), ...replace.keys()])].sort()) {
    const reviewed = replace.get(path);
    if (reviewed) {
      if (!path.startsWith(`${old.metadataDirectory}/`) || path.split("/").includes("..")) {
        unresolved("SCE-113", `${path}: only a file under ${old.metadataDirectory} can be replaced`);
        continue;
      }
      if (!original.has(path) && !next.files.has(path)) {
        unresolved("SCE-113", `${path} is not a file of the collection or of the new release`);
        continue;
      }
      plan.artifacts.push({ path, action: "reviewed" });
      writes.push([path, reviewed]);
      continue;
    }
    const target = next.files.get(path);
    if (!settle(path, text(original.get(path)), text(old.files.get(path)), text(target), original.has(path))) continue;
    if (target) writes.push([path, target]);
    else rmSync(join(stage, path), { force: true });
  }
  // Removals come first: a name that only changes case is one file on Windows.
  for (const [path, content] of writes) write(path, content);

  const bytes = original.get(CONFIG)!;
  const source = bytes.toString("utf8");
  const local = frontmatter(bytes),
    base = old.configuration.toJS() as Data,
    target = next.configuration.toJS() as Data;
  const changes: Data = {};
  for (const key of new Set([...Object.keys(base), ...Object.keys(target)])) {
    if (OWN_KEYS.has(key)) continue;
    const sides = [local[key], base[key], target[key]];
    if (KEYED.has(key) && sides.every((side) => side === undefined || isMapping(side))) {
      const merged: Data = { ...local[key] };
      for (const name of new Set([...Object.keys(base[key] ?? {}), ...Object.keys(target[key] ?? {})])) {
        if (!settle(`${CONFIG}#${key}.${name}`, local[key]?.[name], base[key]?.[name], target[key]?.[name], Object.hasOwn(local[key] ?? {}, name))) continue;
        if (target[key]?.[name] === undefined) delete merged[name];
        else merged[name] = target[key][name];
      }
      if (!isDeepStrictEqual(merged, { ...local[key] })) changes[key] = Object.keys(merged).length ? merged : undefined;
    } else if (settle(`${CONFIG}#${key}`, local[key], base[key], target[key], Object.hasOwn(local, key))) changes[key] = target[key];
  }
  const [source0] = local.composition.sources as Data[];
  changes.composition = { ...local.composition, sources: [{ ...source0, version: next.source.version }] };
  let content = source;
  editing(CONFIG, unresolved, () => void (content = editFrontmatter(source, changes, [...Object.keys(target), "composition"])));
  const body = parseMarkdown(bytes).body;
  const normal = (value: string) => value.replace(/\r\n?/gu, "\n").trimEnd();
  if (settle(`${CONFIG}#body`, normal(body), normal(old.body), normal(next.body), true)) {
    const parts = /^(\uFEFF?---(?:\r\n|\r|\n)[\s\S]*?(?:\r\n|\r|\n)(?:---|\.\.\.)(?:\r\n|\r|\n|$))/u.exec(content)!;
    content = parts[1]! + next.body;
  }
  write(CONFIG, Buffer.from(content, "utf8"));

  for (const choice of [...keep, ...take]) if (!used.has(choice)) unresolved("SCE-113", `${choice} is not a conflict; remove its --keep or --take`);
  const schemas = `${old.metadataDirectory}/schemas/`;
  return new Set([...kept].filter((path) => path.startsWith(schemas)).map((path) => basename(path, ".md")));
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
  let content = readFileSync(join(stage, note.path), "utf8");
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
  if (content !== start) writeFileSync(join(stage, note.path), content);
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
  const linked = (path: string) => {
    const resolve = linkedNotePath(model, path);
    return (field: string, value: unknown) => {
      const target = resolve(field, value);
      return target === undefined ? undefined : (targets.get(target) ?? target);
    };
  };
  const contracts = model.notes.flatMap((note) => {
    const source = previous.get(note.path);
    const filedBy = source && branch(before.schemas.get(source.noteType), source.values);
    const storage = branch(model.schemas.get(note.noteType), note.values);
    if (!source || !filedBy || !storage) return [];
    const link = linkedNotePath(before, source.path);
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
      const resolution = resolveStoragePath(storage, note.values, note.fields, model.config.timezone ?? "UTC", name, linked(note.path), carried);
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
