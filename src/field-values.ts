import { Temporal } from "@js-temporal/polyfill";
import { digitsOfInteger, type Integer } from "./exact-reading";
import { parseNoteLink } from "./note-links";
import { hasUriScheme, isUriReference } from "./uri-syntax";

export type FieldType = "text" | "integer" | "number" | "checkbox" | "date" | "time" | "datetime" | "link" | "list" | "tags" | "object" | "any";
/** Lifecycle meaning of one allowed value (FDR-289); omitted `done` is false (FDR-291). */
export interface StateAnnotation {
  done?: boolean;
  outcome?: "success" | "failure";
  role?: "backlog" | "scheduled" | "active" | "waiting";
}

export interface FieldDefinition {
  type: FieldType;
  nullable?: boolean;
  items?: FieldDefinition;
  fields?: Record<string, FieldDefinition>;
  format?: string;
  min?: Integer | string;
  max?: Integer | string;
  regex?: string;
  not_blank?: boolean;
  not_empty?: boolean;
  allowed_values?: unknown[];
  allowed_values_from?: string;
  const_value?: unknown;
  default_value?: unknown;
  generated?: false | string | { random: number } | { sequence: { start?: Integer; scope?: "note_type" | "collection" } };
  computed?: string;
  immutable?: boolean;
  unique?: boolean | "collection";
  relationship_kind?: "belongs_to" | "related_to" | "contains" | "depends_on";
  inverse?: string;
  states?: Record<string, StateAnnotation>;
  targets?: string[];
  validate_exists?: boolean;
}
export type Vocabularies = Record<string, { values: string[] }>;
export type ConversionClass = "exact" | "lossless" | "conditional" | "incompatible";
export interface ValueFailure {
  rule: string;
  message: string;
}

/** A failure inside a value; `path` names the declared children that lead to it, without list positions (CR-38). */
export interface FieldFailure extends ValueFailure {
  path: string[];
}

const isSized = (type: FieldType) => ["text", "link", "list", "tags"].includes(type);
/** The rule that a bound breaks: string lengths, item counts, and values have their own ones. */
export function boundRule(type: FieldType, bound: "min" | "max"): string {
  const [length, count, stored] = bound === "min" ? ["FDR-185", "FDR-186", "FDR-187"] : ["FDR-191", "FDR-192", "FDR-193"];
  return type === "text" || type === "link" ? length : isSized(type) ? count : stored;
}

export const isInteger = (value: unknown): value is Integer => typeof value === "bigint" || Number.isInteger(value);
export const isNumber = (value: unknown): value is Integer => typeof value === "bigint" || Number.isFinite(value);
/** The order of two numbers. An integer beside a decimal such as `1e23` is compared by the digits (FDR-241). NaN when one is no number. */
export function compareNumbers(left: unknown, right: unknown): number {
  let [a, b] = [left, right].map((value) => (typeof value === "bigint" ? value : Number(value))) as [Integer, Integer];
  if (typeof a !== typeof b && isInteger(a) && isInteger(b)) [a, b] = [digitsOfInteger(a), digitsOfInteger(b)];
  return a < b ? -1 : a > b ? 1 : a == b ? 0 : Number.NaN;
}
export function isMapping(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) && [null, Object.prototype].includes(Object.getPrototypeOf(value));
}

export function expandObjectDefaults(value: unknown, definition: FieldDefinition): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return definition.type === "list" && definition.items ? value.map((item) => expandObjectDefaults(item, definition.items!)) : value;
  if (definition.type !== "object" || !isMapping(value)) return value;
  const result = { ...value } as Record<string, unknown>;
  for (const [name, child] of Object.entries(definition.fields ?? {})) {
    if (!Object.hasOwn(result, name)) {
      if (Object.hasOwn(child, "default_value")) result[name] = child.default_value;
      else if (child.nullable) result[name] = null;
    }
    if (Object.hasOwn(result, name)) result[name] = expandObjectDefaults(result[name], child);
  }
  return result;
}

export function fullPattern(pattern: string): RegExp {
  // Validate the authored pattern before adding anchors: a wrapper can otherwise
  // accidentally close an unterminated character class.
  new RegExp(pattern, "u");
  return new RegExp(`^(?:${pattern})(?![\\s\\S])`, "u");
}

