import type { CollectionModel, ManagedNote } from "./collection-model";
import { equalParts, equalValues } from "./cycles";
import { EditError, type EditPlan, planEdit, renameFrontmatterKey, setNoteField } from "./edits";
import { derivedValue, sourcesOf } from "./expressions";
import { classifyConversion, equalFieldValues, type FieldDefinition, isMapping, validateManagedFieldConstraints } from "./field-values";
import { generate } from "./materialization";
import { linkedNotePath, redirectedLinks } from "./note-links";
import type { Reading } from "./reading";
import { checkStoragePath, inNoteFolder, namePart, resolveStoragePath, type StorageDefinition, titleFallback } from "./storage";
import { mandatoryTags } from "./templates";
import { derivedConflicts, derivedResults, isDerived } from "./writer-values";

/*
 * What a change of the note types does to the notes: the operations that reach each note, its new text, and its new
 * place. Nothing here writes or reads a folder, so a program without one can plan such a change too.
 */

type Data = Record<string, any>;
/** One operation of a change history, with the version that brings it. */
export type MigrationOperation = Data & { version: string };
const concrete = (value: unknown) => value !== undefined && value !== null;
const empty = (value: unknown) =>
  !concrete(value) || value === "" || (Array.isArray(value) && !value.length) || (isMapping(value) && !Object.keys(value).length);
const branch = (schema: Data | undefined, values: Data): StorageDefinition | undefined =>
  values.archived === true && schema?.storage?.archive ? schema.storage.archive : schema?.storage;

/** What a system or a collection declares: the schemas, and the fields and the template of each type, and the other keyed artifacts (SCE-106, SCE-147). */
export interface Inventory {
  schemas: Map<string, Data>;
  /** The fields that the file of each type declares. A definition is undefined when only its name is known. */
  types: Map<string, Map<string, Data | undefined>>;
  templates: Map<string, string | undefined>;
  /** Views, datasets and automations by their kind and name, with the same meaning of undefined. */
  keyed: Record<"view" | "dataset" | "automation", Map<string, Data | undefined>>;
}
type Keyed = keyof Inventory["keyed"];
/** One structural difference, named as the operation of a change history that records it. */
export type Difference =
  | { op: "add_note_type" | "remove_note_type"; note_type: string }
  | { op: "add_field" | "remove_field" | "change_field"; note_type: string; field: string }
  | { op: "retype_field"; note_type: string; field: string; from_type: unknown; to_type: unknown }
  /** No operation of a history records this one. */
  | { op: "change_nested_fields"; note_type: string; field: string }
  /** `key` is the changed key of the schema. Without one, the file of the template changed. */
  | { op: "change_note_type" | "change_storage" | "change_headings" | "change_relationships" | "change_template"; note_type: string; key?: string }
  | { op: `${"add" | "remove" | "change"}_${Keyed}`; name: string };
