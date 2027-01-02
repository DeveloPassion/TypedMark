import { InputError } from "./errors";
import type { FieldDefinition, ValueFailure } from "./field-values";
import type { ValidationReport, ValidationResult } from "./types";
import type { FieldOrigin, SchemaIssue, SchemaSource } from "./reuse";
import type { Translation, TranslationFailure } from "./translations";
import type { TabularSource } from "./views";
type Data = Record<string, any>;

export interface CollectionNote {
  path: string;
  stored: Data;
  /** The stored values as JSON shows them: with a text for each number that would have other digits there, when there can be one. */
  exact?: Data;
  body: string;
  /** The digest of the file as the model read it, on each document. */
  digest?: string;
  /** The 1-based file line the body starts on. */
  bodyLine?: number;
  candidates?: string[];
  hasFrontmatter?: boolean;
  frontmatterValid?: boolean;
}
export interface ManagedNote extends CollectionNote {
  noteType: string;
  values: Data;
  fields: Record<string, FieldDefinition>;
  problems: ValidationResult[];
}
/**
 * What the evaluation of one expansion found, whatever severity its findings have. A
 * materialized `once` has none, because nothing reads its source again (RHT-158).
 */
export interface ExpansionState {
  path: string;
  /** The id; empty when the descriptor has none that can be used. */
  expansion: string;
  mode: string;
  /** Not filled yet, in the note that a writer creates. */
  pending: boolean;
  source: Data;
  /** The text that the region must have, with line feeds. */
  expected?: string;
  /** The region has another text, or none yet. */
  stale?: boolean;
  /** Why there is no such text. `unavailable`: this tool lacks a contract that the source needs. */
  failure?: ValueFailure & { unavailable: boolean };
}
/** The note whose pending expansions a writer fills, and the instant that `now` gives there (RHT-151, RHT-174). */
export interface ExpansionFill {
  path: string;
  instant: string;
}
/** A change that is not written yet, by normalized path. */
export interface PlannedFiles {
  content: ReadonlyMap<string, Uint8Array>;
  removed: ReadonlySet<string>;
  /** Files that move as they are, old path to new path. */
  moved: ReadonlyMap<string, string>;
  /** Folders that change their case, with everything in them. */
  folders: ReadonlyArray<{ from: string; to: string }>;
}
export interface CollectionModel {
  report: ValidationReport;
  config: Data;
  schemas: Map<string, Data>;
  documents: CollectionNote[];
  notes: ManagedNote[];
  assets: Set<string>;
  // Association availability is independent of diagnostic severity/suppression.
  associationIssue?: string;
  configurationIssue?: string;
  // Root-version availability survives diagnostic suppression.
  unsupportedConfigurationVersion?: string;
  schemaIssues?: Map<string, SchemaIssue>;
  schemaSources?: Map<string, SchemaSource[]>;
  fieldOrigins?: Map<string, Record<string, FieldOrigin>>;
  /** The property sets as they are in their files, also those that cannot be used. Empty when their contract is not evaluated. */
  propertySets?: Map<string, Data>;
  expansions?: ExpansionState[];
  /** The datasets and saved views, as `dataset:<id>` and `view:<id>`, also those that cannot be used. */
  tables?: Map<string, TabularSource>;
  /** The translation files that a display can use, and why it cannot use the others; absent when their contract is not evaluated (TRN-17). */
  translations?: { artifacts: Translation[]; failures: TranslationFailure[] };
}

export const CORE_FIELDS: Record<string, Data> = {
  note_type: { type: "text", nullable: false },
  // Null models the no-identifier fallback; an explicitly stored null is invalid.
  id: { type: "text", format: "slug", nullable: true },
  deleted: { type: "checkbox", nullable: false, default_value: false },
  archived: { type: "checkbox", nullable: false, default_value: false },
  aliases: { type: "list", items: { type: "text" }, nullable: false, default_value: [] },
  tags: { type: "tags", nullable: false, default_value: [] },
  title: { type: "text", nullable: true },
  description: { type: "text", nullable: true },
  created_at: { type: "datetime", nullable: true, generated: "now" },
  updated_at: { type: "datetime", nullable: true, generated: "now_on_write" },
};

export function noteFieldDefinitions(schema: Data): Record<string, FieldDefinition> {
  const fields: Record<string, FieldDefinition> = {};
  for (const [name, definition] of Object.entries(CORE_FIELDS)) fields[name] = { ...definition, ...(schema.frontmatter?.[name] ?? {}) };
  for (const [name, definition] of Object.entries(schema.frontmatter ?? {})) fields[name] = { ...(fields[name] ?? {}), ...(definition as Data) };
  return fields;
}

// These intrinsic alias constraints remain in force when a schema customizes
// the list or supplies a default; they are not replaceable field declarations.
export function aliasValueFailure(value: unknown): ValueFailure | undefined {
  if (!Array.isArray(value) || !value.every((alias) => typeof alias === "string")) return undefined;
  const normalized = value.map((alias) => alias.normalize("NFC"));
  if (normalized.some((alias) => alias.length === 0) || new Set(normalized).size !== normalized.length) {
    return { rule: "MN-35", message: "aliases must contain unique non-empty text values" };
  }
  if (normalized.some((alias) => /[/\\#^|\r\n]/u.test(alias)))
    return { rule: "MN-82", message: "aliases cannot contain path separators, link metacharacters, or line breaks" };
}

/** Why typedmark.md cannot be used. */
function brokenConfiguration({ configurationIssue: issue, report }: CollectionModel): { rule_id?: string; message: string } | undefined {
  if (!issue) return undefined;
  const rule_id = report.results.find(({ path, message }) => path === "typedmark.md" && message === issue)?.rule_id;
  return { rule_id, message: `typedmark.md cannot be used: ${issue}` };
}

/** Without its configuration, a collection has no types and no notes, and an empty answer would hide that. */
export function refuseConfiguration(model: CollectionModel): void {
  const broken = brokenConfiguration(model);
  if (broken) throw new InputError(broken.message, { rule_id: broken.rule_id });
}

/** The same reason for a plan, which would say that a note or a type is missing. `rule` is the one of the plan, for a reason without its own. */
export function configurationIssues(model: CollectionModel, rule: string): Array<{ rule: string; message: string }> {
  const broken = brokenConfiguration(model);
  if (broken) return [{ rule: broken.rule_id ?? rule, message: broken.message }];
  return model.associationIssue ? [{ rule, message: `The notes of the collection cannot be read: ${model.associationIssue}` }] : [];
}
