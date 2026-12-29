import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { severalFiles } from "./names";
import { readCollectionModel, type Reuse } from "./folder";
import { affectedNotes, notAccepted } from "./affected-notes";
import { noteFieldDefinitions, type CollectionModel, type ManagedNote, type PlannedFiles } from "./collection-model";
import type { CollectionState } from "./collection-state";
import { plannedFiles } from "./added-findings";
import { bodyStart, editFrontmatter, EditError, mandatoryTags, planEdit, renameFrontmatterKeys, setNoteField, type EditIssue } from "./edits";
import { explained } from "./field-needs";
import { digest } from "./journal";
import { locateBodyBlocks } from "./markdown-headings";
import { namesOnDisk } from "./names-on-disk";
import { noteRepair, refusal } from "./repair";
import type { RetypeOptions, RetypePlan } from "./retype";
import { eolOf, withHeadings } from "./starter-body";
import type { FixAction, ValidationResult } from "./types";
import { givenValues, isDerived, nestedValue, cycleIssues, unclearIssues } from "./writer-values";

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
 * With a first type, it never puts a value in the place of another one that the note has: `--set` does that.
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
  const failed = (error: unknown) => {
    if (!(error instanceof EditError)) throw error;
    return refuse({ rule: error.rule_id, message: `${path}: ${error.message.slice(error.rule_id.length + 2)}` });
  };
  if (digest(bytes) !== document.digest) return refuse({ rule: "ER-14", message: `${path} changed while the plan was made; make the plan again` });
  if (!Buffer.from(original).equals(bytes)) return refuse({ rule: "ER-14", message: `${path} is not valid UTF-8, so its text cannot be written again` });

  const schema = before.schemas.get(to)!;
  const fields = noteFieldDefinitions(schema) as ManagedNote["fields"];
  const { values: given, unclear } = givenValues(options.values, fields);
  const { names, issues } = newNames(document.stored, fields, options.map, given, own);
  issues.push(...cycleIssues(given), ...unclearIssues(unclear, before, to));
  if (issues.length) return refuse(...issues);
  const asked: Data = { ...given };
  let renamed = original;
  /** The values of the note under the names that they have now. */
  const stored: Data = {};
  try {
    for (const [name, value] of Object.entries(document.stored)) {
      // A null makes place for the field that gets its name, but a comment stays.
      if (!names.has(name) && [...names.values()].includes(name)) {
        const without = editFrontmatter(renamed, { [name]: undefined });
        if (remarks(without) !== remarks(renamed))
          return refuse({ rule: "RT-2", message: `${path}: ${name} has a comment. Remove the field, or the comment, first` });
        renamed = without;
      } else stored[names.get(name) ?? name] = value;
    }
    if (names.size) renamed = renameFrontmatterKeys(renamed, names);
  } catch (error) {
    return failed(error);
  }
  // The other side of a field with `inverse` follows its new name.
  for (const name of names.values()) if (fields[name]!.inverse !== undefined && !Object.hasOwn(asked, name)) asked[name] = stored[name];

  const read = (content: string) => {
    const planned: PlannedFiles = { content: new Map([[path, Buffer.from(content)]]), removed: new Set(), moved: new Map(), folders: [] };
    return readCollectionModel({ collectionRoot, schemaDirectory }, { ...reuse, planned });
  };
  const typeAt = (model: CollectionModel, place: string) => model.notes.find((candidate) => candidate.path === place)?.noteType;

  const tags = Object.hasOwn(asked, "tags") ? asked.tags : stored.tags;
  const allTags = withMandatory(tags, fields.tags?.default_value, mandatoryTags(before, to));
  plan.addedTags = allTags.added;
  if (allTags.added.length && Object.hasOwn(asked, "tags")) asked.tags = allTags.tags;
  // A type that comes from the folder or from a tag needs no `note_type`, as long as the note keeps it.
  for (const storesType of first || Object.hasOwn(stored, "note_type") ? [true] : [false, true]) {
    let text = renamed;
    try {
      const order = Object.keys(fields);
      if (storesType && stored.note_type !== to) text = setNoteField(text, "note_type", to, order);
      if (allTags.added.length && !Object.hasOwn(asked, "tags")) text = setNoteField(text, "tags", allTags.tags, order);
    } catch (error) {
      return failed(error);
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
    // A value that no type has judged can mean another thing, so it stays, and its finding says what the type wants. A null can go, when no comment goes with it.
    try {
      for (const name of Object.keys(fixed))
        if (
          (first && (stored[name] ?? null) !== null) ||
          (fixed[name] === undefined && remarks(editFrontmatter(text, { [name]: undefined })) !== remarks(text))
        )
          delete fixed[name];
    } catch (error) {
      return failed(error);
    }
    const typed = { content: text, read: document.digest!, changed: text !== original, stale, first, before, state, model };
    const planned = (values: Data) => {
      const edit = planEdit(collectionRoot, schemaDirectory, { path, set: { ...values, ...asked }, typed, runtime: options.runtime }, reuse);
      const target = edit.moves.find(({ from }) => from === path)?.to ?? path;
      const after =
        edit.unresolved.length || !edit.files.length
          ? before
          : readCollectionModel({ collectionRoot, schemaDirectory }, { ...reuse, planned: plannedFiles(edit) });
      return { edit, target, after };
    };
    let result = planned(fixed);
    // A title that comes from the name is not the same in a name with more parts, so the note stores it then.
    if (Object.hasOwn(fields, "title") && !Object.hasOwn(stored, "title") && !Object.hasOwn(asked, "title") && typeof title === "string") {
      const next = result.after.notes.find((candidate) => candidate.path === result.target);
      if (result.edit.unresolved.length || (next && next.values.title !== title)) {
        const titled = planned({ ...fixed, title });
        // `2026-11-02 - Kickoff.md` has the date of its new name already, so the title is only the rest.
        const [old, now] = [path, titled.target].map((place) => posix.basename(place, ".md"));
        const at = now!.lastIndexOf(title);
        const [front, back] = at < 0 ? ["", ""] : [now!.slice(0, at), now!.slice(at + title.length)];
        const start = shared(front, (part) => old!.startsWith(part));
        const end = shared([...back].reverse().join(""), (part) => old!.endsWith([...part].reverse().join("")));
        const rest = old!.slice(start, old!.length - end).trim();
        if (rest && start + end) {
          const retitled = planOwnType({ collectionRoot, schemaDirectory, before, state, reuse }, plan, { ...options, values: { ...given, title: rest } });
          retitled.completed = [...new Set([...retitled.completed, "title"])].sort();
          return retitled;
        }
        if (!titled.edit.unresolved.length) {
          result = titled;
          fixed.title = title;
        }
      }
    }
    const { edit, after } = result;
    if (edit.unresolved.length) return refuse(...edit.unresolved);

    plan.targetPath = result.target;
    if (typeAt(after, plan.targetPath) !== to) {
      if (!storesType) continue;
      return refuse({ rule: "CM-76", message: `${path} would not keep the type ${to} at ${plan.targetPath}` });
    }
    const { moves, rewrites, notRewritten, refreshed, notEvaluated, retargeted, leftBehind, inverse } = edit;
    Object.assign(plan, { moves, rewrites, notRewritten, refreshed, notEvaluated, retargeted, leftBehind, inverse, carriedFiles: edit.carried });
    const completed = edit.completed.find((entry) => entry.path === plan.targetPath)?.fields ?? [];
    plan.completed = [...new Set([...completed, ...Object.keys(fixed)])].sort();
    plan.notCompleted = edit.notCompleted;
    for (const name of first ? completed : []) {
      const value = nestedValue(stored, name.split(".")) ?? null;
      const next = after.notes.find((candidate) => candidate.path === plan.targetPath)?.stored[name];
      if (value === null) continue;
      if (!isDerived(fields[name])) {
        // Only a time gives way to the time of the write.
        if (!TIME.test(JSON.stringify(value)))
          plan.unresolved.push({
            rule: "MN-303",
            message: `${name} is ${JSON.stringify(value)}, and the type keeps the time of the last write there. Give the field another name in the file`,
          });
      } else if (typeof value === "object" || String(value) !== String(next))
        plan.unresolved.push({
          rule: "FDR-233",
          message: `${name} is ${JSON.stringify(value)}, and the type derives ${JSON.stringify(next)}. Give this value with --set, or give the field another name in the file`,
        });
    }
    for (const name of Object.keys(document.stored)) {
      const target = names.get(name) ?? name;
      if (name === "note_type" || (Object.hasOwn(fixed, name) && fixed[name] === undefined)) continue;
      if (Object.hasOwn(fields, target)) plan.carried.push(target === name ? name : `${name} -> ${target}`);
      else plan.undeclared.push(name);
    }
    const results = after.report.results;
    for (const error of results)
      if (error.path === plan.targetPath && error.severity === "error" && error.code !== "expansion_drift")
        plan.unresolved.push({
          rule: error.rule_id,
          message: `${error.code}: ${explained(error, asked, fields)}${error.rule_id === "RHT-53" ? `. The title is ${JSON.stringify(after.notes.find((candidate) => candidate.path === plan.targetPath)?.values.title)}` : ""}`,
        });
    // A note that waited for this one had no place before. It still has another one than its type gives, which is not worse.
    const misplaced = new Set(before.report.results.flatMap(({ path, code, severity }) => (code === "path" && severity === "error" ? [path] : [])));
    plan.affected = affectedNotes(() => before.report.results, results, plan.targetPath, moves).map((entry) =>
      misplaced.has(entry.path) && entry.message.startsWith("path: ") ? { ...entry, stops: false } : entry,
    );
    // Nobody can accept an error that the change of the other side brings (ER-26).
    const written = new Set(inverse.map((entry) => entry.path));
    for (const { path: other, rule, stops, message } of plan.affected)
      if (stops && written.has(moves.find(({ from }) => from === other)?.to ?? other))
        plan.unresolved.push({ rule: "ER-26", message: `${other}: the link back to ${path} would bring an error (${rule}: ${message}). Correct this first` });
    plan.unresolved.push(...notAccepted(plan.unresolved.length ? [] : plan.affected, options.accept));
    if (plan.unresolved.length) return refuse();
    plan.content = edit.files.find((file) => file.path === plan.targetPath)?.content ?? original;
    plan.edit = edit;
    return plan;
  }
  return plan;
}

