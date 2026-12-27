import { addedFindings, findingsOfEdit, type AddedFinding } from "./added-findings";
import type { CollectionModel, PlannedFiles } from "./collection-model";
import { applyEdit, blockedTargets, EditError, outsideCollection, planEdit, type EditIssue, type EditPlan } from "./edits";
import { compileExpression } from "./expressions";
import { isTemplatePlaceholder, type FieldDefinition } from "./field-values";
import { planInverse } from "./inverse-links";
import { interruption } from "./journal";
import { materializeStarters, MaterializationError, sequenceOf, starterValues, SYSTEM_RUNTIME, type MaterializationRuntime } from "./materialization";
import { ignoresCase, namesOnDisk, sharedNotes } from "./names-on-disk";
import { linkedNotePath } from "./note-links";
import { followsLine04 } from "./specification-lines";
import { eolOf, regionReceipts, withHeadings } from "./starter-body";
import { resolveStoragePath, storageFields, titleFallback, validateStorageDefinition, type StorageDefinition, type StoragePatterns } from "./storage";
import { serializeMarkdown } from "./system";
import { deriveStarter, resolveTemplate } from "./templates";
import type { ValidationResult } from "./types";
import { noteFieldDefinitions, readCollectionModel } from "./validator";
import { derivedChanges, derivedConflicts, isDerived } from "./writer-values";

type Data = Record<string, any>;
type Fields = Record<string, FieldDefinition>;

export interface CreateRequest {
  noteType: string;
  /** The values of fields. Each one is stored as it is given (ER-28). */
  values?: Record<string, unknown>;
  /** The name part, for a type that leaves it to the author (NTS-181). */
  name?: string;
  /** The clock of the write. */
  runtime?: MaterializationRuntime;
}
export interface FieldNeed {
  field: string;
  /** False for an input that can stay without a value (NTS-197). */
  required: boolean;
  /** Whether the type names the field among the values to ask for (NTS-194). */
  input: boolean;
  type: string;
  /** Why the note cannot be without it. */
  rule?: string;
  message?: string;
  label?: string;
  description?: string;
  format?: string;
  allowed_values?: unknown[];
  allowed_values_from?: string;
  targets?: string[];
}
export interface CreatePlan {
  noteType: string;
  /** The path of the new note, as soon as the values give one. */
  path?: string;
  /** The text of the new note. With something unresolved, it is a draft. */
  content?: string;
  /** The note that is at the path already. Nothing is created then. */
  exists?: string;
  needs: { name?: { message: string; regex?: string }; fields: FieldNeed[] };
  findings: AddedFinding[];
  unresolved: EditIssue[];
  /** Everything that the creation writes, for `applyCreate`. */
  edit?: EditPlan;
}

/** The note at one stage of the plan: its frontmatter, its effective values, and its path when they give one. */
interface Draft {
  data: Data;
  values: Data;
  storage: StoragePatterns;
  path?: string;
  failure?: EditIssue;
}

/** A path and the values that it reads can depend on each other. They settle in a few rounds, or never. */
const ROUNDS = 8;
/** A place for a note without a path yet, to see what else it needs. */
const NO_PATH = "typedmark-new-note.md";
const concrete = (value: unknown) => value !== undefined && value !== null;

/**
 * Plan one new note, with every change that it brings to other notes (ER-28 to ER-34). Nothing
 * is written. A plan that cannot be written says why, and `needs` says what to give next time.
 */
