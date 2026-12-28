import { parse } from "yaml";
import { sameData } from "./canonical";
import type { CollectionModel } from "./collection-model";
import { holdsItself } from "./cycles";
import { largeIntegers } from "./exact-integers";
import { derivedValue } from "./expressions";
import { equalFieldValues, isMapping, validateFieldValue, type FieldDefinition } from "./field-values";
import { generate, type MaterializationRuntime } from "./materialization";
import { deepYaml } from "./nesting";
import { inspectBodyLinks, parseNoteLink, type ParsedNoteLink } from "./note-links";

type Data = Record<string, unknown>;
type Fields = Record<string, FieldDefinition>;
const has = (data: object | undefined, key: string) => data !== undefined && Object.hasOwn(data, key);
const concrete = (value: unknown) => value !== undefined && value !== null;
/** Values that a caller typed, and each text that means one thing as a text and another one as YAML, in a field without a known type. */
export interface TypedValues {
  values: Data;
  unclear: Array<{ field: string; text: string }>;
}
/**
 * The values that a caller gives, or how to read them when the fields of the note are known. A
 * note without a type has none, and then each value is the text itself. `only` leaves out the others.
 */
export type GivenValues = Data | ((fields: Fields | undefined, only?: readonly string[]) => TypedValues);
export const givenValues = (values: GivenValues = {}, fields: Fields | undefined, only?: readonly string[]): TypedValues =>
  typeof values === "function" ? values(fields, only) : { values, unclear: [] };

/** Why a write refuses each unclear text: it would lose a part of a text, or store a text in place of a number. */
export function unclearIssues(unclear: TypedValues["unclear"], model: CollectionModel, type: string): Array<{ rule: string; message: string }> {
  const issue = model.schemaIssues?.get(type);
  const known = model.schemas.has(type) ? `the type ${type} does not declare it` : `the collection has no type ${type}`;
  const why = issue ? `the type ${type} cannot be used: ${issue.message}` : known;
  return unclear.map(({ field, text }) => {
    const quoted = JSON.stringify(text);
    const message = `${field}: the type of this field is not known, because ${why}. So ${quoted} can be a text or another value. For the text, quote it in the value: ${field}=${quoted}. Write another value in the file`;
    return { rule: "ER-14", message };
  });
}

export const isDerived = (definition: FieldDefinition | undefined) => has(definition, "computed") || has(definition, "from_date");

/** Why a write refuses the values: a value that is inside itself has no end. */
export const cycleIssues = (values: Record<string, unknown> = {}): Array<{ rule: string; message: string }> =>
  Object.entries(values).flatMap(([field, value]) =>
    holdsItself(value) ? [{ rule: "ER-14", message: `${field}: the value holds itself, and this tool cannot write that` }] : [],
  );
/** Why a write of existing notes refuses the values: it would round these integers, or never end. */
export const roundingIssues = (values: Record<string, unknown> = {}): Array<{ rule: string; message: string }> => [
  ...cycleIssues(values),
  ...Object.entries(values).flatMap(([field, value]) =>
    (holdsItself(value) ? [] : largeIntegers(value)).map((integer) => ({
      rule: "ER-14",
      message: `${field}: ${integer} is above 2^53, and this tool would round it. Write it in the file`,
    })),
  ),
];

/** The assignments that change what a note stores. Writing the same value again is no change (MN-304). */
export const realChanges = (stored: Data, set: Data): Data =>
  Object.fromEntries(
    Object.entries(set).filter(([key, value]) => (value === undefined ? has(stored, key) : !has(stored, key) || !sameData(stored[key], value))),
  );

/**
 * The value of each derived field that has a result. An expression can read a date part,
 * so the date parts come first (FDR-231). A field without a result keeps what it has, and
 * the finding about its source says why (FDR-232).
 */
