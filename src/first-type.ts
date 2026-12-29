import { readFileSync } from "node:fs";
import { join } from "node:path";
import { affectedNotes, notAccepted } from "./affected-notes";
import { noteFieldDefinitions, type CollectionModel, type ManagedNote, type PlannedFiles } from "./collection-model";
import type { CollectionState } from "./collection-state";
import { plannedFiles } from "./added-findings";
import { bodyStart, EditError, mandatoryTags, planEdit, setNoteField, type EditIssue } from "./edits";
import { explained } from "./field-needs";
import { digest } from "./journal";
import { locateBodyBlocks } from "./markdown-headings";
import { namesOnDisk, severalFiles } from "./names-on-disk";
import { noteRepair, refusal } from "./repair";
import type { RetypeOptions, RetypePlan } from "./retype";
import { eolOf, withHeadings } from "./starter-body";
import type { FixAction, ValidationResult } from "./types";
import { readCollectionModel, type Reuse } from "./validator";
import { cycleIssues, givenValues, unclearIssues } from "./writer-values";
import { sameData } from "./canonical";

type Data = Record<string, unknown>;
interface Reading {
  collectionRoot: string;
  schemaDirectory: string;
  /** The collection as it is. */
  before: CollectionModel;
  state: CollectionState;
  reuse: Reuse;
}
export const BLOCK_INFO = "typedmark-preserved";

/**
 * Complete a plan that gives a note its first type, or that brings a note in line with the type that it
 * has. Nothing leaves the note: a field that the type does not declare and a section that it does not
 * permit stay, and the findings say so. This is no re-typing, so there is nothing to preserve (RT-1).
 * The plan adds what the type asks for and what has one answer, and stops when the note would not conform.
 */
export function planOwnType({ collectionRoot, schemaDirectory, before, state, reuse }: Reading, plan: RetypePlan, options: RetypeOptions): RetypePlan {
  const { path, to } = plan;
  const refuse = (...issues: EditIssue[]) => {
    plan.unresolved.push(...issues);
    delete plan.content;
    return plan;
  };
  const document = before.documents.find((candidate) => candidate.path === path)!;
  const own = before.notes.find((candidate) => candidate.path === path);
  const first = own === undefined;
  if (document.frontmatterValid === false) return refuse({ rule: "ER-1", message: `The frontmatter of ${path} cannot be read. Correct it in the file first` });
  const forms = namesOnDisk(collectionRoot).forms(path);
  if (forms.length > 1) return refuse({ rule: "ER-14", message: severalFiles(path, forms.length) });
  const bytes = readFileSync(join(collectionRoot, forms[0]!));
  const original = bytes.toString("utf8");
  if (digest(bytes) !== document.digest) return refuse({ rule: "ER-14", message: `${path} changed while the plan was made; make the plan again` });
  if (!Buffer.from(original).equals(bytes)) return refuse({ rule: "ER-14", message: `${path} is not valid UTF-8, so its text cannot be written again` });

  const schema = before.schemas.get(to)!;
  const fields = noteFieldDefinitions(schema) as ManagedNote["fields"];
  const { values: given, unclear } = givenValues(options.values, fields);
  const { values: moved, issues } = mappedValues(document.stored, fields, options.map, given);
  issues.push(...cycleIssues(given), ...unclearIssues(unclear, before, to));
  if (issues.length) return refuse(...issues);
  const asked: Data = { ...moved, ...given };

  const read = (content: string) => {
    const planned: PlannedFiles = { content: new Map([[path, Buffer.from(content)]]), removed: new Set(), moved: new Map(), folders: [] };
    return readCollectionModel({ collectionRoot, schemaDirectory }, { ...reuse, planned });
  };
  const typeAt = (model: CollectionModel, place: string) => model.notes.find((candidate) => candidate.path === place)?.noteType;

  const tags = Object.hasOwn(asked, "tags") ? asked.tags : document.stored.tags;
  const allTags = withMandatory(tags, fields.tags?.default_value, mandatoryTags(before, to));
  plan.addedTags = allTags.added;
  if (allTags.added.length && Object.hasOwn(asked, "tags")) asked.tags = allTags.tags;
  // A type that comes from the folder or from a tag needs no `note_type`, as long as the note keeps it.
  for (const storesType of first || Object.hasOwn(document.stored, "note_type") ? [true] : [false, true]) {
    let text = original;
    try {
      const order = Object.keys(fields);
      if (storesType && document.stored.note_type !== to) text = setNoteField(text, "note_type", to, order);
      if (allTags.added.length && !Object.hasOwn(asked, "tags")) text = setNoteField(text, "tags", allTags.tags, order);
    } catch (error) {
      if (!(error instanceof EditError)) throw error;
      return refuse({ rule: error.rule_id, message: `${path}: ${error.message.slice(error.rule_id.length + 2)}` });
    }
    let model = read(text);
    let note = model.notes.find((candidate) => candidate.path === path);
    if (note?.noteType !== to) {
      const other = note?.noteType;
      return refuse({ rule: other ? "CM-73" : "CM-72", message: mappingMessage(path, to, other) });
    }
    const title = Object.hasOwn(asked, "title") ? asked.title : note.values.title;
    const headed = withOwnHeadings(text, schema.headings ?? {}, title);
    if (headed.text !== text) {
      text = headed.text;
      model = read(text);
      note = model.notes.find((candidate) => candidate.path === path)!;
    }
    plan.addedHeadings = headed.added;
    const fixes = model.report.results.filter(
      (result): result is ValidationResult & { fix: FixAction } => result.path === path && result.fix !== undefined && !refusal(note!, result.fix, false),
    );
    const { set: fixed, complete: stale } = noteRepair(model, note, fixes);
    delete fixed.tags;
    const typed = { content: text, read: document.digest!, changed: text !== original, stale, first, before, state, model };
    const edit = planEdit(collectionRoot, schemaDirectory, { path, set: { ...fixed, ...asked }, typed, runtime: options.runtime }, reuse);
    if (edit.unresolved.length) return refuse(...edit.unresolved);

    plan.targetPath = edit.moves.find(({ from }) => from === path)?.to ?? path;
    const after = edit.files.length ? readCollectionModel({ collectionRoot, schemaDirectory }, { ...reuse, planned: plannedFiles(edit) }) : before;
    if (typeAt(after, plan.targetPath) !== to) {
      if (!storesType) continue;
      return refuse({ rule: "CM-76", message: `${path} would not keep the type ${to} at ${plan.targetPath}` });
    }
    const { moves, rewrites, notRewritten, refreshed, notEvaluated, retargeted, leftBehind, inverse } = edit;
    Object.assign(plan, { moves, rewrites, notRewritten, refreshed, notEvaluated, retargeted, leftBehind, inverse });
    plan.completed = edit.completed.find((entry) => entry.path === plan.targetPath)?.fields ?? [];
    const renamed = new Map(Object.entries(options.map ?? {}));
    for (const name of Object.keys(document.stored)) {
      const target = renamed.get(name) ?? name;
      if (name === "note_type") continue;
      if (Object.hasOwn(fields, target)) plan.carried.push(target === name ? name : `${name} -> ${target}`);
      else plan.undeclared.push(name);
    }
    const results = after.report.results;
    for (const error of results)
      if (error.path === plan.targetPath && error.severity === "error" && error.code !== "expansion_drift")
        plan.unresolved.push({ rule: error.rule_id, message: `${error.code}: ${explained(error, asked, fields)}` });
    plan.affected = affectedNotes(() => before.report.results, results, plan.targetPath, moves);
    plan.unresolved.push(...notAccepted(plan.affected, options.accept));
    if (plan.unresolved.length) return refuse();
    plan.content = edit.files.find((file) => file.path === plan.targetPath)?.content ?? original;
    plan.edit = edit;
    return plan;
  }
  return plan;
}

