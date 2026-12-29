import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { severalFiles } from "./names";
import { readCollectionModel, reusing, type Reuse } from "./folder";
import { CORE_FIELDS, noteFieldDefinitions, refuseConfiguration, type CollectionNote } from "./collection-model";
import { storageAccepts } from "./automation-rules";
import { validateFieldValue, type FieldDefinition } from "./field-values";
import { addedFindings } from "./added-findings";
import { EditError, setNoteField } from "./edits";
import { collectionState, refuseChanged } from "./collection-state";
import { digest, interruption, writeFiles } from "./journal";
import { namesOnDisk } from "./names-on-disk";
import { compareUnicodeCodePoints } from "./order";

type Data = Record<string, unknown>;
export type Confidence = "high" | "medium" | "low";

export interface TypeCandidate {
  type: string;
  score: number;
  reasons: string[];
}
export interface TypeSuggestion {
  path: string;
  /** The stored note_type, when present but not a known concrete type. */
  stored_type?: string;
  confidence: Confidence;
  candidates: TypeCandidate[];
}

// Weights are deliberately simple so every score is explainable from its reasons.
const WEIGHTS = { spelling: 0.6, path: 0.3, fields: 0.3, validValues: 0.1, mandatoryTags: 0.1, missingRequired: -0.15 };
const HIGH = { score: 0.7, margin: 0.2 };
const MEDIUM = 0.4;

/**
 * Suggest note types for collection notes that associate with none (#119).
 * Suggestions are advice, never conformance: the specification stays
 * deterministic through note-type mappings, and nothing is written here.
 */
export function suggestTypes(collectionRoot: string, schemaDirectory: string, reuse: Reuse = {}): TypeSuggestion[] {
  const model = readCollectionModel({ collectionRoot, schemaDirectory, mode: "instantiated_collection" }, reuse);
  refuseConfiguration(model);
  const managed = new Set(model.notes.map((note) => note.path));
  const timezone = String(model.config.timezone ?? "UTC");
  const types = [...model.schemas].filter(([name, schema]) => !schema.abstract && !model.schemaIssues?.has(name));
  const suggestions: TypeSuggestion[] = [];
  for (const document of model.documents) {
    if (managed.has(document.path) || document.frontmatterValid === false) continue;
    const storedType = typeof document.stored.note_type === "string" ? document.stored.note_type : undefined;
    const candidates = types
      .map(([name, schema]) => score(document, storedType, name, schema, noteFieldDefinitions(schema), model.config, timezone))
      .filter((candidate) => candidate.score > 0)
      .sort((a, b) => b.score - a.score || (a.type < b.type ? -1 : 1))
      .slice(0, 3);
    const [best, second] = candidates;
    const confidence: Confidence =
      best && best.score >= HIGH.score && best.score - (second?.score ?? 0) >= HIGH.margin ? "high" : best && best.score >= MEDIUM ? "medium" : "low";
    suggestions.push({ path: document.path, ...(storedType ? { stored_type: storedType } : {}), confidence, candidates });
  }
  return suggestions;
}

function score(
  document: CollectionNote,
  storedType: string | undefined,
  type: string,
  schema: Data,
  fields: Record<string, FieldDefinition>,
  config: Data,
  timezone: string,
): TypeCandidate {
  const reasons: string[] = [];
  let total = 0;
  const add = (weight: number, reason: string) => {
    total += weight;
    reasons.push(reason);
  };
  if (storedType !== undefined) {
    const distance = editDistance(storedType.normalize("NFC").toLowerCase(), type.toLowerCase());
    if (distance <= Math.max(1, Math.floor(type.length / 4))) add(WEIGHTS.spelling, `note_type "${storedType}" is ${distance} edit(s) from "${type}"`);
  }
  const storage = schema.storage as Data | undefined;
  if (storage && [storage, storage.archive].some((branch) => branch && storageAccepts(document.path, branch as Data)))
    add(WEIGHTS.path, "path matches its storage");
  const own = Object.keys(fields).filter((name) => !Object.hasOwn(CORE_FIELDS, name));
  const stored = Object.keys(document.stored).filter((name) => !Object.hasOwn(CORE_FIELDS, name));
  const shared = stored.filter((name) => own.includes(name));
  if (shared.length) {
    const union = new Set([...own, ...stored]).size;
    add(WEIGHTS.fields * (shared.length / union), `shares fields ${shared.join(", ")}`);
    const valid = shared.filter((name) => !validateFieldValue(document.stored[name], fields[name]!, timezone, config.vocabularies as never));
    if (valid.length === shared.length) add(WEIGHTS.validValues, "shared values are valid for it");
  }
  const mandatory = [...((config.mandatory_tags as string[]) ?? []), ...((schema.mandatory_tags as string[]) ?? [])];
  const tags = Array.isArray(document.stored.tags) ? (document.stored.tags as unknown[]).filter((tag): tag is string => typeof tag === "string") : [];
  const typeTags = (schema.mandatory_tags as string[] | undefined) ?? [];
  if (typeTags.length && mandatory.every((tag) => tags.includes(tag))) add(WEIGHTS.mandatoryTags, "carries its mandatory tags");
  const missing = own.filter(
    (name) => fields[name]!.nullable === false && !Object.hasOwn(fields[name]!, "default_value") && !Object.hasOwn(document.stored, name),
  );
  if (total > 0 && missing.length) add(WEIGHTS.missingRequired, `lacks required ${missing.join(", ")}`);
  return { type, score: Math.round(Math.max(0, total) * 100) / 100, reasons };
}