/** Schema blocks with an operation of their own; `change_note_type` records every other key. */
const BLOCKS = ["storage", "headings", "relationships", "template"] as const;
const isBlock = (key: string): key is (typeof BLOCKS)[number] => (BLOCKS as readonly string[]).includes(key);
/** Keys that change no structure, so a release can change them without an operation. */
const DESCRIPTIVE = new Set(["label", "description", "icon", "guidance", "specification_version"]);
/** The keys of a definition that say how notes are made and kept. */
export const structural = (value: Data | null | undefined): Data =>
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
/** The structural differences between two inventories. A type or an artifact with an unknown definition gives none of its own. */
export function compareInventories(before: Inventory, after: Inventory): Difference[] {
  const differences: Difference[] = [];
  const names = (left: ReadonlyMap<string, unknown>, right: ReadonlyMap<string, unknown>, difference: (verb: "add" | "remove", name: string) => Difference) => {
    for (const name of right.keys()) if (!left.has(name)) differences.push(difference("add", name));
    for (const name of left.keys()) if (!right.has(name)) differences.push(difference("remove", name));
  };
  names(before.types, after.types, (verb, note_type) => ({ op: `${verb}_note_type`, note_type }));
  for (const [note_type, fields] of after.types) {
    const own = before.types.get(note_type);
    if (!own) continue;
    names(own, fields, (verb, field) => ({ op: `${verb}_field`, note_type, field }));
    for (const [field, definition] of fields) {
      const source = own.get(field);
      if (!source) continue;
      if (source.type !== definition?.type) differences.push({ op: "retype_field", note_type, field, from_type: source.type, to_type: definition?.type });
      else if (!equalValues(nested(source).sort(), nested(definition).sort())) differences.push({ op: "change_nested_fields", note_type, field });
      else if (!equalValues(constraints(source), constraints(definition))) differences.push({ op: "change_field", note_type, field });
    }
    const [left, right] = [before.schemas.get(note_type), after.schemas.get(note_type)];
    if (!left || !right) continue;
    for (const key of new Set([...Object.keys(structural(left)), ...Object.keys(structural(right))])) {
      if (key === "frontmatter" || equalValues(left[key], right[key])) continue;
      differences.push({ op: isBlock(key) ? `change_${key}` : "change_note_type", note_type, key });
    }
    if (before.templates.get(note_type) !== after.templates.get(note_type)) differences.push({ op: "change_template", note_type });
  }
  for (const kind of Object.keys(after.keyed) as Keyed[]) {
    names(before.keyed[kind], after.keyed[kind], (verb, name) => ({ op: `${verb}_${kind}`, name }));
    for (const [name, content] of after.keyed[kind]) {
      const source = before.keyed[kind].get(name);
      if (source && !equalValues(structural(source), structural(content))) differences.push({ op: `change_${kind}`, name });
    }
  }
  return differences;
}

interface OfNote {
  rule: string;
  type: string;
  path: string;
}
interface OfField extends OfNote {
  field: string;
}
interface OfValue extends OfField {
  /** The abstract type from which the type takes the field, so that an answer for it counts too. */
  owner?: string;
}
/** What a migration cannot decide. It is data, because each caller has its own words and its own way to answer. */
export type OpenPoint =
  /** The note has another type after the change, or none. */
  | ({ kind: "note_type"; becomes?: string } & OfNote)
  /** A stored value without a place: an operation removes its field, nothing declares it any more, or the field gets a type that it does not fit. */
  | ({ kind: "removed_value"; version: string } & OfValue)
  | ({ kind: "undeclared_value" } & OfValue)
  | ({ kind: "incompatible_value"; from: string; to: string; problem?: string } & OfValue)
  /** The note stores the old name of a field and the new one, `to`. */
  | ({ kind: "both_names"; to: string } & OfField)
  /** A field that needs a value: it has null, its generator gives none, or there is nothing. */
  | ({ kind: "null_value" } & OfValue)
  | ({ kind: "generated_value"; problem: string } & OfValue)
  | ({ kind: "missing_value" } & OfValue)
  /** The note stores another value than the one that its field has now, because the release derives it. */
  | ({ kind: "derived_over_value"; becomes: unknown } & OfValue)
  /** A derived field that gets no value, or one that it does not accept. `source` is a field without a value that the release adds. */
  | ({ kind: "derived_value"; problem: string; source?: { field: string; owner?: string } } & OfField)
  /** A value that the caller gives to a derived field, and that is not the derived one. */
  | ({ kind: "derived_answer"; problem: string } & OfValue)
  /** The tags are not a list. */
  | ({ kind: "tags" } & OfField)
  /** The editor cannot change the text of the note safely. */
  | ({ kind: "text"; problem: string } & OfNote)
  /** A link that the new definition of its field sends to another note. */
  | ({ kind: "link"; target: string; from: string; to: string } & OfNote)
  /** The place of a note: a value that it reads is missing, or only its case changes, or another path differs only in case. */
  | ({ kind: "place"; problem: string } & OfNote)
  | { kind: "case_only"; rule: string; path: string; to: string }
  | { kind: "case_twins"; rule: string; path: string; other: string }
  /** The notes are stored beside each other in a way that has no end. */
  | { kind: "unsettled"; rule: string }
  /** A file that goes along with its note folder would take the place of one that leaves. */
  | { kind: "folder_swap"; rule: string; path: string }
  /** What the planner of the moves cannot do. */
  | { kind: "move"; rule: string; problem: string };

