import { equalFieldValues, validateFieldValue, type ValueFailure, type Vocabularies } from "./field-values";
import { formatted } from "./storage";

type Data = Record<string, any>;
type Transform = "uppercase" | "lowercase" | "capitalize";
export type Expression = ReadonlyArray<{ literal: string } | { reference: string; transform?: Transform }>;
export class ExpressionError extends Error {
  constructor(
    readonly rule: string,
    message: string,
  ) {
    super(message);
  }
}

/** Parse decoded text; deliberately no host-language evaluation or recursive substitution. */
export function compileExpression(source: string): Expression {
  const parts: Array<Expression[number]> = [];
  let literal = "";
  for (let index = 0; index < source.length; ) {
    if (source[index] === "\\") {
      if (source[index + 1] === "\\") {
        literal += "\\";
        index += 2;
      } else if (source.slice(index + 1, index + 3) === "${") {
        literal += "${";
        index += 3;
      } else throw new ExpressionError("FND-63", "Unsupported expression escape");
    } else if (source.slice(index, index + 2) === "${") {
      if (literal) {
        parts.push({ literal });
        literal = "";
      }
      const end = source.indexOf("}", index + 2);
      const placeholder = end < 0 ? "" : source.slice(index + 2, end);
      const reference = /^([a-z][a-z0-9_]*)(?![\s\S])/u.exec(placeholder);
      const transformed = /^([a-z][a-z0-9_]*)\(([a-z][a-z0-9_]*)\)(?![\s\S])/u.exec(placeholder);
      if (reference) parts.push({ reference: reference[1]! });
      else if (transformed && ["uppercase", "lowercase", "capitalize"].includes(transformed[1]!))
        parts.push({ reference: transformed[2]!, transform: transformed[1] as Transform });
      else throw new ExpressionError("FND-73", "Invalid placeholder or unknown transform");
      index = end + 1;
    } else {
      literal += source[index];
      index++;
    }
  }
  if (literal) parts.push({ literal });
  return parts;
}

export function evaluateExpression(expression: Expression, values: Record<string, unknown>): string {
  return expression
    .map((part) => {
      if ("literal" in part) return part.literal;
      const value = Object.hasOwn(values, part.reference) ? values[part.reference] : undefined;
      if (typeof value !== "string") throw new ExpressionError("FND-71", `Reference ${part.reference} has no concrete text value`);
      if (part.transform === "uppercase") return value.toUpperCase();
      if (part.transform === "lowercase") return value.toLowerCase();
      if (part.transform === "capitalize") {
        const [first, ...rest] = [...value];
        return first === undefined ? "" : first.toUpperCase() + rest.join("").toLowerCase();
      }
      return value;
    })
    .join("");
}

/** The fields that a derived field reads. */
export function sourcesOf(definition: Data): string[] {
  if (Object.hasOwn(definition, "from_date")) return [definition.from_date.field];
  return compileExpression(definition.computed).flatMap((entry) => ("reference" in entry ? [entry.reference] : []));
}

export interface ComputedFailure extends ValueFailure {
  field: string;
  /** The value that the field must have, when the stored one is another. */
  value?: unknown;
}
export function hasComputed(fields: Data): boolean {
  const pending: unknown[] = Object.values(fields);
  while (pending.length) {
    const field = pending.pop();
    if (!field || typeof field !== "object" || Array.isArray(field)) continue;
    if (Object.hasOwn(field, "computed") || Object.hasOwn(field, "from_date")) return true;
    const definition = field as Data;
    if (definition.items) pending.push(definition.items);
    if (definition.fields && typeof definition.fields === "object") pending.push(...Object.values(definition.fields));
  }
  return false;
}

const DATE_PARTS = new Set(["YYYY", "MM", "DD", "Q", "WW", "GGGG"]);

