import { schemaMessage } from "./schema-messages";
import { basename } from "./posix-path";
import type { CollectionFiles } from "./collection-files";
import { frontmatterFailureRule, parseMarkdown } from "./frontmatter";
import { noteFieldDefinitions, type CollectionModel } from "./collection-model";
import {
  analyzeQuery,
  definitionAt,
  evaluateQueryWithColumns,
  parseQuery,
  QueryError,
  type Descriptor,
  type QueryAnalysis,
  type QueryEvaluation,
} from "./query-engine";
import { equalFieldValues, validateFieldValue, type FieldDefinition } from "./field-values";
import type { SchemaRegistry } from "./schema-registry";
import { followsLine05, isBestEffortVersion, isImplementedLine, isImplementedVersion, isSpecificationVersion } from "./specification-lines";
import type { ValidationResult } from "./types";
import { ORDERED_TYPES } from "./automation-rules";

type Data = Record<string, any>;
interface Artifact {
  path: string;
  id: string;
  data: Data;
}
export interface TabularSource {
  path: string;
  version: string;
  /** The frontmatter of the artifact, when it can be read. */
  data?: Data;
  evaluation?: QueryEvaluation;
  contract?: QueryAnalysis;
  contractError?: QueryError;
  presented?: Set<string>;
  error?: QueryError;
  /** The evaluated descriptor, re-evaluated per containing note when it uses `context_note` (CM-574). */
  query?: Descriptor;
}
export interface ViewValidation {
  results: ValidationResult[];
  blocked: Map<string, string>;
  incomplete: boolean;
  sources: Map<string, TabularSource>;
}

/** Why no tree shows checklist items, and what to use in its place (ITM-18). */
export const ITEM_TREE = "A tree cannot show checklist items, because a parent link names a note and not an item. Use the layout table, list, or board";

/** A query of a version that this tool does not implement completely is not interpreted, also when its holder or its shape is invalid (CR-102, CM-405). */
export function newerQuery(query: unknown): boolean {
  const version = (query as Data | undefined)?.specification_version;
  return isSpecificationVersion(version) && !isImplementedVersion(version);
}