export function datetimeInstant(value: string, timezone: string): Temporal.Instant {
  return /(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    ? Temporal.Instant.from(value)
    : Temporal.PlainDateTime.from(value).toZonedDateTime(timezone, { disambiguation: "reject" }).toInstant();
}

export function comparisonDomain(definition: FieldDefinition): string | undefined {
  if (["text", "link"].includes(definition.type)) return "string";
  if (["integer", "number"].includes(definition.type)) return "number";
  if (["checkbox", "date", "time", "datetime"].includes(definition.type)) return definition.type;
}

export function compareFieldValues(left: unknown, right: unknown, definition: FieldDefinition, timezone: string): number {
  if (definition.type === "date") return Temporal.PlainDate.compare(String(left), String(right));
  if (definition.type === "time") return Temporal.PlainTime.compare(String(left), String(right));
  if (definition.type === "datetime") return Temporal.Instant.compare(datetimeInstant(String(left), timezone), datetimeInstant(String(right), timezone));
  if (definition.type === "text" || definition.type === "link") {
    const a = [...String(left).normalize("NFC")];
    const b = [...String(right).normalize("NFC")];
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const difference = a[i]!.codePointAt(0)! - b[i]!.codePointAt(0)!;
      if (difference) return difference;
    }
    return a.length - b.length;
  }
  if (["integer", "number", "checkbox"].includes(definition.type)) return compareNumbers(left, right);
  throw new Error(`${definition.type} has no scalar comparison domain`);
}

export function equalFieldValues(left: unknown, right: unknown, definition: FieldDefinition, timezone: string): boolean {
  if (left === null || right === null || left === undefined || right === undefined) return left === right;
  if (comparisonDomain(definition)) return compareFieldValues(left, right, definition, timezone) === 0;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => equalFieldValues(value, right[index], definition.items ?? { type: "any" }, timezone))
    );
  }
  if (typeof left === "object" || typeof right === "object") {
    if (typeof left !== "object" || typeof right !== "object") return false;
    const a = left as Record<string, unknown>;
    const b = right as Record<string, unknown>;
    const bKeys = new Map(Object.keys(b).map((key) => [key.normalize("NFC"), key]));
    return (
      Object.keys(a).length === Object.keys(b).length &&
      Object.keys(a).every((key) => {
        const other = bKeys.get(key.normalize("NFC"));
        return other !== undefined && equalFieldValues(a[key], b[other], definition.fields?.[key] ?? { type: "any" }, timezone);
      })
    );
  }
  return typeof left === "string" && typeof right === "string"
    ? left.normalize("NFC") === right.normalize("NFC")
    : isNumber(left) && isNumber(right)
      ? compareNumbers(left, right) === 0
      : left === right;
}

export function classifyConversion(source: FieldDefinition, target: FieldDefinition): ConversionClass {
  if (source.type === target.type) return "exact";
  if (
    target.type === "any" ||
    (source.type === "integer" && target.type === "number") ||
    (["date", "time", "datetime", "link"].includes(source.type) && target.type === "text") ||
    (source.type === "tags" && target.type === "list" && target.items?.type === "text")
  )
    return "lossless";
  if (
    source.type === "any" ||
    (source.type === "number" && target.type === "integer") ||
    (source.type === "text" && ["link", "date", "time", "datetime"].includes(target.type)) ||
    (source.type === "list" && source.items?.type === "text" && target.type === "tags")
  )
    return "conditional";
  return "incompatible";
}

export function validateFieldValue(value: unknown, definition: FieldDefinition, timezone: string, vocabularies: Vocabularies = {}): ValueFailure | undefined {
  return first(valueFailures(value, definition, timezone, vocabularies, "standalone"));
}

/** CM-54: the managed-note graph owns note-link syntax and resolution findings. */
export function validateManagedFieldConstraints(
  value: unknown,
  definition: FieldDefinition,
  timezone: string,
  vocabularies: Vocabularies = {},
): ValueFailure | undefined {
  return first(managedFieldFailures(value, definition, timezone, vocabularies));
}

/** At most one failure for the field itself and for each declared child, so each one is reported on its own field (CR-38). */
export function managedFieldFailures(value: unknown, definition: FieldDefinition, timezone: string, vocabularies: Vocabularies = {}): FieldFailure[] {
  return valueFailures(value, definition, timezone, vocabularies, "managed_note");
}

/** RHT-77/78: unresolved starter placeholders are not persisted note values. */
export function templateValueFailures(value: unknown, definition: FieldDefinition, timezone: string, vocabularies: Vocabularies = {}): FieldFailure[] {
  return valueFailures(expandObjectDefaults(value, definition), definition, timezone, vocabularies, "template");
}

export function validateTemplateValue(
  value: unknown,
  definition: FieldDefinition,
  timezone: string,
  vocabularies: Vocabularies = {},
): ValueFailure | undefined {
  return first(templateValueFailures(value, definition, timezone, vocabularies));
}

function first([failure]: FieldFailure[]): ValueFailure | undefined {
  return failure && { rule: failure.rule, message: failure.path.length ? `${failure.path.join(".")} ${failure.message}` : failure.message };
}

export function isTemplatePlaceholder(value: unknown, definition: FieldDefinition): boolean {
  return value === null || (value === "" && ["text", "link"].includes(definition.type));
}