export function planCreate(collectionRoot: string, schemaDirectory: string, request: CreateRequest): CreatePlan {
  const { noteType, name } = request;
  const given: Data = Object.fromEntries(Object.entries(request.values ?? {}).filter(([, value]) => value !== undefined));
  const plan: CreatePlan = { noteType, needs: { fields: [] }, findings: [], unresolved: [] };
  const refuse = (...issues: EditIssue[]) => {
    plan.unresolved.push(...issues);
    return plan;
  };
  const interrupted = interruption(collectionRoot);
  if (interrupted) return refuse({ rule: "ER-14", message: interrupted });
  const before = readCollectionModel({ collectionRoot, schemaDirectory });
  const refused = refusals(before, noteType, given, name);
  if (refused.length) return refuse(...refused);
  const shared = sharedNotes(before.documents);
  if (shared.length) return refuse(...shared.map((message) => ({ rule: "ER-14", message })));

  const { config } = before;
  const timezone: string = config.timezone ?? "UTC";
  const schema = before.schemas.get(noteType)!;
  const fields = noteFieldDefinitions(schema) as Fields;
  const disk = namesOnDisk(collectionRoot);
  // One instant for the whole operation (RHT-174).
  const { instant: now, uuid } = request.runtime ?? SYSTEM_RUNTIME;
  const instant = now();
  const runtime: MaterializationRuntime = { instant: () => instant, uuid };

  const metadata = typeof config.metadata_directory === "string" ? config.metadata_directory : ".typedmark";
  const template = resolveTemplate(collectionRoot, disk.forms(metadata, "folder")[0]!, noteType, schema);
  if (template.kind === "invalid") return refuse({ rule: template.rule, message: template.message });
  const starter = deriveStarter(schema, config, template.kind === "file" ? template.document : undefined);
  const tracking = before.report.required_extensions["typedmark:template-tracking"] !== undefined;
  const receipts = tracking ? regionReceipts(starter.body) : undefined;
  if (receipts && !before.report.evaluated_extensions["typedmark:template-tracking"])
    return refuse({ rule: "EXT-19", message: `${template.path} has tracked regions, and this tool cannot track them in this collection` });

  /** What the note lacks, by field, with the first reason. */
  const missing = new Map<string, EditIssue>();
  const need = (field: string, issue: EditIssue, values: Data) => {
    // A derived field follows its sources, so those are what the caller can give.
    const sources = isDerived(fields[field]) ? sourcesOf(fields[field]!).filter((source) => !concrete(values[source])) : [field];
    for (const source of sources) if (!Object.hasOwn(given, source) && !missing.has(source)) missing.set(source, issue);
  };
  for (const [field, issue] of generatorsWithout(fields, starter.data, given)) missing.set(field, issue);
  const first = materialize();
  if ("rule" in first) return refuse(first);
  const { base, taken } = first;
  const titled = Object.hasOwn(base, "title") && namesTitle(fields.title!, starter.data.title, given);

  /** The note with these links to other notes, at the path that its own values give (NTS-148). */
  const settle = (links: Data): Draft => {
    let path: string | undefined;
    for (let round = 0; ; round++) {
      const data: Data = { ...base, ...links };
      if (titled) data.title = null;
      const linked = linkedNotePath(before, { path: path ?? "", stored: data, fields });
      const values = starterValues(config, { noteType, path: path ?? "", data }, fields);
      const unnamed = titled || (!Object.hasOwn(data, "title") && !Object.hasOwn(fields.title!, "default_value"));
      if (unnamed) values.title = path === undefined ? null : titleFallback(schema.storage, path, values, fields, timezone, linked);
      if (titled) data.title = values.title;
      for (const [field, value] of Object.entries(derivedChanges(fields, data, values, timezone)))
        if (!Object.hasOwn(given, field)) data[field] = values[field] = value;
      const storage = storageOf(schema.storage, values);
      const draft: Draft = { data, values, storage };
      const resolution = resolveStoragePath(storage, values, fields, timezone, name?.normalize("NFC"), linked);
      if ("failure" in resolution) return { ...draft, failure: resolution.failure };
      if (resolution.path === path) return { ...draft, path };
      if (round === ROUNDS) return { ...draft, failure: { rule: "NTS-148", message: "The path of the note depends on its own name, and does not settle" } };
      path = resolution.path;
    }
  };
  const contentOf = ({ data, values }: Draft): string => {
    const { note_type: _, template_regions: __, ...rest } = data;
    const stored = { note_type: noteType, ...rest, ...(receipts ? { template_regions: receipts } : {}) };
    const body = withHeadings(starter.body, schema.headings ?? {}, values.title);
    const text = serializeMarkdown(stored, "");
    return text.replaceAll("\n", eolOf(body)) + body;
  };
  /** The collection with the note, as it would be on the disk. */
  const read = (draft: Draft, path: string): CollectionModel => {
    const planned: PlannedFiles = { content: new Map([[path, Buffer.from(contentOf(draft))]]), removed: new Set(), moved: new Map(), folders: [] };
    return readCollectionModel({ collectionRoot, schemaDirectory }, { planned, fill: { path, instant } });
  };
  /** Errors of the note itself, as far as the caller can do something about them. */
  const errorsOf = (model: CollectionModel, path: string) =>
    addedFindings(before.report.results, model.report.results, []).filter(
      (result) => result.path === path && result.severity === "error" && !["expansion_drift", "invalid_expansion", "inverse_mismatch"].includes(result.code),
    );
  const learn = (errors: readonly ValidationResult[], values: Data) => {
    for (const { field, rule_id: rule, message } of errors) if (field) need(field.split(".")[0]!, { rule, message }, values);
    // A relationship with too few notes can get one from each empty field of its kind (RHT-31).
    for (const { relationship, rule_id: rule, message } of errors) {
      if (rule !== "RHT-31" || !relationship) continue;
      const able = fieldsFor(schema, fields, relationship).filter((field) => [values[field] ?? []].flat().length === 0);
      if (!able.some((field) => missing.has(field))) for (const field of able) need(field, { rule, message }, values);
    }
  };
  /** The answer when the note cannot be written: what is wrong, and what the caller can give. */
  const incomplete = (draft: Draft) => {
    const { inputs = [] } = schema as { inputs?: string[] };
    const open = inputs.filter((field) => !Object.hasOwn(given, field) && !concrete(draft.values[field]));
    const rest = Object.keys(fields).filter((field) => missing.has(field) && !inputs.includes(field));
    const asked = inputs.filter((field) => open.includes(field) || missing.has(field));
    plan.needs.fields = [...asked, ...rest].map((field) => describe(field, fields[field]!, inputs.includes(field), missing.get(field)));
    for (const [field, { rule, message }] of missing)
      if (!plan.unresolved.some((issue) => issue.message.includes(message)))
        refuse({ rule, message: message.includes(field) ? message : `${field}: ${message}` });
    return plan;
  };

  const chosen = place();
  if (!chosen) return plan;
  const { draft, model } = chosen;
  const path = draft.path!;
  plan.content = contentOf(draft);
  if (taken) refuse(taken);
  for (const issue of derivedConflicts(fields, given, draft.values, timezone)) refuse(issue);
  const edit = planEdit(collectionRoot, schemaDirectory, { path, runtime, created: { content: plan.content, before, model, fill: { path, instant } } });
  refuse(...edit.unresolved);
  if (plan.unresolved.length) {
    const errors = errorsOf(model, path);
    learn(errors, draft.values);
    const known = new Set(plan.unresolved.map(({ message }) => message));
    for (const { rule_id: rule, message } of errors) if (!known.has(`${path}: ${message}`)) refuse({ rule, message: `${path}: ${message}` });
  }
  if (missing.size || plan.unresolved.length) return incomplete(draft);
  plan.edit = edit;
  plan.content = edit.files.find((file) => file.path === path)!.content;
  plan.findings = findingsOfEdit(collectionRoot, schemaDirectory, path, edit, Object.keys(given)) ?? [];
  return incomplete(draft);

  /** The first values of the note (RHT-81). A generated value differs from those that the collection has (FDR-75). */
  function materialize(): { base: Data; taken?: EditIssue } | EditIssue {
    const own = { ...schema, frontmatter: Object.fromEntries(Object.entries((schema.frontmatter ?? {}) as Fields).map(withoutMissing)) };
    const schemas = new Map(before.schemas).set(noteType, own);
    const run = (held: CollectionModel["notes"]) =>
      materializeStarters([{ noteType, path: "", starter, values: given }], schemas, config, runtime, held)[0]!.data as Data;
    try {
      return { base: run(before.notes) };
    } catch (error) {
      if (!(error instanceof MaterializationError)) throw error;
      const issue = { rule: error.rule, message: error.message.replace(`${error.rule}: `, "") };
      // The note of today can hold the one value that a clock gives. Then its path is the answer.
      return error.rule === "FDR-75" ? { base: run([]), taken: issue } : issue;
    }
  }
  function withoutMissing([field, definition]: [string, FieldDefinition]): [string, FieldDefinition] {
    return [field, missing.has(field) ? { ...definition, generated: false } : definition];
  }

  /** Find the place of the note, and the links back that it needs there (ER-31). Undefined when the plan has its answer. */
  function place(): { draft: Draft; model: CollectionModel } | undefined {
    const plain = settle({});
    const at = (path: string | undefined): Draft => ({ data: plain.data, values: plain.values, storage: plain.storage, path });
    const found = plain.failure && sought(plain);
    let draft = found ? at(found) : plain;
    for (let round = 0; round <= ROUNDS; round++) {
      const model = open(draft);
      if (!model) return undefined;
      const links = linksBack(model, draft.path!);
      if (!links) return undefined;
      const linked = Object.keys(links).length ? settle(links) : plain;
      if (linked.path === draft.path) {
        const complete = linked === plain ? model : open(linked);
        return complete && { draft: linked, model: complete };
      }
      if (linked.failure) {
        fail(linked);
        return undefined;
      }
      // The links are looked up again from the new place.
      draft = at(linked.path);
    }
    refuse({ rule: "NTS-148", message: "The path of the note depends on the notes that link to it, and does not settle" });
    return undefined;
  }
  /** A folder can read a link that the note only gets as a link back. The name of the note is enough to find such links. */
  function sought({ data, values, storage }: Draft): string | undefined {
    const named = resolveStoragePath({ ...storage, folder_pattern: "" }, values, fields, timezone, name?.normalize("NFC"));
    if ("failure" in named || before.documents.some(({ path }) => path === named.path)) return undefined;
    const model = read({ data, values, storage }, named.path);
    if (!model.notes.some((note) => note.path === named.path && note.noteType === noteType)) return undefined;
    const links = linksBack(model, named.path);
    return links && settle(links).path;
  }
  /** The collection with the note at its path, or undefined when there is no such path or it is not free. */
  function open(draft: Draft): CollectionModel | undefined {
    if (draft.failure) {
      fail(draft);
      return undefined;
    }
    const path = draft.path!;
    plan.path = path;
    plan.content = contentOf(draft);
    const caseless = ignoresCase(collectionRoot);
    const known = before.documents.find((document) => document.path === path || (caseless && document.path.toLowerCase() === path.toLowerCase()));
    if (known) {
      plan.exists = known.path;
      refuse({ rule: "NTS-152", message: `${known.path} exists already` });
      return undefined;
    }
    const outside = outsideCollection(config, path, true);
    const blocked = outside ? [] : blockedTargets(collectionRoot, disk, [{ from: path, to: path }], () => false);
    refuse(...(outside ? [{ rule: "ER-14", message: `${path} cannot be used: ${outside}` }] : []), ...blocked.map((message) => ({ rule: "NTS-152", message })));
    if (outside || blocked.length) return undefined;
    const model = read(draft, path);
    const digests = new Map(model.documents.map((document) => [document.path, document.digest]));
    if (model.documents.length !== before.documents.length + 1 || before.documents.some((document) => digests.get(document.path) !== document.digest)) {
      refuse({ rule: "ER-14", message: "The collection changed while the plan was made; make the plan again" });
      return undefined;
    }
    const note = model.notes.find((candidate) => candidate.path === path);
    if (note?.noteType === noteType) return model;
    const type = note?.noteType ?? model.documents.find((document) => document.path === path)!.candidates?.[0];
    refuse({
      rule: type ? "CM-73" : "CM-72",
      message: type ? `The mappings of the collection give ${path} the type ${type}` : `No mapping of the collection gives ${path} the type ${noteType}`,
    });
    return undefined;
  }
  /** The links that the note needs to notes that link to it already. */
  function linksBack(model: CollectionModel, path: string): Data | undefined {
    const note = model.notes.find((candidate) => candidate.path === path)!;
    const changes = [...(planInverse(model, note, {}, note.values, before).changes.get(path)?.values() ?? [])];
    const denied = changes.filter(({ field }) => Object.hasOwn(given, field) && given[field] === null);
    for (const { field, added } of denied)
      refuse({ rule: "ER-31", message: `${path}: ${field} is given without a value, but ${[...added.values()].join(", ")} links to this note` });
    return denied.length ? undefined : Object.fromEntries(changes.map(({ field, value }) => [field, value]));
  }
  /** Say why there is no path, and look at the rest of the note from a place of its own. */
  function fail(draft: Draft): void {
    const { storage, values, failure } = draft;
    const { note_name_pattern: pattern, note_name_regex: regex } = storage;
    if (pattern === undefined && !name) {
      const message = `A new ${noteType} needs a name`;
      plan.needs.name = { message, ...(regex === undefined ? {} : { regex }) };
      refuse({ rule: "NTS-150", message });
    }
    const empty = storageFields(storage).filter((field) => !concrete(values[field]));
    for (const field of empty) need(field, { rule: "NTS-130", message: `The path of the note reads ${field}` }, values);
    if (!empty.length && !plan.needs.name) refuse(failure!);
    else if (empty.some((field) => Object.hasOwn(given, field))) refuse(failure!);
    const errors = errorsOf(read(draft, NO_PATH), NO_PATH).filter(
      ({ code, field }) => !["path", "invalid_heading"].includes(code) && (field !== "title" || concrete(values.title)),
    );
    learn(errors, values);
    for (const { field, rule_id: rule, message } of errors) if (field && Object.hasOwn(given, field.split(".")[0]!)) refuse({ rule, message });
    incomplete(draft);
  }
}

