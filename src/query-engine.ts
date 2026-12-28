import { InputError } from "./errors";
import { noteFieldDefinitions, type CollectionModel, type ManagedNote } from "./collection-model";
import type { SchemaRegistry } from "./schema-registry";
import { schemaMessage } from "./schema-messages";
import { compareUnicodeCodePoints } from "./order";
import { buildRelationshipGraph, inspectBodyLinks, parseNoteLink, resolveNoteLink, type NoteLinkError } from "./note-links";
import { matchesNoteType } from "./reuse";
import { validateFieldDefinition } from "./field-definitions";
import { hasComputed } from "./expressions";
import { hasAuthoring } from "./authoring";
import {
  classifyConversion,
  comparisonDomain,
  compareFieldValues,
  equalFieldValues,
  fullPattern,
  validateFieldValue,
  type FieldDefinition,
} from "./field-values";
import { ITEM_PROPERTIES, taskItems, type ItemProperty, type TaskItem } from "./task-items";
import { isImplementedLine, isImplementedVersion } from "./specification-lines";
import type { RelationshipKind } from "./types";

type Row = Record<string, unknown>;
type Kind = RelationshipKind;
type Predicate =
  | { kind: "all"; predicates: Predicate[] }
  | { kind: "any"; predicates: Predicate[] }
  | { kind: "not"; predicate: Predicate }
  | { kind: "path"; operator: "equals" | "under" | "regex"; value: string }
  | { kind: "field"; field: string; operator: string; value: unknown }
  | { kind: "item"; property: ItemProperty; operator: string; value: unknown }
  | {
      kind: "relationship";
      relationship: Kind;
      direction?: "inbound" | "outbound";
      note_types?: string[];
      where?: Predicate;
      count?: { min?: number; max?: number };
      context_note?: boolean;
    };
type Source = { note_types: string[]; field: string; conversion?: "lossless" | "conditional" };
type Projection =
  | { kind: "path"; as: string }
  | { kind: "note_type"; as: string }
  | { kind: "field"; as: string; field: string }
  | { kind: "mapped_field"; as: string; definition: FieldDefinition; sources: Source[] }
  | { kind: "item"; as: string; property: ItemProperty };
export interface Descriptor {
  specification_version: string;
  note_types?: string[];
  rows?: "notes" | "items";
  include_deleted?: boolean;
  where?: Predicate;
  select: Projection[];
  order_by?: Array<{ column: string; direction?: "asc" | "desc"; nulls?: "first" | "last" }>;
  group_by?: string[];
  limit?: number;
}
interface Provenance {
  path: string;
  field: string;
  source_backed: boolean;
}
interface Cell {
  value: unknown;
  definition?: FieldDefinition;
  source: Provenance | null;
}
/** Why a note was left out: the code, rule, field and message of a validation-report result (QRY-3). */
export interface LeftOutReason {
  code: string;
  rule_id: string;
  field?: string;
  message: string;
}
export interface QueryResult {
  evaluation: "complete" | "incomplete";
  rows: Row[];
  provenance: Array<Record<string, Provenance | null>>;
  groups?: Array<{ key: unknown[]; rows: Row[] }>;
  /** Notes left out because their own model could not be resolved, in path order; absent when none (CM-619, CM-620). */
  skipped?: string[];
  /** At least one reason per skipped path, in the same order; absent when nothing was left out (QRY-3). */
  skipped_details?: Array<{ path: string; results: LeftOutReason[] }>;
  /** Notes whose frontmatter cannot be parsed and whose type cannot be known, with reasons, in path order; absent when none (QRY-5). */
  unreadable?: Array<{ path: string; results: LeftOutReason[] }>;
}
export interface QueryEvaluation {
  result: QueryResult;
  columns: Map<string, FieldDefinition[]>;
  admittedTypes: string[];
  rowDefinitions: Array<Record<string, FieldDefinition | undefined>>;
  /** The note behind each result row, in row order. */
  paths: string[];
  /** With `rows: items`, the item line behind each result row (ITM-10). */
  lines?: number[];
  /** What a column gives for a result row when its note stores the effective value of each field that it omits (CM-623, CM-625). */
  effective: (row: number, column: string) => unknown;
}
/** A descriptor's published contract, without reading notes or evaluating rows. */
export interface QueryAnalysis {
  columns: Map<string, FieldDefinition[]>;
  admittedTypes: string[];
  usedTypes: ReadonlySet<string>;
  evaluation: "complete" | "incomplete";
}
export type QueryUnavailability = { extension: string } | { specificationVersion: string; path?: string };
export class QueryError extends InputError {
  constructor(
    readonly rule_id: string,
    message: string,
    readonly unavailable?: QueryUnavailability,
  ) {
    super(`${rule_id}: ${message}`, { rule_id });
  }
}
function fail(rule: string, message: string, unavailable?: QueryUnavailability): never {
  throw new QueryError(rule, message, unavailable);
}
export const QUERY_VERSION = "0.1.0";

