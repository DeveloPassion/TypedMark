import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { plainData, readArtifact, sameData, type Data } from "./canonical";
import type { CollectionModel } from "./collection-model";
import {
  checkPathCase,
  checkTemplates,
  CONCATENATED,
  contributedFiles,
  governedFolder,
  KEYED,
  listEntries,
  nfc,
  NOT_INHERITED,
  schemasOf,
  serialize,
  type Entry,
  type Source,
  type Unresolved,
} from "./compose";
import { editFrontmatter, exactFrontmatter, type EditIssue } from "./edits";
import { parseExpansions } from "./expansion-markers";
import { isMapping, type FieldDefinition } from "./field-values";
import { MaterializationError } from "./materialization";
import { extractBodyLinks, parseNoteLink, resolveNoteLink, type ParsedNoteLink } from "./note-links";
import { exclusionPatterns, isExcluded } from "./paths";
import { readStableCollection } from "./snapshot";
import { serializeMarkdown } from "./system";
import { prepareStarters, prepareSystem } from "./system-import";
import {
  collectChanges,
  compareFindings,
  CONFIG,
  conformsBefore,
  editing,
  frontmatter,
  interpretable,
  setNoteField,
  stageReader,
  tree,
  withMandatoryTags,
  WORK,
  type Files,
  type UpdatePlan,
} from "./update";

export interface AddOptions {
  /** Paths where the collection stays as it is: its version wins, or the new part stays out. */
  keep?: string[];
  /** Paths where the version of the new system replaces that of the collection. */
  take?: string[];
  /** Reviewed contents for governed files, for a merge by hand. */
  replace?: Record<string, Buffer>;
  /** Default property sets of the collection that the new types get (SCE-62), or do not get (SCE-60). */
  applySets?: string[];
  excludeSets?: string[];
  /** Create the starter notes of the system. */
  starters?: boolean;
}
export interface AddPlan extends Pick<UpdatePlan, "warnings" | "files" | "removed"> {
  system: { name: string; version: string };
  /** Governed files, and `typedmark.md#key` entries with the value that now applies to every note (SCE-68). */
  artifacts: Array<{
    path: string;
    action: "add" | "identical" | "keep" | "replace" | "reviewed" | "conflict";
    value?: unknown;
    /** Vendor keys that only the version left out has (EXT-27). */
    lost_vendor_keys?: string[];
  }>;
  /** Default property sets kept away from the types of the other side (SCE-61, SCE-63). */
  exclusions: Array<{ note_type: string; property_set: string; default_of: string }>;
  /** Automation rules of the system; they now see every note (SCE-145). */
  automations: string[];
  /** Existing notes that get a newly mandatory tag (SCE-144). */
  tagged: string[];
  /** Fields whose effective value changes without an edit, because a schema or a setting changes. */
  values: Array<{ note_type: string; field: string; notes: number }>;
  /** Existing notes without a type that now have one. */
  managed: Array<{ path: string; note_type: string }>;
  starters: Array<{ path: string; action: "create" | "taken" | "left_out" }>;
  unresolved: EditIssue[];
}

const COLLECTION = "the collection";
const same = sameData;
type Settle = (path: string, present: boolean, detail?: Pick<AddPlan["artifacts"][number], "value" | "lost_vendor_keys">) => boolean;

/**
 * Plan adding a system to a collection that exists, as its last source
 * (SCE-50 to SCE-73). The artifacts of the collection stay unless the user
 * chooses the new ones, so no old release of its other sources is needed.
 * Everything runs on a snapshot; the collection itself is only read.
 */
