import type { ErrorObject } from "ajv";
import { extractHeadings } from "./markdown-headings";
import { basename } from "node:path";
import { sameData } from "./canonical";
import { FrontmatterError, frontmatterFailureRule, parseMarkdown, parseMarkdownWithNodes } from "./frontmatter";
import { refuseDeepBody } from "./nesting";
import { plainDataViolation } from "./plain-yaml";
import type { Document } from "yaml";
import { compareUnicodeCodePoints } from "./order";
import { SchemaRegistry } from "./schema-registry";
import {
  compareFieldValues,
  comparisonDomain,
  expandObjectDefaults,
  fullPattern,
  validateFieldValue,
  managedFieldFailures,
  type FieldDefinition,
} from "./field-values";
import {
  aliasValueFailure,
  noteFieldDefinitions,
  type CollectionModel,
  type CollectionNote,
  type ExpansionFill,
  type ManagedNote,
  type PlannedFiles,
} from "./collection-model";
import { diskFiles, type CollectionFiles } from "./collection-files";
import { ARCHIVE_MARKERS, markerArchived } from "./archive-markers";
import { pathsOfSeveralFiles } from "./names-on-disk";
import { exclusionPatterns, isExcluded, isSubtreeExcluded } from "./paths";
import { keyOf, NoteCache } from "./note-cache";
import { stableFiles } from "./snapshot";
import { validateViews } from "./views";
import { readTranslations, TRANSLATIONS } from "./translations";
import { resolveSchemas, type FieldOrigin, type SchemaIssue } from "./reuse";
import { conditionFailures, matchesFrontmatterPredicates, validateConditions } from "./conditions";
import { validateReusableBlocks } from "./schema-semantics";
import { validateRelationships } from "./relationships";
import { computedFailures, derivedValue, hasComputed, validateComputedFields } from "./expressions";
import { validateExpansions, type ExpansionTemplate } from "./expansions";
import { validateAutomations } from "./automations";
import { authoringKeys, hasAuthoring, validateAuthoringFields } from "./authoring";
import { validateTemplateTracking } from "./template-tracking";
import { checkStoragePath, refiledPath, storageFields, titleFallback, usesLinkedNotes, type LinkedNotePath, type StorageDefinition } from "./storage";
import { isWork } from "./work-folder";
import { linkedNotePath } from "./note-links";
import { validateHistoryOrder, validateHistoryShape } from "./history";
import { resolveTemplate, validateTemplateFields } from "./templates";
export { noteFieldDefinitions } from "./collection-model";
export type { CollectionModel, CollectionNote, ManagedNote } from "./collection-model";
export { isExcluded } from "./paths";
import { evaluatedVersion, followsLine02, isBestEffortVersion, isImplementedLine, isImplementedVersion, isSpecificationVersion } from "./specification-lines";
import type { ExtensionMap, FixAction, Severity, ValidateCollectionInput, ValidationReport, ValidationResult } from "./types";

type Data = Record<string, any>;

export const DEFAULT_SEVERITIES: Record<string, "error" | "warn"> = {
  unknown_field: "warn",
  template_drift: "warn",
  inverse_mismatch: "warn",
};

const RESULT_ORDER = [
  "path",
  "rule_id",
  "code",
  "note_type",
  "field",
  "relationship",
  "heading",
  "expansion",
  "dataset",
  "view",
  "template_region",
  "drift_kind",
  "extension",
] as const;

export const validateCollection = (input: ValidateCollectionInput): ValidationReport => validatedModel(input).report;

/** The model behind a validation report, read from one state of the files. `reuse` is for a caller that reads more than once. */
export function validatedModel(input: ValidateCollectionInput, reuse: Reuse = {}): CollectionModel {
  const mode = validationMode(input.mode);
  const { files, blockedPaths } = stableFiles(input.collectionRoot, {
    artifactsOnly: mode === "system_definition",
    rejectMetadataLinks: mode !== "instantiated_collection",
  });
  return readCollectionModel({ ...input, mode }, { ...reuse, files: files(), blockedPaths });
}

/** What a caller that reads a collection more than once keeps between two readings. No answer depends on it. */
export interface Reuse {
  /** The compiled schemas of `schemaDirectory`. */
  registry?: SchemaRegistry;
  /** The work on each note, which stays right as long as the note and its type do not change. */
  notes?: NoteCache;
}
/** For an operation that reads several times: what the caller keeps, and the rest for this operation alone. */
export const reusing = (schemaDirectory: string, { registry, notes }: Reuse = {}): Required<Reuse> => ({
  registry: registry ?? new SchemaRegistry(schemaDirectory),
  notes: notes ?? new NoteCache(),
});

function validationMode(value: unknown): ValidationReport["mode"] {
  if (value === undefined) return "instantiated_collection";
  if (value === "system_definition" || value === "instantiated_collection" || value === "both") return value;
  throw new RangeError("mode must be system_definition, instantiated_collection, or both");
}

