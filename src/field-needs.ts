import { asRead } from "./exact-integers";
import type { FieldDefinition, Vocabularies } from "./field-values";
import { isDerived, nestedValue } from "./writer-values";
import type { ValidationResult } from "./types";

/** What a value must meet, in the words of the schema. For a list, `min` and `max` count its items. */
export interface FieldHints {
  type: string;
  label?: string;
  description?: string;
  format?: string;
  regex?: string;
  min?: number | string;
  max?: number | string;
  not_blank?: boolean;
  not_empty?: boolean;
  const_value?: unknown;
  /** The values that the schema or its vocabulary allows. */
  allowed_values?: unknown[];
  allowed_values_from?: string;
  targets?: string[];
  /** The bounds of each item of a list. */
  items?: Pick<FieldHints, "min" | "max">;
  /** The fields of an object, or of each object in a list. */
  fields?: ChildNeed[];
}
export interface ChildNeed extends FieldHints {
  field: string;
  required: boolean;
}
export interface FieldNeed extends FieldHints {
  field: string;
  /** False for an input that can stay without a value (NTS-197). */
  required: boolean;
  /** A condition of the type wants the field without a value. */
  must_be_empty?: boolean;
  /** Whether the type names the field among the values to ask for (NTS-194). */
  input: boolean;
  /** Why the note cannot be without it, or what is wrong with the value that it got. */
  rule?: string;
  message?: string;
}

/** The object without the keys that have no value. */
export const present = <T extends object>(values: T) => Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as T;

/** What a person or an agent must know about a field to give it a value. */
export function hintsOf(definition: FieldDefinition, vocabularies: Vocabularies = {}): FieldHints {
  const { label, description, min, max, not_empty } = definition as FieldDefinition & { label?: string; description?: string };
  const items = definition.type === "list" ? definition.items : undefined;
  const { format, regex, not_blank, const_value, allowed_values_from, targets, fields } = items ?? definition;
  const { allowed_values = allowed_values_from === undefined ? undefined : vocabularies[allowed_values_from]?.values } = items ?? definition;
  const bounds = items && (items.min !== undefined || items.max !== undefined) ? present({ min: items.min, max: items.max }) : undefined;
  const children =
    fields &&
    Object.entries(fields).map(([field, child]) => {
      const optional = child.nullable === true || Object.hasOwn(child, "default_value") || !!child.generated || isDerived(child);
      return { field, required: !optional, ...hintsOf(child, vocabularies) };
    });
  return present({
    type: items ? `list of ${items.type}` : definition.type,
    label,
    description,
    format,
    regex,
    min,
    max,
    not_blank,
    not_empty,
    const_value,
    allowed_values,
    allowed_values_from,
    targets,
    items: bounds,
    fields: children,
  });
}

export const mustBeEmpty = ({ rule_id, code }: ValidationResult): boolean => rule_id === "NTS-90" && code === "invalid_field_value";

/** The message of an error on a field, for the caller who gave the values, or did not. */
export function explained(error: ValidationResult, given: Record<string, unknown>, fields: Record<string, FieldDefinition>): string {
  const { field, rule_id, message } = error;
  if (mustBeEmpty(error)) return `${field} must have no value here, because of a condition of the type`;
  const path = field?.split(".") ?? [];
  if (!path.length) return message;
  const value = nestedValue(given, path);
  // The plan writes null for a value that nobody gave, and an item of a list has no path of its own.
  const inItem = path.some((_, index) => Array.isArray(nestedValue(given, path.slice(0, index))));
  if (value === undefined && !inItem && ["MN-98", "MN-99"].includes(rule_id)) return `${field} needs a value`;
  const definition = path.reduce<FieldDefinition | undefined>((own, name) => (own?.items ?? own)?.fields?.[name], { type: "object", fields });
  const link = (definition?.items ?? definition)?.type === "link" ? unquotedLink(asRead(value)) : undefined;
  return link === undefined ? message : `${message}. Put quotes around the link: ${JSON.stringify(link)}`;
}

/** YAML reads `[[Note]]` without quotes as a list in a list. */
function unquotedLink(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  const [inner] = value;
  const single = value.length === 1 && Array.isArray(inner) && inner.length > 0 && inner.every((item) => item !== null && typeof item !== "object");
  return single ? `[[${inner.join(", ")}]]` : value.map(unquotedLink).find((link) => link !== undefined);
}
