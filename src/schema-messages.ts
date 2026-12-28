import type { ErrorObject } from "ajv/dist/2020";
import { isMapping, oneLine } from "./field-values";

const NOTE_PATH = "must be the path of a note from the root of the collection, such as Projects/Launch.md";
/** What a text of these definitions of the JSON Schemas must be, in words. Their patterns say little to a reader. */
const MEANINGS: Record<string, string> = {
  path_under_predicate: "must be a folder from the root of the collection, with / between names and at the end, such as Projects/",
  collection_relative_path: "must be a path from the root of the collection, with / between names",
  dotted_field_path: "must be the name of a field that starts with a lower-case letter, such as due_date, or of one inside an object, such as address.city",
  field_name: "must be a name of lower-case letters, digits, and _ that starts with a letter",
  slug: "must be a name of lower-case letters, digits, and - between them",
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
  return oneLine(place) || "The top level";
}

const valueAt = (value: unknown, pointer: string): unknown =>
  keysOf(pointer).reduce<unknown>((part, key) => (part !== null && typeof part === "object" ? (part as Record<string, unknown>)[key] : undefined), value);

function shownValue(given: unknown): string {
  if (given === undefined || (typeof given === "object" && given !== null)) return "";
  return ` is ${typeof given === "string" ? oneLine(JSON.stringify(given)) : oneLine(String(given))}, and`;
}

/** The values that a missing key can have, when the schema lists them. */
function choicesOf({ parentSchema, params }: ErrorObject): string {
  const properties: unknown = parentSchema?.properties;
  const definition = isMapping(properties) ? properties[params.missingProperty] : undefined;
  return isMapping(definition) && Array.isArray(definition.enum) ? `, which is one of ${definition.enum.join(", ")}` : "";
}

function problemOf(error: ErrorObject): string {
  const { keyword, params, message, schemaPath } = error;
  if (keyword === "required") return `needs ${params.missingProperty}${choicesOf(error)}`;
  if (keyword === "additionalProperties") return `has no key ${oneLine(String(params.additionalProperty))}`;
  if (keyword === "enum") return `must be one of ${params.allowedValues.join(", ")}`;
  if (keyword === "const") return `must be ${params.allowedValue}`;
  if (keyword === "type") return `must be ${[params.type].flat().join(" or ")}`;
  if (keyword === "minItems" && params.limit === 1) return "must not be an empty list";
  if (keyword === "pattern" && params.pattern === "\\.md$") return NOTE_PATH;
  const definition = /\/\$defs\/([^/]+)\/(?!.*\/\$defs\/)/u.exec(schemaPath)?.[1];
  const meaning = ["pattern", "minLength", "not"].includes(keyword) && definition !== undefined && Object.hasOwn(MEANINGS, definition) && MEANINGS[definition];
  return meaning || (message ?? "is invalid");
}

/** What a value needs that fits none of the forms of a union, or more than one of them. */
function unionProblem({ keyword, params, schema }: ErrorObject, inner: ErrorObject[]): string {
  const required = (Array.isArray(schema) ? schema : []).flatMap((form) =>
    isMapping(form) && Array.isArray(form.required) ? [form.required.join(" and ")] : [],
  );
  if (keyword === "oneOf" && params.passingSchemas) return required.length ? `must have only one of ${required.join(", ")}` : "fits more than one form";
  if (inner.length && inner.every((error) => error.keyword === "required")) return `needs ${inner.map(({ params }) => params.missingProperty).join(" or ")}`;
  return [...new Set(inner.map(problemOf))].join(", or ") || "has no known form";
}

/** Whether one of the errors says itself what is wrong, and not only that something inside is. */
export const namesProblem = (errors: readonly ErrorObject[]): boolean => errors.some((error) => !PARENTS.includes(error.keyword));

/** One short message for the errors of a JSON Schema: the first problems with their places, and the allowed values. */
export function schemaMessage(errors: readonly ErrorObject[], value: unknown): string {
  const problems = new Set<string>();
  // A value can miss several keys, but one reason is enough to say that the value itself is wrong.
  const wrong = new Set<string>();
  // The forms of a union come before it. The ones of its own value are alternatives, and no separate problems.
  const unions = errors.filter(isUnion);
  const inside = (error: ErrorObject) =>
    unions.find((union) => union !== error && union.instancePath === error.instancePath && error.schemaPath.startsWith(`${union.schemaPath}/`));
  const add = (error: ErrorObject, problem: string) => {
    const { instancePath, propertyName } = error;
    if (propertyName !== undefined) return void problems.add(`${placeOf(instancePath)} has the key ${oneLine(JSON.stringify(propertyName))}, which ${problem}`);
    if (!["required", "additionalProperties"].includes(error.keyword)) {
      if (wrong.has(instancePath)) return;
      wrong.add(instancePath);
    }
    problems.add(`${placeOf(instancePath)}${shownValue(valueAt(value, instancePath))} ${problem}`);
  };
  for (const error of errors) {
    if (inside(error)) continue;
    if (isUnion(error))
      add(
        error,
        unionProblem(
          error,
          errors.filter((other) => !PARENTS.includes(other.keyword) && inside(other) === error),
        ),
      );
    else if (!PARENTS.includes(error.keyword)) add(error, problemOf(error));
  }
  if (!problems.size) for (const error of errors.slice(0, 1)) add(error, error.message ?? "is invalid");
  const more = problems.size - NAMED;
  return `${[...problems].slice(0, NAMED).join("; ")}${more > 0 ? `; and ${more} more` : ""}`;
}