const TIME = /^"?\d{4}-\d\d-\d\d(?:[Tt ][\d:.,]+ ?(?:[Zz]|[+-]\d\d(?::?\d\d)?)?)?"?$/u;
/** The number of comments, or more: a `#` in a value counts on both sides of a comparison. */
const remarks = (content: string) => content.split("#").length;

/**
 * How much of what comes before the title in a new name the old name has already, to its end: all of it, or
 * the part from a number on, such as the date behind a prefix that the old name does not have.
 */
function shared(front: string, has: (part: string) => boolean): number {
  for (let from = 0; from < front.length; from++) {
    const part = front.slice(from);
    if ((from === 0 || (/\d/u.test(part) && !/[\p{L}\p{N}]/u.test(front[from - 1]!))) && has(part)) return part.length;
  }
  return 0;
}

/** Why a note does not have the type that its frontmatter names (CM-72, CM-73). */
export const mappingMessage = (path: string, wanted: string, found?: string) =>
  found ? `The mappings of the collection give ${path} the type ${found}` : `No mapping of the collection gives ${path} the type ${wanted}`;

/** The new names of fields of the note. The text of each value stays, so a swap of two names is possible too. */
function newNames(
  stored: Data,
  fields: Data,
  map: Record<string, string> = {},
  given: Data,
  own: ManagedNote | undefined,
): { names: Map<string, string>; issues: EditIssue[] } {
  const names = new Map<string, string>();
  const issues: EditIssue[] = [];
  const stop = (message: string) => issues.push({ rule: "RT-2", message });
  for (const [source, target] of Object.entries(map)) {
    if (source === target) continue;
    if (!Object.hasOwn(stored, source)) stop(`The note has no field ${source}, so it cannot become ${target}`);
    else if (source === "note_type" || target === "note_type") stop("note_type is the type of the note, so it has no part in a change of names");
    else if (!Object.hasOwn(fields, target)) stop(`The type has no field ${target}, so ${source} cannot become it`);
    else if (own && own.fields[source]?.inverse !== undefined)
      stop(`${source} has another side, which must change too. Use edit to give its links to ${target}`);
    else if ([...names.values()].includes(target)) stop(`Two fields cannot both become ${target}`);
    else if (Object.hasOwn(given, target)) stop(`${target} is given, and ${source} would become it too`);
    else if ((stored[target] ?? null) !== null && (map[target] ?? target) === target)
      stop(`The note has a value in ${target} already, so ${source} cannot become it`);
    else names.set(source, target);
  }
  return { names, issues };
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
  // The line that closes the frontmatter can be the end of the file.
  const open = start === text.length && start > 1 && !/[\r\n]$/u.test(text) ? eolOf(text) : "";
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
  const gap = rest && !/(?:\r\n|\r(?!\n)|\n)[ \t]*(?:\r\n|\r|\n)$/u.test(next) ? eolOf(body) : "";
  return { text: text.slice(0, start) + open + next + gap + rest, added };
}
