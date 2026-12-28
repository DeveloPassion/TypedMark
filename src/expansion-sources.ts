import { digitsOfInteger } from "./exact-reading";
import { posix } from "node:path";
import type { CollectionModel, CollectionNote, ManagedNote } from "./collection-model";
import { mayMatch, parseNoteLink, resolveNoteLink, buildRelationshipGraph, type RelationshipGraph } from "./note-links";
import { analyzeQuery, evaluateQueryWithColumns, parseQuery, QueryError, requireSchemaModel, usesContextNote } from "./query-engine";
import { matchesNoteType } from "./reuse";
import { compareUnicodeCodePoints } from "./order";
import { isInteger, isNumber, type FieldDefinition } from "./field-values";
import type { SchemaRegistry } from "./schema-registry";
import { formatted } from "./storage";
import type { TabularSource } from "./views";
import type { RelationshipKind } from "./types";

type Data = Record<string, any>;
export class ExpansionError extends Error {
  constructor(
    readonly rule: string,
    message: string,
  ) {
    super(message);
  }
}

/** An invalid schema makes a source fail as a source (RHT-163), not as a query. */
function requireSource(model: CollectionModel, type: string): void {
  try {
    requireSchemaModel(model, type);
  } catch (error) {
    if (error instanceof QueryError && !error.unavailable) throw new ExpansionError("RHT-163", error.message);
    throw error;
  }
}

/** An integer has all of its digits (RHT-116). In a field for numbers, a value has the digits of its binary64 value, also a large integer (RHT-117). */
export function expansionValues(value: unknown, definition?: FieldDefinition): string[] {
  if (value === null || value === undefined) return [];
  const scalar = (value: unknown, definition?: FieldDefinition): string => {
    if (typeof value === "string") return value;
    if (typeof value === "boolean") return String(value);
    if (isInteger(value) && definition?.type !== "number") return String(digitsOfInteger(value));
    if (isNumber(value)) {
      if (!Number.isFinite(Number(value))) throw new ExpansionError("RHT-117", "The number is too large for a binary64 value, so it has no text");
      return String(Number(value)).replace("e+", "e");
    }
    throw new ExpansionError("RHT-120", "Expansion values must be scalars or flat non-null scalar lists");
  };
  return Array.isArray(value) ? value.map((item) => scalar(item, definition?.items)) : [scalar(value, definition)];
}