export function planAddition(input: { collectionRoot: string; systemRoot: string; schemaDirectory: string; options?: AddOptions }): AddPlan {
  const { collectionRoot, schemaDirectory, options = {} } = input;
  const plan: AddPlan = {
    system: { name: "", version: "" },
    artifacts: [],
    exclusions: [],
    automations: [],
    tagged: [],
    values: [],
    managed: [],
    starters: [],
    warnings: [],
    unresolved: [],
    files: [],
    removed: [],
  };
  const unresolved: Unresolved = (rule, message) => void plan.unresolved.push({ rule, message });
  const open = () => plan.unresolved.length > 0;
  if (existsSync(join(collectionRoot, WORK))) {
    unresolved("SCE-115", "An earlier change was interrupted; put the old files back with update <collection> --recover");
    return plan;
  }
  let system: Source;
  try {
    const prepared = prepareSystem(input.systemRoot, schemaDirectory);
    system = { ...prepared, name: prepared.source.name, config: plainData(prepared.configuration) };
  } catch (error) {
    unresolved("SCE-42", `The system cannot be used: ${error instanceof Error ? error.message : String(error)}`);
    return plan;
  }
  plan.system = system.source;

  return readStableCollection(
    collectionRoot,
    (stage, info) => {
      const read = stageReader(stage, schemaDirectory, info.blockedPaths);
      const before = read();
      if (!conformsBefore(before, unresolved)) return plan;
      const original = tree(stage);
      const local: Data | undefined = exactFrontmatter(original.get(CONFIG)!.toString("utf8"));
      if (!local) {
        unresolved("SCE-54", `${CONFIG} cannot be read for a merge`);
        return plan;
      }
      const metadataDirectory = nfc(local.metadata_directory ?? ".typedmark");
      checkSource(local, system, metadataDirectory, unresolved);
      if (open()) return plan;

      const { settle, finish } = choices(system.name, options, plan, unresolved);
      const changes = mergeConfiguration(local, system.config, system.name, settle, plan, unresolved);
      const entries = mergeFiles(original, system, metadataDirectory, options, settle, plan, unresolved);
      finish();
      const scaffold: Data[] = system.config.scaffold?.notes ?? [];
      // A hidden file is not in the snapshot, so the disk decides.
      const taken = (path: string) => lstatSync(join(collectionRoot, path), { throwIfNoEntry: false }) !== undefined;
      const lower = new Set([...original.keys()].map((path) => nfc(path).toLowerCase()));
      plan.starters = scaffold.map(({ path }) => ({
        path,
        action: !options.starters ? "left_out" : taken(path) || lower.has(nfc(path).toLowerCase()) ? "taken" : "create",
      }));
      const starters = scaffold.filter((_, index) => plan.starters[index]!.action === "create");
      checkStarters(collectionRoot, starters, entries, metadataDirectory, changes.exclude_paths ?? local.exclude_paths, unresolved);
      checkTemplates(
        entries,
        starters.map((entry) => ({ source: system.name, entry })),
        metadataDirectory,
        unresolved,
      );
      checkPathCase([...entries.keys(), ...starters.map((entry) => entry.path)], unresolved, original.keys());
      scopeDefaults(entries, local, changes, system, metadataDirectory, options, plan, unresolved);
      const replaced = plan.artifacts.filter(({ path, action }) => /\/(?:views|datasets)\//u.test(path) && ["replace", "reviewed"].includes(action));
      if (replaced.length && before.documents.some((note) => parseExpansions(note.body).expansions.length))
        unresolved("ME-30", `${replaced[0]!.path} changes, and notes contain generated content; this tool does not refresh it`);
      if (open()) return plan;

      const place = onDisk(original.keys());
      const write = (path: string, content: string | Buffer) => {
        const target = join(stage, place(path));
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, content);
      };
      for (const { path, content } of entries.values()) if (!original.get(path)?.equals(content)) write(path, content);
      editing(CONFIG, unresolved, () =>
        write(CONFIG, editFrontmatter(original.get(CONFIG)!.toString("utf8"), changes, [...Object.keys(system.config), "composition"])),
      );
      if (open()) return plan;
      const after = read();
      if (!interpretable(after, plan, unresolved)) return plan;
      checkAssociations(before, after, plan, unresolved);
      if (open()) return plan;

      const previous = new Map(before.notes.map((note) => [note.path, note]));
      const values = new Map<string, AddPlan["values"][number]>();
      for (const note of after.notes) {
        const old = previous.get(note.path);
        for (const [field, value] of old ? Object.entries(old.stored) : []) {
          for (const path of undeclared(value, old!.fields[field], note.fields[field], field))
            unresolved("ME-15", `${note.path}: ${path} is no longer declared for ${note.noteType}`);
        }
        for (const field of old ? Object.keys(old.fields) : []) {
          if (Object.hasOwn(old!.stored, field) || !Object.hasOwn(note.fields, field) || same(old!.values[field], note.values[field])) continue;
          const key = `${note.noteType}.${field}`;
          values.set(key, { note_type: note.noteType, field, notes: (values.get(key)?.notes ?? 0) + 1 });
        }
        const tags = withMandatoryTags(note, old && before.schemas.get(old.noteType), before, after, unresolved);
        if (!tags) continue;
        editing(note.path, unresolved, () =>
          write(note.path, setNoteField(readFileSync(join(stage, note.path), "utf8"), "tags", tags, Object.keys(note.fields))),
        );
        plan.tagged.push(note.path);
      }
      plan.values = [...values.values()].filter(({ field }) => field !== "tags");
      if (open()) return plan;
      if (starters.length)
        try {
          const occupied = [...original.keys(), ...entries.keys()];
          for (const note of prepareStarters(after, starters, { root: stage, metadataDirectory, occupied }))
            write(note.path, serializeMarkdown(note.data, note.body));
        } catch (error) {
          if (!(error instanceof MaterializationError)) throw error;
          unresolved(error.rule, `A starter note cannot be created: ${error.message.replace(`${error.rule}: `, "")}`);
          return plan;
        }

      const result = read();
      // A new tag can also select a type.
      checkAssociations(before, result, plan, unresolved);
      checkLinks(before, result, unresolved);
      compareFindings(before, result, plan, unresolved);
      if (open()) return plan;
      plan.automations = plan.artifacts
        .filter(({ path, action }) => path.startsWith(`${metadataDirectory}/automations/`) && ["add", "replace", "reviewed"].includes(action))
        .map(({ path }) => String(entries.get(path)?.data?.automation));
      if (changes.composition.sources.length > 1)
        plan.warnings.push(
          "SCE-109 The collection will have several source systems, and update does not support that yet: https://github.com/DeveloPassion/TypedMark/issues/52",
        );
      collectChanges(original, tree(stage), plan);
      return plan;
    },
    { rejectMetadataLinks: true },
  );
}