export function readCollectionModel(
  input: ValidateCollectionInput,
  options: Reuse & {
    /** The files of the collection when they are not read from `collectionRoot`. */
    files?: CollectionFiles;
    diagnosticPolicy?: "configured" | "strict";
    blockedPaths?: ReadonlySet<string>;
    planned?: PlannedFiles;
    fill?: ExpansionFill;
  } = {},
): CollectionModel {
  if (input.referenceEdition !== undefined && !isImplementedVersion(input.referenceEdition))
    throw new RangeError(`This tool does not implement edition ${input.referenceEdition}`);
  let version = evaluatedVersion(undefined, input.referenceEdition);
  const files = options.files ?? diskFiles(input.collectionRoot);
  const mode = validationMode(input.mode);
  const registry = options.registry ?? new SchemaRegistry(input.schemaDirectory);
  const results: ValidationResult[] = [];
  let config: Data = {};
  let configDocument: Document | null = null;
  let schemas = new Map<string, Data>();
  let schemaIssues = new Map<string, SchemaIssue>();
  let schemaSources = new Map<string, Array<{ path: string; version: string }>>();
  let fieldOrigins = new Map<string, Record<string, FieldOrigin>>();
  const documents: CollectionNote[] = [];
  const effectiveNotes: ManagedNote[] = [];
  const templates: ExpansionTemplate[] = [];
  const assets = new Set<string>();
  let associationIssue: string | undefined;
  let configurationIssue: string | undefined;
  let unsupportedConfigurationVersion: string | undefined;
  const model = (validation: ValidationReport): CollectionModel => ({
    report: validation,
    config,
    schemas,
    schemaIssues,
    schemaSources,
    fieldOrigins,
    documents,
    notes: effectiveNotes,
    assets,
    associationIssue,
    configurationIssue,
    unsupportedConfigurationVersion,
  });

  if (!files.exists("typedmark.md")) {
    configurationIssue = "typedmark.md is missing";
    add(results, {}, "invalid_collection_configuration", "typedmark.md", "CM-1", "typedmark.md is missing");
    return model(report(version, mode, {}, {}, "complete", results));
  }

  try {
    const parsed = parseMarkdownWithNodes(files.read("typedmark.md"));
    config = parsed.data;
    configDocument = parsed.frontmatter;
  } catch (error) {
    configurationIssue = errorMessage(error);
    add(results, {}, "invalid_collection_configuration", "typedmark.md", frontmatterFailureRule(error, "CM-537"), errorMessage(error));
    return model(report(version, mode, {}, {}, "complete", results));
  }

  const declaredVersion = config.specification_version;
  version = evaluatedVersion(declaredVersion, input.referenceEdition);
  const declaration = readExtensionDeclaration(config, registry);
  const requiredExtensions = declaration.required;
  const malformedDeclaration = declaration.issues.length > 0;
  const requestedExtensions = input.supportedExtensions ?? STANDARD_EXTENSIONS;
  const supportedExtensions = Object.fromEntries(
    Object.entries(STANDARD_EXTENSIONS).filter(([extension, version]) => requestedExtensions[extension] === version),
  );
  const evaluatedExtensions: ExtensionMap = {};
  let evaluation: "complete" | "incomplete" = isBestEffortVersion(declaredVersion) || malformedDeclaration ? "incomplete" : "complete";

  if (isSpecificationVersion(declaredVersion) && !isImplementedLine(declaredVersion)) {
    unsupportedConfigurationVersion = declaredVersion;
    configurationIssue = `Unsupported specification version ${declaredVersion}`;
    add(results, config, "unsupported_specification_version", "typedmark.md", "FND-92", configurationIssue);
    return model(report(version, mode, requiredExtensions, evaluatedExtensions, "incomplete", results));
  }

  if (malformedDeclaration) configurationIssue = "Malformed extension declaration";
  for (const issue of declaration.issues)
    add(results, config, "invalid_extension_declaration", "typedmark.md", issue.rule, issue.message, issue.extension ? { extension: issue.extension } : {});
  const configShape = structuredClone(normalizedMandatoryTags(config));
  // Declaration errors are reported separately; this copy checks other fields.
  if (Object.hasOwn(config, "extensions")) configShape.extensions = requiredExtensions;
  if (!requiredExtensions["typedmark:reuse"] || supportedExtensions["typedmark:reuse"] !== requiredExtensions["typedmark:reuse"])
    delete configShape.default_property_sets;
  if (!requiredExtensions["typedmark:automation"] || supportedExtensions["typedmark:automation"] !== requiredExtensions["typedmark:automation"])
    delete configShape.automation_defaults;
  if (!requiredExtensions[ARCHIVE_MARKERS] || supportedExtensions[ARCHIVE_MARKERS] !== requiredExtensions[ARCHIVE_MARKERS]) delete configShape.archive_markers;
  const unknownConfigKeys: Array<{ path: string; key: string }> = [];
  const projectConfigKey = (path: string, key: string) => {
    if (removePropertyAt(configShape, path, key)) unknownConfigKeys.push({ path, key });
  };
  // The root's only oneOf is mapping-kind selection. Project the actual kind,
  // never keys rejected by a different mapping alternative.
  const mappingKeys: Record<string, string[]> = {
    frontmatter_field: ["kind", "field"],
    tag: ["kind", "tag", "note_type"],
    folder: ["kind", "folder", "note_type"],
    fixed: ["kind", "note_type", "when"],
  };
  if (Array.isArray(configShape.note_type_mappings))
    configShape.note_type_mappings.forEach((mapping: unknown, index: number) => {
      if (!isRecord(mapping) || typeof mapping.kind !== "string" || !Object.hasOwn(mappingKeys, mapping.kind)) return;
      for (const key of Object.keys(mapping)) if (!mappingKeys[mapping.kind]!.includes(key)) projectConfigKey(`/note_type_mappings/${index}`, key);
    });
  let configErrors = registry.validate("typedmark.schema.json", configShape);
  for (const error of configErrors) {
    if (error.keyword === "additionalProperties" && !/^\/note_type_mappings\/\d+$/u.test(error.instancePath)) {
      projectConfigKey(error.instancePath, error.params.additionalProperty);
    }
  }
  if (unknownConfigKeys.length) configErrors = registry.validate("typedmark.schema.json", configShape);
  configErrors = configErrors.filter((error) => error.keyword !== "additionalProperties");
  const bestEffortRoot = isBestEffortVersion(declaredVersion);
  const invalidConfigUnknown = unknownConfigKeys.length > 0 && !bestEffortRoot;
  for (const { path, key } of unknownConfigKeys)
    results.push({
      code: "unknown_field",
      severity: bestEffortRoot ? "warn" : "error",
      path: "typedmark.md",
      rule_id: bestEffortRoot ? "FND-11" : "CM-534",
      message: `Unrecognized structural key ${path}/${key}`,
    });
  if (bestEffortRoot && unknownConfigKeys.length) {
    // Keep unavailable extension-owned fields omitted only from schema checking;
    // remove genuinely unknown keys from the interpreted copy, not source bytes.
    config = { ...config };
    for (const { path, key } of unknownConfigKeys) removePropertyAt(config, path, key);
  }
  if (invalidConfigUnknown) configurationIssue = "Unrecognized structural key in typedmark.md";
  if (configErrors.length > 0) {
    configurationIssue = schemaError(configErrors);
    add(
      results,
      config,
      "invalid_collection_configuration",
      "typedmark.md",
      configErrors.every((error) => error.instancePath.startsWith("/mandatory_tags")) ? "CM-226" : "CM-537",
      schemaError(configErrors),
    );
  }
  if (!configurationIssue) {
    try {
      const timezone = config.timezone ?? "UTC";
      if (/^[+-]/u.test(timezone)) throw new RangeError("A fixed offset is not an IANA timezone identifier");
      // Intl checks named zones without reading the clock. Fixed-offset options
      // are excluded above because the collection contract requires an IANA ID.
      // https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Intl/DateTimeFormat/DateTimeFormat#timezone
      new Intl.DateTimeFormat("en", { timeZone: timezone });
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      configurationIssue = "timezone must be an IANA timezone identifier";
      add(results, config, "invalid_collection_configuration", "typedmark.md", "CM-551", configurationIssue);
    }
  }

  // Strict eligibility checks need known violations independently of display
  // policy. Validate the authored configuration first, then override only the
  // in-memory diagnostic projection; normal validation keeps configured policy.
  if (options.diagnosticPolicy === "strict" && !configurationIssue) {
    const categories = new Set([...Object.keys(DEFAULT_SEVERITIES), ...Object.keys(config.validation_defaults ?? {})]);
    config = { ...config, validation_defaults: Object.fromEntries([...categories].map((code) => [code, "error"])) };
  }

  if (malformedDeclaration) return model(report(version, mode, requiredExtensions, evaluatedExtensions, evaluation, results));

  for (const [extension, requiredVersion] of Object.entries(requiredExtensions).sort()) {
    if (supportedExtensions[extension] === requiredVersion) {
      evaluatedExtensions[extension] = requiredVersion;
    } else {
      evaluation = "incomplete";
      add(results, config, "unsupported_extension", "typedmark.md", "EXT-19", `${extension} at ${requiredVersion} is required but unsupported`, { extension });
    }
  }

  validateExtensionDependencies(requiredExtensions, config, results);
  const declaredMetadata = safeMetadataDirectory(config.metadata_directory);
  const metadataNames = files.list("").filter((entry) => entry.name.normalize("NFC") === declaredMetadata.normalize("NFC"));
  const metadataEntries = metadataNames.filter(({ kind }) => kind === "folder");
  const metadataDirectory = metadataEntries[0]?.name ?? declaredMetadata;
  if (metadataEntries.length === 1) validateReuseDeclaration(files, metadataDirectory, config, requiredExtensions, results);
  else if (Object.hasOwn(config, "default_property_sets")) requireExtension("typedmark:reuse", "typedmark.md", requiredExtensions, config, results);
  if (Object.hasOwn(config, "automation_defaults")) requireExtension("typedmark:automation", "typedmark.md", requiredExtensions, config, results);
  // Archive markers apply only under their declared extension (ARC-3).
  if (Object.hasOwn(config, "archive_markers")) requireExtension(ARCHIVE_MARKERS, "typedmark.md", requiredExtensions, config, results);
  // Reuse consumes collection-controlled names, vocabularies and severities.
  // Invalid shapes are not safe inputs to composition or semantic evaluation.
  if (configurationIssue) return model(report(version, mode, requiredExtensions, evaluatedExtensions, evaluation, results));
  if (metadataEntries.length !== 1 && !(mode === "system_definition" && metadataNames.length === 0)) {
    configurationIssue = "The metadata directory must resolve unambiguously to the collection's schema artifacts";
    add(
      results,
      config,
      "invalid_collection_configuration",
      "typedmark.md",
      metadataEntries.length ? "CM-24" : "FND-76",
      "The metadata directory must resolve unambiguously to the collection's schema artifacts",
    );
    return model(report(version, mode, requiredExtensions, evaluatedExtensions, evaluation, results));
  }

  const schemaArtifacts = loadArtifacts(files, `${metadataDirectory}/schemas`, "invalid_note_type_schema", "CM-538", results, config);
  // The rule is for a Core Profile collection, which requires no optional contract (CR-19). A collection that requires one
  // can hold reusable parts only.
  if (mode !== "system_definition" && !schemaArtifacts.length && !Object.keys(requiredExtensions).length)
    add(results, config, "invalid_collection_configuration", "typedmark.md", "FND-76", "The collection declares no concrete note-type schema");
  const propertySets = new Map<string, Data>();
  const propertySetIssues = new Map<string, SchemaIssue>();
  const checkVersion = (data: Data, path: string): SchemaIssue | undefined => {
    const version = data.specification_version;
    if (!isSpecificationVersion(version)) return;
    if (!isImplementedVersion(version)) evaluation = "incomplete";
    if (isImplementedLine(version)) return;
    const message = `Unsupported specification version ${version}`;
    add(results, config, "unsupported_specification_version", path, "FND-92", message);
    return { kind: "unavailable", path, message, specificationVersion: version };
  };
  const systemsEnabled = !!evaluatedExtensions["typedmark:systems"];
  validateSystemContract(files, metadataDirectory, mode, config, requiredExtensions, evaluatedExtensions, registry, results, checkVersion);
  const shapeErrors = (schema: string, data: Data, path: string): { errors: ErrorObject[]; invalidUnknown: boolean } => {
    const errors = registry.validate(schema, data);
    const bestEffort = isBestEffortVersion(data.specification_version);
    let invalidUnknown = false;
    const known = errors.filter((error) => {
      if (error.keyword !== "additionalProperties") return true;
      if (!bestEffort) invalidUnknown = true;
      results.push({
        code: "unknown_field",
        severity: bestEffort ? "warn" : "error",
        path,
        rule_id: bestEffort ? "FND-11" : "CM-534",
        message: `Unrecognized structural key ${error.instancePath}/${error.params.additionalProperty}`,
      });
      return false;
    });
    return { errors: known, invalidUnknown };
  };
  const fieldContractShape = (data: Data, path: string): Data => {
    const shape = structuredClone(normalizedMandatoryTags(data));
    let used = false;
    let authoring = false;
    const visit = (field: unknown) => {
      if (!isRecord(field)) return;
      if (Object.hasOwn(field, "computed")) {
        used = true;
        if (!evaluatedExtensions["typedmark:expressions"]) delete field.computed;
      }
      for (const key of authoringKeys(field)) {
        authoring = true;
        if (!evaluatedExtensions["typedmark:authoring"]) delete field[key];
      }
      visit(field.items);
      if (isRecord(field.fields)) Object.values(field.fields).forEach(visit);
    };
    if (isRecord(shape.frontmatter)) Object.values(shape.frontmatter).forEach(visit);
    if (used) requireExtension("typedmark:expressions", path, requiredExtensions, config, results);
    if (authoring) requireExtension("typedmark:authoring", path, requiredExtensions, config, results);
    return shape;
  };
  if (evaluatedExtensions["typedmark:reuse"])
    for (const artifact of loadArtifacts(files, `${metadataDirectory}/property-sets`, "invalid_property_set", "CM-146", results, config)) {
      const name = basename(artifact.path, ".md");
      propertySets.set(name, artifact.data);
      const unavailable = checkVersion(artifact.data, artifact.path);
      if (unavailable) {
        propertySetIssues.set(name, unavailable);
        continue;
      }
      const { errors, invalidUnknown } = shapeErrors("property-set.schema.json", fieldContractShape(artifact.data, artifact.path), artifact.path);
      if (errors.length || invalidUnknown || artifact.data.property_set !== name) {
        const message = errors.length ? schemaError(errors) : invalidUnknown ? "Unrecognized structural key" : `Property set identity differs from ${name}`;
        const first = errors[0];
        const rule =
          first?.keyword === "required"
            ? "CM-146"
            : first?.instancePath.startsWith("/frontmatter")
              ? "CM-150"
              : first?.instancePath.startsWith("/relationships")
                ? "CM-152"
                : first?.instancePath.startsWith("/headings")
                  ? "CM-153"
                  : first?.instancePath === "/specification_version"
                    ? "FND-5"
                    : first
                      ? "CM-146"
                      : "CM-144";
        if (errors.length || (!invalidUnknown && artifact.data.property_set !== name))
          add(results, config, "invalid_property_set", artifact.path, rule, message);
        propertySetIssues.set(name, { kind: "invalid", path: artifact.path, message });
      }
    }

  for (const artifact of schemaArtifacts) {
    const inferredName = basename(artifact.path, ".md");
    schemas.set(inferredName, artifact.data);
    const unavailable = checkVersion(artifact.data, artifact.path);
    if (unavailable) {
      schemaIssues.set(inferredName, unavailable);
      continue;
    }
    if (
      artifact.data.abstract === true ||
      ["extends", "property_sets", "exclude_property_sets", "frontmatter_remove", "conditions"].some((key) => Object.hasOwn(artifact.data, key))
    ) {
      requireExtension("typedmark:reuse", artifact.path, requiredExtensions, config, results);
    }
    const shape = fieldContractShape(artifact.data, artifact.path);
    if (!evaluatedExtensions["typedmark:reuse"]) {
      for (const key of ["extends", "abstract", "property_sets", "exclude_property_sets", "frontmatter_remove", "conditions"]) delete shape[key];
      if (Object.hasOwn(artifact.data, "extends") || artifact.data.abstract === true) shape.abstract = true;
    }
    const { errors, invalidUnknown } = shapeErrors("note-type.schema.json", shape, artifact.path);
    const name = typeof artifact.data.note_type === "string" ? artifact.data.note_type : inferredName;
    if (errors.length > 0 || invalidUnknown || name !== inferredName) {
      const message = errors.length
        ? schemaError(errors)
        : invalidUnknown
          ? "Unrecognized structural key"
          : `Schema identity ${name} does not match ${inferredName}`;
      if (errors.length || (!invalidUnknown && name !== inferredName))
        add(
          results,
          config,
          "invalid_note_type_schema",
          artifact.path,
          !errors.length ? "NTS-4" : errors.every((error) => error.instancePath.startsWith("/mandatory_tags")) ? "NTS-170" : "NTS-23",
          message,
        );
      schemaIssues.set(inferredName, { kind: "invalid", path: artifact.path, message });
      continue;
    }
    schemas.set(name, artifact.data);
  }

  validateOptionalArtifacts(files, metadataDirectory, requiredExtensions, results, config);

  for (const [name, propertySet] of propertySets) {
    if (propertySetIssues.has(name)) continue;
    const path = `${metadataDirectory}/property-sets/${name}.md`;
    const failures = validateReusableBlocks(propertySet, schemas, config);
    if (evaluatedExtensions["typedmark:authoring"] && !failures.length) failures.push(...validateAuthoringFields(propertySet.frontmatter, config));
    if (evaluatedExtensions["typedmark:expressions"]) failures.push(...validateComputedFields(propertySet.frontmatter, false));
    for (const failure of failures) {
      add(results, config, "invalid_property_set", path, failure.rule, failure.message);
      propertySetIssues.set(name, { kind: "invalid", path, message: failure.message });
    }
  }
  const resolved = resolveSchemas({
    schemas,
    propertySets,
    config,
    metadataDirectory,
    enabled: !!evaluatedExtensions["typedmark:reuse"],
    schemaIssues,
    propertySetIssues,
  });
  schemas = resolved.schemas;
  schemaIssues = resolved.issues;
  schemaSources = resolved.sources;
  fieldOrigins = resolved.origins;
  for (const finding of resolved.results)
    add(results, config, finding.code, finding.path, finding.rule_id, finding.message, { ...(finding.note_type ? { note_type: finding.note_type } : {}) });
  if ([...schemaIssues.values()].some((issue) => issue.kind === "unavailable" && issue.specificationVersion)) evaluation = "incomplete";
  for (const [name, schema] of schemas) {
    if (schemaIssues.has(name)) continue;
    const path = `${metadataDirectory}/schemas/${name}.md`;
    const fields = noteFieldDefinitions(schema);
    const failures = validateReusableBlocks(schema, schemas, config);
    const reportFailures = () => {
      for (const failure of failures) {
        const code = ["RHT-15", "RHT-21", "RHT-26", "RHT-292", "RHT-297", "RHT-298", "FDR-164"].includes(failure.rule)
          ? "invalid_relationship_definition"
          : "invalid_note_type_schema";
        add(results, config, code, path, failure.rule, failure.message);
        schemaIssues.set(name, { kind: "invalid", path, message: failure.message });
      }
    };
    if (hasAuthoring(fields) && !evaluatedExtensions["typedmark:authoring"]) {
      reportFailures();
      schemaIssues.set(name, { kind: "unavailable", path, message: `${name} requires Authoring`, extension: "typedmark:authoring" });
      continue;
    }
    if (hasComputed(fields) && !evaluatedExtensions["typedmark:expressions"]) {
      reportFailures();
      schemaIssues.set(name, { kind: "unavailable", path, message: `${name} requires Expressions`, extension: "typedmark:expressions" });
      continue;
    }
    if (evaluatedExtensions["typedmark:authoring"] && !failures.length) failures.push(...validateAuthoringFields(fields, config));
    if (evaluatedExtensions["typedmark:expressions"]) failures.push(...validateComputedFields(fields, !schema.abstract));
    if (!schema.abstract) failures.push(...validateConditions(schema.conditions ?? [], noteFieldDefinitions(schema)));
    reportFailures();
    if (!schema.abstract && !schemaIssues.has(name))
      validateTemplate(files, metadataDirectory, name, schema, results, config, templates, undefined, options.blockedPaths);
  }

  if (systemsEnabled && isRecord(config.scaffold)) {
    // An importer rewrites typedmark.md and materializes scaffold values (SCE-159).
    const violation = plainDataViolation(configDocument);
    if (violation) add(results, config, "invalid_system", "typedmark.md", "SCE-159", `System configuration uses ${violation}`);
  }
  if (systemsEnabled) {
    let scaffoldUnavailable = false;
    for (const [index, note] of (Array.isArray(config.scaffold?.notes) ? config.scaffold.notes : []).entries()) {
      if (!isRecord(note) || typeof note.note_type !== "string") continue;
      const issue = schemaIssues.get(note.note_type);
      if (issue?.kind === "unavailable") {
        scaffoldUnavailable = true;
        continue;
      }
      // An invalid schema already has its own findings. Unknown contracts do
      // not establish that a scaffold reference is missing or abstract.
      if (issue) continue;
      const schema = schemas.get(note.note_type);
      if (!schema || schema.abstract === true)
        add(
          results,
          config,
          "invalid_system",
          "typedmark.md",
          "SCE-17",
          `scaffold.notes[${index}].note_type must resolve to a concrete note type: ${note.note_type}`,
          { note_type: note.note_type },
        );
      else if (typeof note.from_template === "string")
        validateTemplate(files, metadataDirectory, note.note_type, schema, results, config, templates, note.from_template, options.blockedPaths);
    }
    if (scaffoldUnavailable) {
      delete evaluatedExtensions["typedmark:systems"];
      evaluation = "incomplete";
    }
  }

  const markerFailures = validateArchiveMarkerPatterns(config);
  const mappingFailures = validateMappingDeclarations(config, schemas);
  // Markers are read only when their contract is evaluated and their patterns compile (ARC-2, ARC-3).
  const markersUsable = evaluatedExtensions[ARCHIVE_MARKERS] === "0.1.0" && markerFailures.length === 0;
  for (const failure of mappingFailures) add(results, config, "invalid_note_type_mapping", "typedmark.md", failure.rule, failure.message);
  for (const failure of markerFailures) add(results, config, "invalid_collection_configuration", "typedmark.md", failure.rule, failure.message);
  // Without its markers, no note's archived state, and so no storage contract, is known.
  if (markerFailures.length && !mappingFailures.length) mappingFailures.push(markerFailures[0]!);
  if (mappingFailures.length) {
    associationIssue = mappingFailures[0]!.message;
  }

  // Publishing checks do not read collection notes. Broken mapping declarations
  // also cannot safely associate notes, but do not prevent static artifact checks.
  const found = mode === "system_definition" ? [] : discoverFiles(files, metadataDirectory, exclusionPatterns(config.exclude_paths));
  const { paths, read } = withPlanned(files, found, options.planned);
  const notes = paths.filter((path) => path.endsWith(".md"));
  // A system definition has only its published artifacts, and `paths` is empty there (CR-14).
  if (followsLine02(declaredVersion))
    for (const path of pathsOfSeveralFiles([...paths, ...(metadataEntries.length ? filesBelow(files, metadataDirectory, []) : [])]))
      add(results, config, "path", path, "CM-622", "Several files have this path, because their names differ only in their Unicode form");
  for (const path of paths) if (!path.endsWith(".md")) assets.add(path.normalize("NFC"));
  const cache = options.notes ?? new NoteCache();
  const configKey = options.notes && keyOf(config);
  /** What the check of one note reads besides the note, for each type. */
  const contexts = new Map<string, string | undefined>();
  const contextOf = (noteType: string, schema: Data): string | undefined => {
    if (!options.notes) return undefined;
    if (!contexts.has(noteType)) {
      const own = keyOf([noteType, schema, schemaIssues.has(noteType), trackingDeclared, markersUsable]);
      contexts.set(noteType, own && configKey && `${configKey} ${own}`);
    }
    return contexts.get(noteType);
  };
  const trackingDeclared = !!requiredExtensions["typedmark:template-tracking"];
  for (const name of associationIssue ? [] : notes) {
    // The model and its findings have the normalized path (CR-33). Only the reading needs the name on the disk.
    const notePath = name.normalize("NFC");
    const text = cache.text(name, read(name));
    if (!text.document) {
      const { error } = text;
      add(results, config, "invalid_note_frontmatter", notePath, frontmatterFailureRule(error, "MN-118"), errorMessage(error));
      documents.push({
        path: notePath,
        digest: text.digest,
        stored: {},
        body: error instanceof FrontmatterError ? error.body : "",
        frontmatterValid: false,
        candidates: candidateTypes(selectNoteType(config, notePath, {}, false)),
      });
      continue;
    }
    const { document, bodyLine, exact } = text;
    const association = selectNoteType(config, notePath, document.data, document.hasFrontmatter);
    const candidates = candidateTypes(association);
    documents.push({
      path: notePath,
      digest: text.digest,
      stored: document.data,
      body: document.body,
      bodyLine,
      hasFrontmatter: document.hasFrontmatter,
      frontmatterValid: true,
      candidates,
      ...(exact ? { exact } : {}),
    });
    if (!association.matched) continue;
    if (!candidates.length || !schemas.has(candidates[0]!)) {
      add(results, config, "invalid_note_type_mapping", notePath, "CM-114", "The winning mapping does not resolve to one known concrete note type");
      continue;
    }
    const noteType = candidates[0]!;
    const schema = schemas.get(noteType);
    if (!schema || schema.abstract === true) {
      add(results, config, "invalid_note_type_mapping", notePath, "CM-114", `Unknown or abstract note type ${noteType}`);
      continue;
    }
    const partial = schemaIssues.has(noteType);
    const validation = cache.checked(name, text, contextOf(noteType, schema), () =>
      validateNote(
        notePath,
        document.data,
        document.body,
        noteType,
        partial ? {} : schema,
        config,
        partial,
        trackingDeclared,
        markersUsable ? markerArchived(config, notePath, document.data, document.hasFrontmatter) : undefined,
        markersUsable,
      ),
    );
    results.push(...validation.results);
    effectiveNotes.push({
      path: notePath,
      noteType,
      values: validation.values,
      fields: validation.fields,
      stored: document.data,
      body: document.body,
      bodyLine,
      problems: validation.results,
    });
  }
  // The files of a plan are not there yet, and the next reading needs the ones that it replaces.
  if (!options.planned) options.notes?.keep(notes);

  const linkedModel = model(report(version, mode, requiredExtensions, evaluatedExtensions, evaluation, results));
  for (const note of effectiveNotes) {
    const schema = schemas.get(note.noteType);
    if (!schema || schemaIssues.has(note.noteType) || !usesLinkedNotes(schema.storage)) continue;
    validateStorage(note, schema, note.noteType, config, results, markersUsable, linkedNotePath(linkedModel, note));
  }

  const concreteSchemas = new Map([...schemas].filter(([name, schema]) => !schemaIssues.has(name) && !schema.abstract));
  validateUniqueness(effectiveNotes, concreteSchemas, config, results);
  // CR-14: a definition declares cardinality; its scaffold is not live notes.
  // Declaration validity is checked above, and imports validate actual counts
  // against the materialized target in instantiated_collection mode.
  if (mode !== "system_definition" && (!associationIssue || notes.length === 0))
    validateCounts(effectiveNotes, concreteSchemas, metadataDirectory, config, results);
  for (const finding of validateRelationships(model(report(version, mode, requiredExtensions, evaluatedExtensions, evaluation, results)))) {
    add(results, config, finding.code, finding.path, finding.rule_id, finding.message, {
      note_type: finding.note_type,
      ...(finding.field ? { field: finding.field } : {}),
      ...(finding.relationship ? { relationship: finding.relationship } : {}),
    });
  }
  const views = validateViews(files, metadataDirectory, model(report(version, mode, requiredExtensions, evaluatedExtensions, evaluation, results)), registry);
  results.push(...views.results);
  const expansions = validateExpansions(
    model(report(version, mode, requiredExtensions, evaluatedExtensions, evaluation, results)),
    registry,
    views.sources,
    templates,
    options.fill,
  );
  results.push(...expansions.results);
  if (expansions.incomplete) evaluation = "incomplete";
  for (const extension of expansions.blocked)
    if (evaluatedExtensions[extension]) {
      delete evaluatedExtensions[extension];
      evaluation = "incomplete";
    }
  if (views.incomplete) evaluation = "incomplete";
  for (const extension of views.blocked.keys()) {
    delete evaluatedExtensions[extension];
    evaluation = "incomplete";
  }
  const translations = evaluatedExtensions[TRANSLATIONS] ? readTranslations(files, metadataDirectory, registry) : undefined;
  if (translations) {
    for (const failure of translations.failures) add(results, config, failure.code, failure.path, failure.rule, failure.message);
    if (translations.incomplete) evaluation = "incomplete";
  }
  const automations = validateAutomations(
    files,
    metadataDirectory,
    model(report(version, mode, requiredExtensions, evaluatedExtensions, evaluation, results)),
    registry,
  );
  results.push(...automations.results);
  if (automations.incomplete) evaluation = "incomplete";
  if (automations.blocked) delete evaluatedExtensions["typedmark:automation"];
  const tracking = validateTemplateTracking(model(report(version, mode, requiredExtensions, evaluatedExtensions, evaluation, results)), registry, templates);
  results.push(...tracking.results);
  if (tracking.incomplete) evaluation = "incomplete";
  if (tracking.blocked) delete evaluatedExtensions["typedmark:template-tracking"];
  if (associationIssue && notes.length > 0) {
    // Static interpretation above is still useful, but it cannot certify the
    // Core note model or extension semantics that depend on associated notes.
    evaluation = "incomplete";
    for (const extension of [
      "typedmark:reuse",
      "typedmark:expressions",
      "typedmark:queries",
      "typedmark:views",
      "typedmark:items",
      "typedmark:archive-markers",
      "typedmark:expansion",
      "typedmark:template-tracking",
    ]) {
      delete evaluatedExtensions[extension];
    }
  }
  sortResults(results);
  return {
    ...model(report(version, mode, requiredExtensions, evaluatedExtensions, evaluation, results)),
    expansions: expansions.states,
    tables: views.sources,
    translations,
  };
}

