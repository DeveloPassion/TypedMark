import { obstacles, sharedPaths } from "./names";
import { byName } from "./collection-files";
import { diskFiles } from "./disk-files";
import { readCollectionModel, readingOf, schemasIn } from "./folder";
import { applyEdit } from "./folder-writes";
import { exactData } from "./exact-reading";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { InputError, messageOf } from "./errors";
import { getCapabilities } from "./adapter";
import { plainData, readArtifact, sameData } from "./canonical";
import type { CollectionModel } from "./collection-model";
import {
  checkPathCase,
  checkTemplates,
  COLLECTION,
  CONCATENATED,
  governedFolder,
  listEntries,
  nfc,
  serialize,
  templateOf,
  typeOf,
  type Entry,
  type LeftOutTemplate,
  type Source,
  KEYED,
} from "./compose";
import { EditError, editFrontmatter, exactFrontmatter, type EditIssue } from "./edits";
import { parseExpansions } from "./expansion-markers";
import { parseMarkdown } from "./frontmatter";
import { compareReleaseVersions } from "./history";
import { collectionState, refuseChanged, type CollectionState } from "./collection-state";
import { digest, interruption, writeFiles } from "./journal";
import { filedInMetadata, typesFiledIn } from "./metadata-directory";
import {
  compareInventories,
  inheritedFrom,
  type Inventory,
  type MigratedNote,
  migrateNote,
  type OpenPoint,
  propertySetFields,
  reachedTypes,
  refile,
  retitled,
  structural,
} from "./migration";
import { adviceFor, type RedirectedLink, redirected } from "./redirected-links";
import { removeFile } from "./removal";
import { formatPaths, namesOnDisk } from "./names-on-disk";
import { exclusionPatterns } from "./paths";
import { composeState, distinct, excludedSets, mergedEntries, mergedList, mergeList, without, type State, type StateFile } from "./recompose";
import type { SchemaRegistry } from "./schema-registry";
import { readStableCollection } from "./snapshot";
import { prepareSystem } from "./system-import";
import type { ValidationResult } from "./types";
import { followsLine05, LATEST_VERSION } from "./specification-lines";
import { TRANSLATIONS } from "./translations";
import { atVersion, declaredVersion, followsLine02, highestVersion, newerVersion, sameButVersion, sameText, withoutVersion } from "./version-merge";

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
  /** Templates that the new state leaves out (SCE-188, SCE-189); `kept` when the collection has a file there all the same. */
  left_out_templates: Array<LeftOutTemplate & { kept?: true }>;
  /** Default property sets that the update newly keeps away from a type (SCE-61, SCE-63). */
  exclusions: Array<{ note_type: string; property_set: string; default_of: string[] }>;
  /** Default property sets that a type gets, because it no longer excludes them. */
  inclusions: Array<{ note_type: string; property_set: string }>;
  /** History operations between the releases, in order, with the notes each one changes (SCE-114). */
  operations: Array<Data & { version: string; notes: number }>;
  moves: Array<{ from: string; to: string }>;
  leftBehind: string[];
  /** The links that reach another file after the update, because it raises their type to a line that reads a name in another way (NL-18). No link is rewritten for that. */
  links: RedirectedLink[];
  /** Starter notes that only the new release has; an update does not create them. */
  newStarters: string[];
  /** Findings below error severity that the update introduces. */
  warnings: string[];
  unresolved: EditIssue[];
  /** Every file to write; `before` is the digest it must still have, absent for a new file. */
  files: Array<{ path: string; content: Buffer; before?: string }>;
  removed: Array<{ path: string; before: string }>;
  /** The collection as the plan read it; absent when the plan stopped before that. */
  state: CollectionState | undefined;
}

