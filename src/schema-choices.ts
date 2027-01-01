import type { SchemaObject } from "ajv/dist/2020.js";
import { isMapping } from "./field-values";

type Schema = Record<string, unknown>;

/** The keys that say which branch an author means, in the order in which they are read. */
const KEYS = ["kind", "operator"];

/** The values that a branch accepts for one key, when it requires that key and lists them. */
function valuesOf(branch: Schema, key: string): unknown[] | undefined {
  const { required, properties } = branch;
  if (!Array.isArray(required) || !required.includes(key) || !isMapping(properties)) return undefined;
  const definition = properties[key];
  if (!isMapping(definition)) return undefined;
  if (Object.hasOwn(definition, "const")) return [definition.const];
  return Array.isArray(definition.enum) ? definition.enum : undefined;
}

/** The branches as one choice by the keys, or undefined when no key tells them apart. */
function choice(branches: Array<{ target: Schema; body: Schema }>, [key, ...keys]: string[]): Schema | undefined {
  if (branches.length === 1) return branches[0]!.target;
  if (key === undefined) return undefined;
  const groups = new Map<string, { values: unknown[]; branches: typeof branches }>();
  for (const branch of branches) {
    const values = valuesOf(branch.body, key);
    if (!values || values.some((value) => typeof value !== "string")) return undefined;
    const name = JSON.stringify(values);
    if (!groups.get(name)?.branches.push(branch)) groups.set(name, { values, branches: [branch] });
  }
  const all = [...groups.values()].flatMap(({ values }) => values);
  if (new Set(all).size !== all.length) return undefined;
  const parts = [...groups.values()].map((group) => ({ values: group.values, then: choice(group.branches, keys) }));
  if (parts.some(({ then }) => !then)) return undefined;
  return {
    type: "object",
    required: [key],
    properties: { [key]: { enum: all } },
    allOf: parts.map(({ values, then }) => ({ if: { type: "object", required: [key], properties: { [key]: { enum: values } } }, then })),
  };
}

/**
 * The same schema with each `oneOf` as a choice by `kind` and `operator`, where these keys tell its
 * branches apart. It accepts the same values. A `oneOf` tries every branch, and a predicate holds
 * predicates, so a query took twice the time for each level, and its errors named every branch (#113).
 */
export function withChoices(schema: SchemaObject): SchemaObject {
  const definitions = isMapping(schema.$defs) ? schema.$defs : {};
  const resolved = (branch: unknown): Schema | undefined => {
    if (!isMapping(branch)) return undefined;
    if (typeof branch.$ref !== "string") return branch;
    const name = /^#\/\$defs\/([^/]+)$/u.exec(branch.$ref)?.[1];
    const target = name === undefined || Object.keys(branch).length > 1 ? undefined : definitions[name];
    return isMapping(target) ? target : undefined;
  };
  const convert = (part: unknown): unknown => {
    if (Array.isArray(part)) return part.map(convert);
    if (!isMapping(part)) return part;
    const result = Object.fromEntries(Object.entries(part).map(([key, child]) => [key, convert(child)]));
    if (!Array.isArray(part.oneOf) || Object.hasOwn(part, "allOf")) return result;
    const branches = part.oneOf.map((branch, index) => ({ target: (result.oneOf as Schema[])[index]!, body: resolved(branch) }));
    const chosen = branches.every((branch): branch is { target: Schema; body: Schema } => !!branch.body) ? choice(branches, KEYS) : undefined;
    // A key of the choice must not replace one that stands beside the `oneOf`.
    if (!chosen || Object.keys(chosen).some((key) => key !== "oneOf" && Object.hasOwn(part, key))) return result;
    const { oneOf: _, ...rest } = result;
    return { ...rest, ...chosen };
  };
  return convert(schema) as SchemaObject;
}