const STANDARD_EXTENSIONS: ExtensionMap = {
  "typedmark:template-tracking": "0.1.0",
  "typedmark:authoring": "0.1.0",
  "typedmark:automation": "0.1.0",
  "typedmark:expansion": "0.1.0",
  "typedmark:expressions": "0.1.0",
  "typedmark:reuse": "0.1.0",
  "typedmark:queries": "0.1.0",
  "typedmark:views": "0.1.0",
  "typedmark:items": "0.1.0",
  "typedmark:archive-markers": "0.1.0",
  "typedmark:systems": "0.1.0",
  "typedmark:translations": "0.1.0",
};

// Knowing a standard contract's declaration requirements does not advertise
// support for evaluating its semantics (EXT-21).
function validateExtensionDependencies(required: ExtensionMap, config: Data, results: ValidationResult[]) {
  const dependencies: Record<string, ExtensionMap> = {
    "typedmark:views": { "typedmark:queries": "0.1.0" },
    "typedmark:items": { "typedmark:queries": "0.1.0" },
    "typedmark:expansion": { "typedmark:expressions": "0.1.0" },
  };
  for (const [extension, needed] of Object.entries(dependencies)) {
    if (required[extension] !== "0.1.0") continue;
    for (const [dependency, version] of Object.entries(needed)) {
      if (required[dependency] === version) continue;
      const rule = Object.hasOwn(required, dependency) ? "EXT-15" : "EXT-14";
      add(results, config, "invalid_extension_declaration", "typedmark.md", rule, `${extension} at 0.1.0 requires ${dependency} at ${version}`, { extension });
    }
  }
}