export function derivedResults(fields: Fields, values: Data, timezone: string): Data {
  const results: Data = {};
  for (const kind of ["from_date", "computed"])
    for (const [field, definition] of Object.entries(fields)) {
      if (!has(definition, kind)) continue;
      const derived = derivedValue(field, fields, { ...values, ...results }, timezone);
      if (derived && !("failure" in derived) && !derived.invalid) results[field] = derived.value;
    }
  return results;
}
const equalAny = (left: unknown, right: unknown, timezone: string) => equalFieldValues(left, right, { type: "any" }, timezone);

/** The derived fields whose stored value is not the one that `values` give (FDR-233, FDR-298). */
export const derivedChanges = (fields: Fields, stored: Data, values: Data, timezone: string): Data =>
  Object.fromEntries(
    Object.entries(derivedResults(fields, values, timezone)).filter(([field, value]) =>
      has(stored, field) ? !equalAny(stored[field], value, timezone) : value !== null,
    ),
  );

/** The assignments that give a derived field another value than its own, or a value when it can have none. */
export function derivedConflicts(fields: Fields, given: Data, values: Data, timezone: string): Array<{ rule: string; message: string }> {
  const results = derivedResults(fields, values, timezone);
  return Object.entries(given).flatMap(([field, value]) => {
    if (!has(fields, field) || !isDerived(fields[field])) return [];
    const result = has(results, field) ? results[field] : null;
    if (concrete(value) || concrete(result) ? equalAny(value, result, timezone) : true) return [];
    return [{ rule: has(fields[field], "from_date") ? "FDR-298" : "FDR-233", message: `${field} is derived from other fields. Change those, and it follows` }];
  });
}

export interface WriteTimes {
  fields: Data;
  /** Times inside an object. The rest of the object keeps its text. */
  nested: Array<{ path: string[]; value: unknown }>;
}
/**
 * The fields that hold the time of the last write, with their new values (MN-303, FDR-69).
 * An explicit null stays (MN-305), and so does a value when the new one would break the field (FDR-65).
 */
export function writeTimes(fields: Fields, declared: Data, stored: Data, timezone: string, runtime?: MaterializationRuntime): WriteTimes {
  const times: WriteTimes = { fields: {}, nested: [] };
  const visit = (definitions: Fields, own: Data, parents: string[]) => {
    for (const [field, definition] of Object.entries(definitions)) {
      const value = has(own, field) ? own[field] : undefined;
      // An immutable value, with all that is in it, stays (FDR-98).
      if (definition.immutable === true && concrete(value)) continue;
      if (definition.generated === "now_on_write") {
        if (!concrete(value) && (parents.length || value === null || !has(declared, field))) continue;
        const next = generate(definition, timezone, runtime);
        if (validateFieldValue(next, definition, timezone) || sameData(value, next)) continue;
        if (parents.length) times.nested.push({ path: [...parents, field], value: next });
        else times.fields[field] = next;
      } else if (definition.type === "object" && definition.fields && isMapping(value)) visit(definition.fields, value, [...parents, field]);
    }
  };
  visit(fields, stored, []);
  return times;
}

export const nestedValue = (value: unknown, path: readonly string[]): unknown =>
  path.reduce<unknown>((current, key) => (isMapping(current) && has(current, key) ? current[key] : undefined), value);
/** The object with another value at one place inside it. */
export const withNested = (value: unknown, [key, ...rest]: readonly string[], next: unknown): unknown =>
  key === undefined ? next : isMapping(value) ? { ...value, [key]: withNested(value[key], rest, next) } : value;

