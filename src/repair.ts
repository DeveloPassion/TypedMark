import type { CollectionModel, ManagedNote } from "./collection-model";
import { exactFrontmatter, planRepairs, type EditPlan, type NoteRepair } from "./edits";
import { InputError } from "./errors";
import { integerOf } from "./exact-reading";
import { logicalPath } from "./names";
import { compareUnicodeCodePoints } from "./order";
import { noteOf } from "./read";
import type { Reading } from "./reading";
import { matchesNoteType } from "./reuse";
import type { FixAction, ValidationResult } from "./types";
import { isDerived } from "./writer-values";

type Data = Record<string, unknown>;

/** What to repair. Without a member, it is each finding with a fix. */
export interface RepairScope {
  /** One note: its path, id, name, or alias. */
  note?: string;
  /** The notes of a type, and of the types that extend it. */
  type?: string;
  /** Only the findings that cite one of these rules. */
  rules?: readonly string[];
  /** Only the findings on this field, as `field` of the finding has it. */
  field?: string;
  /** Only the findings whose fix adds this tag. A note, a rule, a field, and a tag name one finding. */
  tag?: string;
  /** Notes that are not repaired themselves, by path. Such a note can still move with a note that it depends on, and its links are kept. */
  skip?: readonly string[];
}
export interface Repair {
  /** The path of the note before the repair. */
  path: string;
  rule_id: string;
  field?: string;
  /** What the plan does. For a move, the path can differ from the one in the report, because another note moves too. */
  fix: FixAction;
}
export interface RepairPlan {
  repairs: Repair[];
  /** Fixes that the plan leaves out, and why. */
  skipped: Array<Repair & { reason: string }>;
  /** The findings that have a fix after the plan, also the skipped ones. Absent when the plan is not complete. */
  left?: Array<Repair & { message: string }>;
  edit: EditPlan;
}
type Fixable = ValidationResult & { fix: FixAction };
const isFixable = (result: ValidationResult): result is Fixable => result.fix !== undefined;
/** A type can ask for several tags, each with its own finding. */
const tagOf = (fix: FixAction): string | undefined => (fix.kind === "add_tag" ? fix.tag : undefined);
const repairOf = ({ path, rule_id, field, fix }: Fixable): Repair => ({ path, rule_id, ...(field === undefined ? {} : { field }), fix });

/**
 * Plan the fixes of a report as one change of the collection (CR-110 to CR-113). The plan reads
 * the collection once and makes its own report, so no fix is older than the notes. A fix says
 * what is wrong, and the writer of `edit` does the rest: it finds the place of each note after all
 * repairs, completes the derived values, and keeps the links. A fix that would bring a problem, such as a
 * new error on any note, is left out with the reason, and the other ones are done.
 */
export function planRepair(reading: Reading, scope: RepairScope = {}): RepairPlan {
  let chosen: Fixable[] = [];
  const skipped: RepairPlan["skipped"] = [];
  let inScope = (_path: string) => true;
  const derived = new Set<string>();
  const keyOf = (path: string, field: string) => JSON.stringify([path, field]);
  const repairsOf = (model: CollectionModel): Map<string, NoteRepair> => {
    inScope = scopeOf(reading, model, scope);
    const rules = new Set(scope.rules);
    const notes = new Map(model.notes.map((note) => [note.path, note]));
    const bare = new Set(model.documents.flatMap(({ path, hasFrontmatter }) => (hasFrontmatter ? [] : [path])));
    const fixes = new Map<string, Fixable[]>();
    for (const result of model.report.results) {
      const note = notes.get(result.path);
      if (!note || !isFixable(result) || !inScope(result.path) || (rules.size && !rules.has(result.rule_id))) continue;
      if ((scope.field ?? result.field) !== result.field || (scope.tag !== undefined && tagOf(result.fix) !== scope.tag)) continue;
      const reason = refusal(note, result.fix, bare.has(note.path));
      if (result.fix.kind === "set_field" && isDerived(note.fields[result.fix.field])) derived.add(keyOf(note.path, result.fix.field));
      if (reason) skipped.push({ ...repairOf(result), reason });
      else fixes.set(note.path, [...(fixes.get(note.path) ?? []), result]);
    }
    chosen = [...fixes.values()].flat();
    return new Map([...fixes].map(([path, results]) => [path, noteRepair(model, notes.get(path)!, results)]));
  };
  const { plan: edit, held } = planRepairs(reading, repairsOf);
  const targets = new Map(edit.moves.map(({ from, to }) => [from, to]));
  const origins = new Map(edit.moves.map(({ from, to }) => [to, from]));
  const contents = new Map(edit.files.map(({ path, content }) => [path, content]));
  const values = new Map<string, Data | undefined>();
  const valuesAfter = (path: string) => {
    if (!values.has(path)) values.set(path, exactFrontmatter(contents.get(targets.get(path) ?? path) ?? ""));
    return values.get(path);
  };
  const sameFinding = ({ path, rule_id, field, fix }: ValidationResult) => JSON.stringify([origins.get(path) ?? path, rule_id, field, fix && tagOf(fix)]);
  const remaining = new Map((edit.unresolved.length ? [] : (edit.after ?? [])).map((result) => [sameFinding(result), result]));
  const findingAfter = (finding: Fixable) => remaining.get(JSON.stringify([finding.path, finding.rule_id, finding.field, tagOf(finding.fix)]));
  /** Why a fix is not done, although its note is a part of the plan. */
  const undone = (finding: Fixable): string | undefined => {
    const own = held.get(finding.path);
    if (own && (own.all || finding.fix.kind === "move_note")) return own.reason;
    const still = findingAfter(finding);
    if (still) return `The finding is still there after the repair: ${still.message}`;
    if (finding.fix.kind === "move_note" && !targets.has(finding.path)) return "The note is in the right place after the repair without a move";
    return undefined;
  };
  /** The fix as the plan does it, with the value that a derived field gets from the repaired ones. */
  const done = (repair: Repair): Repair => {
    const { path, fix } = repair;
    if (fix.kind === "move_note") return { ...repair, fix: { ...fix, path: targets.get(path) ?? fix.path } };
    if (fix.kind !== "set_field" || !derived.has(keyOf(path, fix.field))) return repair;
    const value = valuesAfter(path)?.[fix.field];
    return value === undefined ? repair : { ...repair, fix: { ...fix, value: typeof value === "bigint" ? integerOf(value) : value } };
  };
  const repairs: Repair[] = [];
  for (const finding of chosen) {
    const reason = edit.unresolved.length ? undefined : undone(finding);
    if (reason === undefined) repairs.push(done(repairOf(finding)));
    else skipped.push({ ...repairOf(finding), reason });
  }
  const left = edit.after?.filter((result): result is Fixable => isFixable(result) && inScope(origins.get(result.path) ?? result.path));
  return {
    repairs,
    skipped: skipped.sort((one, other) => compareUnicodeCodePoints(one.path, other.path)),
    ...(left && !edit.unresolved.length ? { left: left.map((result) => ({ ...repairOf(result), message: result.message })) } : {}),
    edit,
  };
}