/** Write a plan with nothing unresolved, all or nothing (ER-14). It fails when something is at the path by now. */
export function applyCreate(collectionRoot: string, plan: CreatePlan): void {
  if (plan.unresolved.length || !plan.edit) throw new EditError("ER-34", "The plan of the note has unresolved issues");
  applyEdit(collectionRoot, plan.edit);
}

/** Why the request cannot be planned at all. */
function refusals(model: CollectionModel, noteType: string, given: Data, name: string | undefined): EditIssue[] {
  const broken = model.configurationIssue ?? model.associationIssue;
  if (broken) return [{ rule: "ER-34", message: `The configuration of the collection has an error: ${broken}` }];
  const schema = model.schemas.get(noteType);
  if (!schema) return [{ rule: "CM-114", message: `The collection has no note type ${noteType}` }];
  const issue = model.schemaIssues?.get(noteType);
  if (issue)
    return [
      { rule: issue.specificationVersion ? "FND-92" : issue.extension ? "EXT-19" : "CM-308", message: `The type ${noteType} cannot be used: ${issue.message}` },
    ];
  if (schema.abstract === true) return [{ rule: "CM-114", message: `${noteType} is abstract, so no note can have this type` }];
  const storage = schema.storage as StorageDefinition;
  const formats = validateStorageDefinition(storage, undefined, followsLine04(schema.specification_version));
  if (formats.length) return formats;
  const issues: EditIssue[] = [];
  if (Object.hasOwn(given, "note_type") && given.note_type !== noteType)
    issues.push({ rule: "MN-40", message: `note_type is ${String(given.note_type)}, but the note gets the type ${noteType}` });
  const fields = noteFieldDefinitions(schema);
  const allowed = ["info", "off"].includes(schema.unknown_field ?? model.config.validation_defaults?.unknown_field);
  for (const field of Object.keys(given)) {
    if (field === "template_regions") issues.push({ rule: "RHT-201", message: "template_regions comes from the template, and cannot be given" });
    else if (!Object.hasOwn(fields, field) && !allowed) issues.push({ rule: "MN-111", message: `${noteType} does not declare a field ${field}` });
  }
  if (name !== undefined) {
    const free = [storage, ...(storage.archive ? [storage.archive] : [])].some((branch) => branch.note_name_pattern === undefined);
    if (!free) issues.push({ rule: "NTS-148", message: `A ${noteType} gets its name from its fields: ${storage.note_name_pattern}. Give those, and no name` });
    else if (/[/\\\p{Cc}]/u.test(name)) issues.push({ rule: "NTS-180", message: `The name ${JSON.stringify(name)} cannot be the name of a file` });
  }
  return issues;
}