// The graph depends only on the model, which evaluation never changes; one build serves every query over it.
const graphs = new WeakMap<CollectionModel, ReturnType<typeof buildRelationshipGraph>>();

export function parseQuery(input: unknown, registry: SchemaRegistry): Descriptor {
  const errors = registry.validate("query.schema.json", input);
  if (errors.length) fail("CM-301", schemaMessage(registry.explain("query.schema.json", input), input));
  const query = input as Descriptor;
  if (!isImplementedLine(query.specification_version))
    fail("CM-405", "Unsupported query specification compatibility line", { specificationVersion: query.specification_version });
  return query;
}

function lookup(note: ManagedNote, path: string): { definition?: FieldDefinition; present: boolean; stored: unknown; effective: unknown } {
  const declared = definitionAt(note.fields, path);
  const segments = path.split(".");
  let fields = note.fields;
  let definition: FieldDefinition | undefined;
  let stored: unknown = note.stored;
  let effective: unknown = note.values;
  let present = true;
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index]!;
    definition = fields && Object.hasOwn(fields, segment) ? fields[segment] : undefined;
    present = present && stored !== null && typeof stored === "object" && Object.hasOwn(stored, segment);
    stored = present ? (stored as Row)[segment] : undefined;
    effective = effective !== null && typeof effective === "object" && Object.hasOwn(effective, segment) ? (effective as Row)[segment] : undefined;
    if (index < segments.length - 1 && definition) {
      if (definition.type !== "object") fail("CM-328", `Field path ${path} traverses a non-object field`);
      fields = definition.fields ?? {};
    } else fields = {};
  }
  return { definition: declared, present: !!declared && present, stored, effective };
}

export function definitionAt(fields: Record<string, FieldDefinition>, path: string): FieldDefinition | undefined {
  const segments = path.split(".");
  let definition: FieldDefinition | undefined;
  for (let index = 0; index < segments.length; index++) {
    const name = segments[index]!;
    definition = Object.hasOwn(fields, name) ? fields[name] : undefined;
    if (!definition) return undefined;
    if (index < segments.length - 1) {
      if (definition.type !== "object") fail("CM-328", `Field path ${path} traverses a non-object field`);
      fields = definition.fields ?? {};
    }
  }
  return definition;
}

const isNumeric = (value: unknown) => ["number", "bigint"].includes(typeof value);
function scalarDefinition(cell: Cell): FieldDefinition {
  if (cell.definition && cell.definition.type !== "any") return cell.definition;
  return { type: isNumeric(cell.value) ? "number" : typeof cell.value === "boolean" ? "checkbox" : "text" };
}

function equalCells(left: Cell, right: Cell, timezone: string): boolean {
  if (left.value === null || right.value === null) return left.value === right.value;
  const a = scalarDefinition(left);
  const b = scalarDefinition(right);
  return comparisonDomain(a) === comparisonDomain(b) && equalFieldValues(left.value, right.value, a, timezone);
}

function checkDefinition(definition: FieldDefinition, model: CollectionModel, target: boolean): void {
  const forbidden = ["validate_exists", "generated", "computed", "unique", "deprecated", "immutable", "default_value", "const_value", "relationship_kind"];
  if (target && forbidden.some((key) => Object.hasOwn(definition, key))) fail("CM-489", "Mapped definitions describe result values, not stored fields");
  const failure = validateFieldDefinition(definition, model.config.timezone ?? "UTC", model.config.vocabularies);
  if (failure) fail(failure.rule, failure.message);
  if (target) {
    if (definition.items) checkDefinition(definition.items, model, true);
    for (const child of Object.values(definition.fields ?? {})) checkDefinition(child, model, true);
  }
}

function checkConversion(source: FieldDefinition, target: FieldDefinition, declared?: string): void {
  const conversion = classifyConversion(source, target);
  if (conversion === "incompatible") fail("CM-488", "The mapped source and target types are incompatible");
  if (!declared && conversion !== "exact") fail("CM-484", `A ${conversion} conversion must be declared explicitly`);
  if (declared && declared !== conversion) fail("CM-483", "Declared conversion class differs from the actual conversion");
}

