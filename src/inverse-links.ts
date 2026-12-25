import { posix } from "node:path";
import type { CollectionModel, ManagedNote } from "./collection-model";
import { validateFieldValue, type FieldDefinition } from "./field-values";
import { parseNoteLink, resolveNoteLink } from "./note-links";
import { validateRelationships } from "./relationships";
import { matchesNoteType } from "./reuse";
import type { ValidationResult } from "./types";

type Data = Record<string, unknown>;

export interface InverseChange {
  field: string;
  /** The whole new value. Its links resolve in the collection as it is before the edit. */
  value: unknown;
  added: string[];
  removed: string[];
}
export interface InversePlan {
  /** The other side of each link that the edit adds or removes, per note and field. */
  changes: Map<string, Map<string, InverseChange>>;
  issues: Array<{ rule: string; message: string }>;
}

const stem = (path: string) => path.replace(/\.md$/u, "");
const listed = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]);

/** A link from `source` that reaches `target`, shortest form first. */
function linkTo(target: string, reaches: (link: string) => boolean): string | undefined {
  const name = posix.basename(stem(target));
  const encoded = stem(target)
    .split("/")
    .map((segment) => encodeURIComponent(segment).replace(/[()]/gu, (sign) => `%${sign.charCodeAt(0).toString(16).toUpperCase()}`))
    .join("/");
  return [
    `[[${name}]]`,
    `[[${target.includes("/") ? "" : "/"}${stem(target)}]]`,
    // A name such as `C#` cannot be the target of a wikilink.
    `[${name.replace(/[\\[\]]/gu, "\\$&")}](/${encoded}.md)`,
  ].find(reaches);
}

/**
 * The changes that keep both sides of an inverse pair in step (RHT-296, RHT-299)
 * when an edit assigns `set` on `note`: the notes that a link leaves lose their
 * back-link, and the notes that a link reaches gain one. Links that the edit
 * does not change stay as they are, also when they were one-sided before.
 */