function requireExtension(extension: string, path: string, required: ExtensionMap, config: Data, results: ValidationResult[]) {
  if (!Object.hasOwn(required, extension)) {
    add(results, config, "invalid_extension_declaration", path, "EXT-16", `This construct requires ${extension}`, { extension });
  }
}

function validateReuseDeclaration(files: CollectionFiles, metadataDirectory: string, config: Data, required: ExtensionMap, results: ValidationResult[]) {
  if (Object.hasOwn(config, "default_property_sets")) {
    requireExtension("typedmark:reuse", "typedmark.md", required, config, results);
  }
  const directory = `${metadataDirectory}/property-sets`;
  if (files.kind(directory) !== "folder") return;
  for (const entry of files.list(directory)) {
    if (entry.kind === "file" && entry.name.endsWith(".md")) {
      requireExtension("typedmark:reuse", `${metadataDirectory}/property-sets/${entry.name}`, required, config, results);
    }
  }
}

function validateSystemContract(
  files: CollectionFiles,
  metadataDirectory: string,
  mode: ValidationReport["mode"],
  config: Data,
  required: ExtensionMap,
  evaluated: ExtensionMap,
  registry: SchemaRegistry,
  results: ValidationResult[],
  checkVersion: (data: Data, path: string) => SchemaIssue | undefined,
) {
  const historyPath = `${metadataDirectory}/history.md`;
  const usesSystems = config.version !== undefined || config.scaffold !== undefined || config.composition !== undefined || files.exists(historyPath);
  if (usesSystems && !required["typedmark:systems"]) {
    add(results, config, "invalid_extension_declaration", "typedmark.md", "EXT-16", "System fields, composition, and history require typedmark:systems", {
      extension: "typedmark:systems",
    });
  }
  if ((mode === "system_definition" || mode === "both") && (typeof config.version !== "string" || !isRecord(config.scaffold))) {
    add(results, config, "invalid_system", "typedmark.md", "SCE-7", "A system definition requires version and scaffold");
  }
  if (!evaluated["typedmark:systems"]) return;
  if (isRecord(config.composition) && Array.isArray(config.composition.sources)) {
    const names = new Set<string>();
    for (const source of config.composition.sources) {
      if (!isRecord(source) || typeof source.name !== "string") continue;
      if (source.name === config.name)
        add(results, config, "invalid_composition", "typedmark.md", "CM-131", "Composition cannot reference its own collection identity");
      if (names.has(source.name)) add(results, config, "invalid_composition", "typedmark.md", "CM-130", `Duplicate composition source ${source.name}`);
      names.add(source.name);
    }
  }
  if (!files.exists(historyPath)) return;
  try {
    const history = parseMarkdown(files.read(historyPath)).data;
    const path = historyPath;
    if (checkVersion(history, path)) {
      delete evaluated["typedmark:systems"];
      return;
    }
    const bestEffort = isBestEffortVersion(history.specification_version);
    const shape = validateHistoryShape(history, registry, bestEffort);
    for (const issue of shape.issues) {
      if (issue.severity) results.push({ code: issue.code, severity: issue.severity, path, rule_id: issue.rule, message: issue.message });
      else add(results, config, issue.code, path, issue.rule, issue.message);
    }
    if (!shape.valid) return;
    const entries = Array.isArray(history.history) ? history.history : [];
    for (const issue of validateHistoryOrder(entries)) add(results, config, issue.code, path, issue.rule, issue.message);
    if (typeof config.version === "string" && entries.at(-1)?.version !== config.version)
      add(results, config, "invalid_history", historyPath, "SCE-100", "The last history version must equal the system version");
  } catch (error) {
    add(results, config, "invalid_history", historyPath, frontmatterFailureRule(error, "SCE-95"), errorMessage(error));
  }
}