/** Whether a note is one to repair. A name that the collection does not have is an error, and no empty answer. */
function scopeOf(reading: Reading, model: CollectionModel, { note, type, rules = [], skip = [] }: RepairScope): (path: string) => boolean {
  for (const rule of rules) if (!/^[A-Z]{2,3}-[1-9][0-9]*$/u.test(rule)) throw new InputError(`${JSON.stringify(rule)} is no rule, such as MN-128`);
  if (type !== undefined && !model.schemas.has(type)) throw new InputError(`The collection has no type ${type}`);
  const only = note === undefined ? undefined : noteOf(model, note).path;
  const known = new Set(model.documents.map(({ path }) => path));
  const left = new Set(skip.map((path) => logicalPath(path, reading)));
  for (const path of left) if (!known.has(path)) throw new InputError(`The collection has no note ${path}, so it cannot be skipped`);
  const typed = type === undefined ? undefined : new Set(model.notes.flatMap((own) => (matchesNoteType(model.schemas, own.noteType, type) ? [own.path] : [])));
  return (path) => (only === undefined || path === only) && (!typed || typed.has(path)) && !left.has(path);
}

/** Why a repair cannot do a fix. */
export function refusal(note: ManagedNote, fix: FixAction, bare: boolean): string | undefined {
  if (fix.kind === "move_note") return undefined;
  if (bare) return "The note has no frontmatter block, and a repair does not add one";
  const field = fix.kind === "add_tag" ? "tags" : fix.field;
  if (note.fields[field]?.inverse !== undefined) return `The notes that ${field} links to change with it. Use edit for this field`;
  return undefined;
}

/** All fixes of one note as one change. */
export function noteRepair({ config, schemas }: CollectionModel, note: ManagedNote, results: readonly Fixable[]): NoteRepair {
  const repair: NoteRepair = { set: {}, refile: false, complete: false };
  const tags: string[] = [];
  for (const { fix } of results) {
    if (fix.kind === "move_note") repair.refile = true;
    else if (fix.kind === "add_tag") tags.push(fix.tag);
    // The writer gives a derived field its value, from the other values after the repair.
    else if (isDerived(note.fields[fix.field])) repair.complete = true;
    else repair.set[fix.field] = fix.kind === "set_field" ? fix.value : undefined;
  }
  if (tags.length) {
    const given = Array.isArray(repair.set.tags) ? repair.set.tags : note.stored.tags;
    const standard = note.fields.tags?.default_value;
    const old: unknown[] = Array.isArray(given) ? given : Array.isArray(standard) ? standard : [];
    // In the order of the mandatory tags, behind the tags that are there (MN-130, MN-131).
    const order = [config.mandatory_tags, schemas.get(note.noteType)?.mandatory_tags].flatMap((own) => (own as string[] | undefined) ?? []);
    const place = (tag: string) => order.findIndex((other) => other.normalize("NFC") === tag);
    repair.set.tags = [...old, ...tags.filter((tag) => !old.includes(tag)).sort((left, right) => place(left) - place(right))];
  }
  return repair;
}