export function requireSchemaModel(model: CollectionModel, type: string): void {
  const issue = model.schemaIssues?.get(type);
  if (issue)
    fail(
      "CM-308",
      issue.message,
      issue.kind === "invalid"
        ? undefined
        : issue.extension
          ? { extension: issue.extension }
          : { specificationVersion: issue.specificationVersion!, path: issue.path },
    );
  const schema = model.schemas.get(type);
  if (!schema) fail("CM-311", `Unknown note type ${type}`);
  if (!isImplementedLine(schema.specification_version))
    fail("CM-308", `${type} uses an unsupported specification compatibility line`, {
      specificationVersion: String(schema.specification_version),
      path: `${model.config.metadata_directory ?? ".typedmark"}/schemas/${type}.md`.normalize("NFC"),
    });
  const needsReuse =
    model.config.default_property_sets ||
    schema.abstract ||
    schema.extends ||
    schema.property_sets ||
    schema.exclude_property_sets ||
    schema.frontmatter_remove ||
    schema.conditions;
  if (needsReuse && !model.report.evaluated_extensions["typedmark:reuse"])
    fail("CM-308", `${type} requires Reuse to construct its effective model`, { extension: "typedmark:reuse" });
  if (hasComputed(noteFieldDefinitions(schema)) && !model.report.evaluated_extensions["typedmark:expressions"])
    fail("CM-308", `${type} requires expression evaluation`, { extension: "typedmark:expressions" });
  if (hasAuthoring(noteFieldDefinitions(schema)) && !model.report.evaluated_extensions["typedmark:authoring"])
    fail("CM-308", `${type} requires Authoring`, { extension: "typedmark:authoring" });
}

export function evaluateQuery(model: CollectionModel, query: Descriptor): QueryResult {
  return evaluateQueryWithColumns(model, query).result;
}

