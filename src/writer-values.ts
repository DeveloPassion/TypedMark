import { sameData } from "./canonical";
import { derivedValue } from "./expressions";
import { equalFieldValues, isMapping, type FieldDefinition } from "./field-values";
import { generate, type MaterializationRuntime } from "./materialization";
import { parseNoteLink, type ParsedNoteLink } from "./note-links";

type Data = Record<string, unknown>;
type Fields = Record<string, FieldDefinition>;
const has = (data: object | undefined, key: string) => data !== undefined && Object.hasOwn(data, key);
const concrete = (value: unknown) => value !== undefined && value !== null;

/** Whether an assignment changes what a note stores. Writing the same value again is no change (MN-304). */
export const changesValue = (stored: Data, set: Data): boolean =>
  Object.entries(set).some(([key, value]) => (value === undefined ? has(stored, key) : !has(stored, key) || !sameData(stored[key], value)));

/** The derived fields whose stored value is not the one that `values` give (FDR-233, FDR-298). */
export function derivedChanges(fields: Fields, stored: Data, values: Data, timezone: string): Data {
  const changes: Data = {};
  for (const field of Object.keys(fields)) {
    const derived = derivedValue(field, fields, values, timezone);
    // An expression without its values has no result, and the finding about it says so (FDR-232).
    if (!derived || "failure" in derived || (derived.value === null && !has(stored, field))) continue;
    if (!has(stored, field) || !equalFieldValues(stored[field], derived.value, { type: "any" } as FieldDefinition, timezone)) changes[field] = derived.value;
  }
  return changes;
}

/** The fields that hold the time of the last write, with their new values (MN-303, FDR-69). An explicit null stays (MN-305). */
export function writeTimes(fields: Fields, declared: Data, stored: Data, timezone: string, runtime?: MaterializationRuntime): Data {
  const refreshed = (definitions: Fields, own: Data, added: (field: string) => boolean): Data => {
    const changes: Data = {};
    for (const [field, definition] of Object.entries(definitions)) {
      const value = has(own, field) ? own[field] : undefined;
      if (definition.generated === "now_on_write") {
        if (concrete(value) || (value === undefined && added(field))) changes[field] = generate(definition, timezone, runtime);
      } else if (definition.type === "object" && definition.fields && isMapping(value)) {
        const nested = refreshed(definition.fields, value, () => true);
        if (Object.keys(nested).length) changes[field] = { ...value, ...nested };
      }
    }
    return changes;
  };
  return refreshed(fields, stored, (field) => has(declared, field));
}

/** The first value that must not change, but would (FDR-98, FDR-102, MN-302). */
export function immutableChange(fields: Fields, stored: Data, next: Data, timezone: string): { rule: string; field: string } | undefined {
  const find = (definitions: Fields, old: Data, now: Data, parent: string): { rule: string; field: string } | undefined => {
    for (const [field, definition] of Object.entries(definitions)) {
      const value = has(old, field) ? old[field] : undefined;
      if (!concrete(value)) continue;
      const after = has(now, field) ? now[field] : undefined;
      const rule = !parent && field === "id" ? "FDR-102" : !parent && field === "created_at" ? "MN-302" : definition.immutable === true ? "FDR-98" : undefined;
      if (rule && !equalFieldValues(value, after, definition, timezone)) return { rule, field: `${parent}${field}` };
      if (definition.type === "object" && definition.fields && isMapping(value)) {
        const nested = find(definition.fields, value, isMapping(after) ? after : {}, `${parent}${field}.`);
        if (nested) return nested;
      }
    }
    return undefined;
  };
  return find(fields, stored, next, "");
}

/**
 * Whether a canvas or a base names one of the moved files by its old path, or by a
 * link that does not reach it any more. The specification has no rule for these
 * files, so a plan names them and does not change them.
 */
export function namesOldPlace(text: string, moves: ReadonlyMap<string, string>, reach: (link: ParsedNoteLink, after: boolean) => string | undefined) {
  for (const from of moves.keys())
    for (const spelled of new Set([from, JSON.stringify(from).slice(1, -1)]))
      for (let at = text.indexOf(spelled); at >= 0; at = text.indexOf(spelled, at + 1))
        if (!/[\p{L}\p{N}_-]/u.test(text[at - 1] ?? "") && !/[\p{L}\p{N}_-]/u.test(text[at + spelled.length] ?? "")) return true;
  for (const [raw] of text.matchAll(/\[\[[^[\]]+\]\]/gu)) {
    const link = parseNoteLink(raw);
    const old = link && reach(link, false);
    const to = old === undefined ? undefined : moves.get(old);
    if (to !== undefined && reach(link!, true) !== to) return true;
  }
  return false;
}
