import type { ErrorObject } from "ajv/dist/2020";
import { oneLine } from "./field-values";

/** What a text of these definitions of the JSON Schemas must be, in words. Their patterns say little to a reader. */
const MEANINGS: Array<[definition: string, meaning: string]> = [
  ["path_under_predicate/", "must be a folder from the root of the collection, with / between names and at the end, such as Projects/"],
  ["collection_relative_path/", "must be a path from the root of the collection, with / between names"],
  ["dotted_field_path/", "must be the name of a field, with a dot before each field inside an object"],
  ["field_name/", "must be a name of lower-case letters, digits, and _ that starts with a letter"],
  ["slug/", "must be a name of lower-case letters, digits, and - between them"],
  ["non_empty_string/", "must be a text that is not empty"],
];
const NOTE_PATH = "must be the path of a note from the root of the collection, such as Projects/Launch.md";
/** How many different problems one message names. */
const NAMED = 3;
/** These only say that something inside them is wrong. */
const PARENTS = ["if", "oneOf", "anyOf", "allOf"];

/** A place in a value, such as `where.predicates[1].operator`. */
function placeOf(pointer: string): string {
  const keys = pointer
    .split("/")
    .slice(1)
    .map((key) => key.replaceAll("~1", "/").replaceAll("~0", "~"));
  return keys.reduce((place, key) => (/^\d+$/u.test(key) ? `${place}[${key}]` : place ? `${place}.${key}` : key), "");
}

function valueAt(value: unknown, pointer: string): unknown {
  return pointer
    .split("/")
    .slice(1)
    .reduce<unknown>(
      (part, key) =>
        part !== null && typeof part === "object" ? (part as Record<string, unknown>)[key.replaceAll("~1", "/").replaceAll("~0", "~")] : undefined,
      value,
    );
}

function problemOf({ keyword, params, message, schemaPath }: ErrorObject): string {
  if (keyword === "required") return `needs ${params.missingProperty}`;
  if (keyword === "additionalProperties") return `has no key ${oneLine(String(params.additionalProperty))}`;
  if (keyword === "enum") return `must be one of ${params.allowedValues.join(", ")}`;
  if (keyword === "const") return `must be ${params.allowedValue}`;
  if (keyword === "type") return `must be ${[params.type].flat().join(" or ")}`;
  if (keyword === "minItems" && params.limit === 1) return "must not be an empty list";
  if (keyword === "pattern" && params.pattern === "\\.md$") return NOTE_PATH;
  const meaning = ["pattern", "minLength", "not"].includes(keyword) && MEANINGS.find(([definition]) => schemaPath.includes(definition))?.[1];
  return meaning || (message ?? "is invalid");
}

/** One short message for the errors of a JSON Schema: the first problems with their places, and the allowed values. */
export function schemaMessage(errors: readonly ErrorObject[], value: unknown): string {
  const inner = errors.filter(({ keyword }) => !PARENTS.includes(keyword));
  const problems = new Set<string>();
  const wrong = new Set<string>();
  for (const error of inner.length ? inner : errors) {
    const { instancePath, keyword } = error;
    // A value can miss several keys, but one reason is enough to say that the value itself is wrong.
    if (!["required", "additionalProperties"].includes(keyword)) {
      if (wrong.has(instancePath)) continue;
      wrong.add(instancePath);
    }
    const place = placeOf(instancePath);
    const given = valueAt(value, instancePath);
    const shown =
      given === null || !["object", "undefined"].includes(typeof given) ? ` is ${typeof given === "string" ? oneLine(JSON.stringify(given)) : given}, and` : "";
    problems.add(`${place || "The top level"}${shown} ${problemOf(error)}`);
  }
  const more = problems.size - NAMED;
  return `${[...problems].slice(0, NAMED).join("; ")}${more > 0 ? `; and ${more} more` : ""}`;
}