/** The tags of a note with the newly mandatory ones at the end; undefined when none is missing. `source` is the schema it had before, if any. */
export function withMandatoryTags(
  note: ManagedNote,
  source: Data | undefined,
  before: CollectionModel,
  after: CollectionModel,
  open: (point: OpenPoint) => void,
): unknown[] | undefined {
  const { stored, values } = note;
  const normal = (tag: unknown) => String(tag).normalize("NFC");
  const previous = new Set(source ? mandatoryTags(source as never, before.config as never).map(normal) : []);
  const arriving = mandatoryTags(after.schemas.get(note.noteType)! as never, after.config as never).filter((tag) => !previous.has(normal(tag)));
  // Without a new tag, nothing is asked about tags that were no list before.
  if (!arriving.length) return undefined;
  if (!empty(stored.tags) && !Array.isArray(stored.tags)) {
    open({ kind: "tags", rule: "ME-23", type: note.noteType, field: "tags", path: note.path });
    return undefined;
  }
  const tags: unknown[] = Array.isArray(stored.tags) ? stored.tags : Array.isArray(values.tags) ? values.tags : [];
  const present = new Set(tags.map(normal));
  const missing = arriving.filter((tag) => !present.has(normal(tag)));
  return missing.length ? [...tags, ...missing] : undefined;
}

/** The abstract type from which a type takes a field through `extends`, if any. */
export function inheritedFrom(model: CollectionModel, type: string, field: string): string | undefined {
  const origins = model.fieldOrigins?.get(type);
  const origin = origins && Object.hasOwn(origins, field) ? origins[field] : undefined;
  return origin?.kind === "ancestor" ? origin.source : undefined;
}
/** The fields that each property set of a collection declares. */
export const propertySetFields = ({ propertySets }: CollectionModel): Map<string, string[]> =>
  new Map([...(propertySets ?? [])].map(([name, set]) => [name.normalize("NFC"), Object.keys(set.frontmatter ?? {})]));

/** What one schema declares itself, as far as inheritance needs it. */
interface Layer {
  fields: Set<string>;
  parent?: string;
  /** Inherited fields that do not count: removed ones, and those that an opt-in property set replaces. */
  hidden: Set<string>;
}
/**
 * The operations that apply to the notes of each type: those that name the type (ME-1),
 * and field operations on the abstract type from which it takes the field at that moment
 * (ME-50). The history is replayed over the schemas of the collection, so a local
 * declaration counts. An operation on a schema that the collection keeps, or takes
 * from another source, applies to nothing (SCE-116). A history of line 0.1 does not
 * reach inherited fields (FND-97).
 */
