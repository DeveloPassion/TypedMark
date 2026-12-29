import { posix } from "node:path";
import { refuseConfiguration, type CollectionModel, type CollectionNote, type ManagedNote } from "./collection-model";
import { equalValues, INSIDE_ITSELF } from "./cycles";
import { InputError } from "./errors";
import { inJson, withTexts } from "./exact-integers";
import { present } from "./field-needs";
import { isMapping } from "./field-values";
import { logicalPath, severalFiles } from "./names-on-disk";
import { admittedBy, inspectBodyLinks, isNamed, NoteLinkError, notesNamed, resolveNoteLink, storedLinks, type ParsedNoteLink } from "./note-links";
import { compareUnicodeCodePoints } from "./order";
import { isImplementedVersion, isSpecificationVersion } from "./specification-lines";
import type { StorageDefinition } from "./storage";
import { usableTranslations, type TranslationReport } from "./translation-report";
import { translator } from "./translations";
import type { Severity, ValidationReport, ValidationResult } from "./types";
import { duplicateOf, selectNoteType, validatedModel } from "./validator";

/*
 * Answers about a collection as plain data, for a command, a server, or an editor. Nothing here
 * writes, resolves a link, or checks a rule of its own: the model of the validator has it all.
 */

type Data = Record<string, unknown>;

/** Where a collection is, or its model, for a caller that asks more than one question about one state. */
export type CollectionSource = CollectionModel | { collectionRoot: string; schemaDirectory: string };
const modelOf = (source: CollectionSource): CollectionModel => ("report" in source ? source : validatedModel(source));

/** What the check of the complete collection says. It stands beside each answer about a part of it. */
export type CheckedCollection = Pick<ValidationReport, "specification_version" | "mode" | "evaluation" | "valid">;
export const checkedCollection = ({ specification_version, mode, evaluation, valid }: ValidationReport): CheckedCollection => ({
  specification_version,
  mode,
  evaluation,
  valid,
});

export type FindingCounts = Record<Severity, number>;
export interface FindingGroup {
  severity: Severity;
  code: string;
  rule_id: string;
  count: number;
  /** How many files have it. */
  files: number;
  /** The message of the first one. */
  example: string;
  /** The first files that have it. */
  paths: string[];
}

/** The findings of a report by severity, code, and rule: errors first, then the most frequent. */
export function summarizeFindings({ results }: Pick<ValidationReport, "results">, examples = 3): { counts: FindingCounts; problems: FindingGroup[] } {
  const counts: FindingCounts = { error: 0, warn: 0, info: 0 };
  const groups = new Map<string, FindingGroup & { all: Set<string> }>();
  for (const { severity, code, rule_id, message, path } of results) {
    counts[severity]++;
    const key = JSON.stringify([severity, code, rule_id]);
    const group = groups.get(key) ?? { severity, code, rule_id, count: 0, files: 0, example: message, paths: [], all: new Set<string>() };
    group.count++;
    group.all.add(path);
    groups.set(key, group);
  }
  const order = Object.keys(counts);
  const problems = [...groups.values()]
    .map(({ all, ...group }) => ({ ...group, files: all.size, paths: [...all].slice(0, examples) }))
    .sort((left, right) => order.indexOf(left.severity) - order.indexOf(right.severity) || right.count - left.count);
  return { counts, problems };
}

