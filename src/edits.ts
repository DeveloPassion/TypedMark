import { isMap, isNode, isScalar, isSeq, parseDocument, stringify, type Document } from "yaml";
import { bytesOf, isUtf8, textOf } from "./bytes";
import type { CollectionFiles } from "./collection-files";
import { beforeRecasing, listedName, logicalPath, type NamesOnDisk, namesOf, obstacles, type Recased, severalFiles, sharedPaths } from "./names";
import { basename, dirname, join, relative } from "./posix-path";
import { modelOf, type Reading } from "./reading";
import { InputError } from "./errors";
import { addedFindings, findingsAddedByRepair, plannedFiles } from "./added-findings";
import { sameData } from "./canonical";
import { noteFieldDefinitions, type CollectionModel, type ExpansionFill, type ExpansionState, type ManagedNote, configurationIssues } from "./collection-model";
import { markerArchived } from "./archive-markers";
import { equalValues, holdsItself } from "./cycles";
import { linkTo, lowered, planInverse, planRemoval, type InversePlan } from "./inverse-links";
import { changedLists, type GivenItems, type UnchangedItem } from "./list-items";
import { expansionLinksOf, keptExpansionLinksOf, type ExpansionLink, withExpansionLink } from "./expansion-links";
import { refreshExpansions, type ExpansionReport } from "./expansion-refresh";
import { compareFieldValues, type FieldDefinition } from "./field-values";
import { collectionState, refuse, withNotesOf, type CollectionState } from "./collection-state";
import { digest } from "./digest";
import { artifactsNaming, isAbout, type LeftLinks, leftLinks, type LinkInRegion, listOf, openedByName } from "./left-links";
import { partsOf } from "./diff";
import {
  admittedBy,
  bodyLinksOf,
  inspectBodyLinks,
  isNamed,
  linkedNotePath,
  parseNoteLink,
  resolveNoteLink,
  storedLinks,
  type ParsedNoteLink,
  type Resolution,
} from "./note-links";
import { exclusionPatterns, isExcluded, WINDOWS_NAME, WORK } from "./paths";
import { withoutProblems, type Cause, type HeldBack, type Issue, type Tried } from "./repair-search";
import { inNoteFolder, namePart, resolveStoragePath, storageFields, titleFallback, validateStorageDefinition } from "./storage";
import { followsLine04 } from "./specification-lines";
import { inexactDecimal } from "./exact-integers";
import { exactData, exactJson, withExactIntegers } from "./exact-reading";
import type { MaterializationRuntime } from "./materialization";
import type { ValidationResult } from "./types";
import { candidateTypes, selectNoteType } from "./validator";
import {
  derivedChanges,
  derivedConflicts,
  derivedResults,
  givenValues,
  immutableChange,
  isDerived,
  namesOldPlace,
  nestedValue,
  realChanges,
  withNested,
  writeTimes,
  whyUnknown,
  type GivenValues,
  type WriteTimes,
  cycleIssues,
  unclearIssues,
} from "./writer-values";
import { YAML } from "./yaml-options";

type Data = Record<string, unknown>;

export class EditError extends InputError {
  constructor(
    readonly rule_id: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(`${rule_id}: ${message}`, { rule_id }, options);
  }
}

interface Line {
  text: string;
  eol: string;
  /** Where the next line starts, from behind a byte-order mark. */
  end: number;
}
interface Entry {
  key: string;
  /** The end of the key in its first line. */
  width: number;
  /** Comment lines directly above the key (ER-1, ER-4). */
  comments: string[];
  lines: string[];
  /** Blank lines after the entry; they stay in place when it changes. */
  after: string[];
}
interface SplitNote {
  bom: string;
  /** The end of the opening line. */
  eol: string;
  /** The lines as the note has them, each with its own end. */
  lines: Line[];
  head: string[];
  entries: Entry[];
  tail: string[];
  close: string;
  body: string;
}

interface KeyLine {
  key: string;
  width: number;
  /** Blank lines at the end of a value that keeps them, such as `|+`. */
  blanks: number;
}
/** The top-level keys by line. The YAML parser finds them, because a key can contain or start with most signs. */
function keyLines(lines: readonly string[]): Map<number, KeyLine> {
  const document = parseDocument(lines.map((line) => `${line}\n`).join(""), YAML);
  if (document.errors.length) throw new EditError("ER-1", `The frontmatter is not valid YAML: ${document.errors[0]!.message.split("\n")[0]}`);
  const keys = new Map<number, KeyLine>();
  if (document.contents === null) return keys;
  if (!isMap(document.contents) || document.contents.flow) throw new EditError("ER-1", "The frontmatter is not a block mapping");
  const starts: number[] = [];
  for (let offset = 0, index = 0; index < lines.length; offset += lines[index++]!.length + 1) starts.push(offset);
  for (const { key, value } of document.contents.items) {
    if (!isScalar(key) || !key.range) throw new EditError("ER-1", "The frontmatter has a key that is not a single value");
    const line = starts.findLastIndex((start) => start <= key.range![0]);
    if (/^[ \t]/u.test(lines[line]!)) throw new EditError("ER-1", "The frontmatter is indented");
    let last: unknown = value;
    while ((isMap(last) || isSeq(last)) && last.items.length) last = isMap(last) ? last.items.at(-1)!.value : last.items.at(-1);
    const text = isScalar(last) && /^BLOCK_/u.test(String(last.type)) ? String(last.value) : "";
    keys.set(line, {
      key: typeof key.value === "string" ? key.value : (key.source ?? String(key.value)),
      width: key.range[1] - starts[line]!,
      blanks: Math.max(/\n*$/u.exec(text)![0].length - (/[^\n]/u.test(text) ? 1 : 0), 0),
    });
  }
  return keys;
}

/** The frontmatter block of a note, as lines that are not interpreted yet. */
export function locate(text: string): { split: SplitNote; lines: Line[] } | undefined {
  const bom = text.startsWith("﻿") ? "﻿" : "";
  const rest = text.slice(bom.length);
  const opening = /^---(\r\n|\r|\n)/u.exec(rest);
  if (!opening) return undefined;
  const eol = opening[1]!;
  const lines: Line[] = [];
  const pattern = /([^\r\n]*)(\r\n|\r|\n|$)/gu;
  pattern.lastIndex = opening[0].length;
  let close: Omit<Line, "eol"> | undefined;
  for (let match = pattern.exec(rest); match && match.index < rest.length; match = pattern.exec(rest)) {
    const line = { text: match[1]!, eol: match[2]!, end: match.index + match[0].length };
    if (line.text === "---" || line.text === "...") {
      close = { text: rest.slice(match.index, line.end), end: line.end };
      break;
    }
    lines.push(line);
    if (match[0] === "") break;
  }
  if (!close) return undefined;
  return { split: { bom, eol, lines, head: [], entries: [], tail: [], close: close.text, body: rest.slice(close.end) }, lines };
}

/** Where the body of a note starts in its text, also when its frontmatter cannot be read. */
export const bodyStart = (text: string): number => {
  const split = locate(text)?.split;
  return split ? text.length - split.body.length : text.startsWith("\uFEFF") ? 1 : 0;
};

// Split a note into its frontmatter entries and exact body, keeping every byte (ER-5).
function splitNote(text: string): SplitNote | undefined {
  const located = locate(text);
  if (!located) return undefined;
  const { split, lines } = located;
  // Comment and blank lines wait until the next line shows where they belong.
  let loose: string[] = [];
  const keys = keyLines(lines.map((line) => line.text));
  for (const [index, { text: line }] of lines.entries()) {
    const current = split.entries.at(-1);
    if (line.trim() === "" || line.startsWith("#")) {
      loose.push(line);
      continue;
    }
    const key = keys.get(index);
    if (key) {
      // Only the comment lines directly above a key are attached to it.
      let attached = loose.length;
      while (attached > 0 && loose[attached - 1]!.startsWith("#")) attached--;
      (current ? current.after : split.head).push(...loose.slice(0, attached));
      split.entries.push({ key: key.key, width: key.width, comments: loose.slice(attached), lines: [line], after: [] });
      loose = [];
      continue;
    }
    // A continuation: indented content or a block sequence item under the current key.
    if (!current) throw new EditError("ER-1", "The frontmatter is not a block mapping");
    current.lines.push(...current.after.splice(0), ...loose, line);
    loose = [];
  }
  split.tail.push(...loose);
  const blanks = [...keys.values()].map((key) => key.blanks);
  split.entries.forEach((entry, index) => entry.lines.push(...(entry === split.entries.at(-1) ? split.tail : entry.after).splice(0, blanks[index])));
  return split;
}

function joinNote(split: SplitNote): string {
  const lines = [...split.head, ...split.entries.flatMap((entry) => [...entry.comments, ...entry.lines, ...entry.after]), ...split.tail];
  const ends = lineEnds(split, lines);
  return `${split.bom}---${split.eol}${lines.map((line, index) => line + ends[index]!).join("")}${split.close}${split.body}`;
}

/** The end of each line. A line that stays or changes keeps its own one, and a new line gets the one of the line above it. */
function lineEnds({ lines: old, eol }: SplitNote, lines: readonly string[]): string[] {
  if (!lines.length || old.every((line) => line.eol === eol)) return lines.map(() => eol);
  const ends: string[] = [];
  let next = 0;
  const keep = (to: number) => ends.push(...old.slice(next, to).map((line) => line.eol));
  for (const part of partsOf(old.map(({ text }) => text).join("\n"), lines.join("\n"))) {
    const start = part.line - 1;
    keep(start);
    part.new.forEach((_, index) => ends.push((index < part.old.length ? old[start + index]?.eol : ends.at(-1)) ?? eol));
    next = start + part.old.length;
  }
  keep(old.length);
  return ends;
}

const rendered = (text: string) => text.replace(/\n$/u, "").split("\n");
const serialize = (key: string, value: unknown): string[] => rendered(stringify({ [key]: value }, { version: "1.2", lineWidth: 0 }));

/** What tells how a value changes: `follows` is set when each item of a list has the place that it had, as in a change of links. */
interface Rewrite {
  key: string;
  value: unknown;
  /** The end of the key in the first line. */
  width: number;
  follows: boolean;
}
/**
 * The lines with only the texts of the changed values in them changed, so comments, spaces, and the style of a list or an object stay.
 * Undefined when a part comes or goes, when a changed value has a tag, or when the lines would not give the values.
 */
function withValues(lines: readonly string[], { key, value, width, follows }: Rewrite): string[] | undefined {
  const source = lines.join("\n");
  const parts: Array<{ start: number; end: number; text: string }> = [];
  const read = (text: string): { node: unknown; value: unknown } | undefined => {
    const document = parseDocument(text, YAML);
    if (document.errors.length || !isMap(document.contents)) return undefined;
    return { node: document.contents.items[0]?.value, value: Object.values(exactData(document) as Data)[0] };
  };
  const walk = (node: unknown, old: unknown, next: unknown, inFlow: boolean): boolean => {
    if (sameData(old, next)) return true;
    if (isScalar(node)) {
      if (!node.range || node.tag || (next !== null && typeof next === "object")) return false;
      const text = scalarText(key, next, follows ? node.type : undefined, inFlow);
      const [start, end] = node.range;
      if (end > start) return parts.push({ start, end, text }) > 0;
      // A key without a value: the new one follows the colon.
      const colon = lines[0]!.startsWith(":", width) && node === found?.node;
      return colon && parts.push({ start: width + 1, end: width + 1, text: ` ${text}` }) > 0;
    }
    if (isSeq(node) && Array.isArray(old) && Array.isArray(next))
      return follows && old.length === next.length && node.items.every((item, index) => walk(item, old[index], next[index], inFlow || !!node.flow));
    if (!isMap(node) || !isObject(old) || !isObject(next) || Object.keys(old).length !== Object.keys(next).length) return false;
    return node.items.every((pair) => {
      const name = isScalar(pair.key) ? String(pair.key.value) : "";
      return Object.hasOwn(next, name) && walk(pair.value, old[name], next[name], inFlow || !!node.flow);
    });
  };
  let found: ReturnType<typeof read>;
  try {
    found = read(source);
    if (!found || !walk(found.node, found.value, value, false)) return undefined;
    const text = parts.reduceRight((all, part) => all.slice(0, part.start) + part.text + all.slice(part.end), source);
    // An alias can repeat a value that changed, and a text of several lines can need another place.
    return sameData(read(text)?.value, value) ? text.split("\n") : undefined;
  } catch {
    // An alias of another entry.
    return undefined;
  }
}
const isObject = (value: unknown): value is Data => value !== null && typeof value === "object" && !Array.isArray(value);
/** A single value as YAML, in the quotes of `type` when it is a text and has some. */
function scalarText(key: string, value: unknown, type: unknown, inFlow: boolean): string {
  if (typeof value === "string" && !/\p{Cc}/u.test(value)) {
    if (type === "QUOTE_SINGLE") return `'${value.replaceAll("'", "''")}'`;
    if (type === "QUOTE_DOUBLE") return JSON.stringify(value);
  }
  if (!inFlow)
    return serialize(key, value)
      .join("\n")
      .slice(serialize(key, 0)[0]!.length - 1);
  return stringify([value], { version: "1.2", lineWidth: 0, collectionStyle: "flow", flowCollectionPadding: false }).trimEnd().slice(1, -1);
}