export function reachedTypes<Operation extends MigrationOperation>(
  operations: Operation[],
  before: CollectionModel,
  after: CollectionModel,
  kept: ReadonlySet<string>,
  propertySets: ReadonlyMap<string, readonly string[]>,
  inherits: boolean,
): Map<string, Operation[]> {
  const settings = (schema: Data | undefined): Omit<Layer, "fields"> => ({
    parent: schema?.extends,
    hidden: new Set([
      ...((schema?.frontmatter_remove ?? []) as string[]),
      ...((schema?.property_sets ?? []) as string[]).flatMap((set) => propertySets.get(set.normalize("NFC")) ?? []),
    ]),
  });
  const layers = new Map<string, Layer>();
  for (const [type, schema] of before.schemas) {
    const own = Object.entries(before.fieldOrigins?.get(type) ?? {}).filter(([, { kind }]) => kind === "local");
    layers.set(type, { fields: new Set(own.map(([field]) => field)), ...settings(schema) });
  }
  const declaring = (type: string, field: string): string | undefined => {
    const own = layers.get(type);
    if (!own || own.fields.has(field)) return own && type;
    if (own.hidden.has(field)) return undefined;
    const seen = new Set([type]);
    for (let name = own.parent; name !== undefined && !seen.has(name); name = layers.get(name)?.parent) {
      if (layers.get(name)?.fields.has(field)) return name;
      seen.add(name);
    }
    return undefined;
  };
  const concrete = [...before.schemas].filter(([, schema]) => schema.abstract !== true).map(([type]) => type);
  const reach = new Map<string, Operation[]>(concrete.map((type) => [type, []]));
  for (const [index, operation] of operations.entries()) {
    const { op, note_type: named, field, from, to } = operation;
    if (named === undefined || kept.has(named)) continue;
    const inheriting = (name: string) => (inherits ? concrete.filter((type) => type !== named && declaring(type, name) === named) : []);
    const changes = ["remove_field", "rename_field", "retype_field", "change_field"].includes(op);
    const reached = changes ? inheriting(field ?? from) : [];
    const layer = layers.get(named);
    if (op === "add_note_type") layers.set(named, { fields: new Set(), ...settings(after.schemas.get(named)) });
    if (op === "remove_note_type") layers.delete(named);
    if (op === "add_field") layer?.fields.add(field);
    if (op === "remove_field" || op === "rename_field") layer?.fields.delete(field ?? from);
    if (op === "rename_field") layer?.fields.add(to);
    // The history does not say what changed, so the last such operation brings the state of the release.
    if (op === "change_note_type" && layer && !operations.slice(index + 1).some((later) => later.op === op && later.note_type === named))
      Object.assign(layer, settings(after.schemas.get(named)));
    if (op === "add_field") reached.push(...inheriting(field));
    for (const type of [named, ...reached]) reach.get(type)?.push(operation);
  }
  return reach;
}

/** What all notes of one migration share. */
export interface Migration {
  before: CollectionModel;
  after: CollectionModel;
  /** The operations that reach the notes of each type. */
  reach: ReadonlyMap<string, MigrationOperation[]>;
  /** Whether an operation on an abstract type reaches the types below it (FND-97). */
  inherits: boolean;
  answers: {
    /** `type.field` values that may go (ME-15). */
    drop?: readonly string[];
    /** `type.field` values for requirements that nothing else satisfies (MN-306). */
    values?: Data;
  };
}
export interface MigratedNote {
  content: string;
  /** Each operation that changed something in the note. */
  applied: MigrationOperation[];
  open: OpenPoint[];
  /** Values that somebody typed, and that are the derived ones as long as the title of the note stays. */
  typed?: OfValue[];
}
/**
 * The text of a note after the operations that reach it, in its stored frontmatter (ME-3 to ME-7, ME-20 to ME-23, ME-50).
 * `target` is the note as the new types read its old text.
 */