export interface DescribedType {
  type: string;
  label: string;
  description?: string;
  abstract?: true;
  extends?: string;
  /** The patterns of its folder and its names, also those of the archive, as the schema has them. */
  storage?: StorageDefinition;
  /** The fields to ask for in a new note (NTS-194). */
  inputs?: string[];
  /** Its notes, with the archived and the deleted ones. */
  notes?: number;
  archived?: number;
  deleted?: number;
  /** Why the type cannot be used. */
  problem?: string;
}
export interface DescribedView {
  view: string;
  label: string;
  description?: string;
  layout?: string;
  /** The types of the notes that it can show. */
  types?: string[];
  /** Why the view cannot be shown. */
  problem?: string;
}
export interface CollectionDescription {
  name: string;
  label: string;
  description?: string;
  specification_version: string;
  /** The systems that the collection comes from. */
  sources?: Array<{ name: string; version: string }>;
  extensions: Record<string, string>;
  /** Every Markdown file of the collection. */
  notes?: number;
  /** Those without a known type, and those whose frontmatter cannot be read. No type counts them. */
  without_type?: number;
  unreadable?: number;
  /** Why no note could be read. */
  problem?: string;
  types: DescribedType[];
  views: DescribedView[];
  findings: Pick<ValidationReport, "evaluation" | "valid"> & FindingCounts;
  /** Why a translation file is not used for the requested language. */
  translation_problems?: TranslationReport["problems"];
}

const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const byKey = ([left]: [string, unknown], [right]: [string, unknown]) => compareUnicodeCodePoints(left, right);

/** What a collection holds: its types, its saved views, and the state of its notes. A language changes only labels and descriptions (TRN-13). */
export function describeCollection(source: CollectionSource, options: { language?: string } = {}): CollectionDescription {
  const model = modelOf(source);
  const { config, report, documents, associationIssue: problem } = model;
  refuseConfiguration(model);
  const { artifacts, problems } = usableTranslations(model);
  const find = translator(artifacts, options.language);
  const shown = (value: unknown) => (typeof value === "string" ? (find(value) ?? value) : undefined);
  const about = (id: string, data: Data | undefined) => ({ label: shown(text(data?.label) ?? id)!, description: shown(data?.description) });

  const unreadable = documents.filter(({ frontmatterValid }) => frontmatterValid === false).length;
  const counted = problem ? { problem } : { notes: documents.length, without_type: documents.length - model.notes.length - unreadable, unreadable };
  const ofType = Map.groupBy(model.notes, ({ noteType }) => noteType);
  const types = [...model.schemas].sort(byKey).map(([type, schema]): DescribedType => {
    const issue = model.schemaIssues?.get(type);
    const notes = ofType.get(type) ?? [];
    const having = (field: string) => notes.filter(({ values }) => values[field] === true).length || undefined;
    const own = issue ? { problem: issue.message } : { storage: schema.storage, inputs: schema.inputs };
    const numbers = problem || schema.abstract === true ? {} : { notes: notes.length, archived: having("archived"), deleted: having("deleted") };
    return present({ type, ...about(type, schema), abstract: schema.abstract === true || undefined, extends: text(schema.extends), ...own, ...numbers });
  });
  const views = [...(model.tables ?? [])]
    .filter(([key]) => key.startsWith("view:"))
    .sort(byKey)
    .map(([key, { data, contract, error }]): DescribedView => {
      const view = key.slice("view:".length);
      const layout = isMapping(data?.presentation) ? text(data.presentation.layout) : undefined;
      return present({ view, ...about(view, data), layout, types: contract?.admittedTypes, problem: error?.message });
    });
  const sources: Array<{ name: string; version: string }> | undefined = config.composition?.sources;
  return present({
    name: config.name,
    ...about(config.name, config),
    specification_version: config.specification_version,
    sources: sources?.map(({ name, version }) => ({ name, version })),
    extensions: report.required_extensions,
    ...counted,
    types,
    views,
    findings: { evaluation: report.evaluation, valid: report.valid, ...summarizeFindings(report).counts },
    translation_problems: options.language !== undefined && problems.length ? problems : undefined,
  });
}

/** The most paths that the error about an ambiguous name lists. */
const LISTED = 20;