function loadArtifacts(files: CollectionFiles, directory: string, code: string, rule: string, results: ValidationResult[], config: Data) {
  if (!files.exists(directory)) return [];
  return files
    .list(directory)
    .filter(({ name, kind }) => kind === "file" && name.endsWith(".md"))
    .map(({ name }) => {
      const path = `${directory}/${name}`;
      try {
        return { path, data: parseMarkdown(files.read(path)).data };
      } catch (error) {
        add(results, config, code, path, frontmatterFailureRule(error, rule), errorMessage(error));
        return { path, data: {} };
      }
    });
}

function validateOptionalArtifacts(files: CollectionFiles, metadataDirectory: string, required: ExtensionMap, results: ValidationResult[], config: Data) {
  const definitions = [
    ["typedmark:views", "datasets"],
    ["typedmark:views", "views"],
    [TRANSLATIONS, "translations"],
  ] as const;
  for (const [extension, directory] of definitions) {
    const path = `${metadataDirectory}/${directory}`;
    const hasArtifacts = files.kind(path) === "folder" && files.list(path).some(({ name, kind }) => kind === "file" && name.endsWith(".md"));
    if (hasArtifacts && !required[extension])
      add(results, config, "invalid_extension_declaration", "typedmark.md", "EXT-16", `${directory} requires ${extension}`, { extension });
  }
}

function validateTemplate(
  files: CollectionFiles,
  metadataDirectory: string,
  noteType: string,
  schema: Data,
  results: ValidationResult[],
  config: Data,
  templates: ExpansionTemplate[],
  overrideFile?: string,
  blockedPaths?: ReadonlySet<string>,
) {
  const selected = resolveTemplate(files, metadataDirectory, noteType, schema, overrideFile, blockedPaths);
  const misplaced = selected.kind === "invalid" && ["NTS-45", "NTS-47"].includes(selected.rule);
  // The scaffold names its own path, so it has its own finding, also when the schema names the same one.
  if (misplaced && overrideFile !== undefined) add(results, config, "invalid_system", "typedmark.md", "SCE-16", selected.message, { note_type: noteType });
  if (selected.kind === "derived" || templates.some((template) => template.path === selected.path && template.noteType === noteType)) return;
  const context = { path: selected.path, version: schema.specification_version, noteType, canonical: overrideFile === undefined };
  if (selected.kind === "invalid") {
    templates.push({ ...context, stored: {}, body: "", available: false });
    // A path that breaks the rules for template.file is an error of the schema or scaffold that uses it (CM-538, SCE-16).
    if (!misplaced) add(results, config, "invalid_template", selected.path, selected.rule, selected.message);
    else if (overrideFile === undefined)
      add(results, config, "invalid_note_type_schema", `${metadataDirectory}/schemas/${noteType}.md`, selected.rule, selected.message);
    return;
  }
  const template = selected.document;
  refuseDeepBody(selected.path, template.body);
  templates.push({ ...context, stored: template.data, body: template.body, hasFrontmatter: template.hasFrontmatter });
  for (const failure of validateTemplateFields(template.data, schema, config, noteType)) {
    add(results, config, "invalid_template", selected.path, failure.rule, failure.message, { field: failure.field });
  }
}

