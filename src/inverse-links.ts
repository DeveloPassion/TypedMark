import { basename } from "./posix-path";
import type { CollectionModel, ManagedNote } from "./collection-model";
import { boundRule, validateFieldValue, type FieldDefinition } from "./field-values";
import { admittedBy, NoteLinkError, parseNoteLink, resolveNoteLink } from "./note-links";
import { validateRelationships, type RelationshipFinding } from "./relationships";
import { matchesNoteType } from "./reuse";

type Data = Record<string, unknown>;

export interface InverseChange {
  field: string;
  /** The whole new value. Its links resolve in the collection as it is before the edit. */
  value: unknown;
  /** Each added link, with the path of the note that it reaches. */
  added: Map<string, string>;
  removed: string[];
}
export interface InversePlan {
  /** The other side of each link that the edit adds or removes, per note and field. */
  changes: Map<string, Map<string, InverseChange>>;
  issues: Array<{ rule: string; message: string }>;
}

const stem = (path: string) => path.replace(/\.md$/u, "");
/** A null item is an empty place in a list, which some editors write. */
const isLink = (item: unknown) => {
  const link = typeof item === "string" ? parseNoteLink(item) : undefined;
  return item === null || (!!link && !link.embed);
};
const listed = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]);

/** Whether the collection gives a finding less than error severity; such a finding does not stop an edit (ER-26). */
export const lowered = (model: CollectionModel, code: string) => ["off", "info", "warn"].includes(model.config.validation_defaults?.[code]);

