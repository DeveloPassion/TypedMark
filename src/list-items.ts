import { sameData } from "./canonical";
import type { CollectionModel, ManagedNote } from "./collection-model";
import { holdsItself } from "./cycles";
import { equalFieldValues, expandObjectDefaults, isNumber, type FieldDefinition } from "./field-values";
import { admittedBy, interpretNoteLinkAnchor, parseNoteLink, resolveNoteLink } from "./note-links";

type Data = Record<string, unknown>;
type Fields = Record<string, FieldDefinition>;

/** Items to add to lists and to remove from them, by field. */
export interface ListItems {
  add?: Record<string, unknown[]>;
  remove?: Record<string, unknown[]>;
}
/** The items, or how to read them when the fields of the note are known. `only` leaves out the other fields. */
export type GivenItems = ListItems | ((fields: Fields, only?: readonly string[]) => ListItems);

/** An item that is in the list already, that is not there to remove, or that is given twice. */
export interface UnchangedItem {
  field: string;
  item: unknown;
  action: "add" | "remove";
}
export interface ListChanges {
  /** The complete new list of each field that changes. */
  values: Data;
  noEffect: UnchangedItem[];
  issues: Array<{ rule: string; message: string }>;
}

/** What an item of a list is. Each tag is a text. */
export const itemDefinition = (definition: FieldDefinition | undefined): FieldDefinition | undefined =>
  definition?.type === "tags" ? { type: "text" } : definition?.type === "list" ? (definition.items ?? { type: "any" }) : undefined;

/**
 * The lists of one note after its items are added and removed, with the rules of the list actions
 * of an automation (MN-166 to MN-169, MN-311 to MN-317). They start from the lists that the model
 * has, so no other item gets lost. `mandatory` has the tags that the note must keep, and `why`
 * says why a field is not declared.
 */
export function changedLists(
  model: CollectionModel,
  note: ManagedNote,
  fields: Fields,
  { add = {}, remove = {} }: ListItems,
  { assigned = [], mandatory = [], why }: { assigned?: readonly string[]; mandatory?: readonly string[]; why?: string } = {},
): ListChanges {
  const changes: ListChanges = { values: {}, noEffect: [], issues: [] };
  const refuse = (rule: string, message: string) => changes.issues.push({ rule, message });
  for (const field of new Set([...Object.keys(add), ...Object.keys(remove)])) {
    const given = (items: Record<string, unknown[]>) => (Object.hasOwn(items, field) ? items[field]! : []);
    const definition = Object.hasOwn(fields, field) ? fields[field] : undefined;
    const item = itemDefinition(definition);
    if (!definition || !item) {
      refuse("MN-311", definition ? `${field} is no list, so it has no items to add or remove` : `${field} has no items to add or remove, because ${why}`);
      continue;
    }
    if (assigned.includes(field)) {
      refuse("MN-317", `${field} cannot get a new value and other items in one edit. Give all items in the new value`);
      continue;
    }
    const stored = Object.hasOwn(note.stored, field) ? note.stored[field] : definition.default_value;
    if (stored !== undefined && stored !== null && !Array.isArray(stored)) {
      refuse(definition.type === "tags" ? "FDR-21" : "FDR-20", `${field} holds a value that is no list. Give it a new value first`);
      continue;
    }
    const old = (stored ?? []) as unknown[];
    if ([old, ...given(add), ...given(remove)].some((value) => holdsItself(value))) {
      refuse("ER-1", `${field} has a value that holds itself, and this tool cannot write that`);
      continue;
    }
    const same = equality(model, note.path, item);
    const distinct = (items: unknown[]) => items.filter((one, index) => items.findIndex((other) => same(other, one)) === index);
    const [added, removed] = [distinct(given(add)), distinct(given(remove))];
    if (item.nullable !== true && [...added, ...removed].includes(null)) {
      refuse("MN-312", `${field} needs an item, such as ${field}=value`);
      continue;
    }
    if (added.some((one) => removed.some((other) => same(one, other)))) {
      refuse("MN-317", `${field}: one item cannot be both added and removed`);
      continue;
    }
    const kept = definition.type === "tags" ? removed.find((tag) => typeof tag === "string" && mandatory.some((other) => same(tag, other))) : undefined;
    if (kept !== undefined) {
      refuse("MN-168", `${field}: ${String(kept)} is a mandatory tag of this note, so it stays`);
      continue;
    }
    const left = old.filter((one) => !removed.some((other) => same(one, other)));
    const missing = added.filter((one) => !old.some((other) => same(other, one)));
    // An item that is given twice changes something once.
    const again = (items: readonly unknown[], index: number) => items.slice(0, index).some((other) => same(other, items[index]));
    const unchanged = (items: readonly unknown[], action: "add" | "remove") =>
      items
        .filter((one, index) => again(items, index) || old.some((other) => same(other, one)) === (action === "add"))
        .filter((one, index, named) => named.findIndex((other) => sameData(other, one)) === index)
        .map((item) => ({ field, item, action }));
    changes.noEffect.push(...unchanged(given(add), "add"), ...unchanged(given(remove), "remove"));
    if (missing.length || left.length < old.length) changes.values[field] = [...left, ...missing];
  }
  return changes;
}

/** Whether two items are one: equal values of the field, or two links to one place (ER-27). */
function equality(model: CollectionModel, source: string, definition: FieldDefinition): (left: unknown, right: unknown) => boolean {
  const timezone = String(model.config.timezone ?? "UTC");
  const places = new Map<string, string | undefined>();
  /** The file that a link reaches, with the heading or the block in it. */
  const placeOf = (value: string): string | undefined => {
    if (!places.has(value)) places.set(value, reached(value));
    return places.get(value);
  };
  const reached = (value: string) => {
    try {
      const link = parseNoteLink(value);
      if (!link || link.embed) return undefined;
      const resolution = resolveNoteLink(link, source, model, admittedBy(model, definition.targets));
      return resolution.kind === "unresolved" ? undefined : JSON.stringify([resolution.path, interpretNoteLinkAnchor(link) ?? null]);
    } catch {
      return undefined;
    }
  };
  return (left, right) => {
    if (sameData(left, right)) return true;
    if (left === null || right === null || (typeof left !== typeof right && !(isNumber(left) && isNumber(right)))) return false;
    try {
      if (equalFieldValues(expandObjectDefaults(left, definition), expandObjectDefaults(right, definition), definition, timezone)) return true;
    } catch {
      // A value that the type cannot read is the same only as itself.
      return false;
    }
    if (definition.type !== "link" || typeof left !== "string" || typeof right !== "string") return false;
    const place = placeOf(left);
    return place !== undefined && place === placeOf(right);
  };
}