export function migrateNote(original: string, note: ManagedNote, target: ManagedNote | undefined, migration: Migration): MigratedNote {
  const result: MigratedNote = { content: original, applied: [], open: [] };
  try {
    result.content = migratedText(original, note, target, migration, result);
  } catch (error) {
    if (!(error instanceof EditError)) throw error;
    const { rule_id: rule, message } = error;
    result.open.push({ kind: "text", rule, type: note.noteType, path: note.path, problem: message.slice(rule.length + 2) });
  }
  return result;
}
function migratedText(
  content: string,
  note: ManagedNote,
  target: ManagedNote | undefined,
  { before, after, reach, inherits, answers }: Migration,
  result: MigratedNote,
): string {
  const { applied, open } = result;
  const { noteType: type, path } = note;
  if (target?.noteType !== type) {
    open.push({ kind: "note_type", rule: "ME-15", type, path, becomes: target?.noteType });
    return content;
  }
  const original = content;
  const fields = target.fields;
  const timezone = String(after.config.timezone ?? "UTC");
  const stored: Data = { ...note.stored };
  /** The definition each stored value was written under, following renames. */
  const definitions: Record<string, FieldDefinition | undefined> = { ...note.fields };
  /** The abstract type from which each value came, which can stand for the type in an option. */
  const owners = new Map(Object.keys(note.fields).map((field) => [field, inheritedFrom(before, type, field)]));
  /** The fields that need a value, each with the operation that adds it, if one does. */
  const added = new Map<string, MigrationOperation | undefined>();
  const pushed = new Set<string>();
  /** The last operation that names each field, under its name after it. */
  const named = new Map<string, MigrationOperation>();
  /** The derived values that the note had before the change, which a tool made and nobody typed. */
  const made = derivedResults(note.fields, note.values, String(before.config.timezone ?? "UTC"));
  const drop = new Set(answers.drop);
  const assign = (field: string, value: unknown) => {
    content = setNoteField(content, field, value, Object.keys(fields));
    if (value === undefined) delete stored[field];
    else stored[field] = value;
  };
  const isSettled = (field: string, owner: string | undefined) =>
    empty(stored[field]) || drop.has(`${type}.${field}`) || (owner !== undefined && drop.has(`${owner}.${field}`));
  /** Whether a stored value may go; if not, it is asked for. */
  const mayGo = (field: string, point: (value: OfValue) => OpenPoint, owner = owners.get(field)): boolean => {
    if (isSettled(field, owner)) return true;
    open.push(point({ rule: "ME-15", type, field, path, owner }));
    return false;
  };
  /** Take a value away that has no place, or ask for it. */
  const discard = (field: string, point: (value: OfValue) => OpenPoint): boolean => {
    if (!mayGo(field, point)) return false;
    if (Object.hasOwn(stored, field)) assign(field, undefined);
    return true;
  };
  /** The name under which the caller gives a value for a field, if any. */
  const optionFor = (field: string, owner: string | undefined) =>
    [`${type}.${field}`, ...(owner ? [`${owner}.${field}`] : [])].find((name) => Object.hasOwn(answers.values ?? {}, name));

  const own = reach.get(type) ?? [];
  for (const [index, operation] of own.entries()) {
    const { op, field, from, to } = operation;
    const inherited = operation.note_type !== type;
    if (["add_field", "change_field", "retype_field", "rename_field"].includes(op)) named.set(op === "rename_field" ? to : field, operation);
    if (op === "add_field" && !pushed.has(field)) added.set(field, operation);
    if (op === "remove_field") {
      added.delete(field);
      pushed.delete(field);
      // The release can move a field between an abstract type and one that extends it: then the value stays (ME-52).
      const provider = after.fieldOrigins?.get(type)?.[field]?.kind === "local" ? type : inheritedFrom(after, type, field);
      const taken = own.slice(index + 1).some((later) => later.op === "rename_field" && later.to === field);
      if (inherits && provider !== undefined && provider !== operation.note_type && !taken) {
        pushed.add(field);
        continue;
      }
      // A later operation can use the name again; the old value is not that field's value.
      const reused = own
        .slice(index + 1)
        .some((later) => (later.op === "add_field" && later.field === field) || (later.op === "rename_field" && later.to === field));
      // A field that a parent, a property set, or the Core still declares keeps its value (SCE-147).
      if (Object.hasOwn(stored, field) && (reused || !Object.hasOwn(fields, field))) {
        if (discard(field, (value) => ({ ...value, kind: "removed_value", rule: "ME-4", version: operation.version }))) applied.push(operation);
      }
      delete definitions[field];
      delete made[field];
      owners.delete(field);
    }
    if (op === "rename_field") {
      const pending = added.get(from);
      if (pending) added.set(to, pending), added.delete(from);
      if (Object.hasOwn(stored, from)) {
        if (Object.hasOwn(stored, to)) {
          open.push({ kind: "both_names", rule: "ME-5", type, field: from, path, to });
          continue;
        }
        content = renameFrontmatterKey(content, from, to);
        stored[to] = stored[from];
        delete stored[from];
        applied.push(operation);
      }
      definitions[to] = definitions[from];
      delete definitions[from];
      if (Object.hasOwn(made, from)) made[to] = made[from];
      delete made[from];
      owners.set(to, inherited ? operation.note_type : undefined);
      owners.delete(from);
    }
    if (op === "retype_field" && Object.hasOwn(stored, field)) applied.push(operation);
  }

  /** Whether the change reaches a field. A value that was wrong before in another field is no question of this change. */
  const reached = (field: string) => named.has(field) || !equalValues(constraints(definitions[field]), constraints(fields[field]));

  // Conversions keep the parsed value; only its definition changes (FDR-254, ME-36 to ME-41).
  for (const [field, value] of Object.entries(stored)) {
    const source = definitions[field],
      definition = fields[field];
    if (!source) continue;
    if (!definition) {
      discard(field, (value) => ({ ...value, kind: "undeclared_value" }));
      continue;
    }
    // A derived value is made again, and not converted.
    if (value === null || source.type === definition.type || isDerived(definition)) continue;
    const failure = validateManagedFieldConstraints(value, definition, timezone, after.config.vocabularies);
    if (classifyConversion(source, definition) !== "incompatible" && !failure) continue;
    const [from, to] = [source.type, definition.type];
    if (discard(field, (value) => ({ ...value, kind: "incompatible_value", rule: "ME-17", from, to, problem: failure?.message }))) added.set(field, undefined);
  }

  // New fields, and values the caller supplies for unmet requirements (ME-3, MN-306).
  for (const [field, definition] of Object.entries(fields)) {
    if (isDerived(definition)) continue;
    const isAdded = added.has(field);
    const owner = inheritedFrom(after, type, field);
    const option = optionFor(field, owner);
    const supplied = option !== undefined;
    const refused = stored[field] === null && !definition.nullable;
    if (Object.hasOwn(stored, field) && !refused) continue;
    if (supplied && (isAdded || refused || (!definition.nullable && !Object.hasOwn(definition, "default_value")))) assign(field, answers.values![option]);
    else if (refused) {
      if (!reached(field)) continue;
      open.push({ kind: "null_value", rule: "MN-99", type, field, path, owner });
      continue;
    } else if (field === "title") {
      // The name was the title; a new default must not replace it, or rename the note.
      const defaulted = Object.hasOwn(definition, "default_value") && !Object.hasOwn(note.fields.title ?? {}, "default_value");
      if ((!isAdded && !defaulted) || typeof note.values.title !== "string") continue;
      assign(field, note.values.title);
    } else if (!isAdded || (field === "id" && !definition.generated)) continue;
    else if (definition.generated) {
      try {
        assign(field, generate(definition, timezone));
      } catch (error) {
        open.push({ kind: "generated_value", rule: "ME-3", type, field, path, owner, problem: error instanceof Error ? error.message : String(error) });
        continue;
      }
    } else if (Object.hasOwn(definition, "default_value")) assign(field, structuredClone(definition.default_value));
    else if (definition.nullable) assign(field, null);
    else {
      open.push({ kind: "missing_value", rule: "MN-306", type, field, path, owner });
      continue;
    }
    const operation = added.get(field);
    if (operation) applied.push(operation);
  }

  // Tags that the release makes mandatory are appended; stored tags stay (ME-20 to ME-22).
  const tags = withMandatoryTags({ ...target, stored }, before.schemas.get(type), before, after, (point) => open.push(point));
  if (tags) assign("tags", tags);

  // Derived values come last, from the values that the note has then (FDR-233, FDR-298).
  const readable = Object.fromEntries(
    Object.entries(fields).map(([field, definition]) => {
      if (Object.hasOwn(stored, field)) return [field, stored[field]];
      if (Object.hasOwn(definition, "default_value")) return [field, definition.default_value];
      // A title without a value comes from the name of the file, which stays when the note moves (NTS-192).
      return [field, field === "title" ? note.values.title : field === "note_type" ? type : null];
    }),
  );
  const results = derivedResults(fields, readable, timezone);
  const same = (left: unknown, right: unknown) => equalFieldValues(left, right, { type: "any" }, timezone);
  const isError = (finding: string) => (after.config.validation_defaults?.[finding] ?? "error") === "error";
  const unsettled = new Set(open.flatMap((point) => ("field" in point ? [point.field] : [])));
  /** Values that are not there, and that only a write of the note brings. */
  const withWrite: Data = {};
  for (const [field, definition] of Object.entries(fields)) {
    if (!isDerived(definition)) continue;
    const owner = inheritedFrom(after, type, field);
    const option = optionFor(field, owner);
    const [conflict] = option === undefined ? [] : derivedConflicts(fields, { [field]: answers.values![option] }, readable, timezone);
    if (conflict) {
      const own = option === `${type}.${field}`;
      open.push({ kind: "derived_answer", rule: conflict.rule, type, field, path, owner: own ? undefined : owner, problem: conflict.message });
      continue;
    }
    // What a field reads has to be settled first.
    if (sourcesOf(definition).some((source) => unsettled.has(source))) continue;
    const [value, had] = [results[field], Object.hasOwn(made, field)];
    const hasResult = Object.hasOwn(results, field);
    const isNew = reached(field);
    const changes = isNew || (had && !(hasResult && same(made[field], value)));
    const missing = sourcesOf(definition).find(
      (name) => added.has(name) && !isDerived(fields[name]) && !Object.hasOwn(note.stored, name) && !concrete(readable[name]),
    );
    const source = missing === undefined ? undefined : { field: missing, owner: inheritedFrom(after, type, missing) };
    const fail = (rule: string, problem: string) => changes && open.push({ kind: "derived_value", rule, type, field, path, problem, source });
    const isStored = Object.hasOwn(stored, field);
    /** A value without a derived one in its place is converted as each other value (ME-17). */
    const keep = () => {
      const from = definitions[field]?.type;
      if (!isStored || !concrete(stored[field]) || from === undefined || from === definition.type) return;
      const problem = validateManagedFieldConstraints(stored[field], definition, timezone, after.config.vocabularies)?.message;
      if (problem !== undefined) discard(field, (value) => ({ ...value, kind: "incompatible_value", rule: "ME-17", from, to: definition.type, problem }));
    };
    // A source that is not valid gives no result, and leaves a stored value as it is (FDR-299).
    const reason = hasResult ? undefined : derivedValue(field, fields, { ...readable, ...results }, timezone);
    if (reason && "failure" in reason) {
      const isMissing = !isStored && !definition.nullable && isError("missing_declared_field");
      if (isMissing || isError("invalid_field_value")) fail(reason.failure.rule, reason.failure.message);
      else keep();
      continue;
    }
    if (!hasResult && isStored) {
      keep();
      continue;
    }
    if (!concrete(value) && !definition.nullable) {
      fail("MN-306", `${sourcesOf(definition).join(", ")} has no ${hasResult ? "" : "valid "}value`);
      continue;
    }
    const failure = !concrete(value) ? undefined : validateManagedFieldConstraints(value, definition, timezone, after.config.vocabularies);
    if (failure && isError("invalid_field_value")) {
      fail(Object.hasOwn(definition, "computed") ? "FDR-235" : failure.rule, failure.message);
      continue;
    }
    if (isStored) {
      // A value that was wrong before, and that the change does not reach, is no question of this change (MN-304).
      const typed = !(had && same(stored[field], made[field]));
      const source = owners.get(field) ?? owner;
      if (changes && typed && same(stored[field], value) && !isSettled(field, source))
        (result.typed ??= []).push({ rule: "ME-15", type, field, path, owner: source });
      if (!changes || same(stored[field], value)) continue;
      if (typed && !mayGo(field, (point) => ({ ...point, kind: "derived_over_value", becomes: value }), source)) continue;
    } else if (!concrete(value)) {
      if (!added.has(field)) continue;
    } else if (!isNew) {
      withWrite[field] = value;
      continue;
    }
    assign(field, value ?? null);
    const operation = named.get(field);
    if (operation && !applied.includes(operation)) applied.push(operation);
  }
  if (content !== original) for (const [field, value] of Object.entries(withWrite)) assign(field, value);
  return content;
}