function checkSource(local: Data, system: Source, metadataDirectory: string, unresolved: Unresolved): void {
  const known = (local.composition?.sources ?? []).find((source: Data) => source.name === system.name);
  if (known) unresolved("CM-130", `The collection already comes from ${known.name} ${known.version}; a newer release is an update, not an addition`);
  if (local.name === system.name) unresolved("CM-131", `${system.name} is the name of the collection; a source needs another one`);
  if (nfc(system.metadataDirectory) !== metadataDirectory)
    unresolved("SCE-58", `The metadata directories differ: ${metadataDirectory}, ${system.metadataDirectory}`);
}

/** The decisions of the user, by path. Every one must name something that the system brings. */
function choices(name: string, options: AddOptions, plan: AddPlan, unresolved: Unresolved): { settle: Settle; finish(): void } {
  const keep = new Set(options.keep?.map(nfc)),
    take = new Set(options.take?.map(nfc)),
    offered = new Set<string>();
  return {
    settle(path, present, detail = {}) {
      offered.add(path);
      const [stays, goes] = [keep.has(path), take.has(path)];
      if ((present && !stays && !goes) || (stays && goes)) {
        plan.artifacts.push({ path, action: "conflict" });
        unresolved("SCE-57", `${path}: the collection and ${name} differ; choose --keep or --take`);
        return false;
      }
      plan.artifacts.push({ path, action: stays ? "keep" : present ? "replace" : "add", ...detail });
      return !stays;
    },
    finish() {
      for (const choice of new Set([...keep, ...take]))
        if (!offered.has(choice)) unresolved("SCE-113", `${choice} is not something that ${name} brings or changes; remove its --keep or --take`);
    },
  };
}

