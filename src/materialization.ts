import { Temporal } from "@js-temporal/polyfill";
import { bytesToHex } from "@noble/hashes/utils.js";
import { InputError } from "./errors";
import { markerArchived } from "./archive-markers";
import { noteFieldDefinitions, type ManagedNote } from "./collection-model";
import { digitsOfInteger, integerOf, type Integer } from "./exact-reading";
import { equalFieldValues, expandObjectDefaults, isInteger, isMapping, isTemplatePlaceholder, validateFieldValue, type FieldDefinition } from "./field-values";
import { titleFallback } from "./storage";
import { mandatoryTags, type TemplateContext, type TemplateSchema } from "./templates";

export interface StarterInput {
  noteType: string;
  path: string;
  starter: { data: Record<string, unknown>; body: string };
  values?: Record<string, unknown>;
}
export interface MaterializationRuntime {
  instant(): string;
  uuid(): string;
}
/** A random UUID of version 4. `crypto.randomUUID` is not in each web view: a page without a secure address has only this. */
function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  return bytesToHex(bytes).replace(/^(.{8})(.{4})(.{4})(.{4})/u, "$1-$2-$3-$4-");
}
export const SYSTEM_RUNTIME: MaterializationRuntime = { instant: () => Temporal.Now.instant().toString(), uuid: randomId };
export class MaterializationError extends InputError {
  constructor(
    readonly rule: string,
    message: string,
  ) {
    super(`${rule}: ${message}`, { rule_id: rule });
  }
}

/**
 * The effective values of a note that is not in a collection yet, without the title that comes
 * from its name: a stored value, else a marker, the default, or null.
 */
export function starterValues(
  config: TemplateContext,
  note: { noteType: string; path: string; data: Record<string, unknown> },
  fields: Record<string, FieldDefinition>,
): Record<string, unknown> {
  const values: Record<string, unknown> = Object.create(null);
  const archived = markerArchived(config, note.path, note.data);
  const fallback = (field: string, definition: FieldDefinition) => {
    if (field === "archived" && archived !== undefined) return archived;
    if (Object.hasOwn(definition, "default_value")) return definition.default_value;
    return field === "note_type" ? note.noteType : definition.nullable ? null : undefined;
  };
  for (const [field, definition] of Object.entries(fields)) {
    const value = Object.hasOwn(note.data, field) ? note.data[field] : fallback(field, definition);
    if (value !== undefined) values[field] = expandObjectDefaults(value, definition);
  }
  return values;
}

/**
 * Materialize one import batch, or one new note of a collection that has the notes `held`.
 * With them, a generated value differs from each value that they hold (FDR-75), a sequence goes
 * on after them (FDR-73), and a given time stays (ER-28). Read-only validators never call this.
 */