export function validateComputedFields(fields: Data, checkReferences = true): ComputedFailure[] {
  const failures: ComputedFailure[] = [];
  for (const [field, definition] of Object.entries(fields))
    if (Object.hasOwn(definition, "from_date")) {
      // One sibling date or datetime, and a part the field type can hold (FDR-293, FDR-294).
      const { field: name, part } = definition.from_date;
      const source = Object.hasOwn(fields, name) ? fields[name] : undefined;
      if (checkReferences && (!source || name === field || !["date", "datetime"].includes(source.type)))
        failures.push({ field, rule: "FDR-293", message: `from_date source ${name} is not a sibling date or datetime field` });
      if (definition.type === "integer" && !DATE_PARTS.has(part)) failures.push({ field, rule: "FDR-294", message: `${part} needs a text field` });
    }
  for (const [field, definition] of Object.entries(fields))
    if (Object.hasOwn(definition, "computed")) {
      try {
        for (const part of compileExpression(definition.computed))
          if (checkReferences && "reference" in part) {
            const source = Object.hasOwn(fields, part.reference) ? fields[part.reference] : undefined;
            if (!source || part.reference === field || Object.hasOwn(source, "computed"))
              throw new ExpressionError("FDR-228", `Invalid computed dependency ${part.reference}`);
            if (source.type !== "text") throw new ExpressionError("FDR-229", `Computed dependency ${part.reference} is not text`);
          }
      } catch (error) {
        if (!(error instanceof ExpressionError)) throw error;
        failures.push({ field, rule: error.rule, message: error.message });
      }
    }
  return failures;
}

/** The value that a derived field must have, or why it has none. Undefined for a field that is not derived. */
export function derivedValue(
  field: string,
  fields: Data,
  values: Data,
  timezone: string,
): { value: unknown; invalid?: true } | { failure: ValueFailure } | undefined {
  const definition = fields[field];
  if (Object.hasOwn(definition, "from_date")) {
    // The source date formatted like a storage placeholder; null without a source (FDR-295, FDR-297).
    const { field: name, part } = definition.from_date;
    const source = values[name];
    if (source === null || source === undefined || !Object.hasOwn(fields, name)) return { value: null };
    try {
      const text = formatted(String(source), fields[name]!, part, timezone);
      return { value: definition.type === "integer" ? Number(text) : text };
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      return { value: null, invalid: true };
    }
  }
  if (!Object.hasOwn(definition, "computed")) return undefined;
  try {
    return { value: evaluateExpression(compileExpression(definition.computed), values) };
  } catch (error) {
    if (!(error instanceof ExpressionError)) throw error;
    return { failure: { rule: "FDR-232", message: error.message } };
  }
}

export function computedFailures(fields: Data, stored: Data, values: Data, timezone: string, vocabularies?: Vocabularies): ComputedFailure[] {
  const failures: ComputedFailure[] = [];
  for (const [field, definition] of Object.entries(fields))
    if (Object.hasOwn(definition, "from_date") && Object.hasOwn(stored, field)) {
      const { value, invalid } = derivedValue(field, fields, values, timezone) as { value: unknown; invalid?: true };
      // Only the source has a result when its value is not valid (FDR-299).
      if (invalid) continue;
      if (!equalFieldValues(stored[field], value, { type: "any" }, timezone))
        failures.push({
          field,
          rule: "FDR-298",
          message: `Stored ${field} differs from its ${definition.from_date.part} part of ${definition.from_date.field}`,
          value,
        });
    }
  for (const [field, definition] of Object.entries(fields))
    if (Object.hasOwn(definition, "computed") && !Object.hasOwn(definition, "from_date")) {
      const derived = derivedValue(field, fields, values, timezone)!;
      if ("failure" in derived) {
        failures.push({ field, ...derived.failure });
        continue;
      }
      if (Object.hasOwn(stored, field) && !equalFieldValues(stored[field], derived.value, { type: "any" }, timezone))
        failures.push({ field, rule: "FDR-234", message: "Stored computed value differs from its expression", value: derived.value });
      const invalid = validateFieldValue(derived.value, definition, timezone, vocabularies);
      if (invalid) failures.push({ field, rule: "FDR-235", message: `Computed result ${invalid.message}` });
    }
  return failures;
}