export function relationshipLink(path: string): string {
  const label = posix.basename(path, ".md").replace(/[\\\[\]]/g, "\\$&");
  const destination = [...new TextEncoder().encode(path.normalize("NFC"))]
    .map((byte) => (/[A-Za-z0-9._~/-]/.test(String.fromCharCode(byte)) ? String.fromCharCode(byte) : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`))
    .join("");
  return `[${label}](/${destination})`;
}

export function validateSourceContract(source: Data, version: string, tables: Map<string, TabularSource>): void {
  if (source.kind === "query") {
    if (source.query.specification_version !== version) throw new ExpansionError("RHT-247", "Query version differs from inherited expansion version");
    if (source.query.select.filter((column: Data) => column.as === source.column).length !== 1)
      throw new ExpansionError("RHT-249", "Source column must resolve to one query projection");
  } else if (source.kind === "dataset" || source.kind === "view") {
    const table = tables.get(`${source.kind}:${source[source.kind]}`);
    if (table && table.version !== version)
      throw new ExpansionError(source.kind === "view" ? "RHT-260" : "RHT-275", "Source and expansion specification versions differ");
  }
}

/** Validate pending references, never values: RHT-168 defers source evaluation. */
export function validatePendingSource(
  source: Data,
  version: string,
  model: CollectionModel,
  registry: SchemaRegistry,
  tables: Map<string, TabularSource>,
): boolean {
  if (source.kind === "note_field" && !parseNoteLink(source.note)) throw new ExpansionError("RHT-122", "Unsupported note-field link");
  if (source.kind === "relationship") {
    for (const type of source.target_note_types ?? []) {
      if (!model.schemas.has(type)) throw new ExpansionError("RHT-170", `Unknown relationship filter type ${type}`);
      requireSource(model, type);
    }
  }
  if (!["query", "dataset", "view"].includes(source.kind)) return true;
  const dependencies = source.kind === "query" ? ["typedmark:queries"] : ["typedmark:queries", "typedmark:views"];
  for (const extension of dependencies) {
    if (!model.report.evaluated_extensions[extension]) throw new QueryError("RHT-163", `Required source contract ${extension} is unavailable`, { extension });
  }
  if (source.kind === "query") {
    validateSourceContract(source, version, tables);
    return analyzeQuery(model, parseQuery(source.query, registry)).evaluation === "complete";
  }
  const table = tables.get(`${source.kind}:${source[source.kind]}`);
  if (!table) throw new ExpansionError(source.kind === "view" ? "RHT-259" : "RHT-274", "Unknown expansion artifact source");
  if (table.contractError) throw table.contractError;
  validateSourceContract(source, version, tables);
  if (!table.contract) throw new QueryError("CM-421", "Source artifact has no interpreted contract");
  if (!table.contract.columns.has(source.column))
    throw new ExpansionError(source.kind === "view" ? "RHT-262" : "RHT-277", "Unknown projected expansion column");
  if (source.kind === "view" && !table.presented?.has(source.column)) throw new ExpansionError("RHT-263", "Column is not presented by the view");
  return table.contract.evaluation === "complete";
}

/** Reads the sources of expansions. Only a writer has an `instant`, for the source `now` (RHT-174). */
export function expansionSources(model: CollectionModel, registry: SchemaRegistry, tables: Map<string, TabularSource>, instant?: string) {
  const notes = new Map(model.notes.map((note) => [note.path, note]));
  let graph: RelationshipGraph | undefined;
  const requireContract = (extension: string) => {
    if (!model.report.evaluated_extensions[extension]) throw new QueryError("RHT-163", `Required source contract ${extension} is unavailable`, { extension });
  };
  const fieldValues = (document: CollectionNote, field: string, rule: string): string[] => {
    const note = notes.get(document.path);
    if (note) {
      requireSource(model, note.noteType);
      if (!Object.hasOwn(note.fields, field)) throw new ExpansionError(rule, `Undeclared source field ${field}`);
    }
    return expansionValues(Object.hasOwn(document.stored, field) ? document.stored[field] : undefined, note?.fields[field]);
  };
  return (source: Data, document: CollectionNote, version: string): string[] => {
    if (source.kind === "self_field") {
      if (document.hasFrontmatter === false || document.frontmatterValid === false)
        throw new ExpansionError("RHT-169", "self_field requires valid frontmatter");
      return fieldValues(document, source.field, "RHT-171");
    }
    if (source.kind === "note_field") {
      const link = parseNoteLink(source.note);
      if (!link) throw new ExpansionError("RHT-122", "Unsupported note-field link");
      const resolved = resolveNoteLink(link, document.path, model);
      const target = resolved.kind === "note" ? notes.get(resolved.path) : undefined;
      if (!target) throw new ExpansionError("RHT-123", "note_field must resolve to one managed note");
      return fieldValues(target, source.field, "RHT-172");
    }
    if (source.kind === "file") return [source.value === "path" ? document.path : posix.basename(document.path, source.value === "stem" ? ".md" : undefined)];
    if (source.kind === "now" && instant !== undefined) return [formatted(instant, { type: "datetime" }, source.format, model.config.timezone ?? "UTC")];
    if (source.kind === "relationship") {
      const note = notes.get(document.path);
      if (!note) throw new ExpansionError("RHT-125", "Relationship sources require a managed note");
      requireSource(model, note.noteType);
      for (const type of source.target_note_types ?? []) {
        if (!model.schemas.has(type)) throw new ExpansionError("RHT-170", `Unknown relationship filter type ${type}`);
        requireSource(model, type);
      }
      graph ??= buildRelationshipGraph(model, (actual, requested) => matchesNoteType(model.schemas, actual, requested));
      // A link that resolves to nothing gives no relationship (RHT-34), so it leaves the other targets in place.
      // Only a schema that cannot be resolved hides one: the schema of a linked note, or of a note that might link here.
      const wanted = (type: string) => !source.target_note_types || mayMatch(model, type, source.target_note_types);
      const issues =
        source.direction === "inbound"
          ? model.notes.flatMap((candidate) => (wanted(candidate.noteType) && model.schemaIssues?.get(candidate.noteType)) || [])
          : (graph.failures.get(note.path) ?? []).flatMap(({ schemaIssue, relationship }) =>
              schemaIssue && relationship && relationship.kind === source.relationship && wanted(relationship.type) ? [schemaIssue] : [],
            );
      if (issues.length) {
        const issue = issues.find((issue) => issue.kind === "unavailable") ?? issues[0]!;
        if (issue.kind === "unavailable")
          throw new QueryError(
            "RHT-163",
            issue.message,
            issue.extension ? { extension: issue.extension } : { specificationVersion: issue.specificationVersion!, path: issue.path },
          );
        throw new ExpansionError("RHT-163", issue.message);
      }
      let selected: ManagedNote[] =
        source.direction === "inbound"
          ? model.notes.filter((candidate) => graph!.targets.get(candidate.path)?.[source.relationship as RelationshipKind].has(note.path))
          : [...graph.targets.get(note.path)![source.relationship as RelationshipKind]].map((path) => notes.get(path)!);
      if (source.target_note_types)
        selected = selected.filter((target) => source.target_note_types.some((type: string) => matchesNoteType(model.schemas, target.noteType, type)));
      selected.sort((a, b) => compareUnicodeCodePoints(a.path, b.path));
      return selected.flatMap((target) => {
        requireSource(model, target.noteType);
        return source.field === undefined ? [relationshipLink(target.path)] : fieldValues(target, source.field, "RHT-173");
      });
    }
    if (["query", "dataset", "view"].includes(source.kind)) {
      requireContract("typedmark:queries");
      let evaluation;
      let presented: Set<string> | undefined;
      // Only a managed containing note is a context note (CM-574).
      const context = notes.has(document.path) ? document.path : undefined;
      if (source.kind === "query") {
        if (source.query.specification_version !== version) throw new ExpansionError("RHT-247", "Query version differs from inherited expansion version");
        evaluation = evaluateQueryWithColumns(model, parseQuery(source.query, registry), context);
      } else {
        requireContract("typedmark:views");
        const table = tables.get(`${source.kind}:${source[source.kind]}`);
        if (!table) throw new ExpansionError(source.kind === "view" ? "RHT-259" : "RHT-274", "Unknown expansion artifact source");
        if (table.error) throw table.error;
        if (table.version !== version)
          throw new ExpansionError(source.kind === "view" ? "RHT-260" : "RHT-275", "Source and expansion specification versions differ");
        presented = table.presented;
        evaluation = table.query && usesContextNote(table.query) ? evaluateQueryWithColumns(model, table.query, context) : table.evaluation!;
      }
      if (!evaluation.columns.has(source.column))
        throw new ExpansionError(source.kind === "query" ? "RHT-249" : source.kind === "dataset" ? "RHT-277" : "RHT-262", "Unknown projected expansion column");
      if (source.kind === "view" && !presented?.has(source.column)) throw new ExpansionError("RHT-263", "Column is not presented by the view");
      return evaluation.result.rows.flatMap((row, index) => expansionValues(row[source.column], evaluation.rowDefinitions[index]?.[source.column]));
    }
    throw new ExpansionError("RHT-163", "Source cannot be evaluated during read-only validation");
  };
}