/** The first value that must not change, but would (FDR-98, FDR-102, MN-302). */
export function immutableChange(fields: Fields, stored: Data, next: Data, timezone: string): { rule: string; field: string } | undefined {
  const same = (left: unknown, right: unknown, definition: FieldDefinition) => {
    if (sameData(left, right)) return true;
    if (typeof left !== typeof right) return false;
    try {
      return equalFieldValues(left, right, definition, timezone);
    } catch {
      // A value that the type cannot read is the same only as itself.
      return false;
    }
  };
  const find = (definitions: Fields, old: Data, now: Data, parent: string): { rule: string; field: string } | undefined => {
    for (const [field, definition] of Object.entries(definitions)) {
      const value = has(old, field) ? old[field] : undefined;
      if (!concrete(value)) continue;
      const after = has(now, field) ? now[field] : undefined;
      const rule = !parent && field === "id" ? "FDR-102" : !parent && field === "created_at" ? "MN-302" : definition.immutable === true ? "FDR-98" : undefined;
      if (rule && !same(value, after, definition)) return { rule, field: `${parent}${field}` };
      if (definition.type === "object" && definition.fields && isMapping(value)) {
        const nested = find(definition.fields, value, isMapping(after) ? after : {}, `${parent}${field}.`);
        if (nested) return nested;
      }
    }
    return undefined;
  };
  return find(fields, stored, next, "");
}

/** Every text in a canvas or a base. A file that cannot be read as data is one text. */
function textsOf(path: string, text: string): string[] {
  const texts: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === "string") texts.push(value);
    else if (value !== null && typeof value === "object") Object.values(value).forEach(collect);
  };
  const canvas = /\.canvas$/iu.test(path);
  if (!canvas && deepYaml(text)) return [text];
  try {
    collect(canvas ? JSON.parse(text) : parse(text, { version: "1.2", logLevel: "silent" }));
    return texts;
  } catch {
    return [text];
  }
}
/** The strings in an expression of a base, and whether each one is the name of a file or the target of a link. */
const literals = (expression: string) =>
  [...expression.matchAll(/"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'/gu)].map((match) => ({
    value: (match[1] ?? match[2] ?? "").replace(/\\(.)/gu, "$1"),
    name: /(?:\bfile\.(?:name|basename)\s*[!=]=\s*|\b(?:link|hasLink|file)\(\s*)$/u.test(expression.slice(0, match.index)),
  }));

/**
 * Whether a canvas or a base names one of the moved files by its old path, or by a
 * link that does not reach it any more. The specification has no rule for these
 * files, so a plan names them and does not change them. `root` is the folder of the
 * collection: in a larger vault, a path starts above it.
 */
export function namesOldPlace(
  path: string,
  text: string,
  root: string,
  moves: ReadonlyMap<string, string>,
  reach: (link: ParsedNoteLink, after: boolean) => string | undefined,
): boolean {
  const spelled = (value: string) => value.normalize("NFC").toLowerCase();
  const folder = `/${spelled(root.replaceAll("\\", "/")).replace(/^\/+|\/+$/gu, "")}/`;
  const paths = new Set([...moves.keys()].flatMap((from) => [spelled(from), spelled(from).replace(/\.md$/u, "")]));
  const names = new Set<string>();
  for (const [from, to] of moves) {
    const [old, next] = [from, to].map((each) => spelled(each.split("/").pop()!));
    if (old !== next) names.add(old!).add(old!.replace(/\.md$/u, ""));
  }
  const isBase = !/\.canvas$/iu.test(path);
  const named = (value: string, name = false) => {
    if (paths.has(value) || (name && names.has(value))) return true;
    for (let at = value.indexOf("/"); at >= 0; at = value.indexOf("/", at + 1))
      if (paths.has(value.slice(at + 1)) && folder.endsWith(`/${value.slice(0, at + 1)}`)) return true;
    return false;
  };
  const left = (link: ParsedNoteLink | undefined) => {
    const old = link && reach(link, false);
    const to = old === undefined ? undefined : moves.get(old);
    return to !== undefined && reach(link!, true) !== to;
  };
  return textsOf(path, text).some(
    (value) =>
      named(spelled(value)) ||
      (isBase && literals(value).some((literal) => named(spelled(literal.value), literal.name))) ||
      (value.includes("[") && value.includes("](") ? linksOf(value) : wikilinks(value)).some((raw) => left(parseNoteLink(raw))),
  );
}
const wikilinks = (text: string) => [...text.matchAll(/\[\[[^[\]]+\]\]/gu)].map(([raw]) => raw);
const linksOf = (text: string) => [...wikilinks(text), ...inspectBodyLinks(text).links.map((link) => link.source.raw)];