/**
 * The derived fields of each note that get another value because its title comes from the name of the file, and the
 * name has changed (FDR-233). `titles` has the title with which the derived values of each note were made, and gets
 * the new one. `model` has the notes before they move.
 */
export function retitled(model: CollectionModel, titles: Map<string, unknown>, moves: ReadonlyArray<{ from: string; to: string }>): Map<string, Data> {
  const changes = new Map<string, Data>();
  const timezone = String(model.config.timezone ?? "UTC");
  const places = new Map(moves.map(({ from, to }) => [from, to]));
  for (const { path, noteType, stored, values, fields } of model.notes) {
    if (Object.hasOwn(stored, "title") || Object.hasOwn(fields.title ?? {}, "default_value")) continue;
    const readers = Object.entries(fields).filter(([, definition]) => isDerived(definition) && sourcesOf(definition).includes("title"));
    if (!readers.length || !titles.has(path)) continue;
    const title = titleFallback(model.schemas.get(noteType)?.storage, places.get(path) ?? path, values, fields, timezone);
    const [old, next] = [titles.get(path), title].map((name) => derivedResults(fields, { ...values, title: name }, timezone)) as [Data, Data];
    titles.set(path, title);
    // A stored value that is not the derived one was wrong before, and stays.
    const isMade = (field: string) => Object.hasOwn(stored, field) && equalFieldValues(stored[field], old[field], { type: "any" }, timezone);
    const changed = readers.filter(([field]) => isMade(field) && Object.hasOwn(next, field) && old[field] !== next[field]);
    if (changed.length) changes.set(path, Object.fromEntries(changed.map(([field]) => [field, next[field]])));
  }
  return changes;
}