/** The note that a caller means: by its path, or else by its id, its name, or an alias (NL-18). Nothing decides between two notes. */
export function noteOf(model: CollectionModel, given: string): CollectionNote {
  const path = logicalPath(given.replaceAll("\\", "/")).replace(/^\//u, "");
  for (const candidate of [path, `${path}.md`]) {
    const [found, ...others] = model.documents.filter((document) => document.path === candidate);
    if (others.length) throw new InputError(severalFiles(candidate, others.length + 1));
    if (found) return found;
  }
  const named = notesNamed(model, given);
  const paths = named.length ? named : notesNamed(model, given.replace(/\.md$/u, ""));
  if (paths.length === 1) return model.documents.find((document) => document.path === paths[0])!;
  if (paths.length) {
    const more = paths.length > LISTED ? `, and ${paths.length - LISTED} more` : "";
    const message = `${JSON.stringify(given)} can mean ${paths.length} notes. Give the path of one: ${paths.slice(0, LISTED).join(", ")}${more}`;
    throw new InputError(message, { rule_id: "NL-19", paths: paths.slice(0, LISTED) });
  }
  refuseConfiguration(model);
  if (model.associationIssue) throw new InputError(`The notes of the collection cannot be read: ${model.associationIssue}`);
  if (model.report.mode === "system_definition") throw new InputError("The mode system_definition reads no notes");
  if (model.assets.has(path)) throw new InputError(`${path} is a file of the collection, and no note`);
  throw new InputError(`The collection has no note with the path, id, name, or alias ${JSON.stringify(given)}`);
}
const managedOf = (model: CollectionModel, { path }: CollectionNote) => model.notes.find((note) => note.path === path);

/** Why the values of a note could not be checked against a type. A note without a type is none of these (CM-72). */
function problemOf(model: CollectionModel, document: CollectionNote, managed: ManagedNote | undefined): string | undefined {
  if (document.frontmatterValid === false) {
    const finding = model.report.results.find(({ path, code }) => path === document.path && code === "invalid_note_frontmatter");
    return `The frontmatter cannot be read${finding ? `: ${finding.message}` : ""}`;
  }
  const issue = managed && model.schemaIssues?.get(managed.noteType);
  if (issue) return `The type ${managed.noteType} cannot be used, so the note is not checked against it: ${issue.message}`;
  const association = selectNoteType(model.config, document.path, document.stored, document.hasFrontmatter === true);
  if (!managed && association.matched) return `The collection has no type ${JSON.stringify(plain(association.candidate))} that a note can have`;
  return model.report.evaluation === "incomplete" ? `${unchecked(model)}, so a finding on this note can be missing, and this tool cannot tell` : undefined;
}

/** What an incomplete evaluation left out, as far as the model tells. It does not tell which notes that concerns. */
function unchecked({ config, schemas, tables = new Map(), report }: CollectionModel): string {
  const newer = (what: string, version: unknown) =>
    isSpecificationVersion(version) && !isImplementedVersion(version) ? [`${what} (version ${version} of the specification)`] : [];
  const parts = [
    ...newer("typedmark.md", config.specification_version),
    ...[...schemas].flatMap(([type, schema]) => newer(`the type ${type}`, schema.specification_version)),
    ...[...tables.values()].flatMap(({ path, version }) => newer(path, version)),
    ...Object.keys(report.required_extensions).filter((extension) => !Object.hasOwn(report.evaluated_extensions, extension)),
  ];
  return `The collection is not checked completely${parts.length ? `: this tool did not evaluate ${parts.join(", ")} with every rule` : ""}`;
}

export interface NoteFindings {
  path: string;
  type: string | null;
  /** Why the note is not checked, or not completely. */
  problem?: string;
  findings: ValidationResult[];
  collection: CheckedCollection;
}
/**
 * The findings of the report on one note, and each value that a later note shares with it. The
 * report names such a value only on the later note, and this one is as wrong.
 */
function findingsOn({ report }: CollectionModel, path: string, managed: ManagedNote | undefined): ValidationResult[] {
  const shared = report.results.filter(({ code, field, message }) => code === "duplicate_unique_value" && field && message === duplicateOf(field, path));
  return [
    ...report.results.filter((result) => result.path === path),
    ...shared.map((result) => ({ ...result, path, message: duplicateOf(result.field!, result.path), note_type: managed?.noteType })),
  ];
}

/** The findings on one note, from the check of the complete collection. */
export function noteFindings(source: CollectionSource, note: string): NoteFindings {
  const model = modelOf(source);
  const document = noteOf(model, note);
  const managed = managedOf(model, document);
  return present({
    path: document.path,
    type: managed?.noteType ?? null,
    problem: problemOf(model, document, managed),
    findings: findingsOn(model, document.path, managed),
    collection: checkedCollection(model.report),
  });
}

/** A link of a note. Without `field`, it is in the body. */
export interface OutgoingLink {
  raw: string;
  /** The field that holds it, with dots inside an object. */
  field?: string;
  label?: string;
  embed?: true;
  /** The note or the file that it reaches. */
  path?: string;
  /** It reaches a file that is no note. */
  asset?: true;
  /** Why it reaches nothing. */
  problem?: string;
}
/** A note that links to this one, once for each field and once for the body, which has no `field`. */
export interface IncomingLink {
  path: string;
  field?: string;
}
export interface NoteReading {
  path: string;
  type: string | null;
  title: string | null;
  archived?: true;
  deleted?: true;
  /** Why the frontmatter, or its type, cannot be used, or why the note is not checked completely. */
  problem?: string;
  /** The frontmatter as the file has it. */
  stored: Data;
  /** The values that count and that the file does not have like this: defaults, and a title that comes from the name. */
  effective: Data;
  /** The fields that hold a number of the file as text, because JSON would change it. With dots inside an object, and once for a list. */
  numbers_as_text?: string[];
  body: string;
  links_out: OutgoingLink[];
  links_in: IncomingLink[];
  findings: ValidationResult[];
}

/** One note with its text, its values, its links in both directions, and its findings. */
export function readNote(source: CollectionSource, note: string): NoteReading {
  const model = modelOf(source);
  const document = noteOf(model, note);
  const managed = managedOf(model, document);
  const values = managed?.values ?? document.stored;
  const stored = plain(document.exact ?? document.stored) as Data;
  const effective = managed ? (plain(effectiveOnly(document, managed)) as Data) : {};
  const numbers = new Set([...numbersAsText(document.stored, stored), ...numbersAsText(values, effective)]);
  const title = text(values.title) ?? (managed ? null : posix.basename(document.path, ".md"));
  return present({
    path: document.path,
    type: managed?.noteType ?? null,
    title,
    archived: values.archived === true || undefined,
    deleted: values.deleted === true || undefined,
    problem: problemOf(model, document, managed),
    stored,
    effective,
    numbers_as_text: numbers.size ? [...numbers] : undefined,
    body: document.body,
    links_out: linksOf(model, document, managed),
    links_in: incoming(model).get(document.path) ?? [],
    findings: findingsOn(model, document.path, managed),
  });
}

/** The effective values that the file does not show. A field without any value is left out. */
function effectiveOnly({ stored, exact }: CollectionNote, { values }: ManagedNote): Data {
  return Object.fromEntries(
    Object.entries(values).flatMap(([field, value]) => {
      if (Object.hasOwn(stored, field) ? equalValues(value, stored[field]) : (value ?? null) === null) return [];
      // The defaults inside an object stand beside values of the file, which keep their digits.
      return [[field, exact && Object.hasOwn(exact, field) ? withTexts(value, stored[field], exact[field]) : value]];
    }),
  );
}

/** A value of YAML as JSON can show it: `.inf` as text, a set as a list, and no value inside itself. */
function plain(value: unknown, open: readonly unknown[] = []): unknown {
  if (typeof value === "bigint") return inJson(value);
  if (typeof value === "number" && !Number.isFinite(value)) return String(value);
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Date) return value.toJSON();
  if (value instanceof Uint8Array) return Buffer.from(value).toString("base64");
  if (open.includes(value)) return INSIDE_ITSELF;
  const inner = (part: unknown) => plain(part, [...open, value]);
  if (Array.isArray(value) || value instanceof Set) return [...value].map(inner);
  const entries = value instanceof Map ? [...value] : Object.entries(value);
  return Object.fromEntries(entries.map(([key, part]) => [String(key), inner(part)]));
}