export function planInverse(model: CollectionModel, note: ManagedNote, set: Data, values: Data): InversePlan {
  const plan: InversePlan = { changes: new Map(), issues: [] };
  // Deleted notes neither require nor supply back-links (RHT-300).
  if (values.deleted === true || model.schemaIssues?.has(note.noteType)) return plan;
  const notes = new Map(model.notes.map((managed) => [managed.path, managed]));
  const timezone = String(model.config.timezone ?? "UTC");
  const refuse = (rule: string, message: string) => plan.issues.push({ rule, message });

  const target = (source: ManagedNote, definition: FieldDefinition, item: unknown): string | undefined => {
    const link = typeof item === "string" ? parseNoteLink(item) : undefined;
    if (!link || link.embed) return undefined;
    const types = (definition.type === "list" ? definition.items : definition)?.targets;
    const admitted = (candidate: ManagedNote) => !types || types.some((type) => matchesNoteType(model.schemas, candidate.noteType, type));
    try {
      const resolution = resolveNoteLink(link, source.path, model, types ? admitted : undefined);
      const reached = resolution.kind === "note" ? notes.get(resolution.path) : undefined;
      return reached && admitted(reached) && reached.values.deleted !== true && !model.schemaIssues?.has(reached.noteType) ? reached.path : undefined;
    } catch {
      return undefined;
    }
  };
  const targets = (source: ManagedNote, field: string, value: unknown) =>
    new Set(listed(value).flatMap((item) => target(source, source.fields[field]!, item) ?? []));
  const current = (owner: ManagedNote, field: string): unknown => {
    const planned = plan.changes.get(owner.path)?.get(field);
    return planned ? planned.value : owner === note ? values[field] : owner.values[field];
  };
  const change = (owner: ManagedNote, field: string, value: unknown, added: string[], removed: string[]) => {
    if (owner === note && Object.hasOwn(set, field))
      return refuse("RHT-299", `${owner.path}: the new values of ${field} and ${owner.fields[field]!.inverse} contradict each other`);
    const fields = plan.changes.get(owner.path) ?? new Map<string, InverseChange>();
    plan.changes.set(owner.path, fields);
    const earlier = fields.get(field);
    fields.set(field, { field, value, added: [...(earlier?.added ?? []), ...added], removed: [...(earlier?.removed ?? []), ...removed] });
  };
  const writable = (owner: ManagedNote, field: string | undefined): field is string =>
    field !== undefined && Object.hasOwn(owner.fields, field) && !Object.hasOwn(owner.fields[field]!, "computed");

  const drop = (owner: ManagedNote, field: string | undefined, path: string) => {
    if (!writable(owner, field)) return;
    const definition = owner.fields[field]!;
    const value = current(owner, field);
    const leaves = (item: unknown) => target(owner, definition, item) === path;
    const removed = listed(value).filter(leaves) as string[];
    if (!removed.length) return;
    change(owner, field, Array.isArray(value) ? value.filter((item) => !leaves(item)) : null, [], removed);
  };
  const add = (owner: ManagedNote, field: string | undefined, path: string) => {
    if (!writable(owner, field)) return;
    const definition = owner.fields[field]!;
    const value = current(owner, field);
    if (targets(owner, field, value).has(path)) return;
    const list = definition.type === "list";
    if (value !== undefined && value !== null && Array.isArray(value) !== list)
      return refuse("RHT-299", `${owner.path}: ${field} has a value of the wrong type, so it cannot link back to ${path}`);
    const link = linkTo(path, (candidate) => target(owner, definition, candidate) === path && target(owner, {} as FieldDefinition, candidate) === path);
    if (link === undefined) return refuse("RHT-299", `${owner.path}: no link in ${field} can reach ${path}`);
    if (list) return change(owner, field, [...listed(value), link], [link], []);
    // One link only: the note that it reached before loses its own link to this one.
    const left = target(owner, definition, value);
    change(owner, field, link, [link], listed(value).filter((item) => typeof item === "string") as string[]);
    if (left !== undefined) drop(notes.get(left)!, definition.inverse, owner.path);
  };

  for (const field of Object.keys(set)) {
    const inverse = note.fields[field]?.inverse;
    if (inverse === undefined) continue;
    const [before, after] = [targets(note, field, note.values[field]), targets(note, field, values[field])];
    for (const path of before) if (!after.has(path)) drop(notes.get(path)!, inverse, note.path);
    for (const path of after) if (!before.has(path)) add(notes.get(path)!, inverse, note.path);
  }
  if (!plan.changes.size) return plan;

  for (const [path, fields] of plan.changes)
    for (const { field, value } of fields.values()) {
      const owner = notes.get(path)!;
      const definition = owner.fields[field]!;
      if (value === null) {
        if (definition.nullable !== true)
          refuse("MN-99", `${path}: ${field} needs a value. Give ${field} its new value on that note instead, and ${note.path} changes with it`);
        continue;
      }
      const failure = validateFieldValue(value, definition, timezone, model.config.vocabularies);
      if (failure && validateFieldValue(owner.values[field], definition, timezone, model.config.vocabularies)?.rule !== failure.rule)
        refuse(failure.rule, `${path}: ${field} ${failure.message}`);
    }
  // The bounds of a relationship and the ban on dependency cycles hold for the other side too (RHT-31, RHT-294).
  if (["off", "info", "warn"].includes(model.config.validation_defaults?.invalid_relationship_instance)) return plan;
  const failures = (candidate: CollectionModel) =>
    validateRelationships(candidate).filter((result) => result.code === "invalid_relationship_instance" && plan.changes.has(result.path));
  const changed = {
    ...model,
    notes: model.notes.map((managed) => {
      const own = managed === note ? set : {};
      const other = Object.fromEntries([...(plan.changes.get(managed.path)?.values() ?? [])].map((entry) => [entry.field, entry.value]));
      if (managed !== note && !plan.changes.has(managed.path)) return managed;
      const stored: Data = { ...managed.stored, ...own, ...other };
      for (const [key, value] of Object.entries(stored)) if (value === undefined) delete stored[key];
      return { ...managed, stored, values: { ...(managed === note ? values : managed.values), ...other } };
    }),
  };
  const key = (result: ValidationResult) => JSON.stringify([result.path, result.rule_id, result.message]);
  const found = failures(changed);
  const known = found.length ? new Set(failures(model).map(key)) : new Set();
  for (const result of found) if (!known.has(key(result))) refuse(result.rule_id, `${result.path}: ${result.message}`);
  return plan;
}