export function validateViews(files: CollectionFiles, metadata: string, model: CollectionModel, registry: SchemaRegistry): ViewValidation {
  const outcome: ViewValidation = { results: [], blocked: new Map(), incomplete: false, sources: new Map() };
  const required = model.report.required_extensions;
  const evaluated = model.report.evaluated_extensions;
  const timezone = model.config.timezone ?? "UTC";
  const validateRows = model.report.mode !== "system_definition" && !model.associationIssue;
  let hasOwnedArtifacts = false;
  const finding = (code: string, path: string, rule: string, message: string, context: Partial<ValidationResult> = {}) => {
    const severity = model.config.validation_defaults?.[code] ?? "error";
    if (severity !== "off") outcome.results.push({ code, severity, path, rule_id: rule, message, ...context });
  };
  const block = (reason: string) => {
    for (const extension of ["typedmark:queries", "typedmark:views"]) if (evaluated[extension]) outcome.blocked.set(extension, reason);
  };
  const read = (directory: "datasets" | "views", identity: "dataset" | "view"): Artifact[] => {
    const parent = `${metadata}/${directory}`;
    if (files.kind(parent) !== "folder") return [];
    const artifacts: Artifact[] = [];
    for (const entry of files.list(parent)) {
      if (entry.kind !== "file" || !entry.name.endsWith(".md")) continue;
      hasOwnedArtifacts = true;
      const path = `${parent}/${entry.name}`;
      const id = basename(entry.name, ".md");
      const unavailable = new QueryError("CM-421", "Artifact could not be interpreted");
      const source: TabularSource = { path, version: "", error: unavailable, contractError: unavailable };
      outcome.sources.set(`${identity}:${id}`, source);
      const context = /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) ? { [identity]: id } : {};
      try {
        const parsed = parseMarkdown(files.read(path));
        const data = parsed.data as Data;
        const version = data.specification_version;
        source.version = String(version);
        source.data = data;
        if (isBestEffortVersion(version)) outcome.incomplete = true;
        if (newerQuery(data.query)) outcome.incomplete = true;
        if (Object.hasOwn(data, "query") && !required["typedmark:queries"])
          finding("invalid_extension_declaration", path, "EXT-16", "An embedded query requires typedmark:queries", { extension: "typedmark:queries" });
        if ((data.query as Data | undefined)?.rows === "items" && !required["typedmark:items"])
          finding("invalid_extension_declaration", path, "EXT-16", "An item-row query requires typedmark:items", { extension: "typedmark:items" });
        if (!evaluated["typedmark:views"]) {
          source.contractError = source.error = new QueryError("CM-421", "Views evaluation is unavailable", { extension: "typedmark:views" });
          continue;
        }
        if (isSpecificationVersion(version) && !isImplementedLine(version)) {
          outcome.incomplete = true;
          block("A query-owning artifact uses an unsupported specification compatibility line");
          finding("unsupported_specification_version", path, "FND-92", `Unsupported artifact version ${data.specification_version}`);
          source.contractError = source.error = new QueryError("FND-92", "Unsupported artifact version", { specificationVersion: version, path });
          continue;
        }
        const errors = registry.validate(`${identity}.schema.json`, data);
        if (!parsed.hasFrontmatter || errors.length) {
          finding(
            `invalid_${identity}`,
            path,
            identity === "dataset" ? "CM-499" : "CM-413",
            errors.length ? schemaMessage(registry.explain(`${identity}.schema.json`, data), data) : "Artifact requires frontmatter",
            context,
          );
          continue;
        }
        if (data[identity] !== id) {
          finding(`invalid_${identity}`, path, identity === "dataset" ? "CM-496" : "CM-410", "Artifact identifier differs from its basename", context);
          continue;
        }
        artifacts.push({ path, id, data });
      } catch (error) {
        finding(
          `invalid_${identity}`,
          path,
          frontmatterFailureRule(error, identity === "dataset" ? "CM-499" : "CM-413"),
          error instanceof Error ? error.message : String(error),
          context,
        );
      }
    }
    return artifacts;
  };

  // A standalone query engine cannot establish full interpretation of query
  // surfaces owned by an unsupported body contract.
  if (required["typedmark:expansion"] && !evaluated["typedmark:expansion"]) block("Content-expansion query surfaces are not implemented");
  if (required["typedmark:views"] && !evaluated["typedmark:views"]) block("The query-owning Views contract is not being interpreted");
  const datasets = read("datasets", "dataset");
  const views = read("views", "view");
  if (hasOwnedArtifacts && !evaluated["typedmark:views"]) block("The query-owning Views contract is unavailable or undeclared");
  if ((datasets.length || views.length) && !evaluated["typedmark:queries"]) block("Embedded query evaluation is unavailable or deliberately excluded");
  if ((required["typedmark:expansion"] && !evaluated["typedmark:expansion"]) || !evaluated["typedmark:views"] || !evaluated["typedmark:queries"]) {
    for (const source of outcome.sources.values())
      if (!source.error?.unavailable)
        source.contractError = source.error = new QueryError("CM-421", "Query artifact evaluation is unavailable", {
          extension: !evaluated["typedmark:views"] ? "typedmark:views" : !evaluated["typedmark:queries"] ? "typedmark:queries" : "typedmark:expansion",
        });
    return outcome;
  }

  function fail(rule: string, message: string): never {
    throw new QueryError(rule, message);
  }
  const analyze = (artifact: Artifact, queryData: unknown, mismatchRule: string) => {
    if ((queryData as Descriptor).specification_version !== artifact.data.specification_version)
      fail(mismatchRule, "Query and artifact specification versions differ");
    const query = parseQuery(queryData, registry);
    const contract = analyzeQuery(model, query);
    if (contract.evaluation !== "complete") outcome.incomplete = true;
    return { query, contract };
  };
  const evaluate = (query: Descriptor) => {
    const evaluation = evaluateQueryWithColumns(model, query);
    if (evaluation.result.evaluation !== "complete") outcome.incomplete = true;
    return evaluation;
  };
  const reportError = (artifact: Artifact, kind: "dataset" | "view", error: unknown) => {
    if (!(error instanceof QueryError)) throw error;
    const source = outcome.sources.get(`${kind}:${artifact.id}`)!;
    source.error = error;
    if (!source.contract) source.contractError = error;
    if (error.unavailable) {
      block(error.message);
      if ("specificationVersion" in error.unavailable) {
        const path = error.unavailable.path ?? artifact.path;
        if (![...model.report.results, ...outcome.results].some((result) => result.path === path && result.code === "unsupported_specification_version")) {
          finding("unsupported_specification_version", path, "FND-92", error.message);
        }
      }
    } else finding(`invalid_${kind}`, artifact.path, error.rule_id, error.message, { [kind]: artifact.id });
  };
  const cache = new Map<string, { artifact: Artifact; query: Descriptor; contract: QueryAnalysis; evaluation?: QueryEvaluation }>();
  for (const artifact of datasets) {
    try {
      const { query, contract } = analyze(artifact, artifact.data.query, "CM-506");
      const columns = new Map<string, FieldDefinition>();
      for (const column of query.select) {
        const definitions = contract.columns.get(column.as) ?? [];
        const common = definitions[0];
        if (!common) fail("CM-515", `Column ${column.as} has no effective field definition`);
        if (column.kind === "field") {
          if (definitions.some((definition) => !equalFieldValues(normalizeDefinition(definition), normalizeDefinition(common), { type: "any" }, timezone)))
            fail("CM-528", `Column ${column.as} has heterogeneous definitions; use mapped_field`);
          const undeclared = contract.admittedTypes.some((type) => !definitionAt(noteFieldDefinitions(model.schemas.get(type)!), column.field));
          if (undeclared && common.nullable !== true) fail("CM-529", `Column ${column.as} can be absent but its common definition is not nullable`);
        }
        columns.set(column.as, common);
      }
      const identity = columns.get(artifact.data.row_identity);
      if (!identity) fail("CM-508", "row_identity is not a projected alias");
      const cached: { artifact: Artifact; query: Descriptor; contract: QueryAnalysis; evaluation?: QueryEvaluation } = { artifact, query, contract };
      cache.set(artifact.id, cached);
      const source = outcome.sources.get(`dataset:${artifact.id}`)!;
      Object.assign(source, { contract, query, contractError: undefined, error: undefined });
      if (!validateRows) continue;
      const evaluation = evaluate(query);
      for (const column of query.select) {
        if (column.kind === "field" && columns.get(column.as)!.nullable !== true && evaluation.result.rows.some((row) => row[column.as] === null)) {
          fail("CM-529", `Column ${column.as} can be absent but its common definition is not nullable`);
        }
      }
      const seen: unknown[] = [];
      for (const row of evaluation.result.rows) {
        const value = row[artifact.data.row_identity];
        if (value === null || !["string", "number", "bigint", "boolean"].includes(typeof value)) fail("CM-509", "Row identity must be a non-null scalar");
        if (seen.some((previous) => equalFieldValues(previous, value, identity, timezone))) fail("CM-510", "Row identity is duplicated");
        seen.push(value);
      }
      cached.evaluation = evaluation;
      source.evaluation = evaluation;
    } catch (error) {
      reportError(artifact, "dataset", error);
    }
  }

  for (const artifact of views) {
    try {
      let contract: QueryAnalysis;
      let query: Descriptor | undefined;
      let referencedDataset: string | undefined;
      if (artifact.data.dataset !== undefined) {
        const source = datasets.find((dataset) => dataset.id === artifact.data.dataset);
        if (!source) {
          const dependency = outcome.sources.get(`dataset:${artifact.data.dataset}`)?.contractError;
          if (dependency?.unavailable) throw dependency;
          fail("CM-520", "Referenced dataset does not resolve");
        }
        if (source.data.specification_version !== artifact.data.specification_version) fail("CM-521", "View and dataset specification versions differ");
        const dataset = cache.get(source.id);
        if (!dataset) {
          const dependency = outcome.sources.get(`dataset:${source.id}`)?.contractError;
          if (dependency?.unavailable) throw dependency;
          fail("CM-421", "Referenced dataset could not be evaluated");
        }
        contract = dataset.contract;
        query = dataset.query;
        referencedDataset = source.id;
      } else ({ query, contract } = analyze(artifact, artifact.data.query, "CM-420"));
      for (const [alias, definitions] of contract.columns) {
        if (!definitions.length) fail("CM-449", `Projected column ${alias} has no declared source field`);
      }
      const presented = new Set<string>();
      for (const field of artifact.data.presentation.fields) {
        if (!contract.columns.has(field.column)) fail("CM-425", `Unknown presented column ${field.column}`);
        if (presented.has(field.column)) fail("CM-426", `Presented column ${field.column} is duplicated`);
        presented.add(field.column);
        if (field.writable === undefined) continue;
        // One JSON Schema serves each line, so the key of a newer line is looked at here.
        if (!followsLine05(artifact.data.specification_version))
          fail("CM-413", `The key writable of the presented column ${field.column} needs specification line 0.5 or later`);
        const column = query?.select.find((candidate) => candidate.as === field.column);
        if (field.writable && !(column?.kind === "item" && ["status", "checked"].includes(column.property)))
          fail("CM-626", `The presented column ${field.column} cannot be writable: only the status and checked of an item can`);
      }
      // Moves write stored top-level fields that set_field could target (CM-576, CM-579, CM-593, CM-605, MN-163, MN-164).
      const projected = (alias: string) => query?.select.find((column) => column.as === alias);
      const assignable = (alias: string) => {
        const column = projected(alias);
        if (column?.kind !== "field" || column.field.includes(".") || ["id", "note_type"].includes(column.field)) return false;
        return contract.admittedTypes.every((type) => {
          const definition = noteFieldDefinitions(model.schemas.get(type)!)[column.field];
          return !!definition && definition.immutable !== true && !Object.hasOwn(definition, "computed") && !Object.hasOwn(definition, "const_value");
        });
      };
      // A parent link names a note, so the items of one note have no place in a tree. An older line did not forbid it.
      if (query?.rows === "items" && artifact.data.presentation.layout === "tree" && followsLine05(artifact.data.specification_version))
        fail("ITM-18", ITEM_TREE);
      // Of an item row only the status can change, in its own column. So no presentation over them moves rows (ITM-18).
      if (query?.rows === "items" && ["board", "tree", "calendar", "timeline"].some((layout) => artifact.data.presentation[layout]?.writable === true))
        fail("ITM-18", "A presentation over item rows cannot be writable");
      if (artifact.data.presentation.layout === "board") {
        const board = artifact.data.presentation.board;
        const definitions = contract.columns.get(board.column);
        if (!definitions?.length) fail("CM-435", "Board column does not resolve to a typed projected column");
        const seen: unknown[] = [];
        for (const column of board.columns) {
          if (definitions.some((definition) => validateFieldValue(column.value, definition, timezone, model.config.vocabularies)))
            fail("CM-437", "Declared board value is incompatible with its projected field");
          if (seen.some((value) => definitions.some((definition) => equalFieldValues(value, column.value, definition, timezone))))
            fail("CM-438", "Declared board values are not unique");
          seen.push(column.value);
        }
        // Lanes partition by a second orderable scalar column (CM-569).
        if (board.lanes) {
          const lanes = contract.columns.get(board.lanes.column);
          if (board.lanes.column === board.column) fail("CM-569", "Lane column repeats the board column");
          if (!lanes?.length || lanes.some((definition) => !ORDERED_TYPES.has(definition.type)))
            fail("CM-569", "Lane column is not an orderable scalar column");
        }
        if (board.writable === true && !assignable(board.column)) fail("CM-576", "A writable board column must project an assignable stored field");
        if (board.rank !== undefined) {
          const ranks = contract.columns.get(board.rank);
          if (projected(board.rank)?.kind !== "field" || !ranks?.length || ranks.some((definition) => definition.type !== "number"))
            fail("CM-578", "The rank column must project a number field");
          if (board.writable === true && !assignable(board.rank)) fail("CM-579", "A writable board rank must project an assignable stored field");
        }
      }
      // Calendar dimensions and timeline endpoints are projected date fields; writable ones are assignable (CM-597, CM-601, CM-605).
      const dated = (alias: string) => {
        const definitions = contract.columns.get(alias);
        return projected(alias)?.kind === "field" && !!definitions?.length && definitions.every((definition) => ["date", "datetime"].includes(definition.type));
      };
      if (artifact.data.presentation.layout === "calendar") {
        const calendar = artifact.data.presentation.calendar;
        const columns: string[] = calendar.dates.map((date: Data) => date.column);
        if (columns.some((column) => !dated(column))) fail("CM-597", "A calendar dimension must project a date or datetime field");
        if (new Set(columns).size !== columns.length) fail("CM-597", "Calendar dimensions are not unique");
        if (calendar.writable === true && !columns.every(assignable)) fail("CM-605", "A writable calendar dimension must project an assignable stored field");
      }
      if (artifact.data.presentation.layout === "timeline") {
        const timeline = artifact.data.presentation.timeline;
        const columns: string[] = [timeline.start, ...(timeline.end === undefined ? [] : [timeline.end])];
        if (!dated(timeline.start)) fail("CM-601", "The timeline start must project a date or datetime field");
        if (timeline.end !== undefined && (timeline.end === timeline.start || !dated(timeline.end)))
          fail("CM-601", "The timeline end must project another date or datetime field");
        if (timeline.writable === true && !columns.every(assignable)) fail("CM-605", "A writable timeline endpoint must project an assignable stored field");
      }
      // Tree parents are projected link fields, or a mapped link per type; writable trees move an assignable link or one item of a list (CM-583, CM-593).
      if (artifact.data.presentation.layout === "tree") {
        const tree = artifact.data.presentation.tree;
        const definitions = contract.columns.get(tree.parent);
        const linked = (definition: FieldDefinition) => definition.type === "link" || (definition.type === "list" && definition.items?.type === "link");
        if (!["field", "mapped_field"].includes(projected(tree.parent)?.kind ?? "") || !definitions?.length || !definitions.every(linked))
          fail("CM-583", "The tree parent column must project a link field");
        if (tree.writable === true && !assignable(tree.parent)) fail("CM-593", "A writable tree parent must project an assignable link or list-of-links field");
        // Rollups derive presented number columns from children (CM-609 to CM-611, CM-615).
        if (tree.rollups) {
          const presented = new Set(artifact.data.presentation.fields.map((field: Data) => field.column));
          const numeric = (alias: string) => {
            const columns = contract.columns.get(alias);
            return !!columns?.length && columns.every((definition) => ["integer", "number"].includes(definition.type));
          };
          const columns: string[] = tree.rollups.map((rollup: Data) => rollup.column);
          if (new Set(columns).size !== columns.length || columns.some((column) => !presented.has(column)))
            fail("CM-609", "Rollup columns must be unique presented columns");
          for (const rollup of tree.rollups) {
            if (rollup.aggregate !== "count" && !numeric(rollup.column)) fail("CM-610", `A ${rollup.aggregate} rollup needs a number column`);
            const weight = tree.rollups.find((other: Data) => other.column === rollup.weight);
            if (rollup.aggregate === "weighted_mean" && (rollup.weight === rollup.column || !numeric(rollup.weight) || weight?.aggregate === "weighted_mean"))
              fail("CM-611", "A weighted mean needs another number column that is not itself a weighted mean");
            const states = rollup.state === undefined ? undefined : contract.columns.get(rollup.state);
            if (states && (!states.length || !states.every((definition) => definition.states))) fail("CM-615", "The state column must declare states");
            if (rollup.state !== undefined && !states) fail("CM-615", "The state column must be projected");
          }
        }
      }
      const source = outcome.sources.get(`view:${artifact.id}`)!;
      Object.assign(source, { contract, presented, query, contractError: undefined, error: undefined });
      if (!validateRows) continue;
      let evaluation: QueryEvaluation;
      if (referencedDataset !== undefined) {
        const dataset = cache.get(referencedDataset)!;
        if (!dataset.evaluation) {
          const dependency = outcome.sources.get(`dataset:${referencedDataset}`)?.error;
          if (dependency?.unavailable) throw dependency;
          fail("CM-421", "Referenced dataset could not be evaluated");
        }
        evaluation = dataset.evaluation;
      } else evaluation = evaluate(query!);
      if (artifact.data.presentation.layout === "board") {
        const { column, lanes } = artifact.data.presentation.board;
        const scalar = (value: unknown) => value === null || ["string", "number", "bigint", "boolean"].includes(typeof value);
        if (evaluation.result.rows.some((row) => !scalar(row[column]))) fail("CM-435", "Board values must be scalar or null");
        if (lanes && evaluation.result.rows.some((row) => !scalar(row[lanes.column]))) fail("CM-569", "Lane values must be scalar or null");
      }
      source.evaluation = evaluation;
    } catch (error) {
      reportError(artifact, "view", error);
    }
  }
  return outcome;
}

function normalizeDefinition(definition: FieldDefinition): Record<string, unknown> {
  const normalized: Record<string, unknown> = {
    nullable: false,
    generated: false,
    immutable: false,
    deprecated: false,
    unique: false,
    validate_exists: false,
    not_empty: false,
    not_blank: false,
    ...definition,
  };
  if (definition.items) normalized.items = normalizeDefinition(definition.items);
  if (definition.fields) normalized.fields = Object.fromEntries(Object.entries(definition.fields).map(([name, child]) => [name, normalizeDefinition(child)]));
  return normalized;
}