/** The fields where `shown` has a text for a number of `read`. A key that is a long number has other digits there, but the same place. */
function numbersAsText(read: unknown, shown: unknown, field = ""): string[] {
  if (["number", "bigint"].includes(typeof read)) return typeof shown === "string" ? [field] : [];
  if (read === null || typeof read !== "object" || shown === null || typeof shown !== "object") return [];
  // The order of `plain`, which gives an object for a map and a list for a set.
  const parts = read instanceof Map ? Object.fromEntries(read) : read instanceof Set ? [...read] : (read as Data);
  return Object.entries(shown).flatMap(([key, part], index) => {
    const own = Object.hasOwn(parts, key) ? (parts as Data)[key] : Object.values(parts)[index];
    return numbersAsText(own, part, Array.isArray(shown) ? field : field ? `${field}.${key}` : key);
  });
}

/** Every link of a note, the frontmatter first, with what it reaches (NL-8). */
function linksOf(model: CollectionModel, document: CollectionNote, managed: ManagedNote | undefined): OutgoingLink[] {
  const fields = storedLinks(plain(document.stored) as Data, managed?.fields).map(({ link, field, targets }) => ({
    raw: link.raw,
    field,
    ...componentsOf(link),
    ...reached(model, document.path, link, targets),
  }));
  const { links, failures } = document.body.includes("[") ? inspectBodyLinks(document.body) : { links: [], failures: [] };
  const body = [
    ...links.map((link) => ({ at: link.source.start, raw: link.raw, ...componentsOf(link), ...reached(model, document.path, link) })),
    ...failures.map(({ raw, source, error }) => ({ at: source.start, raw, problem: error.message })),
  ];
  return [...fields, ...body.sort((left, right) => left.at - right.at).map(({ at: _, ...link }) => link)];
}
const componentsOf = ({ displayText, embed }: ParsedNoteLink) => ({
  ...(displayText ? { label: displayText } : {}),
  ...(embed ? { embed: true as const } : {}),
});