/** The comment on the line of the key, when the value starts on the next line. */
const keyComment = (line: string, width: number): string | undefined => /^\s*:\s+#(.*)$/u.exec(line.slice(width))?.[1];

/** A list, or a block mapping, changes in place: the items that stay keep their comments and quotes. Undefined for any other change, and for a list in flow style without a comment. */
function grown(lines: readonly string[], key: string, value: unknown, width: number): string[] | undefined {
  try {
    const larger = changedInPlace(lines, key, value, width);
    // An alias can repeat a value that changed. Then the text does not say the new value, and all of it is written again.
    return larger && sameData((exactData(parseDocument(larger.join("\n"), YAML)) as Data)[key], value) ? larger : undefined;
  } catch {
    // An alias of another entry, or of an item that is gone.
    return undefined;
  }
}
function changedInPlace(lines: readonly string[], key: string, value: unknown, width: number): string[] | undefined {
  // An item that stays is written again, with each digit of its integers.
  const document = withExactIntegers(parseDocument(lines.join("\n"), { ...YAML, intAsBigInt: true }));
  const node = document.get(key, true);
  if (
    document.errors.length ||
    !(isSeq(node) || isMap(node)) ||
    (node.flow && !(isSeq(node) && lines.some((line) => line.includes("#")))) ||
    !node.items.length
  )
    return undefined;
  const current = (document.toJS({ maxAliasCount: -1 }) as Data)[key];
  if (Array.isArray(current) && Array.isArray(value)) {
    if (!value.length) return undefined;
    // The parser gives the list the comment of the key and the comment above the first item. Each stays with its owner.
    const own = node.flow ? undefined : keyComment(lines[0]!, width);
    const first = node.items[0];
    if (!node.flow && node.commentBefore && isNode(first)) {
      const above = own === undefined ? node.commentBefore : node.commentBefore.split("\n").slice(1).join("\n");
      if (above) first.commentBefore = above;
      node.commentBefore = undefined;
    }
    const old = current.map((item, index) => ({ item, node: node.items[index] }));
    const take = (item: unknown) => {
      const index = old.findIndex((candidate) => sameData(candidate.item, item));
      return index < 0 ? document.createNode(item) : old.splice(index, 1)[0]!.node;
    };
    node.items = value.map(take) as typeof node.items;
    if (own !== undefined) {
      const [head, ...rest] = rendered(document.toString({ lineWidth: 0 }));
      return [`${head} #${own}`, ...rest];
    }
  } else if (isMap(node) && value !== null && typeof value === "object" && !Array.isArray(value)) {
    const [old, next] = [current as Data, value as Data];
    // A key such as `2026` is a number in the document, and a text in the data.
    const keyOf = (name: string): unknown => node.items.find(({ key }) => isScalar(key) && String(key.value) === name)?.key ?? name;
    for (const name of Object.keys(old)) if (!Object.hasOwn(next, name)) node.delete(keyOf(name));
    for (const [name, item] of Object.entries(next)) {
      if (Object.hasOwn(old, name) && sameData(old[name], item)) continue;
      const present = node.get(keyOf(name), true);
      // An explicit tag is the type of the old value, so it goes with that value.
      if (isScalar(present) && (item === null || typeof item !== "object")) {
        present.value = item;
        if (present.tag?.startsWith("tag:yaml.org,2002:")) present.tag = undefined;
      } else node.set(keyOf(name), document.createNode(item));
    }
    if (!node.items.length) return undefined;
  } else return undefined;
  return rendered(document.toString({ lineWidth: 0 }));
}

/** The values of frontmatter lines, with exact integers; undefined when they cannot be read. */
function valuesOfLines(lines: readonly string[]): Data | undefined {
  try {
    const document = parseDocument(lines.map((line) => `${line}\n`).join(""), { ...YAML, intAsBigInt: true });
    return document.errors.length ? undefined : ((document.toJS({ maxAliasCount: -1 }) ?? {}) as Data);
  } catch {
    return undefined;
  }
}
const valuesByKey = (split: SplitNote) =>
  valuesOfLines([...split.head, ...split.entries.flatMap((entry) => [...entry.comments, ...entry.lines, ...entry.after]), ...split.tail]);
/** The frontmatter of a file with exact integers; undefined when there is none, or when it cannot be read. */
export const exactFrontmatter = (text: string): Data | undefined => {
  const located = locate(text);
  return located && valuesOfLines(located.lines.map((line) => line.text));
};

/** The frontmatter of a note that this tool read, with the source of each number. */
export const frontmatterDocument = (text: string): Document => parseDocument((locate(text)?.lines ?? []).map((line) => `${line.text}\n`).join(""), YAML);

/** Whether a note has a frontmatter block; a thematic break at its start is not one. */
export const hasFrontmatter = (text: string): boolean => locate(text) !== undefined;

/**
 * Assign (a value) or remove (undefined) top-level frontmatter keys, leaving
 * every other byte of the note as it was (ER-1 to ER-6). Added keys follow the
 * nearest present key before them in `order`, or end the frontmatter (ER-3). Each item of a list in
 * `followed` has the place that it had, so only the text of a changed item is another one.
 */
export function editFrontmatter(
  text: string,
  changes: Record<string, unknown>,
  order: readonly string[] = [],
  followed: ReadonlySet<string> = new Set(),
): string {
  const split = splitNote(text);
  if (!split) throw new EditError("ER-5", "The note has no frontmatter block");
  const original = valuesByKey(split);
  for (const [key, value] of Object.entries(changes)) {
    const index = split.entries.findIndex((entry) => entry.key === key);
    if (value === undefined) {
      if (index < 0) continue;
      const [removed] = split.entries.splice(index, 1);
      (split.entries[index - 1]?.after ?? split.head).push(...removed!.after);
      continue;
    }
    const lines = serialize(key, value);
    if (index >= 0) {
      const entry = split.entries[index]!;
      const larger = withValues(entry.lines, { key, value, width: entry.width, follows: followed.has(key) }) ?? grown(entry.lines, key, value, entry.width);
      if (larger) {
        entry.lines = larger;
        continue;
      }
      // The comment on the line of the key survives the new value (ER-2).
      const comment =
        entry.lines.length === 1
          ? (parseDocument(entry.lines[0]!).contents as { items?: Array<{ value?: { comment?: string } }> })?.items?.[0]?.value?.comment
          : keyComment(entry.lines[0]!, entry.width);
      entry.lines = comment && (lines.length === 1 || lines[0]!.endsWith(":")) ? [`${lines[0]} #${comment}`, ...lines.slice(1)] : lines;
      continue;
    }
    const position = order.indexOf(key);
    const anchor = position < 0 ? -1 : split.entries.findLastIndex((entry) => order.indexOf(entry.key) >= 0 && order.indexOf(entry.key) < position);
    const target = anchor >= 0 ? anchor : split.entries.length - 1;
    const added: Entry = { key, width: 0, comments: [], lines, after: [] };
    if (target >= 0) {
      added.after = split.entries[target]!.after;
      split.entries[target]!.after = [];
    }
    split.entries.splice(target + 1, 0, added);
  }
  // An anchor, or a form this editor does not know, can tie one entry to another. Prove that only the assigned keys changed.
  const result = valuesByKey(split);
  const untouched = (values: Data | undefined) => values && Object.fromEntries(Object.entries(values).filter(([key]) => !Object.hasOwn(changes, key)));
  if (!result || !equalValues(untouched(original), untouched(result)))
    throw new EditError("ER-1", `Changing ${Object.keys(changes).join(", ")} would also change another key of the frontmatter`);
  return joinNote(split);
}

/**
 * Another value for one scalar inside an object. The rest of the frontmatter keeps its text.
 * Undefined when the text does not show the scalar in one place, as behind an alias.
 */
export function editNestedScalar(text: string, path: readonly string[], value: unknown): string | undefined {
  let split: SplitNote | undefined;
  try {
    split = splitNote(text);
  } catch (error) {
    if (error instanceof EditError) return undefined;
    throw error;
  }
  const entry = split?.entries.find((candidate) => candidate.key === path[0]);
  if (!split || !entry) return undefined;
  const source = entry.lines.join("\n");
  const document = parseDocument(source, YAML);
  const node = document.errors.length ? undefined : document.getIn(path, true);
  if (!isScalar(node) || !node.range || node.anchor || node.type === "BLOCK_LITERAL" || node.type === "BLOCK_FOLDED") return undefined;
  const original = valuesByKey(split);
  entry.lines = `${source.slice(0, node.range[0])}${stringify(value, { version: "1.2", lineWidth: 0 }).trimEnd()}${source.slice(node.range[1])}`.split("\n");
  const result = valuesByKey(split);
  if (!original || !result || !equalValues(withNested(original, path, value), result)) return undefined;
  return joinNote(split);
}

/** Whether a key has a comment, on its own lines or directly above it. To remove the key would remove the comment too (ER-4). */
export function hasComment(text: string, key: string): boolean {
  const entry = splitNote(text)?.entries.find((candidate) => candidate.key === key);
  return entry !== undefined && [...entry.comments, ...entry.lines].some((line) => /(?:^|\s)#/u.test(line));
}

/** The note with an empty frontmatter block when it has none. */
export function withFrontmatter(content: string): string {
  const eol = /\r\n|\r|\n/u.exec(content)?.[0] ?? "\n";
  return hasFrontmatter(content) ? content : content.replace(/^(\uFEFF?)/u, `$1---${eol}---${eol}`);
}

/** Set or remove one frontmatter field of a note that can have no frontmatter yet. */
export const setNoteField = (content: string, field: string, value: unknown, order: string[]): string =>
  editFrontmatter(withFrontmatter(content), { [field]: value }, order);

/** Rename top-level keys in place, all at once: the value, comments, and position of each one stay as they were (ME-5). */
export function renameFrontmatterKeys(text: string, names: ReadonlyMap<string, string>): string {
  const split = splitNote(text);
  const found = [...names].map(([from, to]) => {
    const entry = split?.entries.find((candidate) => candidate.key === from);
    if (!entry) throw new EditError("ER-5", `The note stores no ${from}`);
    return { entry, to };
  });
  for (const { entry, to } of found) entry.lines[0] = to + entry.lines[0]!.slice(entry.width);
  return split ? joinNote(split) : text;
}
export const renameFrontmatterKey = (text: string, from: string, to: string): string => renameFrontmatterKeys(text, new Map([[from, to]]));

export interface EditIssue {
  rule: string;
  message: string;
}
export interface EditPlan extends ExpansionReport {
  /** Notes that move, old path to new path (ER-12, ER-13). */
  moves: Array<{ from: string; to: string }>;
  /** Links rewritten per written note (ER-7, ER-10). */
  rewrites: Array<{ path: string; links: number }>;
  /** Links added and removed on the other side of inverse fields, per written note and field. */
  inverse: Array<{ path: string; field: string; added: string[]; removed: string[] }>;
  /** Fields that the write completes: derived values, and the time of the write, per written note (FDR-233, MN-303). */
  completed: Array<{ path: string; fields: string[] }>;
  /** Times that stay old, because the text shows them behind an alias or in a block, per written note. */
  notCompleted: Array<{ path: string; fields: string[] }>;
  /**
   * Canvases and bases that still name the old place of a file that moves, and notes with a link that stays and opens another
   * file, or none, after the change: one such as `[[Name.md]]`, or one in a marker of an expansion that no writer changes (ER-49).
   * In a deletion also the notes whose link only such a program opens, and the files of the metadata directory that name the note.
   */
  notRewritten: string[];
  files: Array<{ path: string; content: string }>;
  removed: string[];
  /** The digest of each note that the plan writes or removes, as the plan read it. Another content stops the write (ER-14). */
  read: Map<string, string>;
  /** The collection as the plan read it. Any difference stops the write, because the plan depends on every note (ER-14). */
  state: CollectionState;
  /** Other files a note-folder move carries, moved byte for byte (ER-16). */
  carried: Array<{ from: string; to: string }>;
  /** Files left in a note folder that its note left (ER-18). */
  leftBehind: string[];
  /** Folders that change only their case, on a disk that ignores it. */
  recased?: Recased[];
  /** Items that the edit would add but the list has, or would remove but the list has not. Absent when there is none. */
  noEffect?: UnchangedItem[];
  /** The digest of the note as the plan read it, in a plan that deletes it or adds text to it. A caller gives it back, so that only this text counts. */
  digest?: string;
  /** What a deletion leaves in the other notes. Only such a plan has it. */
  left?: LeftLinks;
  /** The findings of the collection before the change. */
  before?: ValidationResult[];
  /** The findings after the change, when the plan had to know them. */
  after?: ValidationResult[];
  unresolved: EditIssue[];
}
export interface EditRequest {
  path: string;
  /** Keys to assign; undefined removes a key. */
  set?: GivenValues;
  /** Items to add to lists and to remove from them. The plan gives each list its new value, so the caller needs not know the other items. */
  items?: GivenItems;
  renameTo?: string;
  /** Further notes to move in the same plan, for a change of storage rules (ME-9). */
  alsoRename?: Array<{ from: string; to: string }>;
  /** Values of further notes that change in the same plan, such as the ranks of a column (CM-580). None of these fields has an `inverse`. */
  alsoSet?: Array<{ path: string; set: Record<string, unknown> }>;
  /** Move only the note, not the rest of its note folder (ER-16). */
  onlyNote?: boolean;
  /** The collection before the note got the type that it has now. The links of the other notes keep the notes that they reach there (ER-10). */
  before?: CollectionModel;
  created?: CreatedNote;
  typed?: TypedNote;
  /** One place in the body that gets another text, in units of the text of the body. With `strict`, the note may get no new error by it (ER-45). */
  inBody?: { start: number; end: number; text: string; strict?: true };
  /** The note goes away (ER-35 to ER-39). `accept` names the list of what stays behind that the caller saw. */
  deletes?: { accept?: string };
  /** The clock of the write. */
  runtime?: MaterializationRuntime;
}

/** What one note gets in a repair. */
export interface NoteRepair {
  /** Keys to assign; undefined removes a key. A list here has the old items too. */
  set: Record<string, unknown>;
  /** File the note again, although no value of its place changes. */
  refile: boolean;
  /** Complete its derived values, although no other value changes. */
  complete: boolean;
}
/** A note that does not exist yet, for a plan that also brings the other notes in step with it (ER-30 to ER-34). */
export interface CreatedNote {
  content: string;
  /** The collection without the note. The links of the other notes keep the notes that they reach there (ER-33). */
  before: CollectionModel;
  /** The collection as `before` read it. */
  state: CollectionState;
  /** The collection with the note. */
  model: CollectionModel;
  fill: ExpansionFill;
}

/** A note that gets its first type, or that is brought in line with the type that it has. The plan files it, completes it, and writes it. */
export interface TypedNote {
  /** Its text with the type and the headings. The other values are in `set`. */
  content: string;
  /** The digest of the file as it is. */
  read: string;
  /** Whether `content` is another text than the one of the file. */
  changed: boolean;
  /** Whether a derived value is out of date, although nothing that it reads changes. */
  stale: boolean;
  /** Whether it has no type yet, so that each of its links in a field with `inverse` is new. */
  first: boolean;
  /** The collection as it is. The links of the other notes keep the notes that they reach there (ER-10). */
  before: CollectionModel;
  state: CollectionState;
  /** The collection with `content`. */
  model: CollectionModel;
}

const stem = (path: string) => path.replace(/\.md$/u, "");

/**
 * Where the destination of a Markdown link ends: at `>`, or at the first space, or at the parenthesis that
 * nothing in the destination opens. An escaped sign is a part of it (CommonMark 6.3). Some readers also accept a
 * parenthesis that nothing closes, and then the first sign that can end it does.
 */
function destinationEnd(raw: string, from: number, angle: boolean): number {
  for (let index = from, open = 0; index < raw.length; index++) {
    const sign = raw[index]!;
    if (sign === "\\") index++;
    else if (angle ? sign === ">" : /\s/u.test(sign) || (sign === ")" && open === 0)) return index;
    else if (sign === "(") open++;
    else if (sign === ")") open--;
  }
  return angle ? raw.indexOf(">", from) : raw.slice(from).search(/[\s)]/u) + from;
}

