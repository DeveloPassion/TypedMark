import type { ErrorObject } from "ajv/dist/2020.js";
import { isMapping, oneLine } from "./field-values";

const NOTE_PATH = "must be the path of a note from the root of the collection, such as Projects/Launch.md";
/** What a text of these definitions of the JSON Schemas must be, in words. Their patterns say little to a reader. */
const MEANINGS: Record<string, string> = {
  path_under_predicate: "must be a folder from the root of the collection, with / between names and at the end, such as Projects/",
  collection_relative_path: "must be a path from the root of the collection, with / between names",
  dotted_field_path: "must be the name of a field that starts with a lower-case letter, such as due_date, or of one inside an object, such as address.city",
  field_name: "must be a name of lower-case letters, digits, and _ that starts with a letter",
  slug: "must be a name of lower-case letters, digits, and - between them",
  specification_version: "must be a version with three numbers, such as 0.5.0",
  non_empty_string: "must be a text that is not empty",
};
/** How many different problems one message names. */
const NAMED = 3;
/** These only say that something inside them is wrong. */
const PARENTS = ["if", "oneOf", "anyOf", "allOf", "propertyNames"];
const isUnion = ({ keyword }: ErrorObject) => keyword === "oneOf" || keyword === "anyOf";

const keysOf = (pointer: string) =>
  pointer
    .split("/")
    .slice(1)
    .map((key) => key.replaceAll("~1", "/").replaceAll("~0", "~"));

/** A place in a value, such as `where.predicates[1].operator`. A long one loses its middle. */
function placeOf(pointer: string): string {
  const place = keysOf(pointer).reduce((before, key) => (/^\d+$/u.test(key) ? `${before}[${key}]` : before ? `${before}.${key}` : key), "");
  return oneLine(place, 200) || "The top level";
}

const valueAt = (value: unknown, pointer: string): unknown =>
  keysOf(pointer).reduce<unknown>((part, key) => (part !== null && typeof part === "object" ? (part as Record<string, unknown>)[key] : undefined), value);

function shownValue(given: unknown): string {
  if (given === undefined || (typeof given === "object" && given !== null)) return "";
  return ` is ${typeof given === "string" ? oneLine(JSON.stringify(given)) : oneLine(String(given))}, and`;
}

/** What a value has that it must not have, for a `not` with the names of keys. */
function forbidden(schema: unknown, given: unknown): string {
  const names = new Set<string>();
  const look = (part: unknown): void => {
    if (!isMapping(part)) return;
    if (Array.isArray(part.required)) for (const key of part.required) if (isMapping(given) && Object.hasOwn(given, key)) names.add(key);
    for (const key of ["anyOf", "oneOf", "allOf"]) if (Array.isArray(part[key])) part[key].forEach(look);
  };
  look(schema);
  return names.size ? `must not have ${[...names].join(" and ")} here` : "is not allowed here";
}

function problemOf(error: ErrorObject, value: unknown): string {
  const { keyword, params, message, schemaPath } = error;
  if (keyword === "required") return `needs ${params.missingProperty}${params.choices ? `, which is one of ${params.choices.join(", ")}` : ""}`;
  if (keyword === "additionalProperties") return `has no key ${oneLine(String(params.additionalProperty))}`;
  if (keyword === "enum") return `must be one of ${params.allowedValues.join(", ")}`;
  if (keyword === "const") return `must be ${params.allowedValue}`;
  if (keyword === "minItems" && params.limit === 1) return "must not be an empty list";
  if (keyword === "pattern" && params.pattern === "\\.md$") return NOTE_PATH;
  const definition = /\/\$defs\/([^/]+)\/(?!.*\/\$defs\/)/u.exec(schemaPath)?.[1];
  const meaning =
    ["pattern", "minLength", "not", "type"].includes(keyword) && definition !== undefined && Object.hasOwn(MEANINGS, definition) && MEANINGS[definition];
  if (meaning) return meaning;
  if (keyword === "type") return `must be ${[params.type].flat().join(" or ")}`;
  if (keyword === "false schema") return "is not allowed here";
  if (keyword === "not") return forbidden(error.schema, valueAt(value, error.instancePath));
  return message ?? "is invalid";
}

/** What a value needs that fits none of the forms of a union, or more than one of them. */
function unionProblem({ keyword, params, schema }: ErrorObject, inner: ErrorObject[], value: unknown): string {
  const required = (Array.isArray(schema) ? schema : []).flatMap((form) =>
    isMapping(form) && Array.isArray(form.required) ? [form.required.join(" and ")] : [],
  );
  if (keyword === "oneOf" && params.passingSchemas) return required.length ? `must have only one of ${required.join(", ")}` : "fits more than one form";
  if (inner.length && inner.every((error) => error.keyword === "required")) return `needs ${inner.map(({ params }) => params.missingProperty).join(" or ")}`;
  return [...new Set(inner.map((error) => problemOf(error, value)))].join(", or ") || "has no known form";
}