/** The keys of `typedmark.md` that change. Lists grow at the end, so the rules of the collection come first (SCE-59, SCE-65, SCE-66, SCE-143). */
function mergeConfiguration(local: Data, config: Data, name: string, settle: Settle, plan: AddPlan, unresolved: Unresolved): Data {
  const changes: Data = {};
  const extensions: Data = { ...local.extensions };
  for (const [extension, version] of Object.entries((config.extensions ?? {}) as Data)) {
    if (Object.hasOwn(extensions, extension) && extensions[extension] !== version)
      unresolved("SCE-154", `The collection requires ${extension} ${extensions[extension]}, and ${name} requires ${version}`);
    else if (!Object.hasOwn(extensions, extension)) {
      extensions[extension] = version;
      plan.artifacts.push({ path: `${CONFIG}#extensions.${extension}`, action: "add", value: version });
    }
  }
  if (!same(extensions, { ...local.extensions })) changes.extensions = extensions;

  for (const key of CONCATENATED) {
    if (!Object.hasOwn(local, key) && !Object.hasOwn(config, key)) continue;
    const own = listEntries(key, local);
    const normal = (value: unknown) => (typeof value === "string" ? nfc(value) : value);
    const added = listEntries(key, config).filter((value) => !own.some((other) => same(normal(other), normal(value))));
    if (added.length && settle(`${CONFIG}#${key}`, false, { value: added })) changes[key] = [...own, ...added];
    // One order serves all types, so the new types can get their own sets in another order.
    const order = (changes[key] ?? own) as unknown[];
    const theirs = listEntries(key, config);
    if (
      key === "default_property_sets" &&
      !same(
        theirs,
        order.filter((value) => theirs.includes(value)),
      )
    )
      plan.warnings.push(`SCE-59 The default property sets apply in the order ${order.join(", ")}, and ${name} has the order ${theirs.join(", ")}`);
  }
  for (const key of KEYED)
    for (const [entry, value] of Object.entries((config[key] ?? {}) as Data)) {
      const present = Object.hasOwn(local[key] ?? {}, entry);
      if (present && same(local[key][entry], value)) continue;
      if (settle(`${CONFIG}#${key}.${entry}`, present, { value })) changes[key] = { ...local[key], ...changes[key], [entry]: value };
    }
  const handled = new Set([...NOT_INHERITED, ...CONCATENATED, ...KEYED, "extensions", "metadata_directory", "specification_version"]);
  for (const [key, value] of Object.entries(config)) {
    if (handled.has(key) || same(local[key], value)) continue;
    if (settle(`${CONFIG}#${key}`, Object.hasOwn(local, key), { value })) changes[key] = value;
  }
  changes.composition = { ...local.composition, sources: [...(local.composition?.sources ?? []), { name: config.name, version: config.version }] };
  return changes;
}

/** The files under the metadata directory after the addition. Files of the collection keep their bytes. */
function mergeFiles(
  original: Files,
  system: Source,
  metadataDirectory: string,
  options: AddOptions,
  settle: Settle,
  plan: AddPlan,
  unresolved: Unresolved,
): Map<string, Entry> {
  const inside = (path: string) => path.startsWith(`${metadataDirectory}/`) && !path.split("/").includes("..");
  const parsed = (path: string, content: Buffer): Pick<Entry, "data" | "body"> => {
    if (!governedFolder(path.slice(metadataDirectory.length + 1))) return { body: "" };
    try {
      return { data: frontmatter(content), body: "" };
    } catch {
      // Such a file is a finding of the validator, or a template that nothing uses.
      return { body: "" };
    }
  };
  const entries = new Map<string, Entry>();
  for (const [path, content] of original)
    if (inside(nfc(path))) entries.set(nfc(path), { path, content, ...parsed(nfc(path), content), winner: COLLECTION, same: [COLLECTION] });

  const replace = new Map(Object.entries(options.replace ?? {}).map(([path, content]) => [nfc(path), content]));
  const brought = contributedFiles(system, metadataDirectory, unresolved);
  for (const [path, content] of replace) {
    if (!inside(path)) unresolved("SCE-113", `${path}: only a file under ${metadataDirectory} can be replaced`);
    else if (!entries.has(path) && !brought.some((file) => file.path === path))
      unresolved("SCE-113", `${path} is not a file of the collection or of ${system.name}`);
    else {
      plan.artifacts.push({ path, action: "reviewed" });
      // The reviewer answers for both sides, and a type that only the system has stays a type of the system.
      const winner = entries.has(path) ? COLLECTION : system.name;
      entries.set(path, { path: entries.get(path)?.path ?? path, content, ...parsed(path, content), winner, same: [COLLECTION, system.name] });
    }
  }
  for (const { path, content, folder, data, body } of brought) {
    if (replace.has(path)) continue;
    const entry: Entry = { path, content, data, body, winner: system.name, same: [system.name] };
    const present = entries.get(path);
    if (!present) {
      // The attribution of a source is not optional (SCE-152).
      const license = path.startsWith(`${metadataDirectory}/licenses/`);
      if (license) plan.artifacts.push({ path, action: "add" });
      if (license || settle(path, false)) entries.set(path, entry);
    } else if (equal(folder, present.content, content)) {
      present.same.push(system.name);
      plan.artifacts.push({ path, action: "identical" });
    } else {
      const [lost, kept] = options.take?.map(nfc).includes(path) ? [present.data, data] : [data, present.data];
      const missing = Object.keys(lost ?? {}).filter((key) => key.startsWith("x_") && !(Object.hasOwn(kept ?? {}, key) && same(lost![key], kept![key])));
      if (settle(path, true, missing.length ? { lost_vendor_keys: missing } : {})) entries.set(path, { ...entry, path: present.path });
    }
  }
  return entries;
}