// Replace only the target of a link's raw text (ER-8).
function withTarget(link: ParsedNoteLink, raw: string, target: string): string | undefined {
  const lead = link.embed ? 1 : 0;
  if (link.form === "wikilink") {
    const start = lead + 2 + (/^\s*/u.exec(link.target)![0] ? 0 : /^\s*/u.exec(raw.slice(lead + 2))![0].length);
    if (raw.slice(start, start + link.target.length) !== link.target) return undefined;
    return raw.slice(0, start) + target + raw.slice(start + link.target.length);
  }
  const start = lead + 1 + (link.displayText ?? "").length + 2;
  if (raw.slice(start - 2, start) !== "](") return undefined;
  const opening = start + /^\s*/u.exec(raw.slice(start))![0].length;
  const angle = raw[opening] === "<";
  const from = opening + (angle ? 1 : 0);
  const close = destinationEnd(raw, from, angle);
  if (close < from) return undefined;
  // The path ends at the fragment, or at the destination's end.
  const hash = raw.indexOf("#", from);
  const end = hash >= from && hash < close ? hash : close;
  const encoded = angle
    ? // All that a URI cannot have as it is, and the sign that starts an entity (NL-6).
      target.replace(/[^\w\-.~!$&'()*+,;=:@/]|&(?=#?\w+;)/gu, encodeURIComponent)
    : target
        .split("/")
        .map((segment) =>
          segment === ".." || segment === "."
            ? segment
            : encodeURIComponent(segment).replace(/[()]/gu, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`),
        )
        .join("/");
  return raw.slice(0, from) + encoded + raw.slice(end);
}

/** The targets for a link that must now reach `target`, in the order in which they are tried (ER-8, ER-9). A name keeps `.md` only when that was no part of a name or an alias.
 * A path gets it when the path does not reach the note otherwise: `Memos/AGENTS.md` is not the note `Memos/AGENTS.md.md`, and `x.png` can be an asset (NL-17). */
function candidates(link: ParsedNoteLink, source: string, target: string, byFileName: boolean): string[] {
  const extension = link.target.endsWith(".md") && (byFileName || !isNamed(link)) ? ".md" : "";
  const paths = (path: string) => (extension || !target.endsWith(".md") ? [path + extension] : [path, `${path}.md`]);
  const relative = () => {
    const path = relativePath(source, target);
    return paths(path.startsWith("../") ? path : `./${path}`);
  };
  const rooted = (leading: boolean) => paths((leading || !stem(target).includes("/") ? "/" : "") + stem(target));
  if (link.form === "wikilink") {
    if (isNamed(link)) return [basename(stem(target)) + extension, ...rooted(false)];
    if (/^\.\.?\//u.test(link.target)) return relative();
    return rooted(link.target.startsWith("/"));
  }
  if (link.target.startsWith("/")) return rooted(true);
  return paths(relativePath(source, target));
}
// A note can be beside the folder that has its name, such as `P.md` and `P/`.
const relativePath = (source: string, target: string) => join(relative(dirname(source), dirname(target)), basename(stem(target)));

type Admitted = (note: ManagedNote) => boolean;
type Reached = Exclude<Resolution, { kind: "unresolved" }>;
/** What a link reaches. In a field with `targets`, a name reaches the note of an admitted type first. */
function reached(link: ParsedNoteLink, source: string, model: CollectionModel, admitted?: Admitted): Reached | undefined {
  try {
    let resolution = resolveNoteLink(link, source, model, admitted);
    if (admitted && resolution.kind === "unresolved") resolution = resolveNoteLink(link, source, model);
    // Links to other files must keep resolving too (ER-10, ER-17).
    return resolution.kind === "unresolved" ? undefined : resolution;
  } catch {
    return undefined;
  }
}
const resolved = (link: ParsedNoteLink, source: string, model: CollectionModel, admitted?: Admitted) => reached(link, source, model, admitted)?.path;

/** As `reached`, but a name in a field with `targets` reaches a note of an admitted type only (FDR-163). */
function strictly(link: ParsedNoteLink, source: string, model: CollectionModel, admitted?: Admitted): Reached | undefined {
  try {
    const resolution = resolveNoteLink(link, source, model, admitted);
    return resolution.kind === "unresolved" ? undefined : resolution;
  } catch {
    return undefined;
  }
}

/**
 * The file that a program such as Obsidian opens. Before line 0.5, `[[Name.md]]` reaches nothing for the format, because a
 * name is the one without `.md` (NL-18). Such a program opens the note with that file name.
 */
function opened(link: ParsedNoteLink, source: string, model: CollectionModel): string | undefined {
  const reached = resolved(link, source, model);
  if (reached !== undefined || !isNamed(link) || !link.target.endsWith(".md")) return reached;
  const path = resolved({ ...link, target: stem(link.target) }, source, model);
  // Not an id or an alias, which only the format knows.
  return path !== undefined && basename(path) === link.target.normalize("NFC") ? path : undefined;
}

type Move = EditPlan["moves"][number];
/** Why a target is no place of the collection, whatever is on the disk (CM-548). */
export function outsideCollection({ windows }: Pick<Reading, "windows">, config: Data, path: string, isNote: boolean): string | undefined {
  const segments = path.split("/");
  if (path.startsWith("/") || (windows && /^[a-z]:/iu.test(path))) return "it must be a path from the root of the collection";
  if (segments.includes("..")) return "it is outside the collection";
  if (/\p{Cc}/u.test(path) || segments.some((segment) => segment === "" || segment === ".")) return "it is not the path of a file";
  if (windows && segments.some((segment) => WINDOWS_NAME.test(segment))) return "Windows does not keep this name";
  if (isNote && !path.endsWith(".md")) return "the name of a note ends in .md";
  // A disk that ignores case finds these under each spelling.
  if (segments.at(-1)!.toLowerCase() === "typedmark.md") return "this name is for the configuration of a collection";
  const metadata = typeof config.metadata_directory === "string" ? config.metadata_directory : ".typedmark";
  if ([metadata, WORK].some((folder) => folder.normalize("NFC").toLowerCase() === segments[0]!.toLowerCase())) return `${segments[0]} does not hold notes`;
  return isExcluded(path, exclusionPatterns(config.exclude_paths)) ? "the collection excludes this path" : undefined;
}

/**
 * What a folder has that the model does not read: excluded files, links, and
 * nested collections. They stay when the folder moves (ER-18). A folder in which
 * the model knows nothing is named once, also when nobody may read it. `skip`
 * takes a folder by its name on the disk and leaves it out.
 */
function unread(files: CollectionFiles, folder: string, known: ReadonlySet<string>, skip: (folder: string) => boolean = () => false): string[] {
  return files.list(folder).flatMap((entry) => {
    const name = `${folder}/${entry.name}`;
    const path = name.normalize("NFC");
    if (entry.kind === "folder" && [...known].some((other) => other.startsWith(`${path}/`))) return unread(files, name, known, skip);
    return known.has(path) || (entry.kind === "folder" && skip(name)) ? [] : [path];
  });
}

/** Whether a folder holds no file and no link, in any folder below it. */
function isEmpty(files: CollectionFiles, folder: string): boolean {
  try {
    return files.list(folder).every(({ name, kind }) => kind === "folder" && isEmpty(files, `${folder}/${name}`));
  } catch {
    // Nobody may read it, so it can hold something.
    return false;
  }
}

/**
 * The folders on the way of a move that get another case only, on a disk that finds
 * them under both names. The name of the note can change too. The outer folder comes first.
 */
function recasedFolders(files: CollectionFiles, disk: NamesOnDisk, moves: readonly Move[]): Recased[] {
  const found = new Map<string, string>();
  for (const { from, to } of moves) {
    const [old, next] = [from.split("/"), to.split("/")];
    for (let length = 1; length < Math.min(old.length, next.length); length++) {
      if (old[length - 1]!.toLowerCase() !== next[length - 1]!.toLowerCase()) break;
      if (old[length - 1] === next[length - 1]) continue;
      const [folder, name] = [old.slice(0, length).join("/"), next.slice(0, length).join("/")];
      const listing = listedName(files, disk.forms(name, "folder")[0]!);
      if (listing?.normalize("NFC") === old[length - 1] && !found.has(folder)) found.set(folder, name);
    }
  }
  return [...found].map(([from, to]) => ({ from, to })).sort((left, right) => left.from.length - right.from.length);
}

/** What the files have against the targets of a plan (ER-14). The files that `leaves` names go away in the same plan. */
export const blockedTargets = (...given: Parameters<typeof targetIssues>): string[] => targetIssues(...given).map(({ message }) => message);

/** The same, with the target, or the folder, that each reason is about. */
function targetIssues(
  files: CollectionFiles,
  disk: NamesOnDisk,
  moves: readonly Move[],
  leaves: (path: string) => boolean,
  recased: readonly Recased[] = [],
): Array<{ to: string; message: string }> {
  const before = beforeRecasing(recased);
  const obstacle = obstacles(files, (folder) => disk.forms(before(folder), "folder")[0]!);
  /** The path in the model of the file that is at a target now. Where the disk ignores case, that can be the note itself. */
  const occupant = (to: string, name: string) => {
    const listing = listedName(files, name);
    return listing === undefined ? undefined : join(before(dirname(to)), listing.normalize("NFC"));
  };
  // What the plan does not move would keep the old path, also a file that came after the plan. An empty folder goes along.
  const moved = new Set(moves.map(({ from }) => from));
  const staying = recased.flatMap(({ from, to }) =>
    unread(files, disk.forms(from, "folder")[0]!, moved, (folder) => isEmpty(files, folder))
      .slice(0, 1)
      .map((path) => ({ to, message: `${to} cannot be used: ${path} would stay in the folder ${from}` })),
  );
  if (staying.length) return staying;
  return moves.flatMap(({ to }) => {
    const reason = obstacle(to);
    if (reason) return [{ to, message: `${to} cannot be used: ${reason}` }];
    const taken = disk.forms(to).some((name) => {
      if (!files.kind(name)) return false;
      const path = occupant(to, name);
      return path === undefined || !leaves(path);
    });
    return taken ? [{ to, message: `${to} is taken` }] : [];
  });
}

/** What is against the new places of a plan, with the files that it is about. */
interface PlaceIssue extends EditIssue {
  paths: string[];
  /** Another file that moves, and without whose move the reason is gone. */
  other?: string;
}

/** The notes on a circle of places that read each other. The other ones only wait for them. */
function circular(unsettled: readonly string[], leadersOf: (path: string) => string[]): string[] {
  const open = new Set(unsettled);
  const leaders = new Map(unsettled.map((path) => [path, leadersOf(path).filter((other) => open.has(other))]));
  const meetsItself = (path: string): boolean => {
    const seen = new Set<string>();
    const next = [...leaders.get(path)!];
    for (let other = next.pop(); other !== undefined; other = next.pop()) {
      if (other === path) return true;
      if (seen.has(other)) continue;
      seen.add(other);
      next.push(...leaders.get(other)!);
    }
    return false;
  };
  return unsettled.filter((path) => !leaders.get(path)!.length || meetsItself(path));
}

/**
 * The repairs that cannot be done because a place is not free, each with its reason. A note that stays
 * keeps its path, so the notes that need that path stay too, and so on to the end of the chain. A note whose
 * place reads the place of such a note is not judged yet: it can have a free place when the other one stays.
 */
function heldBack(
  against: readonly PlaceIssue[],
  plan: {
    files: readonly string[];
    mapped: (path: string) => string;
    movers: (path: string) => Cause[];
    /** The repaired notes whose new places the place of this one reads. */
    leaders: (path: string) => ReadonlySet<string>;
    caseless: boolean;
  },
): Map<string, HeldBack> {
  const { files, mapped, movers, leaders } = plan;
  const held = new Map<string, HeldBack>();
  const waiting: string[] = [];
  const hold = (paths: readonly string[], reason: string, other?: string) => {
    for (const { path, all } of paths.flatMap((file) => movers(file)))
      if (!held.has(path)) {
        const place = [...leaders(path), ...(other === undefined ? [] : movers(other).map((cause) => cause.path))];
        held.set(path, { all, reason, place: place.filter((one) => one !== path) });
        waiting.push(path);
      }
  };
  const blocked = new Set(against.flatMap(({ paths }) => paths.flatMap((path) => movers(path).map((cause) => cause.path))));
  const later = ({ paths }: PlaceIssue) =>
    paths.some((path) => movers(path).some((cause) => [...leaders(cause.path)].some((other) => other !== cause.path && blocked.has(other))));
  const now = against.filter((issue) => !later(issue));
  for (const { paths, message, other } of now.length ? now : against) hold(paths, message, other);
  const placeOf = (path: string) => (plan.caseless ? path.normalize("NFC").toLowerCase() : path.normalize("NFC"));
  const moving = files.filter((path) => mapped(path) !== path);
  const position = new Map(files.map((path, index) => [path, index]));
  const wanted = new Map(moving.map((path) => [placeOf(mapped(path)), path]));
  const brought = new Map<string, string[]>();
  for (const file of held.size ? moving : []) for (const { path } of movers(file)) brought.set(path, [...(brought.get(path) ?? []), file]);
  for (let path = waiting.pop(); path !== undefined; path = waiting.pop())
    for (const file of brought.get(path) ?? []) {
      const other = wanted.get(placeOf(file));
      if (other === undefined || other === file) continue;
      const [last, first] = position.get(other)! > position.get(file)! ? [other, file] : [file, other];
      hold([other], `${last} and ${first} would both be at ${mapped(other)}`);
    }
  return held;
}

/** The fields that can decide the type of a note (CM-76). */
const decidingFields = ({ note_type_mappings: mappings }: Data): string[] => [
  "note_type",
  "tags",
  ...((mappings as Array<{ when?: { frontmatter?: Data } }> | undefined) ?? []).flatMap(({ when }) => Object.keys(when?.frontmatter ?? {})),
];

/** The tags that every note of a type must have (MN-125). */
export const mandatoryTags = ({ config, schemas }: CollectionModel, type: string): string[] => [
  ...((config.mandatory_tags as string[] | undefined) ?? []),
  ...((schemas.get(type)?.mandatory_tags as string[] | undefined) ?? []),
];

interface AskedValues {
  values: Data;
  /** The fields whose value is a list with its old items. */
  lists: ReadonlySet<string>;
  noEffect: UnchangedItem[];
  issues: EditIssue[];
}
/** The values of an edit, read with the fields of the type that the note has after it: the edit can change that type. */
function typedValues(model: CollectionModel, note: ManagedNote | undefined, { set, items }: EditRequest): AskedValues {
  const given: AskedValues = { values: {}, lists: new Set(), noEffect: [], issues: [] };
  if (!note || (typeof set !== "function" && !items)) return { ...given, values: givenValues(set, undefined).values };
  const itemsOf = (fields: ManagedNote["fields"], only?: readonly string[]) => (typeof items === "function" ? items(fields, only) : (items ?? {}));
  const decides = decidingFields(model.config);
  const deciding = { ...givenValues(set, note.fields, decides).values, ...changedLists(model, note, note.fields, itemsOf(note.fields, decides)).values };
  const stored = Object.fromEntries(Object.entries({ ...note.stored, ...deciding }).filter(([, value]) => value !== undefined));
  const [type = note.noteType] = candidateTypes(selectNoteType(model.config, note.path, stored, true));
  const schema = model.schemaIssues?.has(type) ? undefined : model.schemas.get(type);
  const fields = type === note.noteType ? note.fields : noteFieldDefinitions(schema ?? {});
  const { values, unclear } = givenValues(set, fields);
  const lists = changedLists(model, note, fields, itemsOf(fields), {
    assigned: Object.keys(values).concat(unclear.map(({ field }) => field)),
    mandatory: mandatoryTags(model, type),
    why: whyUnknown(model, type),
  });
  return {
    values: { ...values, ...lists.values },
    lists: new Set(Object.keys(lists.values)),
    noEffect: lists.noEffect,
    issues: [...unclearIssues(unclear, model, type), ...lists.issues],
  };
}

/**
 * Plan an edit, rename, or move with every re-filing and link rewrite it needs
 * (ER-7 to ER-14). Nothing is written; `files` is empty when anything is unresolved.
 */
export function planEdit(reading: Reading, asked: EditRequest): EditPlan {
  return planChange(collectionToChange(reading, asked.created ?? asked.typed), asked).plan;
}

/** Plan a change of one place in the body of a note. `change` gets the bytes of the note, and gives that place, a reason against it, or nothing to change. */
export function planInBody(
  reading: Reading,
  { path, runtime }: Pick<EditRequest, "path" | "runtime">,
  change: (bytes: Uint8Array | undefined) => NonNullable<EditRequest["inBody"]> | EditIssue | undefined,
): EditPlan {
  return planAsked(reading, (model, disk) => {
    const own = logicalPath(path, reading);
    const isNote = model.documents.some((document) => document.path === own);
    const found = change(isNote ? reading.files.read(disk.of(own)) : undefined);
    return found && "start" in found ? { path, runtime, inBody: found } : found;
  });
}

/**
 * Plan an edit that the collection itself decides. `ask` gets the model that the plan is made from, so nothing can change between the two. It
 * gives the edit, a reason against it, or nothing to change.
 */
export function planAsked(reading: Reading, ask: (model: CollectionModel, disk: NamesOnDisk) => EditRequest | EditIssue | undefined): EditPlan {
  const collection = collectionToChange(reading);
  const plan = emptyPlan(collection.state);
  // Before the note itself, because its text can be half of a write.
  plan.unresolved.push(...unusable(reading, collection.model));
  if (plan.unresolved.length) return plan;
  const asked = ask(collection.model, collection.disk);
  if (asked && "path" in asked) return planChange(collection, asked).plan;
  if (asked) plan.unresolved.push(asked);
  return plan;
}

/** Plan the current text of the expansions that `choose` names, also of those that were stale before, and of what they make stale (ER-47, RHT-156). */
export function planExpansions(reading: Reading, choose: (model: CollectionModel) => ((state: ExpansionState) => boolean) | EditIssue): EditPlan {
  const { model, state, disk } = collectionToChange(reading);
  const plan = emptyPlan(state);
  plan.unresolved.push(...unusable(reading, model));
  if (plan.unresolved.length) return plan;
  const asked = choose(model);
  if (typeof asked !== "function") plan.unresolved.push(asked);
  for (const message of sharedPaths(disk, model.documents)) plan.unresolved.push({ rule: "ER-14", message });
  if (plan.unresolved.length || typeof asked !== "function") return plan;
  plan.before = model.report.results;
  refresh(plan, model, { path: "" }, reading, asked);
  return plan;
}

/** Why no change of the collection can be planned: half of an interrupted write is no state to plan on, and a broken configuration none either. */
const unusable = ({ interrupted }: Reading, model: CollectionModel): EditIssue[] => [
  ...(interrupted ? [{ rule: "ER-14", message: interrupted }] : []),
  ...configurationIssues(model, "ER-14"),
];

/** The collection as if a note was not there, so that the links to it count as new when it gets its first type. */
const withoutNote = (model: CollectionModel, path: string): CollectionModel => ({
  ...model,
  documents: model.documents.filter((document) => document.path !== path),
  notes: model.notes.filter((managed) => managed.path !== path),
});

/** What a plan reads once, also when it is made in several tries. */
interface CollectionToChange {
  reading: Reading;
  model: CollectionModel;
  state: CollectionState;
  disk: NamesOnDisk;
  /** For each managed note, whether it is in its place. */
  conformed?: ReadonlyMap<string, boolean>;
  texts: Map<string, { bytes: Uint8Array; text: string; same: boolean; links?: BodyLinks; expansions?: ExpansionLink[] }>;
}
type BodyLinks = ReturnType<typeof bodyLinksOf>["links"];

function collectionToChange(reading: Reading, given?: CreatedNote | TypedNote): CollectionToChange {
  // Before the model, so that a change during the reading is one after the plan.
  const seen = given?.state ?? collectionState(reading.files, { notes: false });
  const model = given?.model ?? modelOf(reading);
  return { reading, model, state: given?.state ?? withNotesOf(seen, model), disk: namesOf(reading.files), texts: new Map() };
}

/** A plan that changes nothing. */
const emptyPlan = (state: CollectionState): EditPlan => ({
  moves: [],
  rewrites: [],
  inverse: [],
  completed: [],
  notCompleted: [],
  notRewritten: [],
  refreshed: [],
  notEvaluated: [],
  files: [],
  removed: [],
  read: new Map(),
  state,
  carried: [],
  leftBehind: [],
  unresolved: [],
});

/** Plan changes of many notes as one change, without those that bring a problem. All its plans are from one reading. */
export function planRepairs(reading: Reading, repairsOf: (model: CollectionModel) => ReadonlyMap<string, NoteRepair>) {
  const collection = collectionToChange(reading);
  return withoutProblems(repairsOf(collection.model), (repairs) => planChange(collection, { path: "", repairs }));
}

/** One try of a plan. With `repairs`, many notes change, and `path` is empty. */
function planChange(collection: CollectionToChange, asked: EditRequest & { repairs?: ReadonlyMap<string, NoteRepair> }): Tried<EditPlan> {
  const { reading, model, disk } = collection;
  const { files, ignoresCase: caseless } = reading;
  const { created, typed } = asked;
  // The model has normalized paths, and a caller can take a name from the disk.
  const path = logicalPath(asked.path, reading);
  const note = model.notes.find((candidate) => candidate.path === path);
  const { deletes } = asked;
  /** Whether this is the note that goes away. */
  const leaves = (other: string | undefined) => deletes !== undefined && other === path;
  const given = typedValues(model, note, asked);
  const request = {
    ...asked,
    before: typed?.before ?? asked.before,
    path,
    renameTo: asked.renameTo && logicalPath(asked.renameTo, reading),
    set: given.values,
  };
  const earlier = created?.before ?? model;
  const plan = emptyPlan(collection.state);
  plan.before = (typed?.before ?? earlier).report.results;
  if (given.noEffect.length) plan.noEffect = given.noEffect;
  const issues: Issue[] = [];
  const none = () => [];
  const unresolved = (rule: string, message: string, about: { path?: string; part?: string; causes?: () => Cause[]; near?: () => string[] } = {}) => {
    plan.unresolved.push({ rule, message });
    issues.push({ rule, message, key: JSON.stringify([rule, about.path, about.part]), causes: about.causes ?? none, near: about.near ?? none });
  };
  /** The plan as it is, when no repair brings the reason against it. */
  const stopped = (): Tried<EditPlan> => ({ plan, issues: issues.map((issue) => ({ ...issue, final: true })) });
  for (const { rule, message } of [...unusable(reading, model), ...cycleIssues(request.set), ...given.issues]) unresolved(rule, message);
  if (issues.length) return stopped();
  const timezone = model.config.timezone ?? "UTC";
  // What a link reaches before the change. A new type can take a note from a field with `targets`, or bring it there.
  const linking = (path: string) => (request.before && path !== request.path ? request.before : earlier);
  /** Whether a field stops reading a name as the re-typed note, because it does not admit the new type (FDR-163). */
  const loses = (link: ParsedNoteLink, reached: string | undefined, targets: string[] | undefined) =>
    request.before !== undefined && note !== undefined && reached === note.path && isNamed(link) && admittedBy(model, targets)?.(note) === false;
  // The note that a storage placeholder reads. A note does not follow another one that its field no longer admits.
  const reader = (managed: ManagedNote) => {
    const reach = linkedNotePath(linking(managed.path), managed);
    // A new back-link reaches the created note, which was not there before. A field with `targets` reaches no note without a type.
    const reachNew = linkedNotePath(model, managed);
    return (field: string, value: unknown) => {
      const target = reach(field, value) ?? (created || typed ? reachNew(field, value) : undefined);
      const link = typeof value === "string" ? parseNoteLink(value) : undefined;
      const targets = Object.hasOwn(managed.stored, field) ? managed.fields[field]?.targets : undefined;
      return managed.path !== request.path && link && loses(link, target, targets) ? undefined : target;
    };
  };
  const document = model.documents.find((candidate) => candidate.path === request.path);
  if (!document && !request.repairs) {
    unresolved("ER-7", `${request.path} is not a note in the collection`);
    return stopped();
  }
  const shared = sharedPaths(disk, model.documents);
  for (const issue of shared) unresolved("ER-14", issue);
  if (shared.length) return stopped();
  // A note without a type has no declared fields, but it can move like each other note (ER-7).
  if ((Object.keys(request.set).length || request.items) && !note) unresolved("ER-12", `${request.path} is not a managed note`);
  const set = note ? realChanges(note.stored, request.set) : {};
  const managedNotes = new Map([...model.notes].reverse().map((managed) => [managed.path, managed]));
  const noteAt = (path: string) => managedNotes.get(path);
  const repairs = request.repairs ?? new Map<string, NoteRepair>();
  const others = new Map<string, Data>();
  for (const { path: other, set: values } of request.alsoSet ?? []) {
    const managed = noteAt(logicalPath(other, reading));
    if (!managed || managed.path === request.path || others.has(managed.path))
      unresolved("ER-12", `${other} is not another managed note, or it is given twice`);
    else if (Object.keys(values).some((field) => managed.fields[field]?.inverse !== undefined))
      unresolved("RHT-299", `${other}: a link with another side changes in a plan of its own`);
    else others.set(managed.path, realChanges(managed.stored, values));
  }
  /** The values that the plan assigns, for each note that has some. */
  const assigned = new Map<string, Data>([
    ...(note ? [[request.path, set] as const] : []),
    ...[...repairs].map(([path, repair]) => [path, realChanges(noteAt(path)!.stored, repair.set)] as const),
    ...others,
  ]);
  // Both sides of an inverse pair change together, in this one plan.
  let inverse: InversePlan | undefined;
  /** What the write itself gives to a note: the time of the write, and derived values (MN-303, FDR-233). */
  const completions = new Map<string, { times: WriteTimes; derived: Data }>();
  const completedIn = (managed: ManagedNote, stored: Data): Data => {
    const { times, derived } = completions.get(managed.path) ?? {};
    const own: Data = { ...times?.fields, ...derived };
    for (const { path, value } of times?.nested ?? []) own[path[0]!] = withNested(own[path[0]!] ?? stored[path[0]!], path.slice(1), value);
    return own;
  };
  const storedOf = (managed: ManagedNote): Data => {
    const stored: Data = { ...managed.stored };
    for (const [field, change] of inverse?.changes.get(managed.path) ?? []) stored[field] = change.value;
    Object.assign(stored, assigned.get(managed.path));
    Object.assign(stored, completedIn(managed, stored));
    for (const [key, value] of Object.entries(stored)) if (value === undefined) delete stored[key];
    return stored;
  };
  const valuesOf = (managed: ManagedNote): Data => {
    const synced = inverse?.changes.get(managed.path);
    const own = assigned.get(managed.path);
    if (!own && !synced && !completions.has(managed.path)) return managed.values;
    const values: Data = { ...managed.values };
    for (const [field, change] of synced ?? []) values[field] = change.value;
    for (const [key, value] of Object.entries(own ?? {})) {
      if (value !== undefined) values[key] = value;
      else if (Object.hasOwn(managed.fields[key] ?? {}, "default_value")) values[key] = managed.fields[key]!.default_value;
      else delete values[key];
    }
    Object.assign(values, completedIn(managed, values));
    // A marker can read a value that changes (ARC-8, ARC-9).
    const archived = markerArchived(model.config, managed.path, storedOf(managed));
    if (archived !== undefined) values.archived = archived;
    return values;
  };
  /** The values that a derived field reads. The validator reads an unstored title without links, because no derived value depends on one (FDR-236). */
  const readable = (managed: ManagedNote, place?: string): Data => {
    const values = { ...valuesOf(managed) };
    if (!Object.hasOwn(storedOf(managed), "title") && !Object.hasOwn(managed.fields.title ?? {}, "default_value")) {
      const storage = model.schemas.get(managed.noteType)?.storage;
      values.title = titleFallback(storage, place ?? managed.path, place === undefined ? managed.values : values, managed.fields, timezone);
    }
    return values;
  };
  /**
   * Complete a note that this plan writes: the times first, because a date part can read one, then the derived fields.
   * `place` is the path after the change, when it is known. Before that, a title that comes from the name stays (NTS-192).
   */
  const complete = (managed: ManagedNote, place?: string) => {
    const declared: Data = (model.schemas.get(managed.noteType)?.frontmatter as Data) ?? {};
    const given = assigned.get(managed.path) ?? {};
    let own = completions.get(managed.path);
    if (!own) {
      const times = writeTimes(managed.fields, declared, storedOf(managed), timezone, request.runtime);
      // A value that the caller gives is written as it is.
      for (const field of Object.keys(times.fields)) if (Object.hasOwn(given, field)) delete times.fields[field];
      times.nested = times.nested.filter(
        ({ path }) => !Object.hasOwn(given, path[0]!) || sameData(nestedValue(given, path), nestedValue(managed.stored, path)),
      );
      completions.set(managed.path, (own = { times, derived: {} }));
    }
    own.derived = {};
    for (const [field, value] of Object.entries(derivedChanges(managed.fields, storedOf(managed), readable(managed, place), timezone)))
      if (!Object.hasOwn(given, field)) own.derived[field] = value;
  };
  const followerTimes = new Map<string, WriteTimes>();
  const keepsTime = new Map<string, string[]>();
  /** Whether the frontmatter of a note can be edited so that these fields change, and nothing else. */
  const takes = (path: string, fields: Data): boolean => {
    try {
      editFrontmatter(collection.texts.get(path)?.text ?? textOf(files.read(disk.of(path))), fields);
      return true;
    } catch (error) {
      if (error instanceof EditError) return false;
      throw error;
    }
  };
  /**
   * Complete a note that only follows another one. It moves too, so it gets the time of the move (MN-303). Its derived
   * values change only when they read that time or the new name, so one that was out of date before stays (MN-304).
   */
  const completeFollower = (managed: ManagedNote, place: string) => {
    const derives = Object.values(managed.fields).some(isDerived);
    const earlier = followerTimes.get(managed.path);
    completions.delete(managed.path);
    const old = derives && derivedResults(managed.fields, readable(managed, managed.path), timezone);
    if (earlier) completions.set(managed.path, { times: earlier, derived: {} });
    complete(managed, place);
    if (!earlier) {
      // One time for all rounds. A note whose text cannot take it moves with its old time, so nothing may read the new one.
      const { times } = completions.get(managed.path)!;
      if (Object.keys(times.fields).length && !takes(managed.path, times.fields)) {
        keepsTime.set(managed.path, Object.keys(times.fields));
        times.fields = {};
        complete(managed, place);
      }
      followerTimes.set(managed.path, times);
    }
    if (derives && sameData(old, derivedResults(managed.fields, readable(managed, place), timezone))) completions.get(managed.path)!.derived = {};
  };
  const keepsImmutable = (managed: ManagedNote) => {
    const next = storedOf(managed);
    const { times } = completions.get(managed.path) ?? {};
    const given = assigned.get(managed.path) ?? {};
    for (const field of [...Object.keys(times?.fields ?? {}), ...(times?.nested ?? []).map(({ path }) => path[0]!)])
      if (!Object.hasOwn(given, field)) next[field] = managed.stored[field];
    const changed = immutableChange(managed.fields, managed.stored, next, timezone);
    if (changed)
      unresolved(changed.rule, `${managed.path}: ${changed.field} has a value that must not change. If it is wrong, correct it in the file`, {
        path: managed.path,
        part: changed.field,
        causes: () => writers(managed.path),
      });
  };
  const changesNote = Object.keys(set).length > 0 || request.inBody !== undefined;
  // An assignment that changes nothing can still repair the other side (ER-20).
  const without = typed?.first ? withoutNote(typed.before, path) : created?.before;
  if (deletes) inverse = planRemoval(model, path);
  else if (note) inverse = planInverse(model, note, request.set, valuesOf(note), without);
  for (const issue of inverse?.issues ?? []) unresolved(issue.rule, issue.message);
  // A re-typing completes its note itself, and moves for a new release change no value.
  const completes = !asked.before && !request.alsoRename;
  const renamed = completes && request.renameTo !== undefined && request.renameTo !== request.path;
  const writtenNotes = new Set([
    ...(note && (changesNote || renamed || typed) ? [request.path] : []),
    ...(inverse?.changes.keys() ?? []),
    ...repairs.keys(),
    ...[...others].flatMap(([path, values]) => (Object.keys(values).length ? [path] : [])),
  ]);
  const completeAll = () => {
    for (const path of writtenNotes) complete(noteAt(path)!, path === request.path ? request.renameTo : undefined);
  };
  completeAll();
  const moves = new Map<string, string>();
  if (request.renameTo !== undefined && request.renameTo !== request.path) moves.set(request.path, request.renameTo);
  for (const { from, to } of request.alsoRename ?? []) moves.set(from, to);
  const requested = new Set(moves.keys());
  const assetMoves = new Map<string, string>();
  const mapped = (path: string) => moves.get(path) ?? assetMoves.get(path) ?? path;
  // A linked placeholder reads the parent's new path through its old link (ER-13).
  // The name part always comes from the path and the values before the change, so that each round gives the same name.
  const refiled = (managed: ManagedNote, values: Data, follow = mapped): string | undefined => {
    const schema = model.schemas.get(managed.noteType);
    const storage = values.archived === true && schema?.storage?.archive ? schema.storage.archive : schema?.storage;
    // A format that the line of the type does not have gives no path (NTS-127).
    if (!storage || validateStorageDefinition(storage, undefined, followsLine04(schema?.specification_version)).length) return undefined;
    const before = reader(managed);
    const after = values === managed.values ? before : reader({ ...managed, stored: storedOf(managed) });
    const linked = (field: string, value: unknown) => {
      const target = after(field, value);
      return target === undefined ? undefined : follow(target);
    };
    const source = namePart(storage, managed.path, managed.values, managed.fields, timezone, before);
    // The note folder is judged under the contract the note is filed by now, so archiving keeps it (NTS-191).
    const filedBy = managed.values.archived === true && schema?.storage?.archive ? schema.storage.archive : schema?.storage;
    const sourcePart = filedBy === storage ? source : namePart(filedBy, managed.path, managed.values, managed.fields, timezone, before);
    const carried = {
      prefix: !!source.prefix && storage.note_name_prefix?.optional === true,
      suffix: !!source.suffix && storage.note_name_suffix?.optional === true,
      folder: filedBy?.note_folder !== undefined && inNoteFolder(managed.path, sourcePart.name),
    };
    const resolution = resolveStoragePath(storage, values, managed.fields, timezone, source.name, linked, carried);
    return "failure" in resolution ? undefined : resolution.path;
  };
  // Only notes that conformed before the change follow a moved note (ER-13). The requested moves are no part of "before".
  const conformed =
    collection.conformed ?? new Map(model.notes.map((managed) => [managed.path, refiled(managed, managed.values, (path) => path) === managed.path]));
  if (request.repairs) collection.conformed = conformed;
  const editedInPlace = note !== undefined && request.renameTo === undefined && changesNote;
  /** Whether the change gives another value to a field that the storage reads, or another storage. */
  const readsChange = (managed: ManagedNote): boolean => {
    const storage = model.schemas.get(managed.noteType)?.storage;
    const values = valuesOf(managed);
    const [old, next] = [managed.values, values].map((own) => (own.archived === true && storage?.archive ? storage.archive : storage));
    return old !== next || (!!next && storageFields(next).some((field) => !sameData(managed.values[field] ?? null, values[field] ?? null)));
  };
  // A note that is in a wrong place already stays there when the change has nothing to do with its place (ER-12).
  const placed = note !== undefined && (typed !== undefined || (editedInPlace && (conformed.get(note.path) === true || readsChange(note))));
  if (placed) {
    const target = refiled(note, valuesOf(note));
    if (target !== undefined && target !== note.path) {
      moves.set(note.path, target);
      if (completes) complete(note, target);
    }
  }
  // A changed back-link files its note again when the storage reads it (ER-12).
  const refiling = new Set<string>(placed ? [request.path] : []);
  for (const path of inverse?.changes.keys() ?? []) {
    const managed = noteAt(path)!;
    const [old, next] = [refiled(managed, managed.values), refiled(managed, valuesOf(managed))];
    if (old === next || path === request.path) continue;
    refiling.add(path);
    if (next === undefined && conformed.get(path) && !lowered(model, "path"))
      unresolved("NTS-130", `${path}: its place in the collection depends on ${[...inverse!.changes.get(path)!.keys()].join(", ")}`);
  }
  for (const path of others.keys()) if (readsChange(noteAt(path)!)) refiling.add(path);
  /** The repaired notes that go to another place only because theirs is wrong, so each one can stay when the new place is not free. */
  const movable = new Set<string>();
  for (const [path, { refile }] of repairs) {
    const reads = readsChange(noteAt(path)!);
    if (refile || reads) refiling.add(path);
    if (refile && !reads) movable.add(path);
  }
  // Whether a managed note at `path` sits in its own folder under the contract `values` select (NTS-198).
  const ownFolder = (managed: ManagedNote, values: Data, path: string): boolean => {
    const schema = model.schemas.get(managed.noteType);
    const storage = values.archived === true && schema?.storage?.archive ? schema.storage.archive : schema?.storage;
    if (!storage?.note_folder) return false;
    return inNoteFolder(
      path,
      namePart(storage, path, values, managed.fields, timezone, reader({ ...managed, stored: values === managed.values ? managed.stored : storedOf(managed) }))
        .name,
    );
  };
  const documentPaths = new Set(model.documents.map((candidate) => candidate.path));
  const everyFile = [...documentPaths, ...model.assets];
  const leftBehind = new Set<string>();
  const leftFolders = new Set<string>();
  /** The note whose folder each file goes along with. */
  const carriers = new Map<string, string>();
  /** Whether a note leaves a folder that is there for one note, but that has another name than the note: `Areas/House/Home.md`. */
  const inFolderOfItsOwn = (managed: ManagedNote): boolean => {
    const schema = model.schemas.get(managed.noteType);
    const storage = managed.values.archived === true && schema?.storage?.archive ? schema.storage.archive : schema?.storage;
    const place = storage?.note_folder ? refiled(managed, managed.values, (path) => path) : undefined;
    if (place === undefined) return false;
    const folder = storage!.note_folder === "required" ? dirname(dirname(place)) : dirname(place);
    return dirname(dirname(managed.path)) === folder;
  };
  // The other files of the folder stay, and the caller has to know them (ER-37).
  if (deletes && note && dirname(path) !== "." && (ownFolder(note, note.values, path) || inFolderOfItsOwn(note))) {
    leftFolders.add(dirname(path));
    for (const other of everyFile) if (other !== path && other.startsWith(`${dirname(path)}/`)) leftBehind.add(other);
  }
  const sameName = (one: string, other: string) => one.normalize("NFC").toLowerCase() === other.normalize("NFC").toLowerCase();
  // A note moving between folders of its own carries the rest of its folder (ER-16); otherwise the rest stays (ER-18).
  const carry = (): boolean => {
    let changed = false;
    for (const [from, to] of [...moves]) {
      const managed = noteAt(from);
      const oldFolder = dirname(from),
        newFolder = dirname(to);
      if (!managed || oldFolder === newFolder || oldFolder === ".") continue;
      // The folder of a re-typed note is its own by the type that the note had. Without a type it had none, so nothing goes along.
      const untyped = from === request.path && typed?.first === true;
      const source = (from === request.path && request.before?.notes.find((other) => other.path === from)) || managed;
      const own = !untyped && ownFolder(source, source.values, from);
      if (untyped ? !sameName(basename(oldFolder), basename(from, ".md")) : !own && !inFolderOfItsOwn(source)) continue;
      leftFolders.add(oldFolder);
      const carries = own && !request.onlyNote && ownFolder(managed, valuesOf(managed), to);
      for (const path of everyFile) {
        if (path === from || !path.startsWith(`${oldFolder}/`) || moves.has(path) || assetMoves.has(path)) continue;
        if (!carries) {
          leftBehind.add(path);
          continue;
        }
        (documentPaths.has(path) ? moves : assetMoves).set(path, `${newFolder}/${path.slice(oldFolder.length + 1)}`);
        carriers.set(path, from);
        changed = true;
      }
    }
    return changed;
  };
  /** The notes that move, and whose new place the place of this one reads. */
  const leadersOf = (path: string): string[] => {
    const managed = noteAt(path);
    const leaders = new Set<string>();
    if (managed)
      refiled(managed, valuesOf(managed), (other) => {
        if (mapped(other) !== other) leaders.add(other);
        return mapped(other);
      });
    return [...leaders];
  };
  /** The repaired notes that bring a file to its new place: the note itself, or the one at the start of the chain that it follows. */
  const movers = (path: string, seen = new Set<string>()): Cause[] => {
    if (seen.has(path) || mapped(path) === path) return [];
    seen.add(path);
    if (refiling.has(path)) return [{ path, all: !movable.has(path) }];
    const carrier = carriers.get(path);
    return (carrier === undefined ? leadersOf(path) : [carrier]).flatMap((other) => movers(other, seen));
  };
  /** The repaired notes whose new places the place of a note reads, also through other notes. */
  const leadersToo = (path: string): Set<string> => {
    const found = new Set<string>();
    const seen = new Set<string>();
    const next = leadersOf(path);
    for (let other = next.pop(); other !== undefined; other = next.pop()) {
      if (seen.has(other)) continue;
      seen.add(other);
      if (refiling.has(other)) found.add(other);
      const carrier = carriers.get(other);
      next.push(...(carrier === undefined || refiling.has(other) ? leadersOf(other) : [carrier]));
    }
    return found;
  };
  /** The repaired notes that bring a change of the frontmatter of a note, apart from its links. */
  const writers = (path: string): Cause[] => {
    const repair = repairs.get(path);
    return repair && (repair.complete || Object.keys(assigned.get(path)!).length) ? [{ path, all: true }] : movers(path);
  };
  /** Find the place of each note, and what is against it, with the files that the reason is about. */
  const settle = (): PlaceIssue[] => {
    const issues: PlaceIssue[] = [];
    const against = (paths: string[], rule: string, message: string, other?: string) => issues.push({ paths, rule, message, other });
    // Dependents stored through a moved note follow it, until nothing else moves (ER-13).
    do {
      // A derived value can read the new name, and the place can read that value, so a small collection needs some rounds too.
      for (let changed = true, rounds = 0; changed && rounds <= model.notes.length + 4; rounds++) {
        changed = false;
        for (const managed of model.notes) {
          if (requested.has(managed.path) || !(refiling.has(managed.path) || (managed.path !== request.path && conformed.get(managed.path)))) continue;
          const follower = !writtenNotes.has(managed.path) && !request.alsoRename;
          // Only a note that moves gets the time of the write, so whether it moves is a question for its old values.
          if (follower) completions.delete(managed.path);
          let target = refiled(managed, valuesOf(managed));
          if (follower && target !== undefined && target !== managed.path) {
            completeFollower(managed, mapped(managed.path) === managed.path ? target : mapped(managed.path));
            // The place can read this time too.
            target = refiled(managed, valuesOf(managed));
          }
          if (target !== undefined && target !== mapped(managed.path)) {
            moves.set(managed.path, target);
            if (completes && !follower) complete(managed, target);
            changed = true;
          }
        }
      }
    } while (carry());
    const unsettled = [...refiling].filter((path) => {
      const target = requested.has(path) ? undefined : refiled(noteAt(path)!, valuesOf(noteAt(path)!));
      return target !== undefined && target !== mapped(path);
    });
    for (const path of repairs.size ? circular(unsettled, leadersOf) : unsettled)
      against([path], "ER-12", `${path}: its place depends on its own name, and does not settle`);
    plan.moves = [...moves].map(([from, to]) => ({ from, to }));
    plan.carried = [...assetMoves].map(([from, to]) => ({ from, to }));
    const hidden = [...leftFolders].flatMap((folder) =>
      unread(files, disk.forms(folder, "folder")[0]!, new Set(everyFile.filter((path) => path.startsWith(`${folder}/`)))),
    );
    plan.leftBehind = [...new Set([...leftBehind, ...hidden])].filter((path) => mapped(path) === path).sort();
    // Targets must be free and distinct (ER-14).
    const targets = new Map<string, string>();
    const places = new Map<string, string>();
    /** Whether the disk keeps two files apart after the plan because it does so now: both stay, or both go to one folder under the names that they have. */
    const apart = (one: string, two: string) =>
      [one, two].every((path) => mapped(path) === path) ||
      (dirname(one) === dirname(two) && [one, two].every((path) => basename(mapped(path)) === basename(disk.forms(path)[0]!)));
    for (const path of everyFile) {
      const target = mapped(path).normalize("NFC");
      const place = target.toLowerCase();
      const near = caseless ? places.get(place) : undefined;
      const other = targets.get(target) ?? (near !== undefined && !apart(near, path) ? near : undefined);
      if (other !== undefined) against([path, other], "ER-14", `${path} and ${other} would both be at ${target}`);
      targets.set(target, path);
      places.set(place, path);
    }
    // Each target stays in the collection, where its links can reach it.
    const inside = [...plan.moves, ...plan.carried].filter(({ from, to }) => {
      const reason = outsideCollection(reading, model.config, to, documentPaths.has(from));
      if (reason) against([from], "ER-14", `${to} cannot be used: ${reason}`);
      return !reason;
    });
    // Two new folders whose names differ only in their case are one folder on a disk that ignores it, so one of them would get the other name.
    const folders = new Map<string, Move>();
    for (const move of caseless ? inside : [])
      for (let folder = dirname(move.to); folder !== "."; folder = dirname(folder)) {
        const place = folder.normalize("NFC").toLowerCase();
        const other = folders.get(place);
        if (!other) folders.set(place, move);
        else if (!move.to.normalize("NFC").startsWith(`${other.to.normalize("NFC").slice(0, folder.normalize("NFC").length)}/`)) {
          const [moving, stays] = movers(move.from).length ? [move.from, other.from] : [other.from, move.from];
          against([moving], "ER-14", `${move.to} cannot be used: ${other.to} is in the same folder on this disk, which has one name`, stays);
          break;
        }
      }
    // A folder changes its case only as a whole: nothing in it may keep the old path.
    const recased = recasedFolders(files, disk, inside).filter(({ from, to }) =>
      everyFile.every((path) => !mapped(path).toLowerCase().startsWith(`${from.toLowerCase()}/`) || mapped(path).startsWith(`${to}/`)),
    );
    if (recased.length) {
      plan.recased = recased;
      // Only empty folders can be in such a folder beside the files that move, and they go along.
      const along = new Set(hidden.filter((path) => recased.some(({ from }) => path.startsWith(`${from}/`))));
      plan.leftBehind = plan.leftBehind.filter((path) => !along.has(path));
    }
    // Other files can also occupy a target.
    for (const { to, message } of targetIssues(files, disk, inside, (path) => documentPaths.has(path) || model.assets.has(path), recased)) {
      const sources = inside.filter((move) => move.to === to || move.to.startsWith(`${to}/`)).map(({ from }) => from);
      against(sources, "ER-14", message);
    }
    for (const from of assetMoves.keys()) if (disk.forms(from).length > 1) against([from], "ER-14", severalFiles(from, disk.forms(from).length));
    return issues;
  };
  const against = settle();
  for (const { rule, message, paths } of against)
    unresolved(rule, message, { path: paths[0], causes: () => paths.flatMap((path) => movers(path)), near: () => paths });
  if (request.repairs && against.length) return { plan, issues, held: heldBack(against, { files: everyFile, mapped, movers, leaders: leadersToo, caseless }) };
  // A note that is right without a move, because another note moved, is not written. So the time of its last write stays too.
  for (const [path, { complete: asks }] of repairs)
    if (!asks && !moves.has(path) && !Object.keys(assigned.get(path)!).length) {
      writtenNotes.delete(path);
      completions.delete(path);
    }
  // The same for a note that has all that its type asks for.
  if (typed && !typed.changed && !typed.stale && !moves.has(path) && !changesNote && !inverse?.changes.has(path)) {
    writtenNotes.delete(path);
    completions.delete(path);
  }

  // A title that comes from the name changes with the path, and so does what is derived from it.
  if (!request.alsoRename)
    for (const path of new Set([...writtenNotes, ...plan.moves.flatMap(({ from, to }) => (from === to ? [] : [from]))])) {
      const managed = noteAt(path);
      if (!managed || (asked.before && path === request.path)) continue;
      if (writtenNotes.has(path)) complete(managed, mapped(path));
      else completeFollower(managed, mapped(path));
    }
  // The final name is known now, so the assigned values can be judged.
  for (const path of writtenNotes) keepsImmutable(noteAt(path)!);
  if (note && changesNote)
    for (const { rule, message } of derivedConflicts(note.fields, set, readable(note, mapped(note.path)), timezone)) unresolved(rule, message);

  const after: CollectionModel = {
    ...model,
    documents: model.documents.flatMap((candidate) => (leaves(candidate.path) ? [] : [{ ...candidate, path: mapped(candidate.path) }])),
    // Links resolve by the id and the aliases that the edit assigns.
    notes: (deletes ? model.notes.filter((managed) => !leaves(managed.path)) : model.notes).map((managed) => ({
      ...managed,
      path: mapped(managed.path),
      ...(assigned.has(managed.path) ? { stored: { ...managed.stored, ...assigned.get(managed.path) } } : {}),
    })),
    assets: new Set([...model.assets].map(mapped)),
  };
  const origins = new Map([...moves, ...assetMoves].map(([from, to]) => [to, from]));
  const originOf = (path: string | undefined) => (path === undefined ? undefined : (origins.get(path) ?? path));
  // Rewrite a link that must keep reaching `expected` from its note's new path (ER-7 to ER-10).
  const keep = (link: ParsedNoteLink, raw: string, source: string, expected: string, byFileName: boolean, admitted?: Admitted): string | undefined => {
    if (resolved(link, mapped(source), after, admitted) === expected) return raw;
    for (const target of candidates(link, mapped(source), expected, byFileName)) {
      const rewritten = withTarget(link, raw, target);
      const parsed = rewritten === undefined ? undefined : parseNoteLink(rewritten);
      // A name that only the field can resolve is not enough: a reader that ignores the field would open another note.
      if (parsed && [admitted, undefined].every((by) => resolved(parsed, mapped(source), after, by) === expected)) return rewritten;
    }
    return undefined;
  };
  /** The repaired notes that bring a change of a name that a note shares with another file: a move of that other one. */
  const namesakes = (path: string): Cause[] => {
    const nameOf = (file: string) => basename(file).normalize("NFC").toLowerCase();
    return [...moves].flatMap(([from, to]) => ([from, to].some((file) => nameOf(file) === nameOf(path)) ? movers(from) : []));
  };
  /** Why the links in a field of a note change, for each such field. */
  const relinkCauses = new Map<string, () => Cause[]>();
  const left: LinkInRegion[] = [];
  const opens = deletes ? openedByName(model, path) : undefined;
  for (const candidate of model.documents) {
    const isNew = created !== undefined && candidate.path === request.path;
    let file = collection.texts.get(candidate.path);
    if (!file) {
      const bytes = isNew ? bytesOf(created.content) : typed && candidate.path === request.path ? bytesOf(typed.content) : files.read(disk.of(candidate.path));
      collection.texts.set(candidate.path, (file = { bytes, text: textOf(bytes), same: candidate.digest === digest(bytes) }));
    }
    const { bytes, text } = file;
    if (!file.same) {
      unresolved("ER-14", `${candidate.path} changed while the plan was made; make the plan again`);
      issues.at(-1)!.final = true;
    }
    if (leaves(candidate.path)) {
      plan.removed.push(candidate.path);
      plan.read.set(candidate.path, digest(bytes));
      continue;
    }
    let rewrites = 0;
    /** Whether it has a link that this change makes open another file. */
    let misled = false;
    /** Why each link of this note changes. */
    const linkCauses: Array<() => Cause[]> = [];
    /** The causes of the links that were read from `start` until now. */
    const causesSince = (start: number) => {
      const causes = linkCauses.slice(start);
      return () => causes.flatMap((each) => each());
    };
    const managedNote = managedNotes.get(candidate.path);
    const opensAnother = (link: ParsedNoteLink, origin: CollectionModel): boolean => {
      const file = opened(link, candidate.path, origin);
      return file !== undefined && opened(link, mapped(candidate.path), after) !== mapped(file);
    };
    const relink = (raw: string, targets?: string[], origin = linking(candidate.path)): string => {
      const link = parseNoteLink(raw);
      if (!link) return raw;
      const admitted = admittedBy(model, targets);
      // A name that its field did not read as a note before the new type stays as it is (ER-11, FDR-163).
      const found = (origin === model ? reached : strictly)(link, candidate.path, origin, admitted);
      const before = found?.path;
      if (before === undefined) {
        // Such a link may not change (ER-11), so the plan names the note.
        misled ||= opensAnother(link, origin);
        return raw;
      }
      // A link to the note that goes away is text of its author, and stays (ER-36).
      if (leaves(before) || loses(link, before, targets)) return raw;
      const kept = keep(link, raw, candidate.path, mapped(before), found?.byFileName === true, admitted);
      if (kept === raw) return raw;
      // The note that it reaches moves, or this one does. Otherwise another note takes its name.
      const causes = () => {
        const now = () => movers(originOf(resolved(link, mapped(candidate.path), after, admitted)) ?? "");
        for (const found of [() => movers(before), () => movers(candidate.path), now, () => namesakes(before)]) if (found().length) return found();
        return [];
      };
      if (kept === undefined) {
        unresolved("ER-10", `${candidate.path}: ${raw} cannot keep resolving to ${mapped(before)}`, { path: candidate.path, part: raw, causes });
        return raw;
      }
      linkCauses.push(causes);
      rewrites++;
      return kept;
    };
    /** Rewrite the links of a value, also inside lists and objects, each with the `targets` of its own field. */
    const relinked = (key: string, value: unknown, definition?: FieldDefinition): unknown => {
      const start = linkCauses.length;
      const next = relinkedPart(value, definition, []);
      if (Object.is(next, value) || !holdsItself(value)) return next;
      unresolved("ER-10", `${candidate.path}: a link in ${key} must change, and this tool cannot write that value again, because it holds itself`, {
        path: candidate.path,
        part: key,
        causes: causesSince(start),
      });
      return value;
    };
    const relinkedPart = (value: unknown, definition: FieldDefinition | undefined, open: readonly unknown[]): unknown => {
      if (typeof value === "string") return relink(value, definition?.targets);
      if (open.includes(value)) return value;
      const each = (child: unknown, own?: FieldDefinition) => relinkedPart(child, own, [...open, value]);
      if (Array.isArray(value)) {
        const next = value.map((item) => each(item, definition?.items));
        return next.some((item, index) => !Object.is(item, value[index])) ? next : value;
      }
      if (value === null || typeof value !== "object") return value;
      const fields = definition?.fields ?? {};
      const next = Object.entries(value).map(([key, child]) => [key, each(child, Object.hasOwn(fields, key) ? fields[key] : undefined)] as const);
      return next.some(([key, child]) => !Object.is(child, (value as Data)[key])) ? Object.fromEntries(next) : value;
    };
    let source: Document | undefined;
    /** A changed value of this note, when each number of it keeps its digits (ER-1). */
    const exactly = (key: string, value: unknown, causes: () => Cause[]): unknown => {
      const decimal = inexactDecimal((source ??= frontmatterDocument(text)), key);
      if (decimal !== undefined)
        unresolved("ER-1", `${candidate.path}: ${key} must be written again, and the number ${decimal} would lose digits`, {
          path: candidate.path,
          part: key,
          causes,
        });
      return value;
    };
    // Frontmatter link values, as whole strings or list items.
    const own = assigned.get(candidate.path) ?? {};
    const changes: Data = { ...own };
    /** The stored fields in which only links change. */
    const followed = new Set<string>();
    /** Whether a given value has old items of the note in it. */
    const holdsOld = (key: string) => (candidate.path === request.path ? given.lists.has(key) : Array.isArray(own[key]));
    const synced = [...(inverse?.changes.get(candidate.path)?.values() ?? [])];
    for (const { field, value } of synced) changes[field] = value;
    const completion = completions.get(candidate.path);
    Object.assign(changes, completion?.times.fields, completion?.derived);
    // Assigned links resolve before the change too, so a move takes them along. A new back-link is written for the new paths.
    for (const [key, value] of Object.entries(changes)) {
      const definition = managedNote?.fields[key];
      const targets = (definition?.type === "list" ? definition.items : definition)?.targets;
      const [change, admitted] = [inverse?.changes.get(candidate.path)?.get(key), admittedBy(model, targets)];
      if (change && holdsItself(value)) {
        unresolved("ER-1", `${candidate.path}: ${key} must be written again, and this tool cannot do that, because its value holds itself`);
        delete changes[key];
        continue;
      }
      const written: string[] = [];
      const follow = (item: unknown) => {
        const path = typeof item === "string" ? change?.added.get(item) : undefined;
        if (path === undefined) return relinked(key, item, definition?.type === "list" ? definition.items : definition);
        const reaches = (link: string, by?: Admitted) => {
          const parsed = parseNoteLink(link);
          return !!parsed && resolved(parsed, mapped(candidate.path), after, by) === mapped(path);
        };
        const link = linkTo(mapped(path), (text) => reaches(text) && reaches(text, admitted));
        if (link === undefined) unresolved("ER-10", `${candidate.path}: no link in ${key} can reach ${mapped(path)}`);
        else written.push(link);
        return link ?? item;
      };
      changes[key] = Array.isArray(value) ? value.map(follow) : follow(value);
      if (Object.hasOwn(own, key) ? holdsOld(key) : change) changes[key] = exactly(key, changes[key], () => writers(candidate.path));
      if (change) plan.inverse.push({ path: mapped(candidate.path), field: key, added: written, removed: change.removed });
    }
    // Links in frontmatter that cannot be read cannot follow a change either (ER-7).
    if (candidate.frontmatterValid === false)
      for (const { text: line } of locate(text)?.lines ?? [])
        for (const { source } of inspectBodyLinks(line.trim()).links) {
          const count = rewrites;
          const start = linkCauses.length;
          if (relink(source.raw) !== source.raw)
            unresolved("ER-7", `${candidate.path}: ${source.raw} must change, but the frontmatter cannot be read`, {
              path: candidate.path,
              part: source.raw,
              causes: causesSince(start),
            });
          rewrites = count;
        }
    const stored: Data = candidate.stored;
    /** The fields that the write changes, apart from the links that must keep their note. */
    const assigns = Object.keys(changes).length > 0;
    for (const [key, value] of Object.entries(stored)) {
      if (Object.hasOwn(changes, key)) continue;
      const start = linkCauses.length;
      const linked = relinked(key, value, managedNote && Object.hasOwn(managedNote.fields, key) ? managedNote.fields[key] : undefined);
      // A `.nan` is equal to itself here, so it is not written again (ER-1).
      if (Object.is(linked, value)) continue;
      relinkCauses.set(JSON.stringify([candidate.path, key]), causesSince(start));
      const next = exactly(key, linked, causesSince(start));
      // A given value is stored as it is (ER-28), except when its note moves in this plan.
      if (isNew && !moves.size)
        unresolved("ER-10", `${candidate.path}: a link in ${key} would not reach the same note any more. Give ${exactJson(next)} instead`);
      changes[key] = next;
      followed.add(key);
    }
    // A note archived only by a marker stays archived when it leaves every marker (ARC-12).
    if (managedNote && valuesOf(managedNote).archived === true && mapped(candidate.path) !== candidate.path && !Object.hasOwn(changes, "archived")) {
      const storedAfter: Data = { ...managedNote.stored };
      for (const [key, value] of Object.entries(changes)) {
        if (value === undefined) delete storedAfter[key];
        else storedAfter[key] = value;
      }
      if (markerArchived(model.config, mapped(candidate.path), storedAfter) === false) changes.archived = true;
    }
    // A time inside an object that is written anyway goes with it.
    const nested = (completion?.times.nested ?? []).filter(({ path: [key, ...rest], value }) => {
      if (!Object.hasOwn(changes, key!)) return true;
      changes[key!] = withNested(changes[key!], rest, value);
      return false;
    });
    const frontCauses = linkCauses.length ? causesSince(0) : undefined;
    // Body links, replaced through their exact source spans from the end.
    const body = text.slice(bodyStart(text));
    const parts = (file.links ??= bodyLinksOf({ stored: candidate.stored, body }).links).flatMap(({ source: { raw, start, end } }) => {
      // A link in a body has no field, so the new type does not matter. The re-typed note can have another name now.
      const next = relink(raw, undefined, request.before ?? earlier);
      return next === raw ? [] : [{ start, end, text: next }];
    });
    // The link in the start marker of an expansion follows too (ER-49).
    for (const expansion of (file.expansions ??= expansionLinksOf({ stored: candidate.stored, body }))) {
      const { raw, start, marker } = expansion;
      const next = relink(raw, undefined, request.before ?? earlier);
      if (next === raw) continue;
      const changed = withExpansionLink(expansion, next);
      if (changed === undefined) unresolved("ER-14", `${candidate.path}: ${raw} in an expansion must change to ${next}, and the marker would not say the same`);
      else parts.push({ start, end: start + marker.length, text: changed });
    }
    // Other links in a marker stay as they are, so the plan names the note when one of them opens another file.
    for (const raw of keptExpansionLinksOf({ stored: candidate.stored, body })) {
      const link = parseNoteLink(raw);
      if (link) misled ||= opensAnother(link, request.before ?? earlier);
    }
    if (request.inBody && candidate.path === request.path) {
      // The note can move in this write, and then the links in the new text go along too.
      const { start, end, text: added } = request.inBody;
      const links = moves.size ? inspectBodyLinks(added).links : [];
      const own = links.reduceRight(
        (all, { source }) => all.slice(0, source.start) + relink(source.raw, undefined, request.before ?? earlier) + all.slice(source.end),
        added,
      );
      parts.push({ start, end, text: own });
    }
    if (opens) {
      const { links, byName } = leftLinks({
        model,
        after,
        gone: path,
        note: candidate,
        place: mapped(candidate.path),
        managed: managedNote,
        changes,
        front: candidate.frontmatterValid === false ? (locate(text)?.lines ?? []).map((line) => line.text) : [],
        body,
        above: text.slice(0, text.length - body.length),
        links: file.links,
        markers: file.expansions,
        opens,
      });
      left.push(...links);
      misled ||= byName;
    }
    const rewrittenBody = parts
      .sort((one, other) => other.start - one.start)
      .reduce((all, { start, end, text: next }) => all.slice(0, start) + next + all.slice(end), body);
    let content = text;
    if (Object.keys(changes).length) {
      const order = Object.keys(note && candidate.path === request.path ? note.fields : (managedNote?.fields ?? {}));
      try {
        content = editFrontmatter(text, changes, order, followed);
      } catch (error) {
        if (!(error instanceof EditError)) throw error;
        unresolved(error.rule_id, `${candidate.path}: ${error.message.replace(`${error.rule_id}: `, "")}`, {
          path: candidate.path,
          causes: () => (assigns || !frontCauses ? writers(candidate.path) : frontCauses()),
        });
      }
    }
    const times = new Set(completion?.times.nested.map(({ path }) => path.join(".")));
    const kept = keepsTime.get(candidate.path) ?? [];
    for (const { path, value } of nested) {
      const next = editNestedScalar(content, path, value);
      if (next === undefined) times.delete(path.join("."));
      else content = next;
    }
    const completed = [...Object.keys({ ...completion?.times.fields, ...completion?.derived }), ...times];
    const old = [...kept, ...nested.map(({ path }) => path.join(".")).filter((name) => !times.has(name))];
    if (old.length) plan.notCompleted.push({ path: mapped(candidate.path), fields: old.sort() });
    if (completed.length) plan.completed.push({ path: mapped(candidate.path), fields: completed.sort() });
    if (rewrittenBody !== body) content = content.slice(0, content.length - body.length) + rewrittenBody;
    const target = mapped(candidate.path);
    const retyped = typed && candidate.path === request.path ? typed : undefined;
    if (content !== text || target !== candidate.path || isNew || retyped?.changed) {
      plan.files.push({ path: target, content });
      if (!isNew) plan.read.set(candidate.path, retyped?.read ?? digest(bytes));
      if (!isUtf8(bytes))
        unresolved("ER-14", `${candidate.path} is not valid UTF-8, so its text cannot be written again`, {
          path: candidate.path,
          causes: () => [...writers(candidate.path), ...causesSince(0)()],
        });
    }
    if (target !== candidate.path) plan.removed.push(candidate.path);
    if (rewrites) plan.rewrites.push({ path: target, links: rewrites });
    if (misled) plan.notRewritten.push(target);
  }
  // A deleted note has no new place, so each name of it is an old one.
  const moved = new Map([...moves, ...assetMoves, ...(deletes ? [[path, ""] as const] : [])]);
  if (moved.size)
    for (const path of model.assets) {
      if (!/\.(?:canvas|base)$/iu.test(path)) continue;
      let text: string;
      try {
        text = textOf(files.read(disk.of(path)));
      } catch (error) {
        // A file in memory without its content says nothing about a place, and a file that nobody may read is left as it is.
        if ((error as { code?: string }).code === "ENODATA") throw error;
        continue;
      }
      const reach = (link: ParsedNoteLink, later: boolean) =>
        later ? opened(link, mapped(path), after) : (opened(link, path, model) ?? (opens?.(link, path) ? request.path : undefined));
      if (namesOldPlace(path, text, reading.folder, moved, reach)) plan.notRewritten.push(mapped(path));
    }
  if (opens) plan.notRewritten.push(...artifactsNaming(reading.files, model, after, path, opens));
  plan.notRewritten.sort();
  if (!issues.length) {
    refresh(plan, model, request, reading);
    for (const { rule, message } of plan.unresolved) issues.push({ rule, message, key: rule, causes: none, near: none });
  }
  // After the refresh, because a link in a text that is made again is gone.
  if (deletes) plan.left = listOf(path, left, plan);
  // The change of the other side can also break a rule that only a whole validation knows, such as a condition (ER-26).
  // A creation is judged on each new error, wherever it is (ER-34).
  // So is a repair, because nobody looks at each of its notes.
  // So is a deletion, apart from what its caller accepts (ER-39), and a text in the body on its own note (ER-45).
  const judged = created !== undefined || request.repairs !== undefined || deletes !== undefined;
  const strict = request.inBody?.strict === true;
  if (request.repairs && !issues.length) {
    const bare = new Set(model.documents.flatMap(({ path, hasFrontmatter }) => (hasFrontmatter ? [] : [path])));
    for (const managed of model.notes) {
      const place = mapped(managed.path);
      if (place === managed.path && !writtenNotes.has(managed.path)) continue;
      const [type] = candidateTypes(selectNoteType(model.config, place, storedOf(managed), !bare.has(managed.path)));
      if (type !== managed.noteType)
        unresolved("CM-76", `${managed.path} would ${type === undefined ? "have no type" : `become a note of the type ${type}`}`, {
          path: managed.path,
          causes: () => writers(managed.path),
        });
    }
  }
  /** The notes that the links of a note reach after the change, with whether each link reached another note, or none, before it. */
  const reachedFrom = (path: string, field?: string): Array<{ note: string; turned: boolean }> => {
    const managed = noteAt(path);
    const stored = storedLinks(managed?.stored ?? {}, managed?.fields).filter(
      (link) => field === undefined || link.field.split(".")[0] === field.split(".")[0],
    );
    const inBody = field === undefined ? (collection.texts.get(path)?.links ?? []).map((link) => ({ link, targets: undefined })) : [];
    return [...stored, ...inBody].flatMap(({ link, targets }) => {
      const admitted = admittedBy(model, targets);
      const reached = originOf(resolved(link, mapped(path), after, admitted));
      return reached === undefined ? [] : [{ note: reached, turned: reached !== resolved(link, path, model, admitted) }];
    });
  };
  /** The notes that get another value for a field, also a derived one, or a title from a new name. */
  const changes = new Map<string, Array<{ managed: ManagedNote; old: unknown; next: unknown }>>();
  const changedIn = (field: string) => {
    const known = changes.get(field);
    if (known) return known;
    const found = model.notes.flatMap((managed) => {
      if (!(writtenNotes.has(managed.path) || mapped(managed.path) !== managed.path) || !Object.hasOwn(managed.fields, field)) return [];
      const [old, next] = [managed.values[field], readable(managed, mapped(managed.path))[field]];
      return sameData(old ?? null, next ?? null) ? [] : [{ managed, old, next }];
    });
    changes.set(field, found);
    return found;
  };
  const chained = new Set<string>();
  /** The repaired notes that get a value which must be unique, and those that then need the value that such a note keeps. */
  const duplicateCauses = (path: string, field: string, inType: boolean): Cause[] => {
    const note = noteAt(path)!;
    const definition = note.fields[field]!;
    const same = (one: unknown, other: unknown) => {
      try {
        return one !== null && one !== undefined && other !== null && other !== undefined && compareFieldValues(one, other, definition, timezone) === 0;
      } catch {
        return false;
      }
    };
    const changed = changedIn(field).filter(
      ({ managed }) => managed.fields[field]?.type === definition.type && (!inType || managed.noteType === note.noteType),
    );
    const value = readable(note, mapped(path))[field];
    const group = changed.filter(({ next }) => same(next, value));
    const causes = group.flatMap(({ managed }) => writers(managed.path));
    const waiting = group.filter(({ managed }) => !chained.has(managed.path));
    for (const { managed } of waiting) chained.add(managed.path);
    for (let one = waiting.pop(); one; one = waiting.pop())
      for (const other of changed) {
        if (chained.has(other.managed.path) || !same(other.next, one.old)) continue;
        chained.add(other.managed.path);
        waiting.push(other);
        const reason = `${other.managed.path}: ${field} would be the same as in ${one.managed.path}, which keeps its value`;
        causes.push(...writers(other.managed.path).map((cause) => ({ ...cause, reason })));
      }
    return causes;
  };
  /** The repaired notes that bring a new finding: those that a link reaches only now, or the note of the finding. */
  const findingCauses = ({ path, field, code, rule_id: rule }: ValidationResult): Cause[] => {
    const duplicates = code === "duplicate_unique_value" && field !== undefined ? duplicateCauses(path, field, rule === "FDR-83") : [];
    if (duplicates.length) return duplicates;
    const turnedTo = (other: string): Cause[] => {
      const own = writers(other);
      if (own.length) return own;
      // That note stays, so its name is clear now.
      return namesakes(other);
    };
    const turned = field === undefined ? [] : reachedFrom(path, field).flatMap((link) => (link.turned ? turnedTo(link.note) : []));
    if (turned.length) return turned;
    const relinked = relinkCauses.get(JSON.stringify([path, field?.split(".")[0]]))?.() ?? [];
    if (relinked.length) return relinked;
    const own = writers(path);
    return own.length ? own : reachedFrom(path).flatMap((link) => (link.turned ? turnedTo(link.note) : []));
  };
  /** The repaired notes that a finding of a note can have to do with: those behind its links, and those that get a value for the same field. */
  const relatedTo = (path: string, field: string | undefined): string[] => {
    const reached = reachedFrom(path).map(({ note: other }) => other);
    const alike = field === undefined ? [] : changedIn(field).map(({ managed }) => managed.path);
    return [path, ...[path, ...reached, ...alike].flatMap((other) => movers(other)).map((cause) => cause.path), ...reached, ...alike];
  };
  if ((judged || strict || (inverse?.changes.size && !typed)) && !plan.unresolved.length) {
    const restored = !judged && !strict && note!.values.deleted === true;
    if (!plan.files.length && !deletes) plan.after ??= model.report.results;
    if (created && plan.files.length === 1 && plan.files[0]!.content === created.content) plan.after ??= model.report.results;
    plan.after ??= modelOf(reading, { planned: plannedFiles(plan) }).report.results;
    const findingsOf = request.repairs ? findingsAddedByRepair : addedFindings;
    // An expansion that is still out of date never stops a write (ER-47).
    for (const finding of findingsOf(plan.before, plan.after, plan.moves)) {
      const { path, rule_id, code, field, severity, expansion, message: text } = finding;
      if (plan.left?.links.some((link) => isAbout(finding, link))) continue;
      // ER-47 does not name ER-45 for an expansion that is out of date.
      const counts = strict ? path === request.path : (judged || path !== request.path) && code !== "expansion_drift";
      // No refresh can reach a text that is not in the note yet.
      const isNew = strict && code === "expansion_drift" && !model.expansions?.some((known) => known.path === path && known.expansion === expansion);
      const said = isNew ? "the text between its markers is not the current one. Add it with the current text" : text;
      if (counts && severity === "error" && !(restored && code === "inverse_mismatch"))
        unresolved(rule_id, `${path}: ${expansion === undefined ? "" : `expansion ${expansion}: `}${said}${deletes ? ". Correct this first" : ""}`, {
          path,
          part: field,
          causes: () => findingCauses(finding),
          near: () => relatedTo(path, field),
        });
    }
  }
  // A list that got empty says nothing about the text of the note that its caller saw.
  if (plan.left && plan.left.accept === undefined && deletes?.accept !== undefined)
    unresolved("ER-38", "The accepted list is another one, and nothing stays behind now. Look at the note, and plan the deletion again without a list");
  if (plan.left?.accept !== undefined && plan.left.accept !== deletes?.accept) {
    const what = `links to ${path}: ${plan.left.links.length}, other files of its folder: ${plan.leftBehind.length}, files that name it: ${plan.notRewritten.length}`;
    unresolved(
      "ER-38",
      `These stay behind, as links, leftBehind, and notRewritten say: ${what}. ${deletes?.accept === undefined ? "Accept this list" : "The accepted list is another one, or the note has another text now. Look at both, and accept this list"} with ${plan.left.accept}`,
    );
  }
  if (plan.unresolved.length) {
    plan.files = [];
    plan.removed = [];
    plan.carried = [];
    delete plan.recased;
  }
  return { plan, issues };
}

/**
 * Bring the expansions that the plan makes stale up to date, as a part of the plan (ER-47).
 * A collection without an expansion that can change is not read again. `asked` are those that a person wants to have current.
 */
function refresh(plan: EditPlan, model: CollectionModel, request: EditRequest, reading: Reading, asked?: (state: ExpansionState) => boolean): void {
  // A re-typed note is in the model already, so its change is no file of the plan.
  const changed = (request.before && !request.typed) || request.deletes ? [plan.moves.find(({ from }) => from === request.path)?.to ?? request.path] : [];
  const { created } = request;
  const follows = model.expansions?.some(({ mode, path }) => mode === "auto" || (created && path === request.path));
  if (!asked && (!(plan.files.length || plan.carried.length || changed.length) || !follows)) return;
  const disk = namesOf(reading.files);
  const origins = new Map(plan.moves.map(({ from, to }) => [to, from]));
  const before = request.before ?? created?.before ?? model;
  const planned = new Map(plan.files.map((file) => [file.path, file]));
  const { files, after, refreshed, notEvaluated, unfilled } = refreshExpansions({
    before: before.expansions ?? [],
    created: created && request.path,
    origin: (path) => origins.get(path) ?? path,
    files: new Map(plan.files.map(({ path, content }) => [path, content])),
    changed,
    asked,
    text: (path) => textOf(reading.files.read(disk.of(path))),
    bodyStart,
    notes: model.documents.length,
    read: (files) =>
      modelOf(reading, {
        planned: plannedFiles({ ...plan, files: [...files].map(([path, content]) => ({ path, content })) }),
        fill: created?.fill,
      }),
  });
  for (const [path, content] of files) {
    const file = planned.get(path);
    if (file) file.content = content;
    else {
      const read = model.documents.find((document) => document.path === path)?.digest;
      // The later look found another collection than the first one.
      if (!read) refuse([path]);
      plan.files.push({ path, content });
      plan.read.set(path, read!);
    }
  }
  Object.assign(plan, { refreshed, notEvaluated, after: after.report.results });
  for (const { expansion, rule, message: text } of unfilled) plan.unresolved.push({ rule, message: `${request.path}: expansion ${expansion}: ${text}` });
}