export interface AppliedSuggestions {
  /** The notes that have a type now. */
  applied: string[];
  /** Notes with a sure suggestion that stay as they are, and why. */
  skipped: Array<{ path: string; type: string; reason: string }>;
}

/**
 * Store note_type on notes whose suggestion is high-confidence, all in one write. A note keeps the
 * rest of its text, and gets its type only when it then validates without errors and no other note
 * gets a new one.
 */
export function applySuggestions(collectionRoot: string, schemaDirectory: string, suggestions: TypeSuggestion[], reuse: Reuse = {}): AppliedSuggestions {
  const interrupted = interruption(collectionRoot);
  if (interrupted) throw new EditError("ER-14", interrupted);
  const kept = reusing(schemaDirectory, reuse);
  const state = collectionState(collectionRoot);
  const disk = namesOnDisk(collectionRoot);
  const before = readCollectionModel({ collectionRoot, schemaDirectory }, kept).report.results;
  const skipped: AppliedSuggestions["skipped"] = [];
  const typed = new Map<string, { type: string; name: string; original: Buffer; content: Buffer }>();
  const skip = (path: string, type: string, reason: string) => skipped.push({ path, type, reason });
  for (const { path, confidence, candidates } of suggestions) {
    const type = confidence === "high" ? candidates[0]?.type : undefined;
    if (!type) continue;
    const [name, ...others] = disk.forms(path);
    // A path that stands for several files does not tell which one gets the type.
    if (others.length) {
      skip(path, type, severalFiles(path, others.length + 1));
      continue;
    }
    const original = readFileSync(join(collectionRoot, name!));
    const text = original.toString("utf8");
    try {
      if (!Buffer.from(text).equals(original)) throw new EditError("ER-14", "The file is not valid UTF-8");
      typed.set(path, { type, name: name!, original, content: Buffer.from(setNoteField(text, "note_type", type, ["note_type"])) });
    } catch (error) {
      if (!(error instanceof EditError)) throw error;
      skip(path, type, error.message);
    }
  }
  /** The first error that these types bring, for each note. */
  const errorsWith = (paths: readonly string[]): Map<string, string> => {
    const content = new Map(paths.map((path) => [path, typed.get(path)!.content]));
    const planned = { content, removed: new Set<string>(), moved: new Map<string, string>(), folders: [] };
    const { results } = readCollectionModel({ collectionRoot, schemaDirectory }, { ...kept, planned }).report;
    const own = results.filter(({ path }) => content.has(path));
    const others = addedFindings(before, results, []).filter(({ path }) => !content.has(path));
    const errors = [...own, ...others].filter(({ severity }) => severity === "error").reverse();
    return new Map(errors.map(({ path, rule_id, message }) => [path, message.startsWith(rule_id) ? message : `${rule_id}: ${message}`]));
  };
  let good: string[] = [];
  /** Add these notes to the good ones. When another note gets an error, a half at a time finds the note that brings it. */
  const add = (paths: readonly string[]): void => {
    let left = [...paths];
    while (left.length) {
      const errors = errorsWith([...good, ...left]);
      if (!errors.size) {
        good = [...good, ...left];
        return;
      }
      const wrong = left.filter((path) => errors.has(path));
      if (wrong.length) {
        for (const path of wrong) skip(path, typed.get(path)!.type, errors.get(path)!);
        left = left.filter((path) => !errors.has(path));
      } else if (left.length === 1) {
        const [[other, reason]] = [...errors] as [[string, string]];
        skip(left[0]!, typed.get(left[0]!)!.type, `${other} would get an error: ${reason}`);
        return;
      } else {
        const middle = Math.ceil(left.length / 2);
        add(left.slice(0, middle));
        left = left.slice(middle);
      }
    }
  };
  add([...typed.keys()]);
  // The reason of a note can be another one that has another result now, such as the same unique value or a link to it.
  // So these notes get another try, all together and then one at a time, for as long as one of them gets its type.
  const names = [...typed.keys()].map((path) => [path, path.slice(0, -".md".length), `[[${posix.basename(path, ".md")}`] as const);
  const again = (): string[] => {
    const open = skipped.filter(
      ({ path, reason }) => typed.has(path) && names.some(([other, ...forms]) => other !== path && forms.some((form) => reason.includes(form))),
    );
    skipped.splice(0, skipped.length, ...skipped.filter((entry) => !open.includes(entry)));
    return open.map(({ path }) => path);
  };
  for (let count = -1; good.length > count && count < typed.size; ) {
    count = good.length;
    add(again());
    if (good.length === count) for (const path of again()) add([path]);
  }
  // Through the journal, so that no other writer starts in the middle, and no text that was saved since is lost.
  if (good.length)
    writeFiles(collectionRoot, {
      files: good.map((path) => {
        const { name, original, content } = typed.get(path)!;
        return { path: name, content, before: digest(original) };
      }),
      removed: [],
      check: () => refuseChanged(state, collectionState(collectionRoot)),
    });
  return { applied: good.sort(compareUnicodeCodePoints), skipped: skipped.sort((one, other) => compareUnicodeCodePoints(one.path, other.path)) };
}

// Optimal string alignment distance: insertions, deletions, substitutions and adjacent transpositions.
export function editDistance(a: string, b: string): number {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      rows[i]![j] = Math.min(rows[i - 1]![j]! + 1, rows[i]![j - 1]! + 1, rows[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) rows[i]![j] = Math.min(rows[i]![j]!, rows[i - 2]![j - 2]! + 1);
    }
  }
  return rows[a.length]![b.length]!;
}