export function materializeStarters(
  inputs: readonly StarterInput[],
  schemas: ReadonlyMap<string, TemplateSchema>,
  config: TemplateContext,
  runtime: MaterializationRuntime = SYSTEM_RUNTIME,
  held?: readonly ManagedNote[],
): Array<{ noteType: string; path: string; data: Record<string, unknown>; body: string }> {
  const timezone = config.timezone ?? "UTC";
  const global = new Set([JSON.stringify(["id", "text"])]),
    local = new Set<string>();
  for (const [type, schema] of schemas) {
    if (schema.abstract) continue;
    for (const [field, definition] of Object.entries(noteFieldDefinitions(schema))) {
      if (definition.unique === "collection") global.add(JSON.stringify([field, definition.type]));
      else if (definition.unique) local.add(JSON.stringify([type, field, definition.type]));
    }
  }
  const scope = (type: string, field: string, definition: FieldDefinition) =>
    global.has(JSON.stringify([field, definition.type]))
      ? JSON.stringify([null, field, definition.type])
      : local.has(JSON.stringify([type, field, definition.type]))
        ? JSON.stringify([type, field, definition.type])
        : undefined;
  const occupied = new Map<string, unknown[]>();
  const jobs: Array<{ type: string; field: string; definition: FieldDefinition; set(value: unknown): void }> = [];
  const result = inputs.map((input) => {
    const schema = schemas.get(input.noteType);
    if (!schema || schema.abstract) throw new MaterializationError("SCE-17", `Unknown or abstract scaffold type ${input.noteType}`);
    const supplied = input.values ?? {},
      fields = noteFieldDefinitions(schema);
    if (Object.hasOwn(supplied, "note_type") && supplied.note_type !== input.noteType)
      throw new MaterializationError("MN-40", "Supplied note_type differs from the scaffold target");
    const data: Record<string, unknown> = Object.create(null);
    // Supplied and default values the title's name-part fallback can resolve affixes from (NTS-192).
    const known = () =>
      Object.fromEntries(
        Object.entries(fields).flatMap(([name, definition]) =>
          Object.hasOwn(supplied, name) ? [[name, supplied[name]]] : Object.hasOwn(definition, "default_value") ? [[name, definition.default_value]] : [],
        ),
      );
    const fill = (value: unknown, definition: FieldDefinition, explicit: boolean, present: boolean, field: string, set: (value: unknown) => void): void => {
      const placeholder = !explicit && isTemplatePlaceholder(value, definition);
      if (definition.generated && (!present || placeholder || (definition.generated === "now_on_write" && value !== null && !(held && explicit)))) {
        jobs.push({ type: input.noteType, field, definition, set });
        return;
      }
      if (!present || placeholder) {
        if (Object.hasOwn(definition, "default_value")) {
          value = structuredClone(definition.default_value);
          // Values inside a declared default are concrete, not template holes.
          explicit = true;
        } else if (field === "title") value = titleFallback(schema.storage, input.path, known(), fields, timezone);
        else if (field === "id" && definition.nullable) return;
        else if (!present) value = null;
      }
      if (definition.type === "object" && isMapping(value)) {
        const object = value as Record<string, unknown>,
          next: Record<string, unknown> = Object.create(null);
        for (const name of new Set([...Object.keys(object), ...Object.keys(definition.fields ?? {})])) {
          const child = definition.fields?.[name];
          if (!child) next[name] = structuredClone(object[name]);
          else
            fill(object[name], child, explicit && Object.hasOwn(object, name), Object.hasOwn(object, name), `${field}.${name}`, (filled) => {
              next[name] = filled;
            });
        }
        value = next;
      } else if (definition.type === "list" && definition.items && Array.isArray(value)) {
        const next: unknown[] = [];
        value.forEach((item, index) =>
          fill(item, definition.items!, explicit, true, `${field}.${index}`, (filled) => {
            next[index] = filled;
          }),
        );
        value = next;
      } else value = structuredClone(value);
      set(value);
    };
    for (const field of new Set([...Object.keys(schema.frontmatter ?? {}), ...Object.keys(input.starter.data), ...Object.keys(supplied)])) {
      const explicit = Object.hasOwn(supplied, field),
        source = explicit ? supplied : input.starter.data;
      const definition = Object.hasOwn(fields, field) ? fields[field] : undefined;
      if (!definition) data[field] = structuredClone(source[field]);
      else
        fill(source[field], definition, explicit, Object.hasOwn(source, field), field, (value) => {
          data[field] = value;
        });
    }
    data.note_type = input.noteType;
    const tags = mandatoryTags(schema, config);
    if (tags.length && !Object.hasOwn(data, "tags")) data.tags = [];
    if (Array.isArray(data.tags)) {
      const seen = new Set(data.tags.filter((tag) => typeof tag === "string").map((tag) => tag.normalize("NFC")));
      for (const tag of tags)
        if (!seen.has(tag.normalize("NFC"))) {
          data.tags.push(tag);
          seen.add(tag.normalize("NFC"));
        }
    }
    return { noteType: input.noteType, path: input.path, data, body: input.starter.body };
  });
  const reserve = (type: string, field: string, definition: FieldDefinition | undefined, value: unknown) => {
    if (!definition || value === null || value === undefined) return;
    const key = scope(type, field, definition);
    if (!key || validateFieldValue(value, definition, timezone, config.vocabularies)) return;
    const values = occupied.get(key);
    if (values) values.push(value);
    else occupied.set(key, [value]);
  };
  // Reserve all concrete inputs/defaults before any generator runs, including
  // values from later scaffold entries and collection-wide declarations.
  for (const note of result) {
    const fields = noteFieldDefinitions(schemas.get(note.noteType)!);
    for (const [field, value] of Object.entries(note.data)) reserve(note.noteType, field, fields[field], value);
  }
  if (jobs.length)
    for (const note of held ?? []) for (const [field, value] of Object.entries(note.values)) reserve(note.noteType, field, note.fields[field], value);
  for (const job of jobs) {
    const key = scope(job.type, job.field, job.definition);
    for (let attempt = 0; ; attempt++) {
      if (attempt === 100) throw new MaterializationError("FDR-75", `Generator could not produce a unique ${job.field}`);
      const value = held && sequenceOf(job.definition) ? nextInSequence(job, held, attempt) : generate(job.definition, timezone, runtime);
      const failure = validateFieldValue(value, job.definition, timezone, config.vocabularies);
      if (failure) throw new MaterializationError("FDR-65", `Generated ${job.field} ${failure.message}`);
      if (key && occupied.get(key)?.some((previous) => equalFieldValues(previous, value, job.definition, timezone))) continue;
      reserve(job.type, job.field, job.definition, value);
      job.set(value);
      break;
    }
  }
  return result;
}

export const sequenceOf = ({ generated }: FieldDefinition) =>
  generated !== null && typeof generated === "object" && "sequence" in generated ? generated.sequence : undefined;

/** One more than the highest stored value in scope (FDR-73). A later attempt goes on from there. */
function nextInSequence(job: { type: string; field: string; definition: FieldDefinition }, held: readonly ManagedNote[], attempt: number): Integer {
  const { start = 1, scope = "note_type" } = sequenceOf(job.definition)!;
  const stored = held.filter(({ noteType }) => scope === "collection" || noteType === job.type).map((note) => note.stored[job.field]);
  const numbers = stored.filter(isInteger).map(digitsOfInteger);
  const next = numbers.length ? numbers.reduce((high, value) => (value > high ? value : high)) + 1n : BigInt(start);
  return integerOf(next + BigInt(attempt));
}

export function generate(definition: FieldDefinition, timezone: string, runtime: MaterializationRuntime = SYSTEM_RUNTIME): string {
  // https://nodejs.org/docs/latest-v22.x/api/crypto.html#cryptorandomuuidoptions
  if (definition.generated === "uuid") return runtime.uuid();
  if (definition.generated !== "now" && definition.generated !== "now_on_write")
    throw new MaterializationError("FDR-74", "This import does not implement the declared optional generator");
  // https://tc39.es/proposal-temporal/docs/zoneddatetime.html#toString
  const date = Temporal.Instant.from(runtime.instant()).toZonedDateTimeISO(timezone);
  if (definition.type === "date") return date.toPlainDate().toString();
  if (definition.type === "time")
    return date.toPlainTime().toString({
      smallestUnit: definition.format === "hh:mm" ? "minute" : definition.format === "hh:mm:ss" ? "second" : "millisecond",
      roundingMode: "trunc",
    });
  return date.toString({ calendarName: "never", timeZoneName: "never" });
}