function validateNote(
  path: string,
  stored: Data,
  body: string,
  noteType: string,
  schema: Data,
  config: Data,
  partial = false,
  trackingDeclared = false,
  archivedFallback?: boolean,
  markersUsable = false,
) {
  const results: ValidationResult[] = [];
  const fields = noteFieldDefinitions(schema);
  const values: Data = {};

  if (Object.hasOwn(stored, "note_type") && stored.note_type !== noteType) {
    add(
      results,
      config,
      "invalid_field_value",
      path,
      "MN-40",
      "Stored note_type differs from the associated concrete type",
      { note_type: noteType, field: "note_type" },
      schema,
    );
  }

  /** The fix that gives a field its one possible value, unless a writer must not replace the stored one, or JSON has no such value (CR-111, CR-112). */
  const settled = (name: string, value: unknown): { fix?: FixAction } => {
    const definition = fields[name]!;
    const timezone = config.timezone ?? "UTC";
    if (definition.immutable === true && stored[name] !== undefined && stored[name] !== null) return {};
    if (!inJsonAsItIs(value) || validateFieldValue(value, definition, timezone, config.vocabularies)) return {};
    return { fix: { kind: "set_field", field: name, value } };
  };
  /** The mandatory tags, which come from the collection and from the type (MN-125). */
  const mandatory = new Set([...arrayOfStrings(config.mandatory_tags), ...arrayOfStrings(schema.mandatory_tags)].map((value) => value.normalize("NFC")));
  const constant = (name: string) => {
    const definition = fields[name]!;
    const value = definition.const_value;
    // A constant that gets a default inside it is never equal to itself, and one without a mandatory tag gets that tag again.
    const lasting =
      Object.hasOwn(definition, "const_value") &&
      sameData(expandObjectDefaults(value, definition), value) &&
      (name !== "tags" || [...mandatory].every((tag) => Array.isArray(value) && value.some((own) => typeof own === "string" && own.normalize("NFC") === tag)));
    return lasting ? settled(name, value) : {};
  };

  // A title falling back to the name part needs the other effective values first (NTS-192).
  const titleLast = ([name]: [string, FieldDefinition]) => (name === "title" ? 1 : 0);
  for (const [name, definition] of Object.entries(fields).sort((a, b) => titleLast(a) - titleLast(b))) {
    const present = Object.hasOwn(stored, name);
    let value: unknown;
    if (present) value = stored[name];
    // An archive marker supplies an unstored archived state (ARC-6, ARC-7).
    else if (name === "archived" && archivedFallback !== undefined) value = archivedFallback;
    else if (Object.hasOwn(definition, "default_value")) value = definition.default_value;
    else if (name === "note_type") value = noteType;
    else if (name === "title") value = titleFallback(schema.storage, path, values, fields, config.timezone ?? "UTC");
    else if (definition.nullable === true) value = null;
    else {
      add(
        results,
        config,
        "missing_declared_field",
        path,
        "MN-98",
        `${name} has no conforming effective value`,
        { note_type: noteType, field: name, ...constant(name) },
        schema,
      );
      continue;
    }
    value = expandObjectDefaults(value, definition);
    values[name] = value;
    if (value === null) {
      // Removing a stored null restores a concrete default, and an `id` may be absent but not null (CR-112).
      const concrete = Object.hasOwn(definition, "default_value") && definition.default_value !== null;
      const absent = name === "id" && definition.nullable === true;
      const restored = present && (concrete || absent) ? { fix: { kind: "unset_field" as const, field: name } } : {};
      if (definition.nullable !== true || (name === "id" && present))
        add(
          results,
          config,
          "missing_required_field",
          path,
          "MN-99",
          `${name} is explicitly null but is not nullable`,
          { note_type: noteType, field: name, ...restored, ...constant(name) },
          schema,
        );
      continue;
    }
    for (const failure of managedFieldFailures(value, definition, config.timezone ?? "UTC", config.vocabularies)) {
      const field = [name, ...failure.path].join(".");
      const code = failure.rule === "MN-98" ? "missing_declared_field" : failure.rule === "MN-99" ? "missing_required_field" : "invalid_field_value";
      const fix = failure.path.length ? {} : constant(name);
      add(results, config, code, path, failure.rule, `${field} ${failure.message}`, { note_type: noteType, field, ...fix }, schema);
    }
    const aliasFailure = name === "aliases" ? aliasValueFailure(value) : undefined;
    if (aliasFailure) add(results, config, "invalid_field_value", path, aliasFailure.rule, aliasFailure.message, { note_type: noteType, field: name }, schema);
  }

  // CR-37/38 provide no escaping syntax for arbitrary stored property names.
  // Keep their spelling in the message and omit an unrepresentable context.
  const unknownContext = (names: readonly string[]): Partial<ValidationResult> => ({
    note_type: noteType,
    // A top-level name follows MN-25; nested object children may use lower camel case (MN-322).
    ...(names.every((name, index) => (index === 0 ? /^[a-z][a-z0-9_]*(?![\s\S])/u : /^[a-z][a-zA-Z0-9_]*(?![\s\S])/u).test(name))
      ? { field: names.join(".") }
      : {}),
  });
  const declared = new Set(Object.keys(fields));
  for (const field of Object.keys(stored)) {
    if (!partial && !declared.has(field) && !(trackingDeclared && field === "template_regions"))
      add(results, config, "unknown_field", path, "MN-111", `${field} is not declared`, unknownContext([field]), schema);
  }
  const unknownChildren = (value: unknown, definition: FieldDefinition, names: readonly string[], location: string): void => {
    if (definition.type === "list" && definition.items && Array.isArray(value)) {
      // List positions help locate the finding but are not field-name segments.
      value.forEach((item, index) => unknownChildren(item, definition.items!, names, `${location}.${index}`));
    } else if (definition.type === "object" && isRecord(value)) {
      for (const [name, child] of Object.entries(value)) {
        const field = `${location}.${name}`;
        const childNames = [...names, name];
        if (!Object.hasOwn(definition.fields ?? {}, name))
          add(results, config, "unknown_field", path, "MN-112", `${field} is not declared`, unknownContext(childNames), schema);
        else unknownChildren(child, definition.fields![name]!, childNames, field);
      }
    }
  };
  for (const [name, definition] of Object.entries(fields)) unknownChildren(stored[name], definition, [name], name);

  const tags = new Set(arrayOfStrings(values.tags).map((value) => value.normalize("NFC")));
  for (const tag of mandatory) {
    if (!tags.has(tag))
      add(
        results,
        config,
        "invalid_field_value",
        path,
        "MN-128",
        `tags is missing the effective mandatory tag ${tag}`,
        // A null is an empty list here, as for the items of each other list (MN-313).
        { note_type: noteType, field: "tags", ...(Array.isArray(values.tags) || values.tags === null ? { fix: { kind: "add_tag" as const, tag } } : {}) },
        schema,
      );
  }

  validateHeadings(path, body, values.title, schema.headings, noteType, config, results);
  for (const failure of computedFailures(fields, stored, values, config.timezone ?? "UTC", config.vocabularies))
    add(
      results,
      config,
      "invalid_field_value",
      path,
      failure.rule,
      failure.message,
      { note_type: noteType, field: failure.field, ...("value" in failure ? settled(failure.field, failure.value) : {}) },
      schema,
    );
  // Now that each value is known, a derived field without one has a fix too.
  for (const result of results) {
    const { field, rule_id: rule } = result;
    if (rule !== "MN-98" || result.fix || field === undefined || !Object.hasOwn(fields, field)) continue;
    const derived = derivedValue(field, fields, values, config.timezone ?? "UTC");
    if (derived && "value" in derived && !derived.invalid) Object.assign(result, settled(field, derived.value));
  }
  validateStorage({ path, stored, values, fields, problems: results }, schema, noteType, config, results, markersUsable);
  for (const failure of conditionFailures(schema.conditions ?? [], stored, values))
    add(results, config, failure.code, path, failure.rule, failure.message, { note_type: noteType, field: failure.field }, schema);
  return { values, fields, results };
}

/** Whether a report can carry a value without a change: JSON has no large integer, no infinite number, and no NaN. */
function inJsonAsItIs(value: unknown): boolean {
  try {
    return sameData(JSON.parse(JSON.stringify(value)), value);
  } catch {
    return false;
  }
}

/** Whether the other fixes of a note change what its place reads. Then the place is not known before they are done. */
function movesLater(
  { path, stored, values, fields, problems }: Pick<ManagedNote, "path" | "stored" | "values" | "fields" | "problems">,
  storage: StorageDefinition,
  config: Data,
  markersUsable: boolean,
): boolean {
  const fixes = problems.flatMap(({ fix }) => (fix && fix.kind !== "move_note" ? [fix] : []));
  if (!fixes.length) return false;
  const [file, after]: Data[] = [{ ...stored }, { ...values }];
  for (const fix of fixes) {
    if (fix.kind === "set_field") file![fix.field] = after![fix.field] = fix.value;
    else if (fix.kind === "add_tag") file!.tags = after!.tags = [...(Array.isArray(after!.tags) ? after!.tags : []), fix.tag];
    else {
      delete file![fix.field];
      after![fix.field] = fields[fix.field]?.default_value ?? null;
    }
  }
  const timezone = config.timezone ?? "UTC";
  // A computed field can read a date part, so the date parts come first.
  for (const kind of ["from_date", "computed"])
    for (const [name, definition] of Object.entries(fields)) {
      if (!Object.hasOwn(definition, kind) || !Object.hasOwn(file!, name)) continue;
      const derived = derivedValue(name, fields, after!, timezone);
      if (derived && "value" in derived && !derived.invalid) after![name] = derived.value;
    }
  const archived = markersUsable ? markerArchived(config, path, file!) : undefined;
  if (archived !== undefined) after!.archived = archived;
  const [now, later] = [values, after!].map((own) => (own.archived === true && storage.archive ? storage.archive : storage));
  return now !== later || storageFields(now!).some((name) => !sameData(values[name] ?? null, after![name] ?? null));
}