export function analyzeQuery(model: CollectionModel, query: Descriptor): QueryAnalysis {
  if (model.configurationIssue)
    fail(
      "CM-308",
      model.configurationIssue,
      model.unsupportedConfigurationVersion ? { specificationVersion: model.unsupportedConfigurationVersion, path: "typedmark.md" } : undefined,
    );
  const invalid = model.report.results.find(
    (result) =>
      result.severity === "error" &&
      result.path === "typedmark.md" &&
      // The configuration is resolved when only a concrete type is absent; no type is then admitted.
      result.rule_id !== "FND-76" &&
      ["invalid_collection_configuration", "unsupported_specification_version"].includes(result.code),
  );
  if (invalid)
    fail(
      "CM-308",
      invalid.message,
      invalid.code === "unsupported_specification_version"
        ? { specificationVersion: String(model.config.specification_version), path: invalid.path }
        : undefined,
    );
  const checkTypes = (types?: string[]) => {
    for (const type of types ?? []) requireSchemaModel(model, type);
  };
  const matchesType = (type: string, requested: string) => matchesNoteType(model.schemas, type, requested);
  const admitted = (type: string, types?: string[]) => !types || types.some((requested) => matchesType(type, requested));
  const admittedSchemas = (types?: string[]) => [...model.schemas].filter(([type, schema]) => !schema.abstract && admitted(type, types)).map(([type]) => type);
  const items = query.rows === "items";
  // Item predicates read the row's item, so they need item rows and cannot apply to related notes (ITM-14).
  const checkPredicate = (predicate: Predicate, scope: string[], itemScope = items): void => {
    if (predicate.kind === "all" || predicate.kind === "any") predicate.predicates.forEach((child) => checkPredicate(child, scope, itemScope));
    else if (predicate.kind === "not") checkPredicate(predicate.predicate, scope, itemScope);
    else if (predicate.kind === "relationship") {
      checkTypes(predicate.note_types);
      if ((predicate.count?.min ?? 0) > (predicate.count?.max ?? Infinity)) fail("CM-356", "Relationship minimum exceeds maximum");
      if (predicate.where) checkPredicate(predicate.where, admittedSchemas(predicate.note_types), false);
    } else if (predicate.kind === "item") {
      if (!itemScope) fail("ITM-14", "An item predicate needs a query with rows: items");
      const definition = ITEM_PROPERTIES[predicate.property];
      // Item properties compare as fields of their fixed types (ITM-15, ITM-16).
      // links take containment of note paths, and every other property the scalar operators (ITM-16).
      const containment = predicate.operator === "contains_any" || predicate.operator === "contains_all";
      if (containment !== (predicate.property === "links")) fail("ITM-16", `${predicate.operator} does not apply to the ${predicate.property} property`);
      if (containment) {
        if (!Array.isArray(predicate.value) || !predicate.value.length || predicate.value.some((path) => typeof path !== "string" || !path.endsWith(".md")))
          fail("ITM-16", `${predicate.operator} on links needs a non-empty list of note paths`);
      } else if (predicate.operator === "regex") {
        if (definition.type !== "text") fail("ITM-16", `regex does not apply to the ${predicate.property} property`);
        try {
          fullPattern(String(predicate.value));
        } catch {
          fail("CM-339", "Invalid Unicode regular expression");
        }
      } else if (validateFieldValue(predicate.value, definition, "UTC", {}) || (predicate.operator !== "equals" && predicate.value === null))
        fail("ITM-16", `${predicate.operator} or its operand is incompatible with the ${predicate.property} property`);
    } else {
      if (predicate.kind === "field")
        for (const type of scope) {
          requireSchemaModel(model, type);
          usedTypes.add(type);
          definitionAt(noteFieldDefinitions(model.schemas.get(type)!), predicate.field);
        }
      if (predicate.operator === "regex") {
        try {
          fullPattern(String(predicate.value));
        } catch {
          // CM-339 covers field predicates; a path pattern follows the common rule for patterns.
          fail(predicate.kind === "path" ? "FND-31" : "CM-339", "Invalid Unicode regular expression");
        }
      }
    }
  };
  checkTypes(query.note_types);
  const aliases = new Set<string>();
  const concreteTypes = admittedSchemas(query.note_types);
  concreteTypes.forEach((type) => requireSchemaModel(model, type));
  const usedTypes = new Set(concreteTypes);
  if (query.where) checkPredicate(query.where, concreteTypes);
  const typeFields = new Map(concreteTypes.map((type) => [type, noteFieldDefinitions(model.schemas.get(type)!)]));
  const columnDefinitions = new Map<string, FieldDefinition[]>();
  for (const column of query.select) {
    if (aliases.has(column.as)) fail("CM-361", `Duplicate projection alias ${column.as}`);
    aliases.add(column.as);
    if (column.kind === "item") {
      if (!items) fail("ITM-14", "An item projection needs a query with rows: items");
      columnDefinitions.set(column.as, [ITEM_PROPERTIES[column.property]]);
      continue;
    }
    columnDefinitions.set(
      column.as,
      column.kind === "mapped_field"
        ? [column.definition]
        : column.kind === "field"
          ? [...typeFields.values()].map((fields) => definitionAt(fields, column.field)).filter((field): field is FieldDefinition => !!field)
          : [{ type: "text" }],
    );
    if (column.kind !== "mapped_field") continue;
    checkDefinition(column.definition, model, true);
    column.sources.forEach((source) => checkTypes(source.note_types));
    for (const type of concreteTypes) {
      const matching = column.sources.filter((source) => admitted(type, source.note_types));
      if (matching.length > 1) fail("CM-480", `Mapped sources overlap for ${type}`);
    }
    for (const mapping of column.sources) {
      for (const [type, schema] of model.schemas) {
        if (schema.abstract || !admitted(type, mapping.note_types)) continue;
        usedTypes.add(type);
        const definition = definitionAt(noteFieldDefinitions(schema), mapping.field);
        if (!definition) fail("CM-481", `Mapped source ${type}.${mapping.field} is undeclared`);
        checkDefinition(definition, model, false);
        checkConversion(definition, column.definition, mapping.conversion);
      }
    }
  }
  const ordered = new Set<string>();
  for (const order of query.order_by ?? []) {
    if (!aliases.has(order.column)) fail("CM-369", `Unknown ordered column ${order.column}`);
    if (ordered.has(order.column)) fail("CM-368", `Duplicate ordered column ${order.column}`);
    if (columnDefinitions.get(order.column)?.some((definition) => ["list", "tags", "object"].includes(definition.type))) {
      fail("CM-374", `Column ${order.column} is not scalar`);
    }
    ordered.add(order.column);
  }
  for (const name of query.group_by ?? []) if (!aliases.has(name)) fail("CM-380", `Unknown grouped column ${name}`);

  return { columns: columnDefinitions, admittedTypes: concreteTypes, usedTypes, evaluation: queryCompleteness(model, query, usedTypes) };
}

/** The code and rule that explain a link failure; an uninterpreted schema is not an invalid link. */
function linkRule(failure: NoteLinkError, model: CollectionModel): { code: string; rule_id: string } {
  if (failure.schemaIssue?.kind === "unavailable")
    return failure.schemaIssue.extension
      ? model.report.required_extensions[failure.schemaIssue.extension]
        ? { code: "unsupported_extension", rule_id: "EXT-19" }
        : { code: "invalid_extension_declaration", rule_id: "EXT-16" }
      : { code: "unsupported_specification_version", rule_id: "FND-92" };
  return { code: failure.rule_id.startsWith("FDR-") ? "invalid_field_value" : "invalid_note_link", rule_id: failure.rule_id };
}