/** Why a note does not have the type that its frontmatter names (CM-72, CM-73). */
export const mappingMessage = (path: string, wanted: string, found?: string) =>
  found ? `The mappings of the collection give ${path} the type ${found}` : `No mapping of the collection gives ${path} the type ${wanted}`;

/** The values that go to another field of the note. Each one keeps its value, and its old name goes. */
function mappedValues(stored: Data, fields: Data, map: Record<string, string> = {}, given: Data): { values: Data; issues: EditIssue[] } {
  const values: Data = {};
  const issues: EditIssue[] = [];
  const stop = (message: string) => issues.push({ rule: "RT-2", message });
  for (const [source, target] of Object.entries(map)) {
    if (source === target) continue;
    if (!Object.hasOwn(stored, source)) stop(`The note has no field ${source}, so it cannot become ${target}`);
    else if (source === "note_type") stop("note_type is the type of the note, and cannot become another field");
    else if (!Object.hasOwn(fields, target)) stop(`The type has no field ${target}, so ${source} cannot become it`);
    else if (Object.hasOwn(values, target)) stop(`Two fields cannot both become ${target}`);
    else if (Object.hasOwn(given, target)) stop(`${target} is given, and ${source} would become it too`);
    else if (Object.hasOwn(stored, target) && stored[target] !== null && !Object.hasOwn(map, target) && !sameData(stored[target], stored[source]))
      stop(`The note has a value in ${target} already, so ${source} cannot become it`);
    else {
      values[target] = stored[source];
      if (!Object.hasOwn(values, source)) values[source] = undefined;
    }
  }
  return { values, issues };
}

/** The tags with the mandatory ones that are missing, at the end (MN-130). A value that is no list stays as it is, and is a finding. */
function withMandatory(tags: unknown, standard: unknown, mandatory: readonly string[]): { tags: unknown[]; added: string[] } {
  if (tags !== undefined && tags !== null && !Array.isArray(tags)) return { tags: [], added: [] };
  const old: unknown[] = Array.isArray(tags) ? tags : tags === undefined && Array.isArray(standard) ? standard : [];
  const present = new Set(old.map((tag) => String(tag).normalize("NFC")));
  const added = [...new Set(mandatory.map((tag) => tag.normalize("NFC")))].filter((tag) => !present.has(tag));
  return { tags: [...old, ...added], added };
}

/** The text with the headings that its type asks for (ER-29, ER-41). They go above a preservation block, which is the end of a note. */
function withOwnHeadings(text: string, headings: { required_h2?: string[]; require_h1_title?: boolean }, title: unknown): { text: string; added: string[] } {
  const start = bodyStart(text);
  const body = text.slice(start);
  const lines = body.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/gu) ?? [];
  const block = locateBodyBlocks(body).findLast((candidate) => candidate.kind === "code" && candidate.info === BLOCK_INFO);
  const end = block && !lines.slice(block.endLine).join("").trim() ? block.startLine - 1 : lines.length;
  const [own, rest] = [lines.slice(0, end).join(""), lines.slice(end).join("")];
  const next = withHeadings(own, headings, title);
  if (next === own) return { text, added: [] };
  const names = (part: string) =>
    locateBodyBlocks(part)
      .filter(({ kind, depth }) => kind === "heading" && depth! <= 2)
      .map((heading) => heading.text!);
  const known = names(own);
  const added = names(next).filter((name) => !known.includes(name));
  const gap = rest && !/(?:\r\n|\r|\n)[ \t]*(?:\r\n|\r|\n)$/u.test(next) ? eolOf(body) : "";
  return { text: text.slice(0, start) + next + gap + rest, added };
}