/** Whether one of the errors says itself what is wrong, and not only that something inside is. */
export const namesProblem = (errors: readonly ErrorObject[]): boolean => errors.some((error) => !PARENTS.includes(error.keyword));

/** The union that each error belongs to, when it is about one form of a union, and the unions of which one form is meant. */
function formsOf(errors: readonly ErrorObject[]): { inside: Map<ErrorObject, ErrorObject>; inner: Map<ErrorObject, ErrorObject[]>; meant: Set<ErrorObject> } {
  const unions = new Map<string, ErrorObject[]>();
  for (const error of errors) if (isUnion(error) && !unions.get(error.instancePath)?.push(error)) unions.set(error.instancePath, [error]);
  const inside = new Map<ErrorObject, ErrorObject>();
  const inner = new Map<ErrorObject, ErrorObject[]>();
  // By union: the forms that the value itself does not fit, and the ones where only something inside the value is wrong.
  const wrong = new Map<ErrorObject, Set<string>>();
  const deeper = new Map<ErrorObject, Set<string>>();
  const formIn = (error: ErrorObject, union: ErrorObject) =>
    error !== union && error.schemaPath.startsWith(`${union.schemaPath}/`) ? error.schemaPath.slice(union.schemaPath.length + 1).split("/")[0]! : undefined;
  const add = (forms: Map<ErrorObject, Set<string>>, union: ErrorObject, form: string) => {
    if (!forms.get(union)?.add(form)) forms.set(union, new Set([form]));
  };
  for (const error of errors) {
    for (const union of unions.get(error.instancePath) ?? []) {
      const form = formIn(error, union);
      if (form === undefined) continue;
      add(wrong, union, form);
      if (inside.has(error) || PARENTS.includes(error.keyword)) continue;
      inside.set(error, union);
      if (!inner.get(union)?.push(error)) inner.set(union, [error]);
    }
    // The forms of a value are at most some levels above the wrong part of it.
    let place = error.instancePath;
    for (let level = 0; level < 4 && place; level++) {
      place = place.slice(0, place.lastIndexOf("/"));
      for (const union of unions.get(place) ?? []) {
        const form = formIn(error, union);
        if (form !== undefined) add(deeper, union, form);
      }
    }
  }
  const meant = new Set([...deeper].filter(([union, forms]) => [...forms].some((form) => !wrong.get(union)?.has(form))).map(([union]) => union));
  return { inside, inner, meant };
}

/** One short message for the errors of a JSON Schema: the first problems with their places, and the allowed values. */
export function schemaMessage(errors: readonly ErrorObject[], value: unknown): string {
  // The key has the complete place, because a long place loses its middle in the text.
  const problems = new Map<string, () => string>();
  // A value can miss several keys, but one reason is enough to say that the value itself is wrong.
  const wrong = new Set<string>();
  const { inside, inner, meant } = formsOf(errors);
  const add = (error: ErrorObject, say: () => string) => {
    const { instancePath, keyword, propertyName, params } = error;
    const own = ["required", "additionalProperties"].includes(keyword) ? `${keyword} ${params.missingProperty ?? params.additionalProperty}` : "";
    const key = JSON.stringify([instancePath, propertyName ?? null, own]);
    if (!own && propertyName === undefined) {
      if (wrong.has(instancePath)) return;
      wrong.add(instancePath);
    }
    if (problems.has(key)) return;
    problems.set(key, () =>
      propertyName === undefined
        ? `${placeOf(instancePath)}${shownValue(valueAt(value, instancePath))} ${say()}`
        : `${placeOf(instancePath)} has the key ${oneLine(JSON.stringify(propertyName))}, which ${say()}`,
    );
  };
  for (const error of errors) {
    if (inside.has(error) || meant.has(error)) continue;
    if (isUnion(error)) add(error, () => unionProblem(error, inner.get(error) ?? [], value));
    else if (!PARENTS.includes(error.keyword)) add(error, () => problemOf(error, value));
  }
  if (!problems.size) for (const error of errors.slice(0, 1)) add(error, () => error.message ?? "is invalid");
  const more = problems.size - NAMED;
  const named = [...problems.values()].slice(0, NAMED).map((say) => say());
  return `${named.join("; ")}${more > 0 ? `; and ${more} more` : ""}`;
}
