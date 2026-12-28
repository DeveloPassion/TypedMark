import { chmodSync, cpSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { parseDocument, stringify } from "yaml";
import { InputError, messageOf } from "./errors";
import { addedFindings } from "./added-findings";
import { configurationIssues, noteFieldDefinitions, type CollectionModel } from "./collection-model";
import { holdsItself } from "./cycles";
import { markerArchived } from "./archive-markers";
import { collectionState, copyDifferences, refuse, withNotesOf, type CollectionState } from "./collection-state";
import { applyEdit, blockedTargets, frontmatterDocument, planEdit, type EditPlan } from "./edits";
import { classifyConversion, validateFieldValue, type FieldDefinition } from "./field-values";
import { asRead, exactData, inexactDecimal, withDigits } from "./exact-integers";
import { digest, interruption } from "./journal";
import { locateBodyBlocks } from "./markdown-headings";
import { logicalPath, namesOnDisk, severalFiles } from "./names-on-disk";
import { admittedBy, isNamed, linkedNotePath, redirectedLinks, resolveNoteLink, storedLinks, type FieldLink } from "./note-links";
import { deepYaml } from "./nesting";
import { matchesNoteType } from "./reuse";
import { inNoteFolder, namePart, resolveStoragePath, titleFallback } from "./storage";
import type { Severity, ValidationResult } from "./types";
import { sameData } from "./canonical";
import { readCollectionModel, reusing, validatedModel, type Reuse } from "./validator";
import { isWork } from "./work-folder";
import {
  derivedChanges,
  derivedConflicts,
  givenValues,
  immutableChange,
  isDerived,
  nestedValue,
  roundingIssues,
  withNested,
  writeTimes,
  unclearIssues,
  type GivenValues,
} from "./writer-values";
import type { MaterializationRuntime } from "./materialization";

type Data = Record<string, unknown>;
const BLOCK_INFO = "typedmark-preserved";

export interface PreservedSection {
  heading: string;
  markdown: string;
}
export interface PreservedEntry {
  from: string;
  fields?: Data;
  sections?: PreservedSection[];
}
export interface RetypeIssue {
  rule: string;
  message: string;
}
export interface RetypeOptions {
  /** Explicit source-to-target field names (RT-2). */
  map?: Record<string, string>;
  /** Values supplied by the caller for requirements the conversion cannot satisfy. */
  values?: GivenValues;
  /** Paths of other notes that may stop conforming. */
  accept?: string[];
  /** The clock of the write. */
  runtime?: MaterializationRuntime;
}
/** What a re-typing changes for the worse on another note: a new finding, or a link that its field no longer admits. */
export interface AffectedNote {
  /** The path before the re-typing. */
  path: string;
  severity: Severity;
  /** Whether the plan stops until this is accepted: an error, or a lost link. */
  stops: boolean;
  rule: string;
  field?: string;
  message: string;
}
export interface RetypePlan {
  path: string;
  targetPath: string;
  from: string;
  to: string;
  carried: string[];
  preservedFields: string[];
  preservedSections: string[];
  restoredFields: string[];
  restoredSections: string[];
  addedTags: string[];
  addedHeadings: string[];
  unresolved: RetypeIssue[];
  /** Notes that move with a path change, the re-typed note first (RT-9, ER-13). */
  moves: Array<{ from: string; to: string }>;
  /** Links rewritten per written note, because the path or the type changes (RT-9, ER-7 to ER-10). */
  rewrites: Array<{ path: string; links: number }>;
  /** Fields that the write completes on this note: derived values, and the time of the write (FDR-233, MN-303). */
  completed: string[];
  /** Canvases and bases that still name the old place of a file that moves. */
  notRewritten: string[];
  /** Expansions that the re-typing refreshes, and those that it could not evaluate (ER-47). */
  refreshed: EditPlan["refreshed"];
  notEvaluated: EditPlan["notEvaluated"];
  /** Links of `note_field` expansions that do not keep their note. */
  retargeted: EditPlan["retargeted"];
  /** The note as it would be written; absent when the plan cannot be applied. */
  content?: string;
  /** What gets worse on other notes. Each error needs a decision: change that note first, or accept it. */
  affected: AffectedNote[];
  /** The atomic write: the note, every move, and every link rewrite (RT-12, ER-14). */
  edit?: EditPlan;
}

/**
 * Plan converting one managed note to another concrete type without losing
 * information (Note Re-typing, RT-1..RT-20). The plan is validated on a staged
 * copy of the collection; nothing is written here.
 */
export function planRetype(
  collectionRoot: string,
  schemaDirectory: string,
  notePath: string,
  to: string,
  options: RetypeOptions = {},
  reuse: Reuse = {},
): RetypePlan {
  const path = logicalPath(notePath);
  const interrupted = interruption(collectionRoot);
  // Taken before the note is read, so that each later change of the note stops the write.
  const read = digestAt(collectionRoot, path);
  const seen = collectionState(collectionRoot, { notes: false });
  const shared = reusing(schemaDirectory, reuse);
  const model = readCollectionModel({ collectionRoot, schemaDirectory, mode: "instantiated_collection" }, shared);
  const note = model.notes.find((candidate) => candidate.path.normalize("NFC") === path);
  const plan: RetypePlan = {
    path,
    targetPath: path,
    from: note?.noteType ?? "",
    to,
    carried: [],
    preservedFields: [],
    preservedSections: [],
    restoredFields: [],
    restoredSections: [],
    addedTags: [],
    addedHeadings: [],
    unresolved: [],
    moves: [],
    rewrites: [],
    completed: [],
    notRewritten: [],
    refreshed: [],
    notEvaluated: [],
    retargeted: [],
    affected: [],
  };
  const unresolved = (rule: string, message: string) => plan.unresolved.push({ rule, message });
  // The copy that the plan works on does not have the work folder.
  if (interrupted) {
    unresolved("ER-14", interrupted);
    return plan;
  }
  plan.unresolved.push(...configurationIssues(model, "RT-1"));
  if (plan.unresolved.length) return plan;
  const target = model.schemas.get(to);
  const { values: given, unclear } = givenValues(options.values, target && noteFieldDefinitions(target));
  plan.unresolved.push(...roundingIssues(given), ...unclearIssues(unclear, model, to));
  if (!note) unresolved("RT-1", `${notePath} is not a managed note`);
  if (!target || target.abstract || model.schemaIssues?.has(to)) unresolved("RT-1", `${to} is not a valid concrete note type`);
  if (!note || !target || plan.unresolved.length) return plan;
  if (note.noteType === to) {
    unresolved("RT-1", `${notePath} already has type ${to}`);
    return plan;
  }

  const timezone = String(model.config.timezone ?? "UTC");
  const vocabularies = model.config.vocabularies;
  const targetFields = noteFieldDefinitions(target);
  const compatible = (value: unknown, source: FieldDefinition | undefined, definition: FieldDefinition) =>
    !isDerived(definition) &&
    classifyConversion(source ?? { type: "any" }, definition) !== "incompatible" &&
    !validateFieldValue(value, definition, timezone, vocabularies);

  // The model rounds an integer above 2^53, and the whole frontmatter is written again. So the text gives the digits back (RT-3).
  const forms = namesOnDisk(collectionRoot).forms(path);
  if (forms.length > 1) {
    unresolved("ER-14", severalFiles(path, forms.length));
    return plan;
  }
  const document = frontmatterDocument(readFileSync(join(collectionRoot, forms[0]!), "utf8"));
  const exact = (exactData(document) ?? {}) as Data;
  const decimal = inexactDecimal(document);
  if (decimal !== undefined) unresolved("RT-3", `The frontmatter must be written again, and the number ${decimal} would lose digits`);
  for (const [field, value] of Object.entries(note.stored))
    if (holdsItself(value)) unresolved("RT-3", `The frontmatter must be written again, and this tool cannot write ${field}, because its value holds itself`);

  // Existing preservation block (RT-13, RT-18): parse it before moving content.
  const blocks = locateBodyBlocks(note.body);
  const preservation = blocks.filter((block) => block.kind === "code" && block.info === BLOCK_INFO);
  if (preservation.length > 1) unresolved("RT-13", "The note has more than one preservation block");
  let entries: PreservedEntry[] = [];
  if (preservation[0]) {
    try {
      const deep = deepYaml(preservation[0].literal ?? "");
      if (deep) throw new Error(deep);
      const block = parseDocument(preservation[0].literal ?? "", { version: "1.2", schema: "core" });
      if (block.errors[0]) throw block.errors[0];
      const lost = inexactDecimal(block);
      if (lost !== undefined) throw new Error(`the number ${lost} would lose digits`);
      const parsed = exactData(block);
      if (!Array.isArray(parsed)) throw new Error("not a list");
      if (holdsItself(parsed)) throw new Error("it has a value that holds itself");
      entries = parsed as PreservedEntry[];
    } catch (error) {
      unresolved("RT-20", `The preservation block cannot be parsed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (plan.unresolved.length) return plan;

  // Fields (RT-2..RT-5).
  const stored: Data = Object.create(null);
  const preservedFields: Data = Object.create(null);
  /** The exact values that the stored ones come from. */
  const origins: Data = Object.create(null);
  for (const [name, value] of Object.entries(note.stored)) {
    if (name === "note_type") continue;
    const targetName = options.map?.[name] ?? name;
    const definition = Object.hasOwn(targetFields, targetName) ? targetFields[targetName] : undefined;
    if (definition && compatible(value, note.fields[name], definition)) {
      stored[targetName] = value;
      origins[targetName] = exact[name];
      plan.carried.push(name === targetName ? name : `${name} -> ${targetName}`);
    } else {
      preservedFields[name] = exact[name];
      plan.preservedFields.push(name);
    }
  }
  if (note.values.id !== undefined && note.values.id !== null && stored.id === undefined) stored.id = note.values.id;

  // Restore an earlier entry when converting back to its source type (RT-19).
  const restoredSections: PreservedSection[] = [];
  const back = entries.findLastIndex((entry) => entry?.from === to);
  if (back >= 0) {
    const entry = entries[back]!;
    for (const [name, value] of Object.entries(entry.fields ?? {})) {
      const definition = Object.hasOwn(targetFields, name) ? targetFields[name] : undefined;
      if (Object.hasOwn(stored, name) || !definition || !compatible(asRead(value), undefined, definition)) continue;
      stored[name] = asRead(value);
      origins[name] = value;
      delete entry.fields![name];
      plan.restoredFields.push(name);
    }
    restoredSections.push(...(entry.sections ?? []));
    entries[back] = entry;
  }
  // A value that the note brings, also under another name, stays what it is when the caller gives one.
  const brought = { ...stored };
  for (const [name, value] of Object.entries(given)) {
    stored[name] = value;
    delete origins[name];
  }
  const immutable = immutableChange(targetFields, brought, stored, timezone);
  if (immutable) unresolved(immutable.rule, `${path}: ${immutable.field} has a value that must not change. If it is wrong, correct it in the file`);

  // Mandatory tags (RT-6).
  const mandatory = [...((model.config.mandatory_tags as string[]) ?? []), ...((target.mandatory_tags as string[]) ?? [])];
  const tags = Array.isArray(stored.tags) ? [...(stored.tags as string[])] : [];
  for (const tag of mandatory) if (!tags.some((existing) => existing.normalize("NFC") === tag.normalize("NFC"))) tags.push(tag), plan.addedTags.push(tag);
  if (plan.addedTags.length) stored.tags = tags;

  // Body sections (RT-7, RT-8). Lines are 1-based in block positions.
  const lines = note.body.split("\n");
  const headings = blocks.filter((block) => block.kind === "heading" && block.depth === 2);
  const required = ((target.headings?.required_h2 as string[]) ?? []).map((heading) => heading.normalize("NFC"));
  const optional = ((target.headings?.optional_h2 as string[]) ?? []).map((heading) => heading.normalize("NFC"));
  const permitted = (heading: string) => target.headings?.allow_other_h2 !== false || required.includes(heading) || optional.includes(heading);
  const removed = new Set<number>();
  const blockLines = preservation[0] ? range(preservation[0].startLine, preservation[0].endLine) : [];
  for (const line of blockLines) removed.add(line);
  const sections: PreservedSection[] = [];
  headings.forEach((heading, index) => {
    const text = heading.text!.normalize("NFC");
    if (permitted(text)) return;
    const end = (headings[index + 1]?.startLine ?? lines.length + 1) - 1;
    const content = range(heading.endLine + 1, end).filter((line) => !removed.has(line));
    sections.push({ heading: heading.text!, markdown: trimBlankEdges(content.map((line) => lines[line - 1]!)).join("\n") });
    for (const line of [...range(heading.startLine, heading.endLine), ...content]) removed.add(line);
  });
  plan.preservedSections.push(...sections.map((section) => section.heading));
  const kept = lines.filter((_, index) => !removed.has(index + 1));
  let body = trimBlankEdges(kept).join("\n");
  // Restored sections leave the entry; sections the target still forbids stay preserved.
  if (back >= 0) entries[back]!.sections = restoredSections.filter((section) => !permitted(section.heading.normalize("NFC")));
  for (const section of restoredSections) {
    if (!permitted(section.heading.normalize("NFC"))) continue;
    body += `${body ? "\n\n" : ""}## ${section.heading}\n${section.markdown ? `\n${section.markdown}` : ""}`;
    plan.restoredSections.push(section.heading);
  }
  const present = new Set(
    locateBodyBlocks(body)
      .filter((block) => block.kind === "heading" && block.depth === 2)
      .map((block) => block.text!.normalize("NFC")),
  );
  for (const heading of required) {
    if (present.has(heading)) continue;
    body += `${body ? "\n\n" : ""}## ${heading}\n`;
    plan.addedHeadings.push(heading);
  }

  const frontmatter: Data = { note_type: to, ...stored };
  const effective: Data = { ...frontmatter };
  // The current path keeps a marker-archived note archived under the target type (ARC-11).
  const derivedArchived = markerArchived(model.config, path, frontmatter);
  if (derivedArchived !== undefined) effective.archived = derivedArchived;
  for (const [name, definition] of Object.entries(targetFields)) {
    if (!Object.hasOwn(effective, name) && Object.hasOwn(definition, "default_value")) effective[name] = definition.default_value;
  }
  // An unstored title keeps the source note's effective name-part title (NTS-192).
  if (effective.title === undefined)
    effective.title = typeof note.values.title === "string" ? note.values.title : (path.split("/").pop() ?? "").replace(/\.md$/u, "");
  // The time of this write, then the derived values, which can read it (MN-303, FDR-233).
  const store = (name: string, value: unknown) => {
    stored[name] = frontmatter[name] = effective[name] = value;
    if (!plan.completed.includes(name)) plan.completed.push(name);
  };
  const times = writeTimes(targetFields, (target.frontmatter as Data) ?? {}, stored, timezone, options.runtime);
  for (const [name, value] of Object.entries(times.fields)) if (!Object.hasOwn(given, name)) store(name, value);
  for (const { path: names, value } of times.nested)
    if (nestedValue(given, names) === undefined) store(names[0]!, withNested(stored[names[0]!], names.slice(1), value));
  // Target path (RT-9): a change moves the note and rewrites links through the edit planner.
  const storage = effective.archived === true && target.storage?.archive ? target.storage.archive : target.storage;
  const sourceSchema = model.schemas.get(note.noteType)!;
  const sourceStorage = note.values.archived === true && sourceSchema.storage?.archive ? sourceSchema.storage.archive : sourceSchema.storage;
  const linked = linkedNotePath(model, note);
  const source = namePart(sourceStorage, path, note.values, note.fields, timezone, linked);
  // A decoration the note carried stays when the target also makes it optional (NTS-191).
  const carried = {
    prefix: source.prefix && sourceStorage?.note_name_prefix?.optional === true,
    suffix: source.suffix && sourceStorage?.note_name_suffix?.optional === true,
    // A note in its own folder keeps it when the target folder is optional (NTS-191).
    folder: sourceStorage?.note_folder !== undefined && inNoteFolder(path, source.name),
  };
  const converted = { path, stored, fields: targetFields };
  // A field that admits other types can give a name another meaning.
  for (const { target: name, from, to: next } of redirectedLinks(model, note, model, converted))
    unresolved("ER-10", `The link to ${name} would go to ${next} instead of ${from}; give it the full path of the note, or another value`);
  // A derived value can read the title that the new name gives, and the path can read that value.
  let readable = effective;
  for (let round = 0; ; round++) {
    for (const [name, value] of Object.entries(derivedChanges(targetFields, stored, readable, timezone))) if (!Object.hasOwn(given, name)) store(name, value);
    const resolved = resolveStoragePath(storage, effective, targetFields, timezone, source.name, linkedNotePath(model, converted), carried);
    if ("failure" in resolved) {
      unresolved(resolved.failure.rule, `Target path: ${resolved.failure.message}`);
      return plan;
    }
    const settled = resolved.path === plan.targetPath && round > 0;
    plan.targetPath = resolved.path;
    if (settled) break;
    if (round > 4) {
      unresolved("RT-9", "Target path: it depends on the name of the note, and does not settle");
      return plan;
    }
    if (!Object.hasOwn(stored, "title") && !Object.hasOwn(targetFields.title ?? {}, "default_value"))
      readable = { ...effective, title: titleFallback(target.storage, resolved.path, effective, targetFields, timezone) };
  }
  for (const { rule, message } of derivedConflicts(targetFields, given, readable, timezone)) unresolved(rule, message);
  // The same derived value is no loss. Another value stays in the preservation block (RT-4).
  const derivedAgain = (name: string, value: unknown) =>
    Object.hasOwn(targetFields, name) && isDerived(targetFields[name]) && Object.hasOwn(stored, name) && sameData(stored[name], asRead(value));
  for (const [name, value] of Object.entries(preservedFields))
    if (derivedAgain(name, value)) {
      delete preservedFields[name];
      plan.preservedFields.splice(plan.preservedFields.indexOf(name), 1);
      plan.carried.push(name);
    }
  if (back >= 0) for (const [name, value] of Object.entries(entries[back]!.fields ?? {})) if (derivedAgain(name, value)) delete entries[back]!.fields![name];

  // Preservation block (RT-13..RT-18).
  const entry: PreservedEntry = { from: note.noteType };
  if (Object.keys(preservedFields).length) entry.fields = { ...preservedFields };
  if (sections.length) entry.sections = sections;
  const remaining = entries.filter((existing) => Object.keys(existing.fields ?? {}).length || (existing.sections ?? []).length);
  if (entry.fields || entry.sections) remaining.push(entry);
  if (remaining.length) body = `${body.replace(/\n+$/u, "")}\n\n${preservationBlock(remaining)}`;

  const written = Object.entries(frontmatter).map(([name, value]) => {
    const digits = withDigits(value, origins[name]);
    if (!digits) unresolved("RT-3", `${name} has an integer above 2^53 that would lose digits`);
    return [name, digits?.value];
  });
  plan.content = `---\n${stringify(Object.fromEntries(written), { version: "1.2" })}---\n${body ? `\n${body.replace(/\n*$/u, "\n")}` : ""}`;
  if (!plan.unresolved.length) stageAndValidate(collectionRoot, schemaDirectory, plan, model, withNotesOf(seen, model), read, options, unresolved, shared);
  if (plan.unresolved.length) delete plan.content;
  return plan;
}

/** Apply a plan with no unresolved requirements, all or nothing (RT-12). */
export function applyRetype(collectionRoot: string, plan: RetypePlan): void {
  if (plan.unresolved.length || !plan.edit) throw new InputError("The re-typing plan has unresolved requirements");
  applyEdit(collectionRoot, plan.edit);
}

/** The digest of the one file that a path stands for. */
function digestAt(root: string, path: string): string | undefined {
  const [name, ...others] = namesOnDisk(root).forms(path);
  const file = join(root, name!);
  return !others.length && lstatSync(file, { throwIfNoEntry: false })?.isFile() ? digest(readFileSync(file)) : undefined;
}

function preservationBlock(entries: PreservedEntry[]): string {
  const yaml = stringify(entries, { version: "1.2", aliasDuplicateObjects: false });
  const longest = Math.max(0, ...[...yaml.matchAll(/`+/gu)].map((match) => match[0].length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${BLOCK_INFO}\n${yaml}${fence}\n`;
}

function stageAndValidate(
  root: string,
  schemaDirectory: string,
  plan: RetypePlan,
  before: CollectionModel,
  state: CollectionState,
  read: string | undefined,
  { accept = [], runtime }: RetypeOptions,
  unresolved: (rule: string, message: string) => void,
  reuse: Reuse,
) {
  const stage = mkdtempSync(join(tmpdir(), "typedmark-retype-"));
  try {
    // The model reads no links (CM-547), and Windows asks for a privilege to create one.
    const real = realpathSync(root);
    const filter = (source: string) => !source.split(/[\\/]/u).includes(".git") && !lstatSync(source).isSymbolicLink() && !isWork(relative(real, source));
    cpSync(real, stage, { recursive: true, filter });
    try {
      // The new text comes from the model, and the rest of the plan from this copy, so both must be the same collection.
      refuse(copyDifferences(state, stage, root));
    } catch (error) {
      return unresolved("ER-14", messageOf(error));
    }
    const name = join(stage, namesOnDisk(stage).of(plan.path));
    // The copy of a read-only note is read-only too.
    chmodSync(name, 0o600);
    writeFileSync(name, plan.content!);
    // A path change is an edit-planner rename of the re-typed note: dependents move and links are rewritten (RT-9, ER-7 to ER-14).
    // Without one, a link of another note can still need its full path, because the note has another type now (ER-10).
    const edit = planEdit(stage, schemaDirectory, { path: plan.path, renameTo: plan.targetPath, before, runtime }, reuse);
    for (const issue of edit.unresolved) unresolved(issue.rule, issue.message);
    // The copy has no links, so the collection itself shows what is at a target.
    const leaving = new Set([...edit.moves, ...edit.carried].map(({ from }) => from));
    if (!edit.unresolved.length)
      for (const issue of blockedTargets(root, namesOnDisk(root), [...edit.moves, ...edit.carried], (path) => leaving.has(path), edit.recased))
        unresolved("ER-14", issue);
    if (plan.unresolved.length) return;
    const written = edit.files.find((file) => file.path === plan.targetPath);
    if (written) plan.content = written.content;
    else edit.files.push({ path: plan.targetPath, content: plan.content! });
    edit.read.set(plan.path, digestAt(stage, plan.path)!);
    applyEdit(stage, edit);
    // The copy had the converted note already; the collection still has the note as it was.
    edit.read.set(plan.path, read!);
    edit.state = state;
    const { moves, rewrites, notRewritten, refreshed, notEvaluated, retargeted } = edit;
    Object.assign(plan, { edit, moves, rewrites, notRewritten, refreshed, notEvaluated, retargeted });
    const validate = (collectionRoot: string) => validatedModel({ collectionRoot, schemaDirectory, mode: "instantiated_collection" }, reuse).report.results;
    const results = validate(stage);
    for (const { path, severity, rule_id, code, message } of results)
      if (path === plan.targetPath && severity === "error") unresolved(rule_id, `${code}: ${message}`);
    const others = results.filter(({ path, severity }) => path !== plan.targetPath && severity !== "info");
    if (others.length) plan.affected = addedFindings(validate(root), others, plan.moves).map(affected);
    plan.affected.push(...lostLinks(before, plan));
    const accepted = new Set(accept.map((path) => path.normalize("NFC")));
    for (const { path, stops, rule, field, message } of plan.affected)
      if (stops && !accepted.has(path.normalize("NFC")))
        unresolved(rule, `${path}${field ? `, ${field}` : ""}: ${message}. Correct this first, or accept it for ${path}`);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/** An expansion that is out of date is text to generate again, not a note that breaks. */
const affected = ({ path, severity, rule_id, field, code, message }: ValidationResult): AffectedNote => ({
  path,
  severity,
  stops: severity === "error" && code !== "expansion_drift",
  rule: rule_id,
  ...(field === undefined ? {} : { field }),
  message: `${code}: ${message}`,
});

/** Names in other notes that reach the note now, in fields that do not admit its new type (FDR-163). A path still reaches it. */
function lostLinks(model: CollectionModel, plan: RetypePlan): AffectedNote[] {
  const reaches = (source: string, { link, targets }: FieldLink) => {
    try {
      const resolution = resolveNoteLink(link, source, model, admittedBy(model, targets));
      return resolution.kind === "note" && resolution.path === plan.path;
    } catch {
      return false;
    }
  };
  return model.notes.flatMap((note) =>
    note.path === plan.path
      ? []
      : Object.entries(note.stored).flatMap(([field, value]): AffectedNote[] => {
          const lost = storedLinks({ [field]: value }, note.fields).find(
            (entry) =>
              entry.targets && isNamed(entry.link) && !entry.targets.some((type) => matchesNoteType(model.schemas, plan.to, type)) && reaches(note.path, entry),
          );
          if (!lost) return [];
          const message = `the link to ${lost.link.target} would no longer reach ${plan.path}, because the field admits ${lost.targets!.join(", ")} and not ${plan.to}`;
          return [{ path: note.path, severity: "error", stops: true, rule: "ER-10", field, message }];
        }),
  );
}

function range(start: number, end: number): number[] {
  return end < start ? [] : Array.from({ length: end - start + 1 }, (_, index) => start + index);
}

function trimBlankEdges(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && !lines[start]!.trim()) start++;
  while (end > start && !lines[end - 1]!.trim()) end--;
  return lines.slice(start, end);
}