function validateStorage(
  note: Pick<ManagedNote, "path" | "stored" | "values" | "fields" | "problems">,
  schema: Data,
  noteType: string,
  config: Data,
  results: ValidationResult[],
  markersUsable: boolean,
  linked?: LinkedNotePath,
) {
  const { path, stored, values, fields } = note;
  const storage = values.archived === true && schema.storage?.archive ? schema.storage.archive : schema.storage;
  if (!storage) return;
  // Linked-note placeholders need every note; they are checked after the collection is read (NTS-184).
  if (usesLinkedNotes(storage) && !linked) return;
  const timezone = config.timezone ?? "UTC";
  const resolved = checkStoragePath(storage, path, values, fields, timezone, linked);
  /** Where a writer puts the note, when it conforms there. A title that comes from the name is read again at that place. */
  const place = (): { fix?: FixAction } => {
    if (movesLater(note, schema.storage, config, markersUsable)) return {};
    const target = refiledPath(storage, path, values, fields, timezone, linked);
    if ("failure" in target) return {};
    const after = Object.hasOwn(stored, "title") ? values : { ...values, title: titleFallback(schema.storage, target.path, values, fields, timezone) };
    // A link to the note itself reaches the new path then.
    const itself = linked && ((field: string, value: unknown) => (linked(field, value) === path ? target.path : linked(field, value)));
    const check = checkStoragePath(storage, target.path, after, fields, timezone, itself);
    return "path" in check && check.path === target.path ? { fix: { kind: "move_note", path: target.path } } : {};
  };
  if ("failure" in resolved) add(results, config, "path", path, resolved.failure.rule, resolved.failure.message, { note_type: noteType }, schema);
  else if (path.normalize("NFC") !== resolved.path)
    add(results, config, "path", path, "NTS-146", `Expected managed-note path ${resolved.path}`, { note_type: noteType, ...place() }, schema);
}

function validateHeadings(path: string, body: string, title: unknown, headings: Data | undefined, noteType: string, config: Data, results: ValidationResult[]) {
  if (!headings) return;
  const found = extractHeadings(body);
  const h1 = found.filter((item) => item.depth === 1);
  const h2 = found.filter((item) => item.depth === 2).map((item) => item.text);
  const fail = (rule: string, message: string, heading?: string) =>
    add(results, config, "invalid_heading", path, rule, message, { note_type: noteType, ...(heading ? { heading } : {}) });
  const nfc = (value: string) => value.normalize("NFC");
  if (headings.require_h1_title === true && (h1.length !== 1 || typeof title !== "string" || nfc(h1[0]!.text) !== nfc(title) || found[0]?.depth !== 1))
    fail("RHT-53", "The body must have one H1 before other headings, equal to the effective title");
  for (const required of arrayOfStrings(headings.required_h2))
    if (h2.filter((value) => nfc(value) === nfc(required)).length !== 1) fail("RHT-58", `Required H2 ${required} must appear exactly once`, required);
  for (const optional of arrayOfStrings(headings.optional_h2))
    if (h2.filter((value) => nfc(value) === nfc(optional)).length > 1) fail("RHT-59", `Optional H2 ${optional} appears more than once`, optional);
  const declared = new Set([...arrayOfStrings(headings.required_h2), ...arrayOfStrings(headings.optional_h2)].map(nfc));
  if (headings.allow_other_h2 === false) for (const value of h2) if (!declared.has(nfc(value))) fail("RHT-60", `Undeclared H2 ${value} is not allowed`, value);
  if (headings.require_order === true) {
    for (const list of [arrayOfStrings(headings.required_h2), arrayOfStrings(headings.optional_h2)]) {
      const normalized = list.map(nfc);
      const seen = h2.map(nfc).filter((value) => normalized.includes(value));
      if (seen.some((value, index) => normalized.indexOf(value) < normalized.indexOf(seen[index - 1] ?? value)))
        fail("RHT-62", "Declared H2 headings are out of order");
    }
  }
}

/** The message about a value that a note shares with an earlier one. Only the later note has the finding. */
export const duplicateOf = (field: string, path: string): string => `${field} duplicates ${path}`;

function validateUniqueness(notes: ManagedNote[], schemas: Map<string, Data>, config: Data, results: ValidationResult[]) {
  type Policy = { collection: boolean; types: Set<string> };
  type Entry = { note: ManagedNote; value: unknown; definition: FieldDefinition };
  type Group = { field: string; collection: boolean; entries: Entry[] };
  const policies = new Map<string, Policy>();
  policies.set(JSON.stringify(["id", "text"]), { collection: true, types: new Set() });
  // A collection-wide declaration governs same-named, same-typed fields, not
  // just notes whose schema repeats the declaration (or currently has notes).
  for (const [noteType, schema] of schemas)
    for (const [field, definition] of Object.entries(noteFieldDefinitions(schema))) {
      if (!definition.unique || !comparisonDomain(definition)) continue;
      const key = JSON.stringify([field, definition.type]);
      const policy = policies.get(key) ?? { collection: false, types: new Set<string>() };
      if (definition.unique === "collection") policy.collection = true;
      else policy.types.add(noteType);
      policies.set(key, policy);
    }
  const groups = new Map<string, Group>();
  for (const note of notes) {
    for (const [field, definition] of Object.entries(note.fields)) {
      const value = note.values[field];
      const policy = policies.get(JSON.stringify([field, definition.type]));
      if (!policy || (!policy.collection && !policy.types.has(note.noteType)) || value === null || value === undefined) continue;
      // Invalid type-domain values have their own field findings; do not coerce
      // them or let an invalid temporal value throw during comparison.
      if (validateFieldValue(value, { type: definition.type, format: definition.format }, config.timezone ?? "UTC")) continue;
      const key = JSON.stringify([policy.collection ? null : note.noteType, field, definition.type]);
      const group = groups.get(key) ?? { field, collection: policy.collection, entries: [] };
      group.entries.push({ note, value, definition });
      groups.set(key, group);
    }
  }
  for (const group of groups.values()) {
    const compare = (left: Entry, right: Entry) => compareFieldValues(left.value, right.value, left.definition, config.timezone ?? "UTC");
    group.entries.sort((left, right) => compare(left, right) || compareUnicodeCodePoints(left.note.path, right.note.path));
    let first: Entry | undefined;
    for (const entry of group.entries) {
      if (first && compare(first, entry) === 0) {
        const rule = group.field === "id" ? "MN-48" : group.collection ? "FDR-84" : "FDR-83";
        add(results, config, "duplicate_unique_value", entry.note.path, rule, duplicateOf(group.field, first.note.path), {
          note_type: entry.note.noteType,
          field: group.field,
        });
      } else first = entry;
    }
  }
}

function validateCounts(notes: Array<{ noteType: string }>, schemas: Map<string, Data>, metadataDirectory: string, config: Data, results: ValidationResult[]) {
  for (const [noteType, schema] of schemas) {
    if (!schema.count) continue;
    const count = notes.filter((note) => note.noteType === noteType).length;
    if ((schema.count.min !== undefined && count < schema.count.min) || (schema.count.max !== undefined && count > schema.count.max)) {
      add(results, config, "invalid_note_count", `${metadataDirectory}/schemas/${noteType}.md`, "NTS-71", `${noteType} has ${count} managed notes`, {
        note_type: noteType,
      });
    }
  }
}

const discoverFiles = (files: CollectionFiles, metadataDirectory: string, excludes: string[]): string[] =>
  filesBelow(files, "", excludes, (name) => name.normalize("NFC") === metadataDirectory.normalize("NFC") || name === "typedmark.md" || isWork(name));

/** Every file below a folder, without links, excluded paths, and nested collections. `skip` leaves out entries of the folder itself. */
function filesBelow(files: CollectionFiles, folder: string, excludes: string[], skip: (name: string) => boolean = () => false): string[] {
  const result: string[] = [];
  const visit = (directory: string) => {
    for (const { name, kind } of files.list(directory)) {
      const path = directory ? `${directory}/${name}` : name;
      if (directory === folder && skip(name)) continue;
      if (kind === "folder" ? isSubtreeExcluded(path, excludes) : isExcluded(path, excludes)) continue;
      if (kind === "folder") {
        if (!files.exists(`${path}/typedmark.md`)) visit(path);
      } else if (kind === "file") result.push(path);
    }
  };
  visit(folder);
  return result.sort();
}