export const CONFIG = "typedmark.md";
/** Identity and publishing fields belong to each collection (SCE-67, SCE-151). */
const OWN_KEYS = new Set(["name", "description", "version", "scaffold", "composition", "metadata_directory"]);
/** Publishing fields that only instantiation copies; a composition authors its own (SCE-67). */
const PUBLISHING = new Set(["label", "keywords", "audiences", "publisher", "license"]);
const UNSUPPORTED = new Set(["rename_note_type", "add_property_set", "remove_property_set", "rename_property_set"]);
// A checkout can change line endings; that is not a local change.
const text = (content: Buffer | undefined) => content?.toString("latin1").replace(/\r\n/gu, "\n");
export const frontmatter = (content: Buffer | undefined): Data => (content ? parseMarkdown(content).data : {});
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
    left_out_templates: [],
    exclusions: [],
    inclusions: [],
    operations: [],
    moves: [],
    leftBehind: [],
    links: [],
    newStarters: [],
    warnings: [],
    unresolved: [],
    files: [],
    removed: [],
    state: undefined,
  };
  // Both states read the other sources, so one problem can come up twice.
  const unresolved = (rule: string, message: string) => {
    if (!plan.unresolved.some((issue) => issue.rule === rule && issue.message === message)) plan.unresolved.push({ rule, message });
  };
  const interrupted = interruption(collectionRoot);
  if (interrupted) {
    unresolved("SCE-115", interrupted);
    return plan;
  }
  const release = (root: string, name: string): Source | undefined => {
    try {
      const prepared = prepareSystem(root, schemaDirectory);
      return { ...prepared, name: prepared.source.name, config: plainData(prepared.configuration) };
    } catch (error) {
      unresolved("SCE-42", `The ${name} cannot be used: ${messageOf(error)}`);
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

  const outside = (source: Source) => [...source.files.keys()].filter((path) => !path.startsWith(`${source.metadataDirectory}/`));
  const includePaths = [...new Set([old, next, ...others].flatMap(outside))];
  let declared: string | undefined;
  plan.state = collectionState(diskFiles(collectionRoot));
  const planned = readStableCollection(
    collectionRoot,
    (stage, info) => {
      const registry = schemasIn(schemaDirectory);
      const read = stageReader(stage, schemaDirectory, info.blockedPaths, registry);
      const before = read();
      if (!conformsBefore(before, unresolved)) return plan;
      declared = String(before.config.specification_version);
      for (const issue of sharedPaths(namesOnDisk(stage), before.documents)) unresolved("ER-14", issue);
      const local = exactFrontmatter(readFileSync(join(stage, CONFIG), "utf8"));
      if (!local) unresolved("SCE-54", `${CONFIG} cannot be read for a merge`);
      else checkLineage(local, old, next, others, unresolved);
      if (plan.unresolved.length) return plan;
      const changes = classifiedChanges(old, next, unresolved);
      if (plan.unresolved.length) return plan;

      const found = tree(stage);
      // The files of the collection by the names of the format, as those of the sources are.
      const metadataDirectory = metadataOf(local!);
      const names = formatPaths(stage, metadataDirectory);
      const original: Files = new Map([...found].map(([path, content]) => [names.logical(path), content]));
      const states = recompose(local!, original, old, next, others, unresolved);
      if (plan.unresolved.length) return plan;
      const kept = installArtifacts(stage, names, original, local!, states, old, next, options, plan, unresolved);
      if (plan.unresolved.length) return plan;
      const after = read();
      if (!interpretable(after, plan, unresolved)) return plan;
      for (const type of typesFiledIn(metadataDirectory, after.schemas, before.schemas)) unresolved("CM-548", filedInMetadata(type, metadataDirectory));

      plan.operations = changes.map((change) => ({ ...change, notes: 0 }));
      const sources = new RegExp(`^${metadataDirectory.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}/(views|datasets)/`, "u");
      if (
        plan.artifacts.some(({ path, action }) => sources.test(path) && !["add", "keep"].includes(action)) &&
        before.documents.some((note) => parseExpansions(note.body).expansions.length)
      )
        unresolved("ME-30", "The release changes or removes a view or dataset, and notes contain generated content; this tool does not refresh it");
      // The snapshot holds what the old exclusions let through, so newly admitted files would go unchecked.
      const patterns = new Set(exclusionPatterns(after.config.exclude_paths));
      for (const pattern of exclusionPatterns(before.config.exclude_paths))
        if (!patterns.has(pattern)) unresolved("SCE-119", `The release stops excluding ${pattern}; this tool cannot check the files that this adds`);
      const migrated = new Map(after.notes.map((note) => [note.path, note]));
      const disk = namesOnDisk(stage);
      const recorded = String(frontmatter(next.files.get(`${next.metadataDirectory}/history.md`)).specification_version);
      const inherits = followsLine02(recorded);
      // A release can take the contract of the property sets away, and the new model has none then.
      const sets = new Map([...propertySetFields(before), ...propertySetFields(after)]);
      const reach = reachedTypes(plan.operations, before, after, kept, sets, inherits);
      for (const name of [...(options.drop ?? []), ...Object.keys(options.values ?? {})]) {
        const [type, field] = name.split(/\.(.*)/su) as [string, string | undefined];
        const known = [before, after].some((model) =>
          model.notes.some(
            (note) =>
              field !== undefined &&
              ((note.noteType === type && (Object.hasOwn(note.fields, field) || Object.hasOwn(note.stored, field))) ||
                inheritedFrom(model, note.noteType, field) === type),
          ),
        );
        // A field between two operations is in neither model, and an operation on an abstract type reaches the types below it.
        const named = [...changes.filter((change) => change.note_type === type), ...(reach.get(type) ?? [])];
        if (!known && !named.some((change) => [change.field, change.from, change.to].includes(field)))
          unresolved("SCE-113", `${name} names no field of a note in the collection`);
      }
      /** Under line 0.1, an operation on an abstract type has no effect on a note (ME-1), so its author has to raise the history. */
      const stopped = () => {
        if (!plan.unresolved.length) return false;
        const silent = inherits ? undefined : changes.find((change) => change.op.endsWith("_field") && before.schemas.get(change.note_type)?.abstract === true);
        if (silent)
          unresolved(
            "FND-97",
            `The history of ${next.name} declares specification version ${recorded}, under which ${silent.op} on the abstract type ${silent.note_type} changes no note; raise the new release to ${LATEST_VERSION} with the upgrade command first`,
          );
        return true;
      };
      const ask = (point: OpenPoint) => unresolved(point.rule, sentenceOf(point));
      /** What somebody typed in a field that is derived now, and that is its value as long as the title stays. */
      const typed = new Map<string, NonNullable<MigratedNote["typed"]>>();
      for (const note of before.notes) {
        const file = join(stage, disk.of(note.path));
        const content = readFileSync(file, "utf8");
        const result = migrateNote(content, note, migrated.get(note.path), { before, after, reach, inherits, answers: options });
        result.open.forEach(ask);
        if (result.typed) typed.set(note.path, result.typed);
        for (const operation of result.applied) operation.notes++;
        if (result.content !== content) writeFileSync(file, result.content);
      }
      // Before the notes move, because that plan keeps what a link reaches in the new line, and not what it reached before.
      let raised = read();
      plan.links = redirected(before, raised);
      if (stopped()) return plan;

      let filed = refile(readingOf(stage, schemaDirectory, { registry }), before, raised);
      // A derived value can read a title that comes from the new name, and the new place can read that value.
      const replaced = new Map<object, OpenPoint>();
      const titles = new Map<string, unknown>(before.notes.map((note) => [note.path, note.values.title]));
      for (let rounds = 0; !filed.open.length; rounds++) {
        const changed = retitled(raised, titles, filed.edit?.moves ?? []);
        if (!changed.size) break;
        if (rounds > 4) {
          filed = { open: [{ kind: "unsettled", rule: "ME-9" }] };
          break;
        }
        for (const [path, values] of changed) {
          // A value that somebody typed goes only with a yes, also when the new name of the note changes it (ME-15).
          for (const value of typed.get(path) ?? [])
            if (Object.hasOwn(values, value.field)) replaced.set(value, { ...value, kind: "derived_over_value", becomes: values[value.field] });
          const file = join(stage, disk.of(path));
          editing(path, unresolved, () => writeFileSync(file, editFrontmatter(readFileSync(file, "utf8"), values)));
        }
        raised = read();
        filed = refile(readingOf(stage, schemaDirectory, { registry }), before, raised);
      }
      replaced.forEach((point) => ask(point));
      filed.open.forEach(ask);
      if (plan.unresolved.length) return plan;
      const { edit } = filed;
      if (edit) {
        applyEdit(stage, edit);
        Object.assign(plan, { moves: edit.moves, leftBehind: edit.leftBehind });
      }
      const moves = edit ? [...edit.moves, ...edit.carried] : [];

      const result = read();
      plan.links = redirected(before, raised, { model: result, moves });
      const origins = new Map(plan.moves.map(({ from, to }) => [to, from]));
      // A value that is not there has no operation that asks for it, so the finding names the option (MN-306).
      compareFindings(before, result, plan, unresolved, ({ path, rule_id, field, expansion }) => {
        const link = expansion === undefined ? undefined : plan.links.find((one) => one.path === (origins.get(path) ?? path) && one.expansion === expansion);
        if (link) return adviceFor(link, "update", before, raised);
        const note = rule_id === "MN-98" ? result.notes.find((candidate) => candidate.path === path) : undefined;
        // An option gives the whole value of a field, and not a part of one that the note has.
        const whole = field !== undefined && note && Object.hasOwn(note.fields, field) && !Object.hasOwn(note.fields[field]!, "computed");
        return whole ? `; ${valueOption(note.noteType, field, inheritedFrom(result, note.noteType, field))}` : undefined;
      });
      if (stopped()) return plan;
      collectChanges(found, tree(stage), plan);
      checkPlaces(collectionRoot, plan, unresolved);
      return plan;
    },
    { includePaths, rejectMetadataLinks: true },
  );
  const version = next.config.specification_version;
  // The version of a collection is its own (SCE-67). The queries inside notes need that of their note type (RHT-247), and an update does not edit a body.
  if (declared !== undefined && newerVersion(version, declared))
    plan.warnings.push(
      `FND-7 The release declares specification version ${version}, and ${CONFIG} keeps ${declared}; the upgrade command raises the collection, before this update or after it, and first when an open point comes from the difference. A type that this update takes from the release reads the links of its notes by the new version already, and each of the two plans lists in links those that reach another file`,
    );
  return planned;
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
/** Reads the staged copy of a collection as it is at the time of the call. `registry` has the compiled schemas of a caller that needs them too. */
export const stageReader = (stage: string, schemaDirectory: string, blockedPaths: ReadonlySet<string>, registry?: SchemaRegistry) => () =>
  readCollectionModel(
    { collectionRoot: stage, schemaDirectory, mode: "instantiated_collection", supportedExtensions: getCapabilities().extensions },
    { blockedPaths, registry },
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
/** Every error stops the change, with what `advice` adds to its text; a finding below error severity is reported when it is new. */
export function compareFindings(
  before: CollectionModel,
  after: CollectionModel,
  plan: Pick<UpdatePlan, "warnings">,
  unresolved: Unresolved,
  advice: (result: ValidationResult) => string | undefined = () => undefined,
): void {
  const known = new Set(before.report.results.map((result) => `${result.path}: ${result.message}`));
  for (const result of after.report.results) {
    const line = `${result.path}: ${result.message}`;
    const way = result.severity === "error" ? advice(result) : undefined;
    if (result.severity === "error") unresolved(result.rule_id, `${line}${way ?? ""}`);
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

/** Apply a plan with nothing unresolved, all or nothing. */
export function applyUpdate(
  collectionRoot: string,
  plan: Pick<UpdatePlan, "unresolved" | "files" | "removed" | "state"> & Partial<Pick<UpdatePlan, "moves">>,
): void {
  const { state } = plan;
  if (plan.unresolved.length || !state) throw new InputError("The update plan has unresolved requirements");
  // The plan has the names on the disk, but its snapshot has no hidden files, so a new file looks for its place again.
  const disk = namesOnDisk(collectionRoot);
  // A note that moves stays read-only when it was.
  const origin = new Map(plan.moves?.map(({ from, to }) => [to, from]));
  const files = plan.files.map((file) => {
    const from = origin.get(nfc(file.path));
    const mode = from === undefined ? undefined : statSync(join(collectionRoot, disk.of(from)), { throwIfNoEntry: false })?.mode;
    return { ...file, path: file.before === undefined ? disk.of(file.path) : file.path, ...(mode === undefined ? {} : { mode }) };
  });
  writeFiles(collectionRoot, { files, removed: plan.removed, check: () => refuseChanged(state, collectionState(diskFiles(collectionRoot))) });
}

/** The snapshot of a plan has neither links nor nested collections, so the collection itself shows whether a new file stays in it (ER-14). */
export function checkPlaces(collectionRoot: string, plan: Pick<UpdatePlan, "files" | "removed">, unresolved: Unresolved): void {
  const disk = namesOnDisk(collectionRoot);
  const obstacle = obstacles(diskFiles(collectionRoot), (folder) => disk.forms(folder, "folder")[0]!);
  const outside = plan.files.flatMap(({ path, before }) => {
    const reason = before === undefined ? obstacle(nfc(path)) : undefined;
    return reason ? [`${nfc(path)} cannot be written: ${reason}`] : [];
  });
  if (!outside.length) return;
  for (const issue of outside) unresolved("ER-14", issue);
  plan.files = [];
  plan.removed = [];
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
  // The collection keeps its own name, and before line 0.5 no rule says how (SCE-198).
  if (followsLine05(config.specification_version)) return;
  const metadata = new Set([old, next, ...others].map((system) => nfc(system.metadataDirectory)).concat(metadataOf(config)));
  if (metadata.size > 1) unresolved("SCE-58", `The metadata directories differ: ${[...metadata].join(", ")}`);
}

const metadataOf = (config: Data): string => nfc(config.metadata_directory ?? ".typedmark");

interface States {
  base: State;
  target: State;
  metadataDirectory: string;
  /** The source from which the collection was instantiated, if any. */
  root: string | undefined;
}
/** The state that the sources give with the old release and with the new one (SCE-111). */
function recompose(local: Data, original: Files, old: Source, next: Source, others: Source[], unresolved: Unresolved): States {
  const metadataDirectory = metadataOf(local);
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
      followsLine02(local.specification_version),
      unresolved,
    );
  const [base, target] = [state(old), state(next)];
  const history = `${metadataDirectory}/history.md`;
  if (!present.has(history)) for (const { files } of [base, target]) files.delete(history);
  return { base, target, metadataDirectory, root };
}

/** What a prepared system declares. */
function inventory(system: Prepared): Inventory {
  const documents = (folder: string) =>
    new Map(
      [...system.files]
        .filter(([path]) => path.startsWith(`${system.metadataDirectory}/${folder}/`) && path.endsWith(".md"))
        .map(([path, content]) => [basename(path, ".md"), frontmatter(withoutVersion(content))] as const),
    );
  const schemas = documents("schemas");
  const types = new Map([...schemas].map(([type, schema]) => [type, new Map<string, Data>(Object.entries(schema.frontmatter ?? {}))]));
  const templates = new Map(
    [...schemas].map(([type, schema]) => {
      const content = system.files.get(`${system.metadataDirectory}/templates/${schema.template?.file ?? `${type}.md`}`);
      return [type, content && text(withoutVersion(content))] as const;
    }),
  );
  return { schemas, types, templates, keyed: { view: documents("views"), dataset: documents("datasets"), automation: documents("automations") } };
}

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
        .map(([path, bytes]) => [path, text(withoutVersion(bytes))])
        .sort(),
    );
  if (sets(old) !== sets(next)) unresolved("SCE-120", "Changes to property sets are not supported by this tool yet");

  const state = inventory(old),
    goal = inventory(next);
  const diverges = (text: string) => unresolved("SCE-156", `The change history is incomplete: ${text}`);
  // Changed blocks and definitions that an operation records; fields follow their later renames.
  const recorded = new Set<string>();
  for (const change of changes) {
    const [verb, kind]: [string, string] = [change.op.split("_")[0], change.op.split("_").slice(1).join("_")];
    const where = `${change.version} ${change.op}`;
    if (kind === "note_type" && verb !== "change") {
      const present = state.types.has(change.note_type);
      if (present === (verb === "add")) diverges(`${where} ${change.note_type} does not apply`);
      // Nothing is known of a type that appears, also when one with its name was there before.
      if (verb === "add") state.types.set(change.note_type, new Map()), state.schemas.delete(change.note_type);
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
      if (verb === "add") fields.set(name, undefined);
      if (verb === "change") recorded.add(key + name);
      if (verb === "retype" && definition) {
        if (definition.type !== undefined && definition.type !== change.from_type)
          diverges(`${where} ${change.note_type}.${name} starts from ${change.from_type}, but the field is ${definition.type}`);
        fields.set(name, { ...definition, type: change.to_type });
        recorded.add(key + name);
      }
      if (verb === "rename") {
        fields.set(change.to, definition);
        if (recorded.delete(key + name)) recorded.add(key + change.to);
      }
      if (verb === "remove" || verb === "rename") fields.delete(name);
      if (verb === "remove") recorded.delete(key + name);
    } else if (Object.hasOwn(state.keyed, kind) && verb !== "change") {
      const set = state.keyed[kind as keyof Inventory["keyed"]];
      if (set.has(change[kind]) === (verb === "add")) diverges(`${where} ${change[kind]} does not apply`);
      if (verb === "add") set.set(change[kind], undefined);
      else set.delete(change[kind]);
    } else recorded.add(`${kind} ${change[kind] ?? change.note_type ?? ""}`.trim());
  }
  for (const difference of compareInventories(state, goal)) {
    const { op } = difference;
    const [verb, kind] = [op.slice(0, op.indexOf("_")), op.slice(op.indexOf("_") + 1)];
    const name = "name" in difference ? difference.name : "field" in difference ? `${difference.note_type}.${difference.field}` : difference.note_type;
    if (op === "retype_field") diverges(`no operation changes ${name} from ${difference.from_type} to ${difference.to_type}`);
    else if (op === "change_nested_fields") unresolved("SCE-120", `Changes to the nested fields of ${name} are not supported by this tool yet`);
    else if (verb !== "change") diverges(`no operation ${verb === "add" ? "adds" : "removes or renames"} the ${kind.replace("_", " ")} ${name}`);
    else if (recorded.has(`${kind} ${name}`)) continue;
    else if (kind === "field") diverges(`no operation records the change to ${name}`);
    else {
      const part = "key" in difference ? `${difference.key} of ` : op === "change_template" ? "the template of " : "";
      diverges(`no ${op} operation records the change to ${part}${name}`);
    }
  }
  const configuration = [old, next].map((system) => {
    const data = structural(exactData(system.configuration) as Data);
    for (const key of [...OWN_KEYS, "keywords", "audiences", "publisher", "license"]) delete data[key];
    // A release can add a translation without an operation (TRN-19), so also the declaration that TRN-8 asks for.
    const { [TRANSLATIONS]: _, ...extensions } = (data.extensions ?? {}) as Data;
    data.extensions = extensions;
    return data;
  });
  if (!isDeepStrictEqual(configuration[0], configuration[1]) && !recorded.has("collection"))
    diverges("no change_collection operation records the change to typedmark.md");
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
  names: ReturnType<typeof formatPaths>,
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

  // By the name of the format; `path` is the name on the disk, which stays.
  const present = new Map([...original].map(([path, content]) => [nfc(path), { path: names.disk(path), content }]));
  const disk = namesOnDisk(stage);
  const place = (path: string) => disk.of(names.disk(path));
  // The configuration comes first, because the default property sets decide what a type leaves out.
  // A translation file that the user wrote or changed stays, so the collection keeps the declaration that it needs (TRN-8).
  const translates = [...present].some(([path, { content }]) => {
    const from = base.files.get(path);
    return path.startsWith(`${metadataDirectory}/translations/`) && !(from && sameButVersion(from.content, content));
  });
  const changes = mergeConfiguration(local, base, target, old, next, root, { settle: values, keep, take, used }, translates, plan, unresolved);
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
  const line02 = followsLine02(local.specification_version);
  /** A difference in the version of the specification alone is no change to a governed file. */
  const governed = (path: string) => {
    const inner = path.startsWith(`${metadataDirectory}/`) ? path.slice(metadataDirectory.length + 1) : "";
    return inner === "history.md" || governedFolder(inner) !== undefined;
  };
  /** The version to which the user raised all files of one source; its new files follow, so that a view and its dataset stay together (CM-521). */
  const raised = (source: string): string | undefined => {
    const pairs = [...base.files.values()].flatMap((file) => {
      // The version of a translation ties it to no other file, so it says nothing about the source.
      const counts = file.winner === source && governed(file.path) && !file.path.startsWith(`${metadataDirectory}/translations/`);
      const mine = counts ? present.get(file.path) : undefined;
      const [own, was] = [mine && declaredVersion(mine.content), declaredVersion(file.content)];
      return own !== undefined && was !== undefined ? [{ own, was }] : [];
    });
    return pairs.length && pairs.every(({ own, was }) => newerVersion(own, was)) ? highestVersion(pairs.map(({ own }) => own)) : undefined;
  };
  /** The version that each settled schema declares after the update, by the path of the template of its type. */
  const typeVersions = new Map<string, string | undefined>();
  const typeVersion = (template: string): string | undefined => {
    if (typeVersions.has(template)) return typeVersions.get(template);
    const schema = present.get(schemaOf(template) ?? "");
    return schema && declaredVersion(schema.content);
  };
  /** What the collection gets for a file of the release: no artifact gets a lower version than it has (SCE-197). */
  const arrivingContent = (to: Pick<StateFile, "path" | "content" | "winner">, mine: Buffer | undefined): Buffer => {
    const version = governed(to.path) ? declaredVersion(to.content) : undefined;
    if (version === undefined) return to.content;
    // The queries of a template have the version of its type (RHT-247).
    const wanted = [mine && declaredVersion(mine), raised(to.winner), typeVersion(to.path)].filter((candidate) => candidate !== undefined);
    const highest = highestVersion([version, ...wanted]);
    return highest === version ? to.content : atVersion(to.content, highest);
  };
  /** The schema at whose type the conventional path of a template points. */
  const schemaOf = (template: string): string | undefined =>
    posix.dirname(template) === `${metadataDirectory}/templates` ? `${metadataDirectory}/schemas/${posix.basename(template)}` : undefined;
  /** Templates that do not arrive, because the collection has its own schema for the type. */
  const apart: LeftOutTemplate[] = [];
  /** What became of each schema: the version of the release, that of the updated source by an earlier choice, or another one. */
  const outcomes = new Map<string, "release" | "unchanged" | "chosen" | "local" | "reviewed">();
  const absent = (state: State, path: string) => !state.files.has(path) && state.leftOut.some((template) => template.path === path);
  const leftOut = new Map(
    [base, target].flatMap((state) => state.leftOut.filter(({ path }) => absent(state, path)).map((template) => [template.path, template] as const)),
  );
  // In this order, each schema comes before the template of its type.
  for (const path of [...new Set([...base.files.keys(), ...target.files.keys(), ...leftOut.keys(), ...replace.keys()])].sort()) {
    const mine = present.get(path),
      type = typeOf(path, metadataDirectory);
    // Which defaults a type leaves out is merged by itself; it is no change to the schema.
    const mineSets = mine && type ? excludedSets(readData(mine.content)) : [];
    const compared = (file: StateFile | undefined) => {
      if (!mine || !file) return !mine && !file;
      const same = governed(path) ? sameButVersion : sameText;
      if (!type) return file.forms.some((form) => same(form, mine.content));
      const expected = [...excludedSets(file.data), ...file.scoped];
      const known = new Set([...base.defaults, ...target.defaults, ...localDefaults]);
      const differing = [...without(mineSets, expected), ...without(expected, mineSets)] as string[];
      return differing.every((set) => known.has(set)) && file.forms.some((form) => same(withoutSets(form), withoutSets(mine.content)));
    };
    let from = base.files.get(path),
      to = target.files.get(path);
    // The collection can hold the version of the updated source although a later source has one too: that choice of the user stays.
    const chosen =
      mine && !leftOut.has(path) && !compared(from) ? base.versions.get(path)?.find((file) => file.winner === next.name && compared(file)) : undefined;
    if (chosen) {
      from = chosen;
      to = target.versions.get(path)?.find((file) => file.winner === next.name) ?? to;
    }
    const template = leftOut.get(path);
    let orphan: string | undefined;
    if (template && !replace.has(path)) {
      const outcome = outcomes.get(template.note_type) ?? "local";
      const [was, becomes] = [absent(base, path), absent(target, path)];
      const own = (state: State) => state.versions.get(path)?.find((file) => file.winner === next.name);
      if (outcome === "chosen") {
        // The collection has the schema of the updated source, so it follows the template of that source too.
        from = own(base);
        to = own(target);
        if (!from && !to) continue;
      } else if (was && becomes) continue;
      // The template stays with the schema for which it is there.
      else if (becomes && outcome === "local") continue;
      else if (was && outcome !== "release" && outcome !== "unchanged" && to?.winner !== next.name && (mine || !to)) continue;
      else if (becomes && outcome !== "release")
        orphan = `The composition leaves it out, because ${template.replaced_by} has another schema for ${template.note_type}`;
    }
    const schema = schemaOf(path);
    if (line02 && schema !== undefined && to && !mine && !replace.has(path) && !(from && sameButVersion(from.content, to.content))) {
      const outcome = outcomes.get(posix.basename(schema, ".md")) ?? (present.has(schema) ? "local" : undefined);
      // While the choice of the schema is open, nothing is known about its template.
      const open = plan.artifacts.some((artifact) => artifact.path === schema && artifact.action === "conflict");
      // A source wrote its template for its own schema, so it does not join another one without a word.
      if ((outcome === "local" && !open) || (outcome === "reviewed" && template !== undefined && to.winner !== next.name)) {
        if (take.has(path) || keep.has(path)) used.add(path);
        if (!take.has(path)) {
          apart.push({ path, note_type: posix.basename(schema, ".md"), sources: to.same, replaced_by: COLLECTION });
          continue;
        }
      }
    }
    if (to) entries.set(path, { path, content: to.content, data: to.data, body: to.body, winner: to.winner, same: [to.winner, ...to.same] });
    // The operations tell nothing about a schema that another source wrote.
    if (type && [from, to].some((file) => file && file.winner !== next.name)) kept.add(path);
    const reviewed = replace.get(path);
    if (reviewed) {
      if (!path.startsWith(`${metadataDirectory}/`) || path.split("/").includes("..")) {
        unresolved("SCE-113", `${path}: only a file under ${metadataDirectory} can be replaced`);
        continue;
      }
      if (!mine && !to && !template) {
        unresolved("SCE-113", `${path} is not a file of the collection or of the new release`);
        continue;
      }
      plan.artifacts.push({ path, action: "reviewed" });
      const checked = arrivingContent({ path, content: reviewed, winner: COLLECTION }, mine?.content);
      if (type) {
        outcomes.set(type, "reviewed");
        typeVersions.set(templateOf(type, metadataDirectory), declaredVersion(checked));
      }
      if (to) entries.get(path)!.same = everyone;
      const content = type ? scope(path, type, checked, scopedSets(checked, from, to, mine && mineSets, true)) : checked;
      writes.push([mine?.path ?? place(path), content]);
      continue;
    }
    const equal = !from || !to ? !from && !to : sameText(from.content, to.content);
    const changedHands =
      from && to && from.winner !== to.winner && !from.forms.some((form) => to!.forms.some((other) => sameButVersion(form, other)))
        ? `It comes from ${from.winner}, and after the update from ${to.winner}, and no history connects the two`
        : undefined;
    const disputed = to?.vendor.find((key) => !from?.vendor.includes(key));
    const lost = without(to?.lost ?? [], from?.lost ?? []) as string[];
    if (lost.length && equal) plan.warnings.push(`EXT-27 ${path}: ${lost.join(", ")} of the release has no effect, because the version of ${to!.winner} wins`);
    if (disputed && equal) plan.warnings.push(`EXT-28 ${path}: two sources now give ${disputed} different values; the collection keeps that of ${to!.winner}`);
    const arrives = to && arrivingContent(to, mine?.content);
    const [unchanged, arrived] = [compared(from), compared(to)];
    const wins = settle(path, {
      present: mine !== undefined,
      removes: !to,
      localIsBase: unchanged,
      // The same text under an older version still gets the version of the release, unless the user wrote it.
      localIsTarget: arrived && !(unchanged && mine && arrives && declaredVersion(mine.content) !== declaredVersion(arrives)),
      // A release that only raises the version leaves a file that the user changed alone.
      baseIsTarget: equal || (!unchanged && !!from && !!to && governed(path) && sameButVersion(from.content, to.content)),
      question: orphan ?? changedHands ?? (disputed && !equal ? `Two sources give ${disputed} different values` : undefined),
      detail: { ...(to && to.winner !== next.name ? { source: to.winner } : {}), ...(lost.length ? { lost_vendor_keys: lost } : {}) },
    });
    if (type) outcomes.set(type, chosen ? "chosen" : wins ? "release" : arrived ? "unchanged" : "local");
    if (wins && !to) {
      removals.add(mine!.path);
      continue;
    }
    if (to && !wins && !compared(to)) entries.get(path)!.same = everyone;
    const content = wins ? arrives : mine?.content;
    if (!content) continue;
    if (type) typeVersions.set(templateOf(type, metadataDirectory), declaredVersion(content));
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
  const written = new Set(writes.map(([path]) => names.logical(nfc(path))));
  const holds = (path: string) => written.has(path) || (present.has(path) && !removals.has(present.get(path)!.path));
  if (line02)
    plan.left_out_templates = [
      ...target.leftOut.map((template) => ({ ...template, ...(!target.files.has(template.path) && holds(template.path) ? { kept: true as const } : {}) })),
      ...apart,
    ];
  const raise = line02 ? undefined : "the collection";
  checkTemplates(
    baseline,
    [],
    metadataDirectory,
    (_, text) => void known.add(text),
    base.leftOut.filter(({ path }) => !line02 || !present.has(path)),
    raise,
  );
  checkTemplates(
    entries,
    [],
    metadataDirectory,
    (rule, message) => void templates.push({ rule, message }),
    [...target.leftOut, ...apart].filter(({ path }) => !line02 || !holds(path)),
    raise,
  );
  for (const { rule, message } of templates) if (!known.has(message)) unresolved(rule, `${message}; settle it with --replace`);
  // Two names that differ in case are one file on some disks, so no new one goes beside an old one.
  checkPathCase(
    writes.map(([path]) => names.logical(path)).filter((path) => !original.has(path)),
    unresolved,
    [...original.keys()].filter((path) => !removals.has(names.disk(path))),
  );

  const write = (path: string, content: Buffer) => {
    mkdirSync(dirname(join(stage, path)), { recursive: true });
    writeFileSync(join(stage, path), content);
  };
  // Removals come first: a name that only changes case is one file on Windows.
  for (const path of removals) removeFile(join(stage, path));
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
  write(names.disk(CONFIG), Buffer.from(content, "utf8"));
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
  translates: boolean,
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
      if (translates && key === "extensions" && name === TRANSLATIONS && becomes === undefined) continue;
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
  const handled = new Set([...OWN_KEYS, ...CONCATENATED, ...KEYED, "extensions", "specification_version", ...(root === next.name ? [] : PUBLISHING)]);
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

/** The options that give a value to a field of every note of a type (MN-306). `owner` is the abstract type from which it takes the field. */
const valueOption = (type: string, field: string, owner: string | undefined): string =>
  `use --value ${type}.${field}=<yaml>${owner ? `, or --value ${owner}.${field}=<yaml> for every type that inherits it` : ""}`;
/** An open point of the migration in the words of this command, with the option that settles it. */
export function sentenceOf(point: OpenPoint): string {
  const drop = ({ path, type, field, owner }: OpenPoint & { kind: "removed_value" | "undeclared_value" | "incompatible_value" }, reason: string) =>
    `${path}: ${reason}; use --drop ${type}.${field} to delete the value${owner ? `, or --drop ${owner}.${field} for every type that inherits it` : ""}`;
  switch (point.kind) {
    case "note_type":
      return `${point.path}: it is a ${point.type} note, and the release ${point.becomes ? `makes it a ${point.becomes} note` : "leaves it without a type"}`;
    case "both_names":
      return `${point.path}: ${point.field} becomes ${point.to}, but the note already stores ${point.to}`;
    case "removed_value":
      return drop(point, `${point.version} removes ${point.field}, which holds a value`);
    case "undeclared_value":
      return drop(point, `${point.field} is no longer declared for ${point.type}, and no operation on ${point.type} explains it`);
    case "incompatible_value":
      return drop(point, `${point.field} cannot change from ${point.from} to ${point.to}${point.problem === undefined ? "" : `: ${point.problem}`}`);
    case "null_value":
      return `${point.path}: ${point.field} no longer accepts null; ${valueOption(point.type, point.field, point.owner)}`;
    case "generated_value":
      return `${point.path}: ${point.field}: ${point.problem}; ${valueOption(point.type, point.field, point.owner)}`;
    case "missing_value":
      return `${point.path}: ${point.field} needs a value; ${valueOption(point.type, point.field, point.owner)}`;
    case "derived_over_value": {
      const { path, type, field, owner } = point;
      const way = `use --drop ${type}.${field} to replace it${owner ? `, or --drop ${owner}.${field} for every type that inherits it` : ""}`;
      return `${path}: ${field} is derived from other fields now, as ${JSON.stringify(point.becomes)}, and the note stores another value; ${way}`;
    }
    case "derived_value": {
      const way = point.source ? valueOption(point.type, point.source.field, point.source.owner) : "correct those fields in the note first";
      return `${point.path}: ${point.field} cannot be derived from other fields: ${point.problem}; ${way}`;
    }
    case "derived_answer":
      // One sentence for all notes, because the answer is the same.
      return `--value ${point.owner ?? point.type}.${point.field}: ${point.problem}`;
    case "tags":
      return `${point.path}: tags is not a list, so the mandatory tags cannot be checked`;
    case "link":
      return `${point.path}: the link to ${point.target} would go to ${point.to} instead of ${point.from}; give it the full path of the note first`;
    case "text":
    case "place":
      return `${point.path}: ${point.problem}`;
    case "unsettled":
      return "The notes do not settle under the new storage rules";
    case "case_only":
      return `${point.path} would become ${point.to}; a path that only changes case is not supported by this tool`;
    case "case_twins":
      return `${point.path} and ${point.other} would differ only in case`;
    case "folder_swap":
      return `${point.path} is replaced by a file of another note folder; this tool cannot swap them`;
    case "move":
      return point.problem;
  }
}
/** Every file below a folder, by its path with forward slashes. */
export function tree(root: string): Files {
  const files: Files = new Map();
  const visit = (directory: string, prefix: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort(byName)) {
      if (entry.isDirectory()) visit(join(directory, entry.name), `${prefix}${entry.name}/`);
      else if (entry.isFile()) files.set(prefix + entry.name, readFileSync(join(directory, entry.name)));
    }
  };
  visit(root, "");
  return files;
}