export interface Refiling {
  open: OpenPoint[];
  /** The moves, with the links that follow. Absent when nothing moves, or when something is open. */
  edit?: EditPlan;
}
/**
 * Plan the moves of the notes whose storage rules or path values changed, with the links that the edit planner
 * rewrites (ME-9). `model` is the one of `reading`, in which each note has the values after the change already.
 */
export function refile(reading: Reading, before: CollectionModel, model: CollectionModel): Refiling {
  const open: OpenPoint[] = [];
  const timezone = before.config.timezone ?? "UTC";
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
    if (!source || equalParts(source.fields, note.fields)) continue;
    for (const { target, from, to } of redirectedLinks(before, source, model, note))
      open.push({ kind: "link", rule: "ER-10", type: note.noteType, path: note.path, target, from, to });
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
  let unplaced: OpenPoint[] = [];
  for (let changed = true, rounds = 0; changed; rounds++) {
    if (rounds > contracts.length + 1) return { open: [...open, ...unplaced, { kind: "unsettled", rule: "ME-9" }] };
    changed = false;
    // The places of the last round count, because a note can follow one that got its place in this round.
    unplaced = [];
    for (const { note, storage, name, carried } of contracts) {
      const resolution = resolveStoragePath(storage, note.values, note.fields, model.config.timezone ?? "UTC", name, linked(note), carried);
      if ("failure" in resolution) {
        const { rule, message: problem } = resolution.failure;
        unplaced.push({ kind: "place", rule, type: note.noteType, path: note.path, problem });
        continue;
      }
      if (resolution.path === (targets.get(note.path) ?? note.path)) continue;
      targets.set(note.path, resolution.path);
      changed = true;
    }
  }
  // Where the other notes meet is not known before each note has a place.
  if (unplaced.length) return { open: [...open, ...unplaced] };
  const renames = [...targets].filter(([from, to]) => from !== to).map(([from, to]) => ({ from, to }));
  for (const { from, to } of renames) if (from.toLowerCase() === to.toLowerCase()) open.push({ kind: "case_only", rule: "ME-9", path: from, to });
  // Two names that differ only in case are one file on many disks.
  const taken = new Map<string, string>();
  for (const { path: from } of before.documents) {
    const path = targets.get(from) ?? from;
    const other = taken.get(path.toLowerCase());
    if (other !== undefined && other !== path && renames.some(({ to }) => to === other || to === path))
      open.push({ kind: "case_twins", rule: "ER-14", path: other, other: path });
    taken.set(path.toLowerCase(), path);
  }
  if (!renames.length || open.length) return { open };
  const [first, ...rest] = renames;
  const edit = planEdit(reading, { path: first!.from, renameTo: first!.to, alsoRename: rest });
  for (const { rule, message: problem } of edit.unresolved) open.push({ kind: "move", rule, problem });
  const leaving = new Set(edit.carried.map((move) => move.from));
  for (const { to } of edit.carried) if (leaving.has(to)) open.push({ kind: "folder_swap", rule: "ME-9", path: to });
  return open.length ? { open } : { open, edit };
}
