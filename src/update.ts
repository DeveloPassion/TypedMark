import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getCapabilities } from "./adapter";
import type { CollectionModel, ManagedNote } from "./collection-model";
import { applyEdit, editFrontmatter, planEdit, renameFrontmatterKey, type EditIssue } from "./edits";
import { parseExpansions } from "./expansion-markers";
import { classifyConversion, isMapping, validateManagedFieldConstraints, type FieldDefinition } from "./field-values";
import { parseMarkdown } from "./frontmatter";
import { compareReleaseVersions } from "./history";
import { generate } from "./materialization";
import { linkedNotePath } from "./note-links";
import { readStableCollection } from "./snapshot";
import { checkStoragePath, inNoteFolder, namePart, resolveStoragePath, type StorageDefinition } from "./storage";
import { prepareSystem } from "./system-import";
import { mandatoryTags } from "./templates";
import { readCollectionModel } from "./validator";

type Data = Record<string, any>;
type Files = Map<string, Buffer>;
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

const CONFIG = "typedmark.md";
/** Identity and publishing fields belong to each collection (SCE-67, SCE-151). */
const OWN_KEYS = new Set(["name", "description", "version", "scaffold", "composition"]);
/** Configuration mappings that merge entry by entry (SCE-66, SCE-153). */
const KEYED = new Set(["validation_defaults", "automation_defaults", "vocabularies", "extensions"]);
const UNSUPPORTED = new Set(["rename_note_type", "add_property_set", "remove_property_set", "rename_property_set"]);
const SOURCE_OPERATIONS = new Set(["change_view", "remove_view", "change_dataset", "remove_dataset"]);

const digest = (content: Buffer) => createHash("sha256").update(content).digest("hex");
// A checkout can change line endings; that is not a local change.
const text = (content: Buffer | undefined) => content?.toString("latin1").replace(/\r\n/gu, "\n");
const frontmatter = (content: Buffer | undefined): Data => (content ? parseMarkdown(content).data : {});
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
      const read = () =>
        readCollectionModel(
          { collectionRoot: stage, schemaDirectory, mode: "instantiated_collection", supportedExtensions: getCapabilities().extensions },
          { blockedPaths: info.blockedPaths },
        );
      const before = read();
      if (!before.report.valid || before.report.evaluation !== "complete") {
        const first = before.report.results.find((result) => result.severity === "error");
        unresolved("SCE-119", `The collection does not conform before the update${first ? `: ${first.path}: ${first.message}` : ""}`);
        return plan;
      }
      checkLineage(before.config, old, next, unresolved);
      if (plan.unresolved.length) return plan;
      const changes = classifiedChanges(old, next, unresolved);
      if (plan.unresolved.length) return plan;

      const original = tree(stage);
      const kept = installArtifacts(stage, original, old, next, options, plan, unresolved);
      if (plan.unresolved.length) return plan;
      const after = read();
      // A broken configuration or schema makes every later step meaningless.
      if (after.configurationIssue || after.associationIssue || after.schemaIssues?.size) {
        for (const result of after.report.results) if (result.severity === "error") unresolved(result.rule_id, `${result.path}: ${result.message}`);
        if (!plan.unresolved.length) unresolved("SCE-119", "The updated configuration or schemas cannot be interpreted");
        return plan;
      }

      plan.operations = changes.map((change) => ({ ...change, notes: 0 }));
      if (
        plan.operations.some((operation) => SOURCE_OPERATIONS.has(operation.op)) &&
        before.documents.some((note) => parseExpansions(note.body).expansions.length)
      )
        unresolved("ME-30", "The release changes or removes a view or dataset, and notes contain generated content; this tool does not refresh it");
      const migrated = new Map(after.notes.map((note) => [note.path, note]));
      for (const note of before.notes) migrateNote(stage, note, migrated.get(note.path), before, after, kept, options, plan, unresolved);
      if (plan.unresolved.length) return plan;

      refile(stage, schemaDirectory, before, read, plan, unresolved);
      if (plan.unresolved.length) return plan;

      const report = read().report;
      const known = new Set(before.report.results.map((result) => `${result.path}: ${result.message}`));
      for (const result of report.results) {
        const line = `${result.path}: ${result.message}`;
        if (result.severity === "error") unresolved(result.rule_id, line);
        else if (!known.has(line)) plan.warnings.push(`${result.rule_id} ${line}`);
      }
      if (report.evaluation !== "complete") unresolved("SCE-119", "The updated collection cannot be fully validated");
      if (plan.unresolved.length) return plan;

      const result = tree(stage);
      for (const [path, content] of result) {
        const previous = original.get(path);
        if (!previous?.equals(content)) plan.files.push({ path, content, ...(previous ? { before: digest(previous) } : {}) });
      }
      for (const [path, content] of original) if (!result.has(path)) plan.removed.push({ path, before: digest(content) });
      return plan;
    },
    { includePaths, rejectMetadataLinks: true },
  );
}