/** The fields whose generator this tool does not have, and that nothing else fills (FDR-74). */
function generatorsWithout(fields: Fields, starter: Data, given: Data): Array<[string, EditIssue]> {
  return Object.entries(fields).flatMap(([field, definition]) => {
    const { generated } = definition;
    const own = !generated || (typeof generated === "string" ? generated !== "ulid" : sequenceOf(definition) !== undefined);
    if (own || Object.hasOwn(given, field) || !isTemplatePlaceholder(starter[field] ?? null, definition)) return [];
    return [[field, { rule: "FDR-74", message: `This tool cannot generate ${field}, so it needs a value` }] as [string, EditIssue]];
  });
}

/** Whether the title is the name of the note, because nothing else gives one (NTS-192). */
const namesTitle = (definition: FieldDefinition, starter: unknown, given: Data) =>
  !Object.hasOwn(given, "title") &&
  !isDerived(definition) &&
  !Object.hasOwn(definition, "default_value") &&
  !definition.generated &&
  isTemplatePlaceholder(starter ?? null, definition);

const storageOf = (storage: StorageDefinition, values: Data): StoragePatterns => (values.archived === true && storage.archive ? storage.archive : storage);

/** The fields that can hold a link to a type of which the relationship needs a note. */
function fieldsFor(schema: Data, fields: Fields, relationship: string): string[] {
  const allowed = Object.entries((schema.relationships?.[relationship]?.allowed_note_types ?? {}) as Record<string, { min?: number }>);
  const wanted = new Set(allowed.filter(([, { min = 0 }]) => min > 0).map(([type]) => type));
  return Object.entries(fields).flatMap(([field, definition]) => {
    const { targets } = definition.type === "list" && definition.items ? definition.items : definition;
    return definition.relationship_kind === relationship && (!targets || targets.some((type) => wanted.has(type))) ? [field] : [];
  });
}

/** The fields that a derived field reads. */
function sourcesOf(definition: FieldDefinition): string[] {
  const { from_date: part, computed } = definition as FieldDefinition & { from_date?: { field: string } };
  if (part) return [part.field];
  return compileExpression(computed!).flatMap((entry) => ("reference" in entry ? [entry.reference] : []));
}

/** What a person or an agent must know about a field to give it a value. */
function describe(field: string, definition: FieldDefinition, input: boolean, issue: EditIssue | undefined): FieldNeed {
  const { label, description } = definition as { label?: string; description?: string };
  const { format, allowed_values, allowed_values_from, targets } = definition.type === "list" && definition.items ? definition.items : definition;
  const type = definition.type === "list" && definition.items ? `list of ${definition.items.type}` : definition.type;
  const hints = Object.entries({ label, description, format, allowed_values, allowed_values_from, targets }).filter(([, value]) => value !== undefined);
  return { field, required: issue !== undefined, input, type, ...issue, ...Object.fromEntries(hints) };
}