const TAG = fullPattern("[\\p{L}\\p{N}_][\\p{L}\\p{N}_-]*(?:/[\\p{L}\\p{N}_][\\p{L}\\p{N}_-]*)*");
function tagsFailure(value: unknown): ValueFailure | undefined {
  if (!Array.isArray(value) || value.some((tag) => typeof tag !== "string")) return { rule: "FDR-21", message: "must be a sequence of tag strings" };
  const tags = value.map((tag: string) => tag.normalize("NFC"));
  for (const tag of tags) {
    if (tag === "") return { rule: "FDR-22", message: "must not contain an empty tag" };
    if (tag.startsWith("#")) return { rule: "FDR-24", message: `must not contain a leading # in ${tag}` };
    if (!TAG.test(tag)) return { rule: "FDR-23", message: `contains ${tag}, which does not follow the tag grammar` };
  }
  if (new Set(tags).size !== tags.length) return { rule: "FDR-26", message: "must not contain a tag twice" };
}

/** Text in a message: on one line, without characters that hide or turn text, and not too long. The end of a link tells it apart, so the middle is cut. */
export function oneLine(text: string, most = 80): string {
  const characters = [...text];
  const start = Math.floor(most * 0.62);
  const cut = characters.length > most ? `${characters.slice(0, start).join("")}…${characters.slice(start + 1 - most).join("")}` : text;
  return cut.replace(
    /[\p{Cc}\u00ad\u061c\u200b\u200e\u200f\u2028\u2029\u202a-\u202e\u2060\u2066-\u2069\ufeff]/gu,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}
const shown = (value: unknown): string => oneLine(JSON.stringify(value, (_, item) => (typeof item === "bigint" ? String(item) : item)));
/** The first values of a list, for a message. */
function listed(values: readonly unknown[]): string {
  const more = values.length > 12 ? `, and ${values.length - 12} more` : "";
  return `${values
    .slice(0, 12)
    .map((value) => (typeof value === "string" ? oneLine(value) : shown(value)))
    .join(", ")}${more}`;
}

function valueFailures(
  value: unknown,
  definition: FieldDefinition,
  timezone: string,
  vocabularies: Vocabularies,
  context: "standalone" | "template" | "managed_note",
): FieldFailure[] {
  const fail = (rule: string, message: string): FieldFailure[] => [{ rule, message, path: [] }];
  const template = context === "template";
  if (template && isTemplatePlaceholder(value, definition)) return [];
  if (value === null) return definition.nullable === true ? [] : fail("MN-99", "is not nullable");
  const type = definition.type;
  const rules: Record<FieldType, string> = {
    text: "FDR-8",
    integer: "FDR-9",
    number: "FDR-11",
    checkbox: "FDR-12",
    date: "FDR-13",
    time: "FDR-14",
    datetime: "FDR-15",
    link: "FDR-19",
    list: "FDR-20",
    tags: "FDR-21",
    object: "FDR-28",
    any: "FDR-29",
  };
  let valid: boolean;
  switch (type) {
    case "text":
    case "link":
      valid = typeof value === "string";
      break;
    case "integer":
      valid = isInteger(value);
      break;
    case "number":
      valid = isNumber(value);
      break;
    case "checkbox":
      valid = typeof value === "boolean";
      break;
    case "list":
      valid = Array.isArray(value);
      break;
    case "tags": {
      const failure = tagsFailure(value);
      if (failure) return fail(failure.rule, failure.message);
      valid = true;
      break;
    }
    case "object":
      valid = isMapping(value);
      break;
    case "date":
    case "time":
    case "datetime": {
      valid = typeof value === "string";
      try {
        if (type === "date")
          valid = valid && fullPattern("\\d{4}-\\d{2}-\\d{2}").test(String(value)) && Temporal.PlainDate.from(String(value)).toString() === value;
        else if (type === "datetime") {
          valid = valid && fullPattern("\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d+)?)?(?:Z|[+-]\\d{2}:\\d{2})?").test(String(value));
          if (valid && !/(?:Z|[+-]\d{2}:\d{2})$/u.test(String(value))) {
            // A real date and time that the timezone skips or repeats breaks its own rule.
            const floating = Temporal.PlainDateTime.from(String(value));
            const [earlier, later] = (["earlier", "later"] as const).map((disambiguation) => floating.toZonedDateTime(timezone, { disambiguation }));
            if (!earlier!.equals(later!)) return fail("FDR-283", "is in a daylight-saving gap or overlap and needs an offset");
          }
          datetimeInstant(String(value), timezone);
        } else {
          const patterns: Record<string, string> = {
            "hh:mm": "(?:[01]\\d|2[0-3]):[0-5]\\d",
            "hh:mm:ss": "(?:[01]\\d|2[0-3]):[0-5]\\d:[0-5]\\d",
            "hh:mm:ss.sss": "(?:[01]\\d|2[0-3]):[0-5]\\d:[0-5]\\d\\.\\d{3}",
          };
          valid = valid && !!patterns[definition.format ?? ""] && fullPattern(patterns[definition.format ?? ""]!).test(String(value));
        }
      } catch {
        valid = false;
      }
      break;
    }
    case "any":
      valid = value !== undefined;
      break;
    default:
      return fail("FDR-7", "has an unknown type");
  }
  if (!valid) return fail(rules[type], `must satisfy the ${type} value contract`);
  if (type === "list" && definition.items) {
    const failures = new Map<string, FieldFailure>();
    for (const item of value as unknown[])
      for (const failure of valueFailures(item, definition.items, timezone, vocabularies, context)) {
        const field = failure.path.join(".");
        if (!failures.has(field)) failures.set(field, failure);
      }
    if (failures.size) return [...failures.values()];
  }
  if (type === "object") {
    const failures: FieldFailure[] = [];
    for (const [name, child] of Object.entries(definition.fields ?? {})) {
      const object = value as Record<string, unknown>;
      if (template && !Object.hasOwn(object, name)) continue;
      const effective = Object.hasOwn(object, name)
        ? object[name]
        : Object.hasOwn(child, "default_value")
          ? child.default_value
          : child.nullable
            ? null
            : undefined;
      if (effective === undefined) failures.push({ rule: "MN-98", message: "has no conforming effective value", path: [name] });
      else for (const failure of valueFailures(effective, child, timezone, vocabularies, context)) failures.push({ ...failure, path: [name, ...failure.path] });
    }
    if (failures.length) return failures;
    if (definition.not_empty && Object.keys(value as object).length === 0) return fail("FDR-171", "must not be empty");
  }
  if (definition.not_blank && !/\S/u.test(String(value))) return fail("FDR-176", "must not be blank");
  if (definition.format === "slug" && !fullPattern("[a-z0-9]+(?:-[a-z0-9]+)*").test(String(value))) return fail("FDR-139", "must use slug format");
  if (definition.format === "uri") {
    if (!hasUriScheme(String(value)) || !isUriReference(String(value))) {
      return fail("FDR-140", "must have a URI scheme and valid RFC 3986 syntax");
    }
  }
  if (definition.format === "note_link" && context !== "managed_note") {
    const link = parseNoteLink(String(value));
    if (!link || link.embed) return fail("FDR-142", "must be one non-embed internal note link");
  }
  if (definition.regex && !fullPattern(definition.regex).test(String(value).normalize("NFC")))
    return fail("FDR-181", "does not match the declared regular expression");
  const measured = type === "text" || type === "link" ? [...String(value).normalize("NFC")].length : Array.isArray(value) ? value.length : value;
  const temporal = ["date", "time", "datetime"].includes(type);
  if (
    definition.min !== undefined &&
    (temporal ? compareFieldValues(value, definition.min, definition, timezone) < 0 : compareNumbers(measured, definition.min) < 0)
  )
    return fail(boundRule(type, "min"), "is below the minimum");
  if (
    definition.max !== undefined &&
    (temporal ? compareFieldValues(value, definition.max, definition, timezone) > 0 : compareNumbers(measured, definition.max) > 0)
  )
    return fail(boundRule(type, "max"), "exceeds the maximum");
  const vocabulary = definition.allowed_values_from ? vocabularies[definition.allowed_values_from]?.values : undefined;
  if (definition.allowed_values_from && !vocabulary) return fail("FDR-205", "references an unknown vocabulary");
  const allowed = definition.allowed_values ?? vocabulary;
  if (allowed) {
    const candidates = type === "list" || type === "tags" ? (value as unknown[]) : [value];
    const wrong = candidates.find(
      (candidate) =>
        !(template && type === "list" && isTemplatePlaceholder(candidate, definition.items!)) &&
        !allowed.some((entry) =>
          type === "tags"
            ? String(candidate).normalize("NFC") === String(entry).normalize("NFC") ||
              String(candidate)
                .normalize("NFC")
                .startsWith(`${String(entry).normalize("NFC")}/`)
            : equalFieldValues(candidate, entry, type === "list" ? definition.items! : definition, timezone),
        ),
    );
    if (wrong !== undefined)
      return fail(
        type === "list" ? "FDR-200" : type === "tags" ? "FDR-209" : "FDR-198",
        `${type === "list" || type === "tags" ? "contains" : "is"} ${shown(wrong)}; allowed: ${listed(allowed)}`,
      );
  }
  if (Object.hasOwn(definition, "const_value") && !equalFieldValues(value, definition.const_value, definition, timezone))
    return fail("FDR-213", "does not equal const_value");
  return [];
}