/**
 * Apply a plan with nothing unresolved, all or nothing: new contents are staged
 * beside their targets, old files are set aside, and a failure puts them back.
 */
export function applyUpdate(collectionRoot: string, plan: UpdatePlan): void {
  if (plan.unresolved.length) throw new Error("The update plan has unresolved requirements");
  const at = (path: string) => join(collectionRoot, path);
  const leaving = [...plan.files.filter((file) => file.before !== undefined), ...plan.removed] as Array<{ path: string; before: string }>;
  for (const { path, before } of leaving)
    if (!existsSync(at(path)) || digest(readFileSync(at(path))) !== before)
      throw new Error(`${path} changed after the update was planned; nothing was written`);
  // On a case-insensitive disk, a file that only changes case finds itself at its target.
  const freed = new Set(leaving.map(({ path }) => path.toLowerCase()));
  for (const { path, before } of plan.files)
    if (before === undefined && existsSync(at(path)) && !freed.has(path.toLowerCase())) throw new Error(`${path} is taken; nothing was written`);

  const staged: string[] = [],
    aside: string[] = [],
    placed: string[] = [];
  try {
    for (const { path, content } of plan.files) {
      mkdirSync(dirname(at(path)), { recursive: true });
      staged.push(path);
      writeFileSync(`${at(path)}.typedmark-new`, content);
    }
    for (const { path } of leaving) {
      renameSync(at(path), `${at(path)}.typedmark-old`);
      aside.push(path);
    }
    for (const { path } of plan.files) {
      renameSync(`${at(path)}.typedmark-new`, at(path));
      placed.push(path);
    }
  } catch (error) {
    for (const path of placed) rmSync(at(path), { force: true });
    for (const path of aside) renameSync(`${at(path)}.typedmark-old`, at(path));
    for (const path of staged) rmSync(`${at(path)}.typedmark-new`, { force: true });
    throw error;
  }
  for (const path of aside) rmSync(`${at(path)}.typedmark-old`, { force: true });
  // Folders that the moves emptied go too, up to the collection root.
  for (const { path } of plan.removed)
    for (let folder = dirname(path); folder !== "." && existsSync(at(folder)) && !readdirSync(at(folder)).length; folder = dirname(folder))
      rmdirSync(at(folder));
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

/** The physically declared fields of each note type, and the other keyed artifacts (SCE-106, SCE-147). */
function inventory(system: Prepared) {
  const names = (folder: string) =>
    [...system.files.keys()].filter((path) => path.startsWith(`${system.metadataDirectory}/${folder}/`) && path.endsWith(".md")).sort();
  const types = new Map<string, Map<string, string | undefined>>();
  for (const path of names("schemas")) {
    const fields = frontmatter(system.files.get(path)).frontmatter ?? {};
    types.set(basename(path, ".md"), new Map(Object.entries(fields).map(([field, definition]) => [field, (definition as Data | null)?.type])));
  }
  const keyed = Object.fromEntries(
    ["view", "dataset", "automation"].map((kind) => [kind, new Set(names(`${kind}s`).map((path) => basename(path, ".md")))]),
  ) as Record<string, Set<string>>;
  return { types, keyed };
}

/**
 * The operations between the two releases. They must explain every note type,
 * field, view, dataset, and automation that appeared, went, or changed type, so
 * no rename or removal is ever guessed (SCE-117, SCE-156).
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
  const diverges = (message: string) => unresolved("SCE-156", `The change history is incomplete: ${message}`);
  for (const change of changes) {
    const [verb, kind] = [change.op.split("_")[0], change.op.split("_").slice(1).join("_")];
    const where = `${change.version} ${change.op}`;
    if (kind === "note_type" && verb !== "change") {
      const present = state.types.has(change.note_type);
      if (present === (verb === "add")) diverges(`${where} ${change.note_type} does not apply`);
      if (verb === "add") state.types.set(change.note_type, new Map());
      else state.types.delete(change.note_type);
    } else if (kind === "field") {
      const fields = state.types.get(change.note_type);
      const name = change.field ?? change.from;
      if (!fields || fields.has(name) === (verb === "add") || (verb === "rename" && fields.has(change.to))) {
        diverges(`${where} ${change.note_type}.${name} does not apply`);
        continue;
      }
      if (verb === "add") fields.set(name, goal.types.get(change.note_type)?.get(name));
      if (verb === "retype") fields.set(name, change.to_type);
      if (verb === "rename") fields.set(change.to, fields.get(name));
      if (verb === "remove" || verb === "rename") fields.delete(name);
    } else if (state.keyed[kind] && verb !== "change") {
      const set = state.keyed[kind]!;
      if (set.has(change[kind]) === (verb === "add")) diverges(`${where} ${change[kind]} does not apply`);
      if (verb === "add") set.add(change[kind]);
      else set.delete(change[kind]);
    }
  }
  const compare = (kind: string, actual: Iterable<string>, expected: Iterable<string>, prefix = "") => {
    const left = new Set(actual),
      right = new Set(expected);
    for (const name of right) if (!left.has(name)) diverges(`no operation adds the ${kind} ${prefix}${name}`);
    for (const name of left) if (!right.has(name)) diverges(`no operation removes or renames the ${kind} ${prefix}${name}`);
  };
  compare("note type", state.types.keys(), goal.types.keys());
  for (const [type, fields] of goal.types) {
    const replayed = state.types.get(type);
    if (!replayed) continue;
    compare("field", replayed.keys(), fields.keys(), `${type}.`);
    for (const [field, kind] of fields)
      if (replayed.has(field) && replayed.get(field) !== kind) diverges(`no operation changes ${type}.${field} from ${replayed.get(field)} to ${kind}`);
  }
  for (const kind of Object.keys(goal.keyed)) compare(kind, state.keyed[kind]!, goal.keyed[kind]!);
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
      plan.artifacts.push({ path, action: "reviewed" });
      write(path, reviewed);
      continue;
    }
    const target = next.files.get(path);
    if (!settle(path, text(original.get(path)), text(old.files.get(path)), text(target), original.has(path))) continue;
    if (target) write(path, target);
    else rmSync(join(stage, path));
  }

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
  let content = editFrontmatter(source, changes, [...Object.keys(target), "composition"]);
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
    // A note typed by its path can have no frontmatter yet.
    if (!/^\uFEFF?---(?:\r\n|\r|\n)/u.test(content)) content = content.replace(/^(\uFEFF?)/u, "$1---\n---\n");
    content = editFrontmatter(content, { [field]: value }, Object.keys(fields));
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

  for (const operation of kept.has(type) ? [] : plan.operations) {
    if (operation.note_type !== type) continue;
    const { op, field, from, to } = operation;
    if (op === "add_field") added.set(field, operation);
    if (op === "remove_field") {
      added.delete(field);
      // A field that a parent, a property set, or the Core still declares keeps its value (SCE-147).
      if (Object.hasOwn(stored, field) && !Object.hasOwn(fields, field)) {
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
      unresolved("ME-15", `${note.path}: ${field} is no longer declared for ${type}, and no operation on ${type} explains it`);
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
    const missing = !Object.hasOwn(stored, field) || (stored[field] === null && !definition.nullable);
    if (!missing || Object.hasOwn(definition, "computed")) continue;
    if (supplied && (operation || (!definition.nullable && !Object.hasOwn(definition, "default_value")))) assign(field, options.values![`${type}.${field}`]);
    else if (!operation || field === "title" || field === "id") continue;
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
  const normal = (tag: unknown) => String(tag).normalize("NFC");
  const previous = new Set(mandatoryTags(before.schemas.get(type)! as never, before.config as never).map(normal));
  const tags: unknown[] = Array.isArray(stored.tags) ? stored.tags : Array.isArray(target.values.tags) ? target.values.tags : [];
  const present = new Set(tags.map(normal));
  const missing = mandatoryTags(after.schemas.get(type)! as never, after.config as never).filter(
    (tag) => !previous.has(normal(tag)) && !present.has(normal(tag)),
  );
  if (missing.length) assign("tags", [...tags, ...missing]);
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
  const origin = new Map<string, string>(before.documents.map((note) => [note.path, note.path]));
  const conformed = new Map<string, ManagedNote>();
  for (const note of before.notes) {
    const storage = branch(before.schemas.get(note.noteType), note.values);
    if (!storage) continue;
    const resolution = checkStoragePath(storage, note.path, note.values, note.fields, timezone, linkedNotePath(before, note.path));
    if ("path" in resolution && resolution.path === note.path) conformed.set(note.path, note);
  }
  const step = (): boolean => {
    const model = read();
    for (const note of model.notes) {
      const source = conformed.get(origin.get(note.path) ?? "");
      const storage = branch(model.schemas.get(note.noteType), note.values);
      if (!source || !storage) continue;
      const filedBy = branch(before.schemas.get(source.noteType), source.values);
      // The free name is judged under the old contract, so an old affix does not stay in it (NTS-183).
      const part = namePart(filedBy, source.path, source.values, source.fields, timezone, linkedNotePath(before, source.path));
      const carried = {
        prefix: part.prefix && storage.note_name_prefix?.optional === true,
        suffix: part.suffix && storage.note_name_suffix?.optional === true,
        folder: filedBy?.note_folder !== undefined && inNoteFolder(source.path, part.name),
      };
      const resolution = resolveStoragePath(
        storage,
        note.values,
        note.fields,
        model.config.timezone ?? "UTC",
        part.name,
        linkedNotePath(model, note.path),
        carried,
      );
      if ("failure" in resolution) {
        unresolved(resolution.failure.rule, `${note.path}: ${resolution.failure.message}`);
        return false;
      }
      if (resolution.path === note.path) continue;
      const edit = planEdit(stage, schemaDirectory, { path: note.path, renameTo: resolution.path });
      for (const issue of edit.unresolved) unresolved(issue.rule, issue.message);
      if (edit.unresolved.length) return false;
      applyEdit(stage, edit);
      const moved = edit.moves.map(({ from, to }) => [to, origin.get(from) ?? from] as const);
      for (const { from } of edit.moves) origin.delete(from);
      for (const [to, from] of moved) origin.set(to, from);
      plan.leftBehind.push(...edit.leftBehind);
      return true;
    }
    return false;
  };
  for (let rounds = 0; step(); rounds++) if (rounds > before.notes.length * 2) return unresolved("ME-9", "The notes do not settle under the new storage rules");
  plan.moves = [...origin].filter(([to, from]) => to !== from).map(([to, from]) => ({ from, to }));
}

function tree(root: string): Files {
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