/** The first link that reaches `target`: its name, its path, or a Markdown link. */
export function linkTo(target: string, reaches: (link: string) => boolean): string | undefined {
  const name = basename(stem(target));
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
 * does not change stay as they are, also when they were one-sided before (ER-22, ER-27).
 * When the edit restores a deleted note, all links of the note count as new, and
 * they take no place that another link has (ER-24).
 * With `before`, the collection without the note, the edit creates the note. All its links are
 * added then (ER-30), and it links back to each note whose link had no target before (ER-31).
 */
export function planInverse(model: CollectionModel, note: ManagedNote, set: Data, values: Data, before?: CollectionModel): InversePlan {
  const plan: InversePlan = { changes: new Map(), issues: [] };
  // Deleted notes neither require nor supply back-links (RHT-300).
  if (values.deleted === true || model.schemaIssues?.has(note.noteType)) return plan;
  const notes = new Map(model.notes.map((managed) => [managed.path, managed]));
  const timezone = String(model.config.timezone ?? "UTC");
  const refuse = (rule: string, message: string) => plan.issues.push({ rule, message });

  const admits = (definition: FieldDefinition, candidate: ManagedNote) => {
    const types = (definition.type === "list" ? definition.items : definition)?.targets;
    return !types || types.some((type) => matchesNoteType(model.schemas, candidate.noteType, type));
  };
  const target = (source: ManagedNote, definition: FieldDefinition, item: unknown): string | undefined => {
    const link = typeof item === "string" ? parseNoteLink(item) : undefined;
    if (!link || link.embed) return undefined;
    const admitted = (candidate: ManagedNote) => admits(definition, candidate);
    try {
      const resolution = resolveNoteLink(link, source.path, model, admitted);
      const reached = resolution.kind === "note" ? notes.get(resolution.path) : undefined;
      return reached && admitted(reached) && (reached === note ? values : reached.values).deleted !== true && !model.schemaIssues?.has(reached.noteType)
        ? reached.path
        : undefined;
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
  const change = (owner: ManagedNote, field: string, value: unknown, removed: string[], link?: string, path?: string) => {
    if (owner === note && Object.hasOwn(set, field))
      return refuse("RHT-299", `${owner.path}: the new values of ${field} and ${owner.fields[field]!.inverse} contradict each other`);
    const fields = plan.changes.get(owner.path) ?? new Map<string, InverseChange>();
    plan.changes.set(owner.path, fields);
    const earlier = fields.get(field);
    const added = new Map(earlier?.added);
    if (link !== undefined) added.set(link, path!);
    fields.set(field, { field, value, added, removed: [...(earlier?.removed ?? []), ...removed] });
  };
  // Only the field that names `from` as its inverse is the other side (RHT-297).
  const paired = (owner: ManagedNote, field: string | undefined, from: string): field is string =>
    field !== undefined && Object.hasOwn(owner.fields, field) && owner.fields[field]!.inverse === from && !Object.hasOwn(owner.fields[field]!, "computed");

  const drop = (owner: ManagedNote, field: string | undefined, from: string, path: string) => {
    if (!paired(owner, field, from)) return;
    const definition = owner.fields[field]!;
    const value = current(owner, field);
    const leaves = (item: unknown) => target(owner, definition, item) === path;
    const removed = listed(value).filter(leaves) as string[];
    if (!removed.length) return;
    const left = listed(value).filter((item) => !leaves(item));
    // An emptied field keeps its key, with the empty value of its type (ER-25).
    change(owner, field, definition.type === "list" || left.length ? left : null, removed);
  };
  const add = (owner: ManagedNote, field: string | undefined, from: string, path: string, replace: boolean) => {
    if (!paired(owner, field, from)) return;
    const definition = owner.fields[field]!;
    if (!admits(definition, notes.get(path)!)) return;
    const value = current(owner, field);
    if (targets(owner, field, value).has(path)) return;
    const list = definition.type === "list";
    if (value !== undefined && value !== null && Array.isArray(value) !== list)
      return refuse("RHT-299", `${owner.path}: ${field} has a value of the wrong type, so it cannot link back to ${path}`);
    const link = linkTo(path, (candidate) => target(owner, definition, candidate) === path && target(owner, {} as FieldDefinition, candidate) === path);
    if (link === undefined) return refuse("RHT-299", `${owner.path}: no link in ${field} can reach ${path}`);
    if (list) return change(owner, field, [...listed(value), link], [], link, path);
    if (!replace && value !== undefined && value !== null) return;
    // One link only: the note that it reached before loses its own link to this one.
    const left = target(owner, definition, value);
    change(owner, field, link, listed(value).filter((item) => typeof item === "string") as string[], link, path);
    if (left !== undefined) drop(notes.get(left)!, from, field, owner.path);
  };

  /** Links of other notes that reached nothing, and now reach the note that the edit creates. */
  const linkBack = (earlier: CollectionModel) => {
    const found = (source: ManagedNote, definition: FieldDefinition, item: unknown) => {
      const types = (definition.type === "list" ? definition.items : definition)?.targets;
      try {
        return resolveNoteLink(parseNoteLink(item as string)!, source.path, earlier, admittedBy(earlier, types)).kind !== "unresolved";
      } catch {
        return false;
      }
    };
    for (const other of model.notes) {
      if (other === note || other.values.deleted === true || model.schemaIssues?.has(other.noteType)) continue;
      for (const [field, definition] of Object.entries(other.fields)) {
        const own = definition.inverse;
        if (!paired(note, own, field) || !admits(note.fields[own]!, other)) continue;
        if (!listed(other.values[field]).some((item) => target(other, definition, item) === note.path && !found(other, definition, item))) continue;
        const value = current(note, own);
        const full = note.fields[own]!.type !== "list" && value !== undefined && value !== null && !targets(note, own, value).has(other.path);
        if (full) refuse("ER-32", `${note.path}: ${own} holds ${String(value)}, but ${other.path} already links to this note with ${field}`);
        else add(note, own, field, other.path, false);
      }
    }
  };

  const restored = note.values.deleted === true;
  for (const field of restored || before ? Object.keys(note.fields) : Object.keys(set)) {
    const definition = note.fields[field];
    const inverse = definition?.inverse;
    if (inverse === undefined) continue;
    const value = values[field];
    const assigned = before !== undefined || Object.hasOwn(set, field);
    const wrong = value !== undefined && value !== null && (Array.isArray(value) !== (definition!.type === "list") || !listed(value).every(isLink));
    if (assigned && wrong) {
      refuse(
        "RHT-299",
        `${note.path}: ${field} must hold ${definition!.type === "list" ? "a list of note links" : "one note link"}, so that the other side can follow`,
      );
      continue;
    }
    const [old, after] = [before ? new Set<string>() : targets(note, field, note.values[field]), targets(note, field, values[field])];
    for (const path of old) if (!after.has(path)) drop(notes.get(path)!, inverse, field, note.path);
    for (const path of after) if (restored || !old.has(path)) add(notes.get(path)!, inverse, field, note.path, !restored);
  }
  if (before) linkBack(before);
  if (!plan.changes.size) return plan;

  for (const [path, fields] of plan.changes)
    for (const { field, value } of fields.values()) {
      const owner = notes.get(path)!;
      const definition = owner.fields[field]!;
      if (value === null) {
        if (definition.nullable !== true && !lowered(model, "missing_required_field"))
          refuse("MN-99", `${path}: ${field} needs a value. Give ${field} its new value on that note instead, and ${note.path} changes with it`);
        continue;
      }
      const failure = lowered(model, "invalid_field_value") ? undefined : validateFieldValue(value, definition, timezone, model.config.vocabularies);
      if (!failure) continue;
      // The bound can be the one of the list or of its links.
      const [below, above] = (["min", "max"] as const).map(
        (bound) => new Set([definition, definition.items ?? definition].map(({ type }) => boundRule(type, bound))),
      ) as [Set<string>, Set<string>];
      // A bound that the note already missed stops only an edit that moves further away from it.
      const grows = listed(value).length - listed(owner.values[field]).length;
      const worse = (above.has(failure.rule) && grows > 0) || (below.has(failure.rule) && grows < 0);
      if (worse || validateFieldValue(owner.values[field], definition, timezone, model.config.vocabularies)?.rule !== failure.rule)
        refuse(failure.rule, `${path}: ${field} ${failure.message}`);
    }
  // The bounds of a relationship and the bans on cycles hold for the other side too (RHT-31, RHT-294, RHT-304).
  if (lowered(model, "invalid_relationship_instance")) return plan;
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
  const key = (result: RelationshipFinding) => JSON.stringify([result.path, result.rule_id, result.relationship, result.bound?.target]);
  const found = failures(changed);
  const known = new Map((found.length ? failures(model) : []).map((result) => [key(result), result.bound?.excess ?? 0]));
  for (const result of found) if ((result.bound?.excess ?? 0) > (known.get(key(result)) ?? -1)) refuse(result.rule_id, `${result.path}: ${result.message}`);
  return plan;
}

/**
 * The changes when a note goes away: each link to it leaves the fields with `inverse` of all other notes, also of a logically
 * deleted one, and also where the other side was missing (ER-35). Whether these notes still conform is for the whole validation to say.
 */
export function planRemoval(model: CollectionModel, path: string): InversePlan {
  const plan: InversePlan = { changes: new Map(), issues: [] };
  for (const owner of model.notes) {
    if (owner.path === path || model.schemaIssues?.has(owner.noteType)) continue;
    for (const [field, definition] of Object.entries(owner.fields)) {
      if (definition.inverse === undefined || Object.hasOwn(definition, "computed")) continue;
      const admitted = admittedBy(model, (definition.type === "list" ? definition.items : definition)?.targets);
      const leaves = (item: unknown): item is string => {
        const link = typeof item === "string" ? parseNoteLink(item) : undefined;
        try {
          const found = link && resolveNoteLink(link, owner.path, model, admitted);
          return found !== undefined && found.kind !== "unresolved" && found.path === path;
        } catch (error) {
          if (!(error instanceof NoteLinkError)) throw error;
          return false;
        }
      };
      const items = listed(owner.values[field]);
      const removed = items.filter(leaves);
      if (!removed.length) continue;
      const left = items.filter((item) => !leaves(item));
      const fields = plan.changes.get(owner.path) ?? new Map<string, InverseChange>();
      // An emptied field keeps its key, with the empty value of its type (ER-25).
      plan.changes.set(owner.path, fields.set(field, { field, value: definition.type === "list" ? left : null, added: new Map(), removed }));
    }
  }
  return plan;
}