function queryCompleteness(model: CollectionModel, query: Descriptor, usedTypes: ReadonlySet<string>): "complete" | "incomplete" {
  return isImplementedVersion(query.specification_version) &&
    isImplementedVersion(model.config.specification_version) &&
    [...usedTypes].every(
      (type) =>
        isImplementedVersion(model.schemas.get(type)?.specification_version) &&
        (model.schemaSources?.get(type) ?? []).every((source) => isImplementedVersion(source.version)),
    )
    ? "complete"
    : "incomplete";
}

/** Whether a descriptor binds to the note containing its expansion (CM-573). */
export function usesContextNote(query: Descriptor): boolean {
  const uses = (predicate: Predicate | undefined): boolean =>
    !!predicate &&
    (predicate.kind === "all" || predicate.kind === "any"
      ? predicate.predicates.some(uses)
      : predicate.kind === "not"
        ? uses(predicate.predicate)
        : predicate.kind === "relationship" && (predicate.context_note === true || uses(predicate.where)));
  return uses(query.where);
}

/** A storage folder pattern as a regular expression: literal text, and each placeholder matching any non-empty text (QRY-7). */
export function folderRegex(pattern: string): string {
  return pattern
    .split(/(\{[^{}]*\})/u)
    .map((part) => (/^\{[^{}]*\}$/u.test(part) ? ".+" : part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")))
    .join("");
}

/** `contextNote` is the managed note containing the evaluating expansion; elsewhere there is none (CM-574, CM-575). */
export function evaluateQueryWithColumns(model: CollectionModel, query: Descriptor, contextNote?: string): QueryEvaluation {
  const analysis = analyzeQuery(model, query);
  if (model.associationIssue) fail("CM-308", model.associationIssue);
  const timezone = model.config.timezone ?? "UTC";
  const matchesType = (type: string, requested: string) => matchesNoteType(model.schemas, type, requested);
  const admitted = (type: string, types?: string[]) => !types || types.some((requested) => matchesType(type, requested));
  const usedTypes = new Set(analysis.usedTypes);
  const modeledPaths = new Set(model.notes.map((note) => note.path));
  // A note that cannot provide its own model is left out and reported, not fatal (CM-619, CM-620).
  const skipped = new Map<string, LeftOutReason[]>();
  const leaveOut = (path: string, reason: LeftOutReason | LeftOutReason[]): void => {
    const known = skipped.get(path) ?? [];
    for (const candidate of Array.isArray(reason) ? reason : [reason]) {
      if (!known.some((r) => r.code === candidate.code && r.rule_id === candidate.rule_id && r.field === candidate.field && r.message === candidate.message))
        known.push(candidate);
    }
    skipped.set(path, known);
  };
  const reasonOf = (result: { code: string; rule_id: string; field?: string; message: string }): LeftOutReason => ({
    code: result.code,
    rule_id: result.rule_id,
    ...(result.field ? { field: result.field } : {}),
    message: result.message,
  });
  const linkReason = (failure: NoteLinkError): LeftOutReason => ({
    ...linkRule(failure, model),
    ...(failure.field ? { field: failure.field } : {}),
    // The error message starts with its rule ID; the reason carries the rule separately.
    message: failure.message.replace(`${failure.rule_id}: `, ""),
  });
  // Error findings first; a severity lowered to warn or info keeps its finding as the reason (QRY-3).
  const documentReasons = (path: string): LeftOutReason[] => {
    const atPath = model.report.results.filter((result) => result.path === path);
    const errors = atPath.filter((result) => result.severity === "error");
    return (errors.length ? errors : atPath.filter((result) => ["invalid_note_frontmatter", "invalid_note_type_mapping"].includes(result.code))).map(reasonOf);
  };
  // Unparseable frontmatter that no mapping types without it: the note has no type, so it is reported apart (QRY-5),
  // but only where an admitted concrete type stores notes (QRY-7).
  const storageFolders = [...model.schemas]
    .filter(([type, schema]) => !schema.abstract && admitted(type, query.note_types))
    .flatMap(([, schema]) => (schema.storage ? [schema.storage.folder_pattern, schema.storage.archive?.folder_pattern] : [""]))
    .filter((folder): folder is string => typeof folder === "string")
    .map((folder) => (folder === "" ? /^/u : new RegExp(`^${folderRegex(folder)}/`, "u")));
  const unreadable = model.documents
    .filter(
      (document) =>
        !modeledPaths.has(document.path) &&
        document.frontmatterValid === false &&
        !document.candidates?.length &&
        storageFolders.some((folder) => folder.test(document.path)),
    )
    .map((document) => document.path)
    .sort(compareUnicodeCodePoints)
    .map((path) => {
      const reported = documentReasons(path);
      return {
        path,
        results: reported.length
          ? reported
          : [{ code: "invalid_note_frontmatter", rule_id: "MN-118", message: "The note's frontmatter could not be resolved" }],
      };
    });
  for (const document of model.documents) {
    if (
      !modeledPaths.has(document.path) &&
      document.candidates?.some((type) => model.schemas.has(type) && !model.schemas.get(type)!.abstract && admitted(type, query.note_types))
    ) {
      const reported = documentReasons(document.path);
      leaveOut(
        document.path,
        reported.length
          ? reported
          : document.frontmatterValid === false
            ? { code: "invalid_note_frontmatter", rule_id: "MN-118", message: "The note's frontmatter could not be resolved" }
            : { code: "invalid_note_type_mapping", rule_id: "CM-114", message: "The note's type could not be resolved" },
      );
    }
  }

  let graph = graphs.get(model);
  if (!graph) graphs.set(model, (graph = buildRelationshipGraph(model, matchesType)));
  const byPath = new Map(model.notes.map((note) => [note.path, note]));
  // An unresolvable schema of an admitted type still fails the query (CM-308). A note's own values or links only leave it
  // out (CM-619), also when a link reaches a note whose schema this tool cannot interpret.
  const usable = (note: ManagedNote): boolean => {
    usedTypes.add(note.noteType);
    requireSchemaModel(model, note.noteType);
    const failures = graph.failures.get(note.path) ?? [];
    const problems = note.problems.filter((problem) => ["invalid_field_value", "missing_required_field", "missing_declared_field"].includes(problem.code));
    if (failures.length || problems.length) {
      leaveOut(note.path, [...problems.map(reasonOf), ...failures.map(linkReason)]);
      return false;
    }
    return true;
  };
  // Many notes can reach one note, and each level of relationships would ask it again (#113). The answer
  // depends on nothing else: a related note has no item (ITM-14), and an evaluation has one context note.
  const answers = new Map<Predicate, Map<string, boolean>>();
  const matchRelated = (note: ManagedNote, predicate: Predicate): boolean => {
    let known = answers.get(predicate);
    if (!known) answers.set(predicate, (known = new Map()));
    let answer = known.get(note.path);
    if (answer === undefined) known.set(note.path, (answer = match(note, predicate)));
    return answer;
  };
  const match = (note: ManagedNote, predicate: Predicate, item?: TaskItem): boolean => {
    if (predicate.kind === "all" || predicate.kind === "any") {
      const matches = predicate.predicates.map((child) => match(note, child, item));
      return predicate.kind === "all" ? matches.every(Boolean) : matches.some(Boolean);
    }
    if (predicate.kind === "not") return !match(note, predicate.predicate, item);
    if (predicate.kind === "item") {
      const value = item![predicate.property];
      const definition = ITEM_PROPERTIES[predicate.property];
      if (predicate.operator === "contains_any" || predicate.operator === "contains_all") {
        const links = value as string[];
        const found = (predicate.value as string[]).map((path) => links.includes(path.normalize("NFC")));
        return predicate.operator === "contains_any" ? found.some(Boolean) : found.every(Boolean);
      }
      if (predicate.operator === "regex") return typeof value === "string" && fullPattern(String(predicate.value)).test(value.normalize("NFC"));
      if (predicate.operator === "equals")
        return predicate.value === null ? value === null : value !== null && equalFieldValues(value, predicate.value, definition, timezone);
      if (value === null) return false;
      const compared = compareFieldValues(value, predicate.value, definition, timezone);
      if (predicate.operator === "less_than") return compared < 0;
      if (predicate.operator === "less_than_or_equal") return compared <= 0;
      return predicate.operator === "greater_than" ? compared > 0 : compared >= 0;
    }
    if (predicate.kind === "path") {
      const value = predicate.value.normalize("NFC");
      if (predicate.operator === "equals") return note.path === value;
      if (predicate.operator === "under") return note.path.startsWith(value);
      return fullPattern(predicate.value).test(note.path);
    }
    if (predicate.kind === "relationship") {
      let related: ManagedNote[];
      if (predicate.direction === "inbound") {
        // Notes whose links cannot be resolved might point here; they are left out of the traversal (CM-619).
        for (const [path, failures] of graph.failures) leaveOut(path, failures.map(linkReason));
        related = model.notes.filter((source) => graph.targets.get(source.path)?.[predicate.relationship].has(note.path));
      } else related = [...(graph.targets.get(note.path)?.[predicate.relationship] ?? [])].map((path) => byPath.get(path)!);
      if (predicate.context_note === true) related = related.filter((target) => target.path === contextNote);
      related = related.filter((target) => admitted(target.noteType, predicate.note_types));
      related = related.filter((target) => usable(target) && (!predicate.where || matchRelated(target, predicate.where)));
      const minimum = predicate.count ? (predicate.count.min ?? 0) : 1;
      return related.length >= minimum && related.length <= (predicate.count?.max ?? Infinity);
    }
    const field = lookup(note, predicate.field);
    if (predicate.operator === "exists") return field.present === predicate.value;
    const definition = field.definition;
    if (!definition) return false;
    const incompatible = () => fail("CM-345", `${predicate.operator} or its operand is incompatible with ${predicate.field}`);
    if (predicate.operator === "regex") {
      if (!["text", "link"].includes(definition.type)) incompatible();
      return typeof field.effective === "string" && fullPattern(String(predicate.value)).test(field.effective.normalize("NFC"));
    }
    if (predicate.operator === "contains_any" || predicate.operator === "contains_all") {
      if (!["list", "tags"].includes(definition.type)) incompatible();
      const item = definition.type === "tags" ? { type: "text" as const } : definition.items!;
      const operands = predicate.value as unknown[];
      for (const value of operands) {
        const check =
          definition.type === "tags"
            ? validateFieldValue([value], { type: "tags", allowed_values_from: definition.allowed_values_from }, timezone, model.config.vocabularies)
            : validateFieldValue(value, item, timezone, model.config.vocabularies);
        if (check) incompatible();
      }
      if (!Array.isArray(field.effective)) return false;
      const matches = operands.map((operand) => (field.effective as unknown[]).some((entry) => equalFieldValues(operand, entry, item, timezone)));
      return predicate.operator === "contains_any" ? matches.some(Boolean) : matches.every(Boolean);
    }
    if (validateFieldValue(predicate.value, definition, timezone, model.config.vocabularies)) incompatible();
    if (predicate.operator === "equals") return field.effective !== undefined && equalFieldValues(field.effective, predicate.value, definition, timezone);
    if (!comparisonDomain(definition) || predicate.value === null) incompatible();
    if (field.effective === null || field.effective === undefined) return false;
    const compared = compareFieldValues(field.effective, predicate.value, definition, timezone);
    switch (predicate.operator) {
      case "less_than":
        return compared < 0;
      case "less_than_or_equal":
        return compared <= 0;
      case "greater_than":
        return compared > 0;
      case "greater_than_or_equal":
        return compared >= 0;
      default:
        return incompatible();
    }
  };

  const project = (note: ManagedNote, column: Projection, item?: TaskItem): Cell => {
    if (column.kind === "item") return { value: item![column.property], definition: ITEM_PROPERTIES[column.property], source: null };
    if (column.kind === "path" || column.kind === "note_type")
      return {
        value: column.kind === "path" ? note.path : note.noteType,
        definition: { type: "text" },
        source: null,
      };
    const mapping = column.kind === "mapped_field" ? column.sources.find((source) => admitted(note.noteType, source.note_types)) : undefined;
    const path = column.kind === "field" ? column.field : mapping?.field;
    const field = path ? lookup(note, path) : undefined;
    const source = field?.definition;
    const target = column.kind === "field" ? source : column.definition;
    const value = field?.definition && field.present ? field.stored : null;
    if (column.kind === "mapped_field") {
      if (source) {
        checkConversion(source, column.definition, mapping?.conversion);
      }
      if (validateFieldValue(value, column.definition, timezone, model.config.vocabularies)) fail("CM-488", `Mapped value is incompatible with ${column.as}`);
    }
    const backed =
      !!source &&
      !!field?.present &&
      !source.generated &&
      !source.computed &&
      !source.immutable &&
      !!target &&
      classifyConversion(target, source) !== "incompatible" &&
      !validateFieldValue(value, source, timezone, model.config.vocabularies);
    return { value, definition: target, source: field?.definition && field.present && path ? { path: note.path, field: path, source_backed: backed } : null };
  };
  /** The effective value behind a projected field that the note omits; null when a mapped definition does not take it (CM-625). */
  const effectiveValue = (note: ManagedNote, column: Projection): unknown => {
    if (column.kind !== "field" && column.kind !== "mapped_field") return null;
    const path = column.kind === "field" ? column.field : column.sources.find((source) => admitted(note.noteType, source.note_types))?.field;
    const field = path === undefined ? undefined : lookup(note, path);
    if (!field?.definition || field.present) return null;
    const value = field.effective ?? null;
    return column.kind === "mapped_field" && validateFieldValue(value, column.definition, timezone, model.config.vocabularies) ? null : value;
  };
  // An item's links: managed notes its text resolves to, once each in first-appearance order (ITM-19).
  const managedPaths = new Set(model.notes.map((note) => note.path));
  const itemLinks = (source: string, text: string): string[] => {
    const paths: string[] = [];
    for (const found of inspectBodyLinks(text).links) {
      const link = parseNoteLink(found.source.raw);
      if (!link) continue;
      try {
        const resolution = resolveNoteLink(link, source, model);
        if (resolution.kind === "note" && managedPaths.has(resolution.path) && !paths.includes(resolution.path)) paths.push(resolution.path);
      } catch {
        // Ambiguous or escaping links resolve to nothing here.
      }
    }
    return paths;
  };
  // With rows: items, each admitted note contributes one row per task item before filtering (ITM-2, ITM-3).
  const entries = model.notes
    .filter((note) => (query.include_deleted || note.values.deleted !== true) && admitted(note.noteType, query.note_types))
    .flatMap((note): Array<{ note: ManagedNote; item?: TaskItem }> => {
      if (!usable(note)) return [];
      return query.rows === "items"
        ? taskItems(note.body, note.bodyLine).map((item) => ({ note, item: { ...item, links: itemLinks(note.path, item.text) } }))
        : [{ note, item: undefined }];
    })
    .filter(({ note, item }) => !query.where || match(note, query.where, item))
    .map(({ note, item }) => ({
      note,
      item,
      path: note.path,
      line: item?.line ?? 0,
      cells: Object.fromEntries(query.select.map((column) => [column.as, project(note, column, item)])),
    }));
  for (const order of query.order_by ?? []) {
    const domains = new Set(
      entries
        .filter((entry) => entry.cells[order.column]!.value !== null)
        .map((entry) => {
          const cell = entry.cells[order.column]!;
          return typeof cell.value === "object" ? undefined : comparisonDomain(scalarDefinition(cell));
        }),
    );
    if (domains.has(undefined) || domains.size > 1) fail("CM-374", `Column ${order.column} has incompatible scalar domains`);
  }
  entries.sort((left, right) => {
    for (const order of query.order_by ?? []) {
      const a = left.cells[order.column]!;
      const b = right.cells[order.column]!;
      if (a.value === null && b.value === null) continue;
      if (a.value === null || b.value === null) return (a.value === null ? 1 : -1) * (order.nulls === "first" ? -1 : 1);
      const compared = compareFieldValues(a.value, b.value, scalarDefinition(a), timezone);
      if (compared) return compared * (order.direction === "desc" ? -1 : 1);
    }
    // Item rows of one note keep line order after the path tie-breaker (ITM-17).
    return compareUnicodeCodePoints(left.path, right.path) || left.line - right.line;
  });
  const retained = entries.slice(0, Number(query.limit ?? entries.length));
  const rows = retained.map((entry) => Object.fromEntries(query.select.map((column) => [column.as, structuredClone(entry.cells[column.as]!.value)])));
  const provenance = retained.map((entry) => Object.fromEntries(query.select.map((column) => [column.as, entry.cells[column.as]!.source])));
  const result: QueryResult = { evaluation: queryCompleteness(model, query, usedTypes), rows, provenance };
  if (skipped.size) {
    result.skipped = [...skipped.keys()].sort(compareUnicodeCodePoints);
    result.skipped_details = result.skipped.map((path) => {
      // A link failure is recorded for its field and again for the body; keep the one that names the field.
      const all = skipped.get(path)!;
      const results = all.filter((r) => r.field || !all.some((o) => o.field && o.code === r.code && o.rule_id === r.rule_id && o.message === r.message));
      return { path, results };
    });
  }
  if (unreadable.length) result.unreadable = unreadable;
  if (query.group_by) {
    const groups: Array<{ key: unknown[]; rows: Row[]; cells: Cell[] }> = [];
    retained.forEach((entry, index) => {
      const cells = query.group_by!.map((name) => entry.cells[name]!);
      if (cells.some((cell) => cell.value !== null && typeof cell.value === "object")) fail("CM-402", "Grouped values must be scalar or null");
      let group = groups.find((candidate) => cells.every((cell, i) => equalCells(cell, candidate.cells[i]!, timezone)));
      if (!group) {
        group = { key: cells.map((cell) => cell.value), rows: [], cells };
        groups.push(group);
      }
      group.rows.push(rows[index]!);
    });
    result.groups = groups.map(({ key, rows }) => ({ key, rows }));
  }
  const rowDefinitions = retained.map((entry) => Object.fromEntries(query.select.map((column) => [column.as, entry.cells[column.as]!.definition])));
  return {
    result,
    columns: analysis.columns,
    admittedTypes: analysis.admittedTypes,
    rowDefinitions,
    paths: retained.map((entry) => entry.path),
    effective: (row, column) => {
      const { note, item } = retained[row]!;
      const projection = query.select.find(({ as }) => as === column)!;
      return effectiveValue(note, projection) ?? project(note, projection, item).value;
    },
    ...(query.rows === "items" ? { lines: retained.map((entry) => entry.line) } : {}),
  };
}