/** Whether a file of the collection says the same as the canonical file of the system (SCE-71). */
function equal(folder: string | undefined, present: Buffer, content: Buffer): boolean {
  const lines = (bytes: Buffer) => bytes.toString("latin1").replace(/\r\n/gu, "\n");
  if (lines(present) === lines(content)) return true;
  if (!folder) return false;
  try {
    const { data, body } = readArtifact(present);
    return serialize(folder, data, body).equals(content);
  } catch {
    return false;
  }
}

/** Keep the default property sets of each side away from the types of the other (SCE-60 to SCE-63). */
function scopeDefaults(
  entries: Map<string, Entry>,
  local: Data,
  changes: Data,
  system: Source,
  metadataDirectory: string,
  options: AddOptions,
  plan: AddPlan,
  unresolved: Unresolved,
): void {
  const own: string[] = local.default_property_sets ?? [];
  const arriving = ((changes.default_property_sets ?? own) as string[]).filter((set) => !own.includes(set));
  const others = own.filter((set) => !(system.config.default_property_sets ?? []).includes(set));
  const types = [...schemasOf(entries, metadataDirectory)].filter(([, entry]) => entry.data!.abstract !== true);
  const incoming = types.some(([, entry]) => entry.winner === system.name);
  // A composed collection does not record which defaults came from a source, and only its own ones reach the new types.
  const composed = (local.composition?.sources ?? []).length > 0;
  const away: string[] = [];
  for (const set of others) {
    const [apply, exclude] = [options.applySets?.includes(set), options.excludeSets?.includes(set)];
    if (!incoming || (!composed && !exclude)) continue;
    if (apply === exclude)
      unresolved(
        "SCE-62",
        `${set} is a default property set of the collection; choose --apply-set ${set} to give it to the new types, or --exclude-set ${set} when it belongs to another system`,
      );
    else if (exclude) away.push(set);
  }
  for (const set of [...(options.applySets ?? []), ...(options.excludeSets ?? [])])
    if (!others.includes(set)) unresolved("SCE-113", `${set} is not a default property set that only the collection has`);
  for (const [type, entry] of types) {
    const excluded: string[] = entry.data!.exclude_property_sets ?? [];
    const added = (entry.winner === system.name ? away : arriving).filter((set) => !excluded.includes(set));
    if (!added.length) continue;
    const value = [...excluded, ...added];
    entry.data = { ...entry.data, exclude_property_sets: value };
    // A file of the collection, or one that a person reviewed, keeps its form.
    const own = entry.same.includes(COLLECTION);
    editing(entry.path, unresolved, () => {
      entry.content = own
        ? Buffer.from(editFrontmatter(entry.content.toString("utf8"), { exclude_property_sets: value }))
        : serialize("schemas", entry.data, entry.body);
    });
    for (const set of added) plan.exclusions.push({ note_type: type, property_set: set, default_of: entry.winner === system.name ? COLLECTION : system.name });
  }
}

