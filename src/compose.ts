import { existsSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { InputError, messageOf } from "./errors";
import { canonicalArtifact, isData, plainData, readArtifact, sameData, type Data } from "./canonical";
import { exclusionPatterns } from "./paths";
import { checkTarget, NonconformingError, publishCollection, type InstantiationResult } from "./system";
import { MaterializationError } from "./materialization";
import { prepareStarters, prepareSystem } from "./system-import";
import { readCollectionModel } from "./validator";
import { getCapabilities } from "./adapter";
import { LATEST_VERSION } from "./specification-lines";
import { followsLine02, highestVersion, newerVersion, sameButVersion } from "./version-merge";

export interface CompositionIssue {
  rule: string;
  message: string;
}
/** A composition that needs a decision by its author; nothing was written. */
export class CompositionError extends InputError {
  constructor(readonly issues: CompositionIssue[]) {
    super(issues.map(({ rule, message }) => `${rule} ${message}`).join("\n"));
  }
}

export interface ComposeInput {
  /** System folders in merge order; a later source wins. */
  sourceRoots: string[];
  targetRoot: string;
  collectionName: string;
  description: string;
  schemaDirectory: string;
  /** One system is enough, for a folder that becomes a collection. */
  alone?: boolean;
}
export interface Collision {
  /** A governed file, a `typedmark.md#key` entry, or a scaffold note. */
  artifact: string;
  sources: string[];
  winner: string;
  /** Every source brought the same content. */
  identical: boolean;
  /** Vendor keys that only a replaced file has, so the result loses them. */
  lost_vendor_keys?: string[];
}
/** A template that stays out, because another source has another schema for its type, and that one wins (SCE-188, SCE-189). */
export interface LeftOutTemplate {
  path: string;
  note_type: string;
  sources: string[];
  replaced_by: string;
}
export interface CompositionResult extends Omit<InstantiationResult, "source"> {
  sources: Array<{ name: string; version: string }>;
  collisions: Collision[];
  /** Default property sets kept away from the types of another source (SCE-61, SCE-63). */
  exclusions: Array<{ note_type: string; property_set: string; schema_source: string; default_of: string[] }>;
  /** Settings, or entries of one, that some sources declare and that now apply to the notes of all. */
  settings: Array<{ setting: string; value: unknown; declared_by: string[] }>;
  left_out_templates: LeftOutTemplate[];
}

export type Prepared = ReturnType<typeof prepareSystem>;
export type Unresolved = (rule: string, message: string) => void;
export interface Source extends Prepared {
  name: string;
  config: Data;
}
/** One keyed artifact: its winning content, and the sources whose content equals it, apart from the version of the specification. */
export interface Entry {
  path: string;
  content: Buffer;
  data?: Data;
  body: string;
  winner: string;
  same: string[];
}

/** Publishing fields and identity are authored on the result (SCE-67); the others have their own step. */
export const NOT_INHERITED = new Set(["name", "label", "description", "keywords", "version", "scaffold", "audiences", "publisher", "license", "composition"]);
export const CONCATENATED = ["default_property_sets", "mandatory_tags", "note_type_mappings", "exclude_paths"];
export const KEYED = ["validation_defaults", "automation_defaults", "vocabularies"];
const HANDLED = new Set([...NOT_INHERITED, ...CONCATENATED, ...KEYED, "extensions", "metadata_directory", "specification_version"]);
const ARTIFACT_FOLDERS = new Set(["schemas", "property-sets", "automations", "datasets", "views", "translations"]);

export const nfc = (path: string) => path.normalize("NFC");
const list = (names: string[]) => names.join(", ");
/** The entries that a configuration brings to a concatenated list. Two of the lists have a default that applies when the key is absent (CM-67, CM-200). */
export const listEntries = (key: string, config: Data): unknown[] =>
  key === "exclude_paths"
    ? exclusionPatterns(config[key])
    : (config[key] ?? (key === "note_type_mappings" ? [{ kind: "frontmatter_field", field: "note_type" }] : []));

/** Create one collection from several systems, whole or not at all (SCE-50 to SCE-73). */
export async function composeSystems(input: ComposeInput): Promise<CompositionResult> {
  const issues: CompositionIssue[] = [];
  const unresolved: Unresolved = (rule, message) => void issues.push({ rule, message });
  const stop = () => {
    if (issues.length) throw new CompositionError(issues);
  };
  const targetRoot = resolve(input.targetRoot);
  const roots = input.sourceRoots.map((root) => resolve(root));
  if (roots.length < (input.alone ? 1 : 2)) unresolved("SCE-55", "A composition needs at least two sources");
  for (const root of roots) if (!existsSync(join(root, "typedmark.md"))) unresolved("SCE-50", `${root} is not a system: it has no typedmark.md`);
  stop();
  checkTarget(targetRoot, roots);

  const sources: Source[] = [];
  for (const root of roots)
    try {
      const prepared = prepareSystem(root, input.schemaDirectory);
      sources.push({ ...prepared, name: prepared.source.name, config: plainData(prepared.configuration) });
    } catch (error) {
      unresolved("SCE-42", `${root} cannot be used: ${messageOf(error)}`);
    }
  stop();
  const names = sources.map((source) => source.name);
  for (const name of new Set(names.filter((name, index) => names.indexOf(name) !== index))) unresolved("CM-130", `${name} is named twice as a source`);
  if (names.includes(input.collectionName)) unresolved("CM-131", `${input.collectionName} is the name of a source; the collection needs its own`);
  const metadata = new Set(sources.map((source) => nfc(source.metadataDirectory)));
  if (metadata.size > 1) unresolved("SCE-58", `The metadata directories differ: ${list([...metadata])}`);
  stop();
  const metadataDirectory = [...metadata][0]!;

  const collisions: Collision[] = [];
  const settings: CompositionResult["settings"] = [];
  const config = mergeConfiguration(sources, input, collisions, settings, unresolved);
  const { files, leftOut } = mergeFiles(sources, metadataDirectory, followsLine02(config.specification_version), collisions, unresolved);
  const scaffold = mergeScaffold(sources, collisions);
  stop();
  checkTemplates(files, scaffold.notes, metadataDirectory, unresolved, leftOut, followsLine02(config.specification_version) ? undefined : "one of the sources");
  checkPathCase(["typedmark.md", ...files.keys(), ...scaffold.folders, ...scaffold.notes.map((note) => note.entry.path)], unresolved);
  stop();
  const exclusions = scopeDefaults(sources, files, config, metadataDirectory);

  const configuration = canonicalArtifact(config, `\n# ${input.collectionName}\n`);
  // Artifacts of two lines can stand in one collection (FND-7), but not in every combination.
  const older = sources.filter((source) => newerVersion(config.specification_version, source.config.specification_version));
  const versions = older.length
    ? [
        {
          rule: "FND-7",
          message: `The sources declare different specification versions: ${list(sources.map(({ name, config: own }) => `${name} ${own.specification_version}`))}; when a point above comes from that, raise ${list(older.map(({ name }) => name))} to ${config.specification_version} first`,
        },
      ]
    : [];
  try {
    const published = await publishCollection(targetRoot, input.schemaDirectory, {
      directories: [metadataDirectory],
      files: new Map([...files.values()].map((entry) => [entry.path, entry.content])),
      configuration,
      folders: scaffold.folders,
      notes(root) {
        // Starters follow the composed schemas and tags, not those of the source alone (SCE-64, SCE-144).
        const model = readCollectionModel(
          { collectionRoot: root, schemaDirectory: input.schemaDirectory, mode: "instantiated_collection", supportedExtensions: getCapabilities().extensions },
          { diagnosticPolicy: "strict" },
        );
        if (model.configurationIssue || model.associationIssue || model.schemaIssues?.size) {
          for (const result of model.report.results) unresolved(result.rule_id, `${result.path}: ${result.message}`);
          if (!issues.length) unresolved("SCE-150", "The composed configuration or schemas cannot be interpreted");
          issues.push(...versions);
          stop();
        }
        return prepareStarters(
          model,
          scaffold.notes.map((note) => note.entry),
          { root, metadataDirectory, occupied: ["typedmark.md", ...files.keys()] },
        );
      },
    });
    return {
      sources: sources.map((source) => source.source),
      collisions,
      exclusions,
      settings,
      left_out_templates: followsLine02(config.specification_version) ? leftOut : [],
      ...published,
    };
  } catch (error) {
    if (error instanceof MaterializationError)
      throw new CompositionError([{ rule: error.rule, message: error.message.slice(error.rule.length + 2) }, ...versions]);
    // A failure of the disk is not a finding about the sources.
    if (!(error instanceof NonconformingError)) throw error;
    throw new CompositionError([
      { rule: "SCE-150", message: `The composed collection does not conform: ${error instanceof Error ? error.message : String(error)}` },
      ...versions,
    ]);
  }
}

function mergeConfiguration(
  sources: Source[],
  input: ComposeInput,
  collisions: Collision[],
  settings: CompositionResult["settings"],
  unresolved: Unresolved,
): Data {
  const config: Data = {};
  const declaring = (key: string) => sources.filter((source) => Object.hasOwn(source.config, key));

  const required = new Map<string, { version: string; name: string }>();
  for (const { name, config: own } of sources)
    for (const [extension, version] of Object.entries((own.extensions ?? {}) as Data)) {
      const known = required.get(extension);
      if (known && known.version !== version) unresolved("SCE-154", `${known.name} requires ${extension} ${known.version}, and ${name} requires ${version}`);
      else required.set(extension, { version, name });
    }
  config.extensions = Object.fromEntries([...required].map(([extension, { version }]) => [extension, version]));

  for (const key of CONCATENATED) {
    const declared = declaring(key);
    if (!declared.length) continue;
    const brings = (source: Source) => listEntries(key, source.config);
    const values = sources.flatMap(brings);
    const seen = new Set<string>();
    config[key] =
      key === "note_type_mappings"
        ? values.filter((value, index) => values.findIndex((other) => sameData(other, value)) === index)
        : values.filter((value) => !seen.has(nfc(String(value))) && seen.add(nfc(String(value))));
    if (key === "default_property_sets") {
      // One order serves all types, so a source can find its own sets applied in another order.
      const order = config[key] as string[];
      const reordered = declared.filter(
        (source) =>
          !isDeepStrictEqual(
            source.config[key],
            order.filter((set) => source.config[key].includes(set)),
          ),
      );
      if (reordered.length)
        collisions.push({
          artifact: `typedmark.md#${key}`,
          sources: [declared[0]!, ...reordered].map(({ name }) => name),
          winner: declared[0]!.name,
          identical: false,
        });
      continue;
    }
    const listed: unknown[] = [];
    for (const value of config[key]) {
      if (listed.some((other) => isDeepStrictEqual(other, value))) continue;
      listed.push(value);
      const owners = sources.filter((source) => brings(source).some((own) => isDeepStrictEqual(own, value)));
      if (owners.length < sources.length) settings.push({ setting: key, value, declared_by: owners.map(({ name }) => name) });
    }
  }

  for (const key of KEYED) {
    const owners = new Map<string, Source[]>();
    for (const source of sources) for (const entry of Object.keys(source.config[key] ?? {})) owners.set(entry, [...(owners.get(entry) ?? []), source]);
    for (const [entry, declared] of owners) {
      const winner = declared.at(-1)!;
      (config[key] ??= {})[entry] = winner.config[key][entry];
      const artifact = `typedmark.md#${key}.${entry}`;
      if (declared.length > 1)
        collisions.push({
          artifact,
          sources: declared.map(({ name }) => name),
          winner: winner.name,
          identical: declared.every((source) => isDeepStrictEqual(source.config[key][entry], winner.config[key][entry])),
        });
      else if (key !== "vocabularies") settings.push({ setting: `${key}.${entry}`, value: winner.config[key][entry], declared_by: [winner.name] });
    }
  }

  // The specification has no merge rule for the rest, so two different values need a decision.
  for (const key of new Set(sources.flatMap((source) => Object.keys(source.config)))) {
    if (HANDLED.has(key)) continue;
    const declared = declaring(key);
    const value = declared[0]!.config[key];
    if (declared.some((source) => !isDeepStrictEqual(source.config[key], value))) {
      unresolved(
        key.startsWith("x_") ? "EXT-28" : "SCE-54",
        `${key} has no merge rule, and its value differs between ${list(declared.map(({ name }) => name))}`,
      );
      continue;
    }
    config[key] = value;
    if (declared.length < sources.length) settings.push({ setting: key, value, declared_by: declared.map(({ name }) => name) });
  }
  // The collection declares its own version, and nothing that a source brings is newer (SCE-67, FND-96).
  config.specification_version = highestVersion(sources.map((source) => source.config.specification_version));
  const newest = sources.filter((source) => source.config.specification_version === config.specification_version);
  if (newest.length < sources.length)
    settings.push({ setting: "specification_version", value: config.specification_version, declared_by: newest.map(({ name }) => name) });
  const directory = declaring("metadata_directory")[0];
  if (directory) config.metadata_directory = directory.config.metadata_directory;
  config.name = input.collectionName;
  config.description = input.description;
  config.composition = { sources: sources.map((source) => ({ ...source.source })) };
  return config;
}

/** One file that a source brings to a composition. */
export interface Contribution {
  path: string;
  content: Buffer;
  /** The folder of a governed artifact, which is in canonical form; undefined for any other file. */
  folder?: string;
  data?: Data;
  body: string;
}
/** The files of one source at their place in the composed collection. */
export function contributedFiles(source: Source, metadataDirectory: string, unresolved: Unresolved): Contribution[] {
  const contributions: Contribution[] = [];
  const attributed = new Map<string, Buffer>();
  const attribute = (path: string, content: Buffer) => {
    const other = attributed.get(path);
    // A folder `licenses` at the root of a source, and the one in its metadata directory, have one place.
    if (other && !other.equals(content)) unresolved("SCE-193", `${source.name} has two different license files for ${path}; rename one of them`);
    if (!other) contributions.push({ path, content, body: "" });
    attributed.set(path, content);
  };
  const licenses = `${metadataDirectory}/licenses/${source.name}`;
  for (const [original, content] of source.files) {
    if (!original.startsWith(`${source.metadataDirectory}/`)) {
      attribute(`${licenses}/${nfc(original)}`, content);
      continue;
    }
    const inner = nfc(original.slice(source.metadataDirectory.length + 1));
    // The change history of one source does not describe the composition (SCE-69).
    if (inner === "history.md") continue;
    // A composed source carries the licenses of its own sources; they must not pass for those of a source here.
    if (inner.startsWith("licenses/")) {
      attribute(`${licenses}/${inner}`, content);
      continue;
    }
    const path = `${metadataDirectory}/${inner}`;
    const folder = governedFolder(inner);
    if (!folder) {
      contributions.push({ path, content, body: "" });
      continue;
    }
    try {
      const { data, body } = readArtifact(content);
      contributions.push({ path, content: serialize(folder, data, body), folder, data, body });
    } catch (error) {
      unresolved("SCE-77", `${source.name}: ${path} has no canonical form: ${messageOf(error)}`);
    }
  }
  // Publishing fields are never inherited (SCE-67), so the attribution of each source, notices in the body included, stays with its license (SCE-152).
  const attribution: Data = Object.fromEntries(
    ["name", "version", "publisher", "license"].flatMap((key) => (source.config[key] === undefined ? [] : [[key, source.config[key]]])),
  );
  contributions.push({ path: `${licenses}/source.md`, content: Buffer.from(canonicalArtifact(attribution, source.body)), body: "" });
  return contributions;
}

/** The artifact folder of a path below the metadata directory; undefined when it holds no governed artifact. */
export function governedFolder(inner: string): string | undefined {
  const [folder, ...rest] = inner.split("/");
  return inner.endsWith(".md") && ((ARTIFACT_FOLDERS.has(folder!) && rest.length === 1) || (folder === "templates" && rest.length > 0)) ? folder : undefined;
}

/** Vendor keys to which any two versions of one artifact give different values (SCE-165). */
export function disputedKeys(versions: { data?: Data }[]): string[] {
  const first = new Map<string, unknown>();
  const disputed = new Set<string>();
  for (const { data } of versions)
    for (const [key, value] of Object.entries(data ?? {})) {
      if (!key.startsWith("x_")) continue;
      if (!first.has(key)) first.set(key, value);
      else if (!sameData(first.get(key), value)) disputed.add(key);
    }
  return [...disputed];
}

/** The note type that a schema path declares. */
export const typeOf = (path: string, metadataDirectory: string): string | undefined =>
  posix.dirname(path) === `${metadataDirectory}/schemas` && path.endsWith(".md") ? posix.basename(path, ".md") : undefined;
/** The local collection, where a source is named: its own artifacts come after those of every source (SCE-55). */
export const COLLECTION = "the collection";
/** The conventional path of the template of a type. */
export const templateOf = (type: string, metadataDirectory: string): string => `${metadataDirectory}/templates/${type}.md`;

/**
 * The templates that take no part in the merge under line 0.2 (SCE-188): a source wrote
 * its template for its own schema, so it goes when a different schema wins.
 */
export function leftOutTemplates<T extends { winner: string }>(
  versions: ReadonlyMap<string, readonly T[]>,
  metadataDirectory: string,
  same: (left: T, right: T) => boolean,
): LeftOutTemplate[] {
  const leftOut: LeftOutTemplate[] = [];
  for (const [path, schemas] of versions) {
    const type = typeOf(path, metadataDirectory);
    const templates = type === undefined ? undefined : versions.get(templateOf(type, metadataDirectory));
    if (!templates) continue;
    const winning = schemas.at(-1)!;
    const replaced = schemas.filter((schema) => !same(schema, winning)).map(({ winner }) => winner);
    const names = templates.map(({ winner }) => winner).filter((name) => replaced.includes(name));
    if (names.length) leftOut.push({ path: templateOf(type!, metadataDirectory), note_type: type!, sources: names, replaced_by: winning.winner });
  }
  return leftOut;
}

function mergeFiles(
  sources: Source[],
  metadataDirectory: string,
  leaves: boolean,
  collisions: Collision[],
  unresolved: Unresolved,
): { files: Map<string, Entry>; leftOut: LeftOutTemplate[] } {
  const contributions = new Map<string, Entry[]>();
  for (const source of sources)
    for (const { path, content, data, body } of contributedFiles(source, metadataDirectory, unresolved))
      contributions.set(path, [...(contributions.get(path) ?? []), { path, content, data, body, winner: source.name, same: [] }]);
  const equal = (left: Entry, right: Entry) => left.content.equals(right.content) || (left.data !== undefined && sameButVersion(left.content, right.content));
  const leftOut = leftOutTemplates(contributions, metadataDirectory, equal);
  const files = new Map<string, Entry>();
  for (const [path, all] of contributions) {
    const absent = (leaves && leftOut.find((template) => template.path === path)?.sources) || [];
    const entries = all.filter((entry) => !absent.includes(entry.winner));
    const winner = entries.at(-1);
    if (!winner) continue;
    winner.same = entries.filter((entry) => equal(entry, winner)).map((entry) => entry.winner);
    files.set(path, winner);
    if (entries.length < 2) continue;
    // Any two sources can disagree, also when a third one replaces both (SCE-165).
    for (const key of disputedKeys(entries)) {
      const owners = entries.filter((entry) => Object.hasOwn(entry.data ?? {}, key));
      unresolved("EXT-28", `${path}: ${owners.map((entry) => entry.winner).join(" and ")} give ${key} different values`);
    }
    const lost = new Set(
      entries.flatMap((entry) => Object.keys(entry.data ?? {})).filter((key) => key.startsWith("x_") && !Object.hasOwn(winner.data ?? {}, key)),
    );
    collisions.push({
      artifact: path,
      sources: entries.map((entry) => entry.winner),
      winner: winner.winner,
      identical: entries.every((entry) => entry.content.equals(winner.content)),
      ...(lost.size ? { lost_vendor_keys: [...lost] } : {}),
    });
  }
  return { files, leftOut };
}

export const serialize = (folder: string, data: Data | undefined, body: string) =>
  Buffer.from(canonicalArtifact(data, body, folder === "schemas" || folder === "property-sets" ? "schema" : "other"));

export interface ScaffoldNote {
  source: string;
  entry: Data;
}
function mergeScaffold(sources: Source[], collisions: Collision[]): { folders: string[]; notes: ScaffoldNote[] } {
  const folders = new Set<string>();
  const notes = new Map<string, ScaffoldNote[]>();
  for (const { name, config } of sources) {
    for (const folder of (config.scaffold.folders ?? []) as string[]) folders.add(nfc(folder).replace(/\/+$/u, ""));
    for (const entry of (config.scaffold.notes ?? []) as Data[]) notes.set(nfc(entry.path), [...(notes.get(nfc(entry.path)) ?? []), { source: name, entry }]);
  }
  for (const [path, declared] of notes)
    if (declared.length > 1) {
      const winner = declared.at(-1)!;
      collisions.push({
        artifact: path,
        sources: declared.map(({ source }) => source),
        winner: winner.source,
        identical: declared.every(({ entry }) => isDeepStrictEqual(entry, winner.entry)),
      });
    }
  return { folders: [...folders], notes: [...notes.values()].map((declared) => declared.at(-1)!) };
}

/** The effective schemas of the sources by type name. */
export function schemasOf(files: Map<string, Entry>, metadataDirectory: string): Map<string, Entry> {
  const prefix = `${metadataDirectory}/schemas/`;
  return new Map([...files.values()].filter((entry) => entry.data && entry.path.startsWith(prefix)).map((entry) => [posix.basename(entry.path, ".md"), entry]));
}

/**
 * Templates merge by path, apart from the schemas (SCE-56). A type or a starter
 * note must not end with a template that another source wrote for something else,
 * and must not name one that the merge leaves out (SCE-190, SCE-195). A schema of the
 * collection takes any template that the user gave it. Under line 0.1 nothing is left
 * out; `raise` then names what to raise as the way out.
 */
export function checkTemplates(
  files: Map<string, Entry>,
  notes: ScaffoldNote[],
  metadataDirectory: string,
  unresolved: Unresolved,
  leftOut: readonly LeftOutTemplate[] = [],
  raise?: string,
): void {
  const mismatch = (message: string, path: string) =>
    unresolved(
      raise ? "SCE-56" : "SCE-195",
      raise && leftOut.some((template) => template.path === path)
        ? `${message}; specification 0.2.0 leaves that template out, so raise ${raise} to ${LATEST_VERSION} with the upgrade command first`
        : message,
    );
  const schemas = schemasOf(files, metadataDirectory);
  const pathOf = (name: string) =>
    `${metadataDirectory}/templates/${nfc(name)
      .split("/")
      .filter((part) => part && part !== ".")
      .join("/")}`;
  const template = (name: string) => files.get(pathOf(name));
  const names = (owner: string, name: unknown) => {
    if (typeof name !== "string" || template(name)) return;
    const absent = leftOut.find(({ path }) => path === pathOf(name));
    if (absent)
      unresolved(
        "SCE-190",
        `${owner} names the template ${absent.path} of ${list(absent.sources)}, which is left out, because ${absent.replaced_by} has another schema for ${absent.note_type}`,
      );
  };
  for (const [type, schema] of schemas) names(`The type ${type}`, schema.data!.template?.file);
  for (const { entry } of notes) names(`The starter note ${entry.path}`, entry.from_template);
  for (const [type, schema] of schemas) {
    if (schema.data!.abstract === true) continue;
    // The template belongs with the schema that names it, or with the type itself.
    let owner = schema;
    const seen = new Set<Entry>();
    for (let layer: Entry | undefined = schema; layer && !seen.has(layer); layer = schemas.get(layer.data!.extends)) {
      seen.add(layer);
      if (!isData(layer.data!.template)) continue;
      owner = layer;
      break;
    }
    if (!raise && owner.winner === COLLECTION) continue;
    const used = template(owner.data!.template?.file ?? `${type}.md`);
    if (used && !used.same.some((name) => owner.same.includes(name)))
      mismatch(`The type ${type} comes from ${owner.winner}, but its template ${used.path} comes from ${used.winner}`, used.path);
  }
  for (const { source, entry } of notes) {
    const used = typeof entry.from_template === "string" ? template(entry.from_template) : undefined;
    if (used && !used.same.includes(source))
      mismatch(`The starter note ${entry.path} comes from ${source}, but its template ${used.path} comes from ${used.winner}`, used.path);
  }
}

/** Two paths that differ only in case are one file on Windows and macOS, so the result would depend on the disk. */
export function checkPathCase(paths: Iterable<string>, unresolved: Unresolved, existing: Iterable<string> = []): void {
  const known = new Map<string, string>();
  const present = new Set<string>();
  for (const path of existing)
    for (let prefix = nfc(path); prefix && !present.has(prefix); prefix = prefix.slice(0, Math.max(prefix.lastIndexOf("/"), 0))) {
      present.add(prefix);
      known.set(prefix.toLowerCase(), prefix);
    }
  const reported = new Set<string>();
  for (const path of paths) {
    const parts = nfc(path).replace(/\/+$/u, "").split("/");
    for (let length = 1; length <= parts.length; length++) {
      const prefix = parts.slice(0, length).join("/");
      if (present.has(prefix)) continue;
      const key = prefix.toLowerCase();
      const other = known.get(key) ?? prefix;
      known.set(key, other);
      if (other === prefix || reported.has(key)) continue;
      reported.add(key);
      unresolved("SCE-54", `${other} and ${prefix} differ only in case`);
      break;
    }
  }
}

/** Keep the default property sets of one source away from the types of another (SCE-60 to SCE-63). */
function scopeDefaults(sources: Source[], files: Map<string, Entry>, config: Data, metadataDirectory: string): CompositionResult["exclusions"] {
  const exclusions: CompositionResult["exclusions"] = [];
  const defaults = (source: Source): string[] => source.config.default_property_sets ?? [];
  for (const [type, entry] of schemasOf(files, metadataDirectory)) {
    if (entry.data!.abstract === true) continue;
    const own = defaults(sources.find((source) => source.name === entry.winner)!);
    const excluded: string[] = entry.data!.exclude_property_sets ?? [];
    const added = ((config.default_property_sets ?? []) as string[]).filter((set) => !own.includes(set) && !excluded.includes(set));
    if (!added.length) continue;
    entry.data = { ...entry.data, exclude_property_sets: [...excluded, ...added] };
    entry.content = serialize("schemas", entry.data, entry.body);
    for (const set of added)
      exclusions.push({
        note_type: type,
        property_set: set,
        schema_source: entry.winner,
        default_of: sources.filter((source) => defaults(source).includes(set)).map((source) => source.name),
      });
  }
  return exclusions;
}