/** What a link reaches from its note, or why it reaches nothing. */
function reached(model: CollectionModel, from: string, link: ParsedNoteLink, targets?: string[]): Pick<OutgoingLink, "path" | "asset" | "problem"> {
  if (!link.target) return { problem: "It names a place in its own note, and no note" };
  try {
    const found = resolveNoteLink(link, from, model, admittedBy(model, targets));
    if (found.kind !== "unresolved") return { path: found.path, ...(found.kind === "asset" ? { asset: true } : {}) };
  } catch (error) {
    if (!(error instanceof NoteLinkError)) throw error;
    return { problem: error.message };
  }
  if (!isNamed(link)) return { problem: "Nothing has this path" };
  return { problem: targets ? `No note of type ${targets.join(" or ")} has this name` : "Nothing has this name" };
}

/** The links to each note, looked up once per model. */
const incomingLinks = new WeakMap<CollectionModel, Map<string, IncomingLink[]>>();
function incoming(model: CollectionModel): Map<string, IncomingLink[]> {
  const known = incomingLinks.get(model);
  if (known) return known;
  const links = new Map<string, IncomingLink[]>();
  const managed = new Map(model.notes.map((note) => [note.path, note]));
  for (const document of model.documents) {
    const seen = new Set<string>();
    for (const { path, field } of linksOf(model, document, managed.get(document.path))) {
      const key = JSON.stringify([path, field]);
      if (path === undefined || seen.has(key)) continue;
      seen.add(key);
      const incoming = { path: document.path, ...(field === undefined ? {} : { field }) };
      if (!links.get(path)?.push(incoming)) links.set(path, [incoming]);
    }
  }
  incomingLinks.set(model, links);
  return links;
}