/** Starter notes that would land outside the collection, or whose type is left out, cannot be created. */
function checkStarters(
  collectionRoot: string,
  starters: readonly Data[],
  entries: Map<string, Entry>,
  metadataDirectory: string,
  excluded: unknown,
  unresolved: Unresolved,
): void {
  const schemas = schemasOf(entries, metadataDirectory);
  for (const { path, note_type: type } of starters) {
    const stop = (reason: string) => unresolved("SCE-44", `The starter note ${path} cannot be created: ${reason}; run without --starters`);
    if (!schemas.has(type)) stop(`the type ${type} is left out`);
    if (isExcluded(path, exclusionPatterns(excluded))) stop("the collection excludes its path");
    const parts = String(path).split("/");
    for (let length = 1; length < parts.length; length++) {
      const folder = parts.slice(0, length).join("/");
      const entry = lstatSync(join(collectionRoot, folder), { throwIfNoEntry: false });
      const problem = entry?.isSymbolicLink()
        ? `${folder} is a link to another folder`
        : entry && !entry.isDirectory()
          ? `${folder} is a file`
          : entry && existsSync(join(collectionRoot, folder, CONFIG))
            ? `${folder} is a collection of its own`
            : undefined;
      if (!problem) continue;
      stop(problem);
      break;
    }
  }
}

/** Where a new path goes: into the folders that exist, whose names can have another Unicode form on the disk. */
function onDisk(paths: Iterable<string>): (path: string) => string {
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

/** Stored values, at any depth, that had a definition and lose it. */
function undeclared(value: unknown, old: FieldDefinition | undefined, next: FieldDefinition | undefined, path: string): string[] {
  if (!old) return [];
  if (!next) return [path];
  if (Array.isArray(value))
    return [
      ...new Set(value.flatMap((item) => undeclared(item, old.items as FieldDefinition | undefined, next.items as FieldDefinition | undefined, `${path}[]`))),
    ];
  if (!isMapping(value) || !isMapping(old.fields)) return [];
  const [before, after] = [old.fields as Record<string, FieldDefinition>, (next.fields ?? {}) as Record<string, FieldDefinition>];
  return Object.entries(value).flatMap(([name, child]) => undeclared(child, before[name], after[name], `${path}.${name}`));
}

/** No note of the collection may change type, lose it, or become invisible. A note that gets its first type is listed. */
function checkAssociations(before: CollectionModel, after: CollectionModel, plan: AddPlan, unresolved: Unresolved): void {
  const present = new Set([...after.documents.map((note) => note.path), ...after.assets]);
  const hidden = [...before.documents.map((note) => note.path), ...before.assets].filter((path) => !present.has(path));
  if (hidden.length)
    unresolved(
      "CM-73",
      `${hidden[0]}${hidden.length > 1 ? ` and ${hidden.length - 1} more` : ""}: the system excludes what the collection has; leave that out with --keep ${CONFIG}#exclude_paths`,
    );
  const types = new Map(after.notes.map((note) => [note.path, note.noteType]));
  const known = new Map(before.notes.map((note) => [note.path, note.noteType]));
  plan.managed = [];
  for (const { path } of before.documents) {
    const [old, type] = [known.get(path), types.get(path)];
    if (hidden.includes(path)) continue;
    if (old !== undefined && old !== type)
      unresolved("CM-73", `${path}: it is a ${old} note, and the system ${type ? `makes it a ${type} note` : "leaves it without a type"}`);
    else if (old === undefined && type !== undefined) plan.managed.push({ path, note_type: type });
  }
}

/** A link of an existing note keeps its target: a new identifier or a new note can win over the old one. */
function checkLinks(before: CollectionModel, after: CollectionModel, unresolved: Unresolved): void {
  const strings = (value: unknown): string[] =>
    typeof value === "string" ? [value] : value !== null && typeof value === "object" ? Object.values(value).flatMap(strings) : [];
  const target = (link: ParsedNoteLink, source: string, model: CollectionModel): string | undefined => {
    try {
      const resolution = resolveNoteLink(link, source, model);
      return "path" in resolution ? resolution.path : undefined;
    } catch {
      return undefined;
    }
  };
  for (const note of before.documents) {
    const lost = new Set<string>();
    const links: ParsedNoteLink[] = [...extractBodyLinks(note.body), ...strings(note.stored).flatMap((value) => parseNoteLink(value) ?? [])];
    for (const link of links) {
      const old = target(link, note.path, before);
      if (old === undefined) continue;
      const next = target(link, note.path, after);
      if (next === old || lost.has(old)) continue;
      lost.add(old);
      unresolved("ER-10", `${note.path}: the link to ${old} would ${next ? `go to ${next}` : "no longer resolve"}; give it the full path of the note first`);
    }
  }
}