/** The paths that a change leaves, and how to read each one. A file that is not in the change is read under its name on the disk. */
function withPlanned(files: CollectionFiles, found: string[], planned: PlannedFiles | undefined): { paths: string[]; read: (name: string) => Uint8Array } {
  if (!planned) return { paths: found, read: (name) => files.read(name) };
  const source = new Map<string, string>();
  for (const name of found) {
    const path = name.normalize("NFC");
    if (planned.removed.has(path) || planned.content.has(path)) continue;
    const folder = planned.folders.find(({ from }) => path.startsWith(`${from}/`));
    const target = planned.moved.get(path) ?? (folder ? `${folder.to}${path.slice(folder.from.length)}` : name);
    source.set(target, name);
  }
  return {
    paths: [...new Set([...source.keys(), ...planned.content.keys()])].sort(),
    read: (name) => planned.content.get(name) ?? files.read(source.get(name)!),
  };
}

type Association = { matched: false } | { matched: true; candidate: unknown };

export function candidateTypes(association: Association): string[] {
  return association.matched && typeof association.candidate === "string" ? [association.candidate] : [];
}

// Marker patterns use the mapping regex dialect (ARC-2, CM-102).
function validateArchiveMarkerPatterns(config: Data) {
  const failures: Array<{ rule: string; message: string }> = [];
  if (!Array.isArray(config.archive_markers)) return failures;
  for (const when of config.archive_markers as Data[]) {
    if (!when || typeof when !== "object") continue;
    const patterns = [when.path?.regex, ...Object.values(when.frontmatter ?? {}).map((predicate) => (predicate as Data)?.regex)];
    for (const pattern of patterns)
      if (pattern !== undefined) {
        try {
          fullPattern(pattern);
        } catch {
          failures.push({ rule: "FND-31", message: "Invalid archive marker regular expression" });
        }
      }
  }
  return failures;
}

function validateMappingDeclarations(config: Data, schemas: Map<string, Data>) {
  const failures: Array<{ rule: string; message: string }> = [];
  for (const mapping of config.note_type_mappings ?? []) {
    if (mapping.kind !== "frontmatter_field" && (!schemas.has(mapping.note_type) || schemas.get(mapping.note_type)?.abstract === true)) {
      failures.push({ rule: mapping.kind === "fixed" ? "CM-83" : "CM-92", message: `Mapping target ${mapping.note_type} is not a known concrete note type` });
    }
    const patterns = [mapping.when?.path?.regex, ...Object.values(mapping.when?.frontmatter ?? {}).map((predicate) => (predicate as Data).regex)];
    for (const pattern of patterns)
      if (pattern !== undefined) {
        try {
          fullPattern(pattern);
        } catch {
          failures.push({ rule: "FND-31", message: "Invalid note-type mapping regular expression" });
        }
      }
  }
  return failures;
}

export function selectNoteType(config: Data, path: string, frontmatter: Data, hasFrontmatter: boolean): Association {
  path = path.normalize("NFC");
  const mappings = Array.isArray(config.note_type_mappings) ? config.note_type_mappings : [{ kind: "frontmatter_field", field: "note_type" }];
  for (const mapping of mappings) {
    if (mapping.kind === "frontmatter_field" && Object.hasOwn(frontmatter, mapping.field)) return { matched: true, candidate: frontmatter[mapping.field] };
    if (mapping.kind === "folder" && path.startsWith(mapping.folder.normalize("NFC"))) return { matched: true, candidate: mapping.note_type };
    if (mapping.kind === "tag" && Array.isArray(frontmatter.tags)) {
      const expected = mapping.tag.normalize("NFC");
      if (
        frontmatter.tags.some(
          (tag: unknown) => typeof tag === "string" && (tag.normalize("NFC") === expected || tag.normalize("NFC").startsWith(`${expected}/`)),
        )
      ) {
        return { matched: true, candidate: mapping.note_type };
      }
    }
    if (mapping.kind === "fixed" && matchesWhen(mapping.when, path, frontmatter, hasFrontmatter)) return { matched: true, candidate: mapping.note_type };
  }
  return { matched: false };
}

function matchesWhen(when: Data, path: string, frontmatter: Data, hasFrontmatter: boolean) {
  if (when.path?.equals !== undefined && path !== when.path.equals.normalize("NFC")) return false;
  if (when.path?.under !== undefined && !path.startsWith(when.path.under.normalize("NFC"))) return false;
  if (when.path?.regex !== undefined && !fullPattern(when.path.regex).test(path)) return false;
  if (when.frontmatter && (!hasFrontmatter || !matchesFrontmatterPredicates(when.frontmatter, frontmatter))) return false;
  return true;
}

function add(
  results: ValidationResult[],
  config: Data,
  code: string,
  path: string,
  rule_id: string,
  message: string,
  context: Partial<ValidationResult> = {},
  schema?: Data,
) {
  const configured = code === "unknown_field" && schema?.unknown_field ? schema.unknown_field : config.validation_defaults?.[code];
  const severity = ["error", "warn", "info", "off"].includes(configured) ? configured : (DEFAULT_SEVERITIES[code] ?? "error");
  if (severity === "off") return;
  results.push({ code, severity: severity as Severity, path, rule_id, message, ...context });
}

function report(
  specification_version: string,
  mode: ValidationReport["mode"],
  required_extensions: ExtensionMap,
  evaluated_extensions: ExtensionMap,
  evaluation: "complete" | "incomplete",
  results: ValidationResult[],
): ValidationReport {
  // Artifacts are read under the name that their folder has on the disk (CR-33).
  // A finding of the cache has its path already, and another model can hold it too.
  for (const result of results) {
    const path = result.path.normalize("NFC");
    if (path !== result.path) result.path = path;
  }
  sortResults(results);
  return {
    specification_version,
    mode,
    evaluation,
    required_extensions,
    evaluated_extensions,
    valid: evaluation === "complete" && !results.some((result) => result.severity === "error"),
    results,
  };
}

function sortResults(results: ValidationResult[]) {
  results.sort((left, right) => {
    for (const key of RESULT_ORDER) {
      const leftValue = String(left[key] ?? "");
      const rightValue = String(right[key] ?? "");
      const compared = compareUnicodeCodePoints(leftValue, rightValue);
      if (compared !== 0) return compared;
    }
    return 0;
  });
}

function removePropertyAt(data: Data, pointer: string, key: string): boolean {
  let parent: any = data;
  for (const segment of pointer
    .split("/")
    .slice(1)
    .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"))) {
    if (parent === null || typeof parent !== "object" || !Object.hasOwn(parent, segment)) return false;
    const child = parent[segment];
    if (child === null || typeof child !== "object") return false;
    // YAML aliases may share this node with an opaque value elsewhere.
    parent[segment] = Array.isArray(child) ? [...child] : { ...child };
    parent = parent[segment];
  }
  if (!isRecord(parent) || !Object.hasOwn(parent, key)) return false;
  delete parent[key];
  return true;
}

function safeMetadataDirectory(value: unknown): string {
  return typeof value === "string" && value !== "." && value !== ".." && /^[^/\\]+$/.test(value) ? value : ".typedmark";
}

function readExtensionDeclaration(
  config: Data,
  registry: SchemaRegistry,
): {
  required: ExtensionMap;
  issues: Array<{ rule: string; message: string; extension?: string }>;
} {
  if (!Object.hasOwn(config, "extensions")) return { required: {}, issues: [] };
  // YAML tags can produce Map/Set objects whose Object.entries() looks empty.
  if (!isRecord(config.extensions) || ![null, Object.prototype].includes(Object.getPrototypeOf(config.extensions))) {
    return { required: {}, issues: [{ rule: "EXT-2", message: "extensions must be a mapping of identifiers to exact version strings" }] };
  }
  const entries: Array<[string, string]> = [];
  const issues: Array<{ rule: string; message: string; extension?: string }> = [];
  for (const [id, version] of Object.entries(config.extensions)) {
    const errors = registry.validate("defs.schema.json#/$defs/extension_requirements", { [id]: version });
    if (!errors.length && typeof version === "string") entries.push([id, version]);
    else if (errors.some((error) => error.keyword === "propertyNames")) {
      issues.push({ rule: "EXT-4", message: `Invalid extension identifier ${JSON.stringify(id)}` });
    } else {
      issues.push({ rule: "EXT-6", extension: id, message: `Extension ${JSON.stringify(id)} requires a complete exact version string` });
    }
  }
  return { required: Object.fromEntries(entries), issues };
}

function arrayOfStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

// Validate the governed tag grammar and uniqueness on logical strings, without
// normalizing arbitrary data or changing the authored collection/schema model.
function normalizedMandatoryTags(data: Data): Data {
  return {
    ...data,
    ...(Array.isArray(data.mandatory_tags)
      ? {
          mandatory_tags: data.mandatory_tags.map((tag: unknown) => (typeof tag === "string" ? tag.normalize("NFC") : tag)),
        }
      : {}),
  };
}

function isRecord(value: unknown): value is Data {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
function schemaError(errors: Array<{ instancePath?: string; message?: string }>) {
  return errors.map((error) => `${error.instancePath || "/"} ${error.message ?? "is invalid"}`).join("; ");
}

export { STANDARD_EXTENSIONS };
