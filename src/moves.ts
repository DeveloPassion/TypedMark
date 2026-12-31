import { Temporal } from "@js-temporal/polyfill";
import { plannedFiles } from "./added-findings";
import { CORE_FALLBACKS } from "./automation-rules";
import { calendarMove, DateMoveError, dayOf, type DateType, type DateWrite, timelineMove } from "./calendar-views";
import type { CollectionModel, ManagedNote } from "./collection-model";
import { type EditIssue, type EditPlan, type EditRequest, planAsked } from "./edits";
import type { Integer } from "./exact-reading";
import { compareNumbers, equalFieldValues, isNumber, validateFieldValue, type FieldDefinition } from "./field-values";
import { linkTo } from "./inverse-links";
import type { MaterializationRuntime } from "./materialization";
import { logicalPath } from "./names";
import { admittedBy, parseNoteLink, resolveNoteLink } from "./note-links";
import { arrangeBoard, boardValues, evaluatedView, movesOf } from "./present";
import { evaluateQueryWithColumns, type Descriptor, type QueryEvaluation } from "./query-engine";
import { modelOf, type Reading } from "./reading";
import { linksIn, parentLinks, type TreeMove, TreeMoveError, type TreeNode, treeListMove, treeMove, viewTree } from "./tree-views";
import { realChanges } from "./writer-values";

type Data = Record<string, any>;

/** One move in a writable view. `docs/decisions/093-moves-in-a-view.md` says what each part means. */
export type Move =
  /** Into a column of a board, by its value. `before` and `after` need a rank: the card that comes directly behind or in front of this one, or null for the end or the start. */
  | { to: "column"; value: unknown; lane?: unknown; before?: string | null; after?: string | null }
  /** The occurrence of a row under `from` in a tree goes under `under`. null is the root. */
  | { to: "parent"; from: string | null; under: string | null }
  /** The entry of one date column of a calendar goes to a day, or to the backlog. */
  | { to: "day"; dimension: string; day: string | null }
  /** A span of a timeline shifts, or one of its ends moves, or the row goes to the backlog. */
  | { to: "span"; days: number }
  | { to: "start" | "end"; day: string }
  | { to: "backlog" };

export interface MoveRequest {
  view: string;
  /** The note, with the digest of its bytes, as the view gave them. */
  path: string;
  digest: string;
  move: Move;
  /** The clock of the write. */
  runtime?: MaterializationRuntime;
}

export interface MovePlan extends EditPlan {
  /** What gives the fields that the move itself set their old values back, for `planEdit`. Absent when nothing changes. */
  undo?: Pick<EditRequest, "path" | "alsoSet"> & { set: Record<string, unknown> };
}

/** The rule of a refusal because the view is not the one that the caller saw, so the caller makes it again (CM-421). */
export const CHANGED_ROW = "CM-421";

class Refusal extends Error {
  constructor(
    readonly rule_id: string,
    message: string,
  ) {
    super(message);
  }
}
const refuse = (rule: string, message: string): never => {
  throw new Refusal(rule, message);
};
const outdated = (message: string): never => refuse(CHANGED_ROW, `${message}. Make the view again`);

/** What a move assigns: values of its note, and ranks of other ones. `undefined` removes a field. */
interface Writes {
  set: Record<string, unknown>;
  others?: Map<string, Record<string, unknown>>;
}
interface View {
  model: CollectionModel;
  presentation: Data;
  query: Descriptor;
  evaluation: QueryEvaluation;
  timezone: string;
  note: ManagedNote;
  /** The place of the note among the rows. */
  row: number;
}

/**
 * Plan one move in a writable view (CM-577 to CM-581, CM-594, CM-595, CM-605 to CM-608, CM-617, CM-618). It is an edit of the note, so
 * the time of the write, derived values, the other side of links, the place of the note, and the expansions follow. A move to the place
 * that the row has already gives a plan without files. It throws as `presentView` does when the view itself cannot be shown.
 */
export function planMove(reading: Reading, { view: id, path: given, digest, move: asked, runtime }: MoveRequest): MovePlan {
  const path = logicalPath(given, reading);
  // The other notes of the request can have a name from the disk too.
  const named = (key: string, value: unknown) =>
    ["before", "after", "from", "under"].includes(key) && typeof value === "string" ? logicalPath(value, reading) : value;
  const move = Object.fromEntries(Object.entries(asked).map(([key, value]) => [key, named(key, value)])) as Move;
  let undo: MovePlan["undo"];
  let otherLane: ReturnType<typeof laneCheck> | undefined;
  const plan: MovePlan = planAsked(reading, (model) => {
    try {
      const document = model.documents.find((candidate) => candidate.path === path);
      if (!document) return outdated(`${path} is not a note in the collection`);
      if (document.digest !== digest) return outdated(`${path} changed since it was read`);
      const { data, query, evaluation } = evaluatedView({ files: reading.files, registry: reading.registry, model }, id);
      const { presentation } = data;
      const moves = movesOf(presentation);
      if (moves === undefined) return refuse("CM-523", `Nobody can move anything in the view ${id}, because it is not writable`);
      const row = evaluation.paths.indexOf(path);
      const note = model.notes.find((candidate) => candidate.path === path)!;
      const view: View = { model, presentation, query, evaluation, timezone: model.config.timezone ?? "UTC", note, row };
      if (row < 0 && moves !== "tree") return outdated(`${path} is not in the view ${id}`);
      const { set, others = new Map() } = writesOf(view, moves, move);
      const own = realChanges(note.stored, set);
      const also = [...others].flatMap(([other, values]) => {
        const changed = realChanges(noteAt(model, other).stored, values);
        return Object.keys(changed).length ? [{ path: other, set: changed }] : [];
      });
      if (!Object.keys(own).length && !also.length) return undefined;
      assignable(view, note, own);
      if (moves === "board" && presentation.board.lanes) otherLane = laneCheck(view, [{ path, set: own }, ...also]);
      const old = ({ stored }: ManagedNote, fields: Data) => Object.fromEntries(Object.keys(fields).map((field) => [field, stored[field]]));
      undo = {
        path,
        set: old(note, own),
        ...(also.length ? { alsoSet: also.map((other) => ({ path: other.path, set: old(noteAt(model, other.path), other.set) })) } : {}),
      };
      return { path, set: own, ...(also.length ? { alsoSet: also } : {}), runtime };
    } catch (error) {
      return issueOf(error);
    }
  });
  if (plan.unresolved.length || !undo) return plan;
  const moved = new Map(plan.moves.map(({ from, to }) => [from, to]));
  const target = (own: string) => moved.get(own) ?? own;
  const strayed = otherLane?.(plan, () => modelOf(reading, { planned: plannedFiles(plan) }), target);
  if (strayed !== undefined) {
    plan.unresolved.push({ rule: "CM-581", message: `${strayed} would go to another lane with this move, and a move in a board cannot do that` });
    Object.assign(plan, { files: [], removed: [], carried: [] });
    delete plan.recased;
    return plan;
  }
  plan.undo = { ...undo, path: target(path), ...(undo.alsoSet ? { alsoSet: undo.alsoSet.map((other) => ({ ...other, path: target(other.path) })) } : {}) };
  return plan;
}

const noteAt = (model: CollectionModel, path: string): ManagedNote => model.notes.find((note) => note.path === path)!;
function issueOf(error: unknown): EditIssue {
  if (!(error instanceof Refusal || error instanceof TreeMoveError || error instanceof DateMoveError)) throw error;
  return { rule: error.rule_id, message: error.message.replace(`${error.rule_id}: `, "") };
}

/** A move writes with `set_field` and `unset_field`, so its value is valid for the field, and only a field that can be absent is removed (MN-165, MN-320). */
function assignable({ model, timezone }: View, note: ManagedNote, set: Data): void {
  for (const [field, value] of Object.entries(set)) {
    const definition = note.fields[field]!;
    if (value === undefined) {
      if (definition.nullable !== true && !Object.hasOwn(definition, "default_value") && !CORE_FALLBACKS.has(field))
        refuse("MN-320", `${note.path}: ${field} cannot be empty, so this move is not possible`);
      continue;
    }
    const failure = validateFieldValue(value, definition, timezone, model.config.vocabularies);
    if (failure) refuse("MN-165", `${note.path}: ${field} ${failure.message}`);
  }
}

function writesOf(view: View, moves: NonNullable<ReturnType<typeof movesOf>>, move: Move): Writes {
  const kinds: Record<Move["to"], typeof moves> = {
    column: "board",
    parent: "tree",
    day: "calendar",
    span: "timeline",
    start: "timeline",
    end: "timeline",
    backlog: "timeline",
  };
  if (!Object.hasOwn(kinds, move.to) || kinds[move.to] !== moves) return refuse("CM-523", `A move to ${JSON.stringify(move.to)} is not possible in a ${moves}`);
  if (move.to === "column") return boardWrites(view, move);
  if (move.to === "parent") return treeWrites(view, move);
  if (move.to === "day") return calendarWrites(view, move);
  return timelineWrites(view, move);
}

/** The top-level field that a column of a writable view shows. The view is valid, so there is one (CM-576, CM-579, CM-593, CM-605). */
function fieldOf(query: Descriptor, column: string): string {
  const projection = query.select.find(({ as }) => as === column);
  return (projection as { field: string }).field;
}

/* Boards */

const paths = (rows: ReadonlyArray<{ path: string }>) => rows.map(({ path }) => path);
/** Whether two values are one column or one lane of the view. */
const same = (given: unknown, value: unknown, definition: FieldDefinition, timezone: string): boolean => {
  if (given === null || value === null) return given === value;
  if (typeof given !== typeof value && !(isNumber(given) && isNumber(value))) return false;
  try {
    return equalFieldValues(given, value, definition, timezone);
  } catch {
    // A text that is no date.
    return false;
  }
};
/** The same, or the text of the value, which JSON has for a large integer and a command line for each value. */
const means = (given: unknown, value: unknown, definition: FieldDefinition, timezone: string): boolean =>
  same(given, value, definition, timezone) || (typeof given === "string" && typeof value !== "string" && given === String(value));

function boardWrites(view: View, { value, lane: wanted, before, after }: Extract<Move, { to: "column" }>): Writes {
  const { presentation, query, evaluation, timezone, note, row } = view;
  const { board } = presentation;
  const rows = evaluation.paths.map((path) => ({ path, values: {} }));
  const definitionOf = (column: string): FieldDefinition => evaluation.rowDefinitions[row]![column]!;
  const lanes = arrangeBoard(rows, evaluation, board, timezone, query.specification_version);
  const lane = lanes.find(({ columns }) => columns.some((column) => paths(column.rows).includes(note.path)))!;
  if (wanted !== undefined && !means(wanted, lane.value, board.lanes ? definitionOf(board.lanes.column) : { type: "text" }, timezone))
    return refuse("CM-581", `${note.path} is in another lane, and a move in a board cannot change that`);
  const declared = lane.columns.filter(({ unmapped }) => !unmapped);
  const definition = definitionOf(board.column);
  // The value first: a text column can have the text "true".
  const target =
    declared.find((column) => same(value, column.value, definition, timezone)) ?? declared.find((column) => means(value, column.value, definition, timezone));
  if (!target)
    return refuse("CM-581", `The board has no column with the value ${typeof value === "string" ? value : String(value)}, so nothing can move there`);
  const current = lane.columns.find((column) => paths(column.rows).includes(note.path))!;
  const set: Data = current === target ? {} : { [fieldOf(query, board.column)]: target.value };
  if (board.rank === undefined) {
    if (before !== undefined || after !== undefined) return refuse("CM-444", "The board has no rank, so the query gives a card its place in the column");
    return { set };
  }
  const others = paths(target.rows).filter((path) => path !== note.path);
  const ranks = others.map((path) => (evaluation.result.rows[evaluation.paths.indexOf(path)]![board.rank] ?? null) as Integer | null);
  const at = placeAmong(others, ranks, before, after);
  if (current === target && (at === undefined || paths(target.rows)[at] === note.path)) return { set };
  const rank = fieldOf(query, board.rank);
  // Another rank would be another column too, so the card would go where nobody asked.
  if (rank === fieldOf(query, board.column))
    return refuse("CM-579", `The column and the rank of the board are both ${rank}, so a card cannot have a rank of its own`);
  const boundsOf = (path: string): Bounds => {
    const own = noteAt(view.model, path).fields[rank]!;
    return {
      min: own.min as Integer | undefined,
      max: own.max as Integer | undefined,
      fits: (candidate) => !validateFieldValue(candidate, own, timezone, view.model.config.vocabularies),
    };
  };
  const own = (evaluation.result.rows[row]![board.rank] ?? null) as Integer | null;
  const given = ranksFor(ranks, at ?? ranks.filter((other) => other !== null).length, own, boundsOf(note.path), (index) => boundsOf(others[index]!));
  if (!given) return refuse("CM-580", `The column has no place for another rank, also with new ranks for all its cards, because of the limits of ${rank}`);
  return { set: { ...set, [rank]: given.moved }, others: new Map([...given.others].map(([index, number]) => [others[index]!, { [rank]: number }])) };
}

/** Where the card goes among the other ones of its column. Undefined when the request does not say it. */
function placeAmong(
  others: readonly string[],
  ranks: readonly unknown[],
  before: string | null | undefined,
  after: string | null | undefined,
): number | undefined {
  const indexOf = (path: string) => {
    const index = others.indexOf(path);
    return index < 0 ? outdated(`${path} is not another card of this column`) : index;
  };
  const behind = after === undefined ? undefined : after === null ? 0 : indexOf(after) + 1;
  const ahead = before === undefined ? undefined : before === null ? others.length : indexOf(before);
  if (behind !== undefined && ahead !== undefined && behind !== ahead) return outdated("The two cards are not neighbours in this column");
  return behind ?? ahead;
}

interface Bounds {
  min?: Integer;
  max?: Integer;
  fits: (rank: Integer) => boolean;
}
interface Ranks {
  moved: Integer;
  /** The other cards that get a rank too, by their place in the column. */
  others: Map<number, Integer>;
}
/**
 * The rank for a card at a place in a column, whose ranks are in their order with those without one at the end (CM-578, CM-579). A card
 * behind one without a rank needs a rank for that one too. When no number is between the neighbours, the column gets new ranks in its
 * present order (CM-580), and the cards without one behind the place stay without. Undefined when the limits of the field leave no way.
 */
export function ranksFor(
  ranks: ReadonlyArray<Integer | null>,
  at: number,
  own: Integer | null,
  bounds: Bounds,
  boundsAt: (index: number) => Bounds,
): Ranks | undefined {
  const known = ranks.filter((rank) => rank !== null).length;
  const others = new Map<number, Integer>();
  let low = at === 0 ? undefined : (ranks[Math.min(at, known) - 1] ?? undefined);
  let possible = true;
  for (let index = known; index < at && possible; index++) {
    const next = between(low, undefined, boundsAt(index));
    possible = next !== undefined;
    if (possible) others.set(index, (low = next!));
  }
  const high = ranks[at] ?? undefined;
  if (possible) {
    const stays = own !== null && isBetween(own, low, high) && bounds.fits(own);
    const moved = stays ? own : between(low, high, bounds);
    if (moved !== undefined) return { moved, others };
  }
  const count = Math.max(known, at);
  const all = Array.from({ length: count + 1 }, (_, place) => (place === at ? bounds : boundsAt(place < at ? place : place - 1)));
  const most = (values: Array<Integer | undefined>, larger: number) =>
    values.reduce<Integer | undefined>(
      (found, next) => (next !== undefined && (found === undefined || compareNumbers(next, found) * larger > 0) ? next : found),
      undefined,
    );
  const [min, max] = [
    most(
      all.map((each) => each.min),
      1,
    ),
    most(
      all.map((each) => each.max),
      -1,
    ),
  ].map((bound) => (bound === undefined ? undefined : Number(bound)));
  const schemes: Array<(place: number) => number> = [
    (place) => place + 1,
    ...(min === undefined ? [] : [(place: number) => min + place]),
    ...(max === undefined ? [] : [(place: number) => max - count + place]),
    ...(min === undefined || max === undefined ? [] : [(place: number) => min + ((max - min) * place) / count]),
  ];
  for (const scheme of schemes) {
    const numbers = all.map((_, place) => exact(scheme(place)));
    if (!numbers.every((number, place) => all[place]!.fits(number) && (place === 0 || compareNumbers(numbers[place - 1], number) < 0))) continue;
    return {
      moved: numbers[at]!,
      others: new Map(numbers.flatMap((number, place) => (place === at ? [] : [[place < at ? place : place - 1, number] as const]))),
    };
  }
  return undefined;
}
const isBetween = (rank: Integer, low: Integer | undefined, high: Integer | undefined) =>
  (low === undefined || compareNumbers(low, rank) < 0) && (high === undefined || compareNumbers(rank, high) < 0);
/** An integer above 2^53 as one with all its digits, because the text of a number rounds it. */
const exact = (number: number): Integer =>
  Number.isInteger(number) && !Number.isSafeInteger(number) && Math.abs(number) < 1e21 ? BigInt(number) : number || 0;

/** A number strictly between two others, a whole one when there is one. Without a neighbour that side is open. */
function between(low: Integer | undefined, high: Integer | undefined, { min, max, fits }: Bounds): Integer | undefined {
  const [from, to] = [low ?? min, high ?? max].map((bound) => (bound === undefined ? undefined : Number(bound)));
  const middle = from === undefined || to === undefined ? [] : [from / 2 + to / 2];
  const candidates =
    low !== undefined && high !== undefined
      ? [Math.round(middle[0]!), ...middle]
      : low !== undefined
        ? [Math.floor(from!) + 1, ...middle, to, 2 * from!, from! / 2]
        : high !== undefined
          ? [Math.ceil(to!) - 1, ...middle, from, 2 * to!, to! / 2]
          : [1, from, to, ...middle];
  return candidates
    .flatMap((number) => (number !== undefined && Number.isFinite(number) ? [exact(number)] : []))
    .find((number) => isBetween(number, low, high) && fits(number));
}

/**
 * The first of the written notes that a plan puts in another lane, also one that only gets a new rank. A derived value, or the new place of a note, can
 * be what gives it its lane. A value that the note stores and that the plan leaves cannot change, so only the other notes need the planned collection.
 */
function laneCheck({ presentation, query, evaluation, timezone, model }: View, written: ReadonlyArray<{ path: string; set: Data }>) {
  const { column } = presentation.board.lanes;
  const projection = query.select.find(({ as }) => as === column)!;
  const field = projection.kind === "field" ? projection.field : undefined;
  const lanes = boardValues(evaluation, column, query.specification_version);
  const writes = (set: Data) => field !== undefined && Object.hasOwn(set, field);
  return (plan: EditPlan, after: () => CollectionModel, target: (path: string) => string): string | undefined => {
    const completes = (path: string) =>
      plan.completed.some((note) => note.path === path && note.fields.includes(field!)) ||
      plan.inverse.some((note) => note.path === path && note.field === field);
    const keeps = ({ path, set }: { path: string; set: Data }) =>
      field !== undefined && !plan.moves.length && Object.hasOwn(noteAt(model, path).stored, field) && !writes(set) && !completes(path);
    const open = written.filter((note) => !keeps(note));
    if (!open.length) return undefined;
    const found = evaluateQueryWithColumns(after(), {
      specification_version: query.specification_version,
      include_deleted: true,
      where: { kind: "any", predicates: open.map(({ path }) => ({ kind: "path", operator: "equals", value: target(path) })) },
      select: query.select,
    } as Descriptor);
    const next = boardValues(found, column, query.specification_version);
    return open.find(({ path, set }) => {
      const row = evaluation.paths.indexOf(path);
      const definition: FieldDefinition = evaluation.rowDefinitions[row]![column]!;
      // A new place of the note can change the text of a link and not its note (ER-10).
      if (definition.type === "link" && !writes(set) && target(path) !== path) return false;
      const now = found.paths.indexOf(target(path));
      // A note that no query shows any more has no lane that could be another one.
      return now >= 0 && !equalFieldValues(next[now], lanes[row], definition, timezone);
    })?.path;
  };
}

/* Trees */

function treeWrites({ model, presentation, query, evaluation, note, row }: View, { from, under }: Extract<Move, { to: "parent" }>): Writes {
  const { tree } = presentation;
  const field = fieldOf(query, tree.parent);
  // A caller without types can leave one out, and another view would not help it.
  if (from === undefined || under === undefined)
    return refuse("CM-594", "A move in a tree needs `from`, the row above this one now, and `under`, the new one. null is the root");
  const forest = viewTree(model, query, evaluation, { parent: tree.parent, context: tree.context });
  const parents = new Set<string | null>();
  let found = false;
  const open: Array<[TreeNode, string | null]> = forest.map((node) => [node, null]);
  for (let next = open.pop(); next; next = open.pop()) {
    const [node, parent] = next;
    if (node.path === note.path) {
      if (node.context) return refuse("CM-595", `${note.path} is only in the tree because of a row below it, so it cannot be moved`);
      parents.add(parent);
    }
    found ||= node.path === under;
    for (const child of node.children) open.push([child, node.path]);
  }
  if (!parents.size) return outdated(`${note.path} is not in the view`);
  if (!parents.has(from)) return outdated(`${note.path} is not ${from === null ? "at the root" : `under ${from}`}`);
  if (from === under) return { set: {} };
  if (under !== null && !found) return outdated(`${under} is not in the view`);
  const { resolve, above } = parentLinks(model, query, tree.parent);
  const value = evaluation.result.rows[row]![tree.parent];
  const definition = note.fields[field]!;
  const list = definition.type === "list";
  const link = (target: string): string => {
    const admitted = admittedBy(model, (list ? definition.items : definition)?.targets);
    // A path reaches a note of each type, and the field takes only some of them.
    if (admitted?.(noteAt(model, target)) === false) refuse("MN-165", `${field} of ${note.path} takes no link to ${target}, because of its type`);
    // A reader that does not know the field reaches the same note (ER-9).
    const reaches = (text: string) => [admitted, undefined].every((by) => reached(model, text, note.path, by) === target);
    const rule = !list ? "CM-594" : from === null ? "CM-618" : "CM-617";
    return linkTo(target, reaches) ?? refuse(rule, `No link in ${field} of ${note.path} can reach ${target}`);
  };
  // The rules about the tree come before the search for a cycle outside it, and that search before the link.
  const write = (to: (target: string) => string): TreeMove =>
    list
      ? treeListMove(forest, field, note.path, from, under, linksIn(value), (item) => resolve(note.path, item), to)
      : treeMove(forest, field, note.path, under, to);
  write((target) => target);
  if (under !== null) {
    const through = pathUp(under, note.path, above);
    if (through) refuse("CM-595", `${under} is below ${note.path} through ${through}, which this view does not show, so the row cannot move there`);
  }
  const moved = write(link);
  return { set: { [field]: moved.kind === "set_field" ? moved.value : undefined } };
}
function reached(model: CollectionModel, text: string, source: string, admitted?: (note: ManagedNote) => boolean): string | undefined {
  const link = parseNoteLink(text);
  if (!link) return undefined;
  try {
    const resolution = resolveNoteLink(link, source, model, admitted);
    return resolution.kind === "note" ? resolution.path : undefined;
  } catch {
    return undefined;
  }
}
/** The last note on a way from a note up to one of its ancestors, also over notes that the view does not show. Undefined when there is no way. */
function pathUp(start: string, ancestor: string, above: (path: string) => string[] | undefined): string | undefined {
  const seen = new Set([start]);
  const open = [start];
  for (let next = open.pop(); next !== undefined; next = open.pop())
    for (const parent of above(next) ?? []) {
      if (parent === ancestor) return next;
      if (!seen.has(parent)) open.push(parent);
      seen.add(parent);
    }
  return undefined;
}

/* Calendars and timelines */

/** A day as a caller gives it. */
function dayIn(day: unknown, rule: string): string {
  try {
    if (typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(day)) return Temporal.PlainDate.from(day, { overflow: "reject" }).toString();
  } catch {
    // The day is not in the calendar.
  }
  return refuse(rule, `${String(day)} is not a day such as 2027-01-31`);
}
const dateIn = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
const assigned = (writes: DateWrite[]): Writes => ({
  set: Object.fromEntries(writes.map((write) => [write.field, write.kind === "set_field" ? write.value : undefined])),
});

function calendarWrites({ presentation, query, evaluation, timezone, note, row }: View, { dimension, day }: Extract<Move, { to: "day" }>): Writes {
  const { calendar } = presentation;
  if (!(calendar.dates as Data[]).some(({ column }) => column === dimension)) return refuse("CM-606", `The calendar has no date column ${String(dimension)}`);
  const value = dateIn(evaluation.result.rows[row]![dimension]);
  if (value === null && calendar.backlog !== true) return outdated(`${note.path} has no entry for ${dimension}`);
  if (day === null && calendar.backlog !== true) return refuse("CM-600", "The calendar has no backlog, so an entry cannot move there");
  const target = day === null ? null : dayIn(day, "CM-606");
  if ((value === null ? null : dayOf(value, timezone)) === target) return { set: {} };
  const field = fieldOf(query, dimension);
  return assigned([calendarMove(field, value, target, timezone, note.fields[field]!.type as DateType)]);
}

function timelineWrites(
  { presentation, query, evaluation, timezone, note, row }: View,
  move: Extract<Move, { to: "span" | "start" | "end" | "backlog" }>,
): Writes {
  const { timeline } = presentation;
  const [start, end] = [timeline.start, timeline.end].map((column) => (column === undefined ? null : dateIn(evaluation.result.rows[row]![column]))) as [
    string | null,
    string | null,
  ];
  if (start === null && timeline.backlog !== true) return outdated(`${note.path} has no span`);
  if (move.to === "backlog" && timeline.backlog !== true) return refuse("CM-604", "The timeline has no backlog, so a row cannot move there");
  if (move.to === "backlog" && start === null) return { set: {} };
  if (start === null && move.to !== "start") return refuse("CM-607", `${note.path} is in the backlog. Give it a start first`);
  const fields = { start: fieldOf(query, timeline.start), ...(timeline.end === undefined ? {} : { end: fieldOf(query, timeline.end) }) };
  const typeOf = (field: string) => note.fields[field]!.type as DateType;
  const types = { start: typeOf(fields.start), ...(fields.end === undefined ? {} : { end: typeOf(fields.end) }) };
  const write = (kind: Parameters<typeof timelineMove>[2]) => assigned(timelineMove(fields, { start, end }, kind, timezone, types));
  if (move.to === "backlog") return write({ kind: "backlog" });
  if (move.to === "span") {
    if (!Number.isSafeInteger(move.days)) return refuse("CM-607", `The number of days is not a whole one: ${String(move.days)}`);
    if (move.days === 0) return { set: {} };
    try {
      return write({ kind: "shift", day: Temporal.PlainDate.from(dayOf(start!, timezone)).add({ days: move.days }).toString() });
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      return refuse("CM-607", `No date is ${move.days} days away`);
    }
  }
  const day = dayIn(move.day, "CM-607");
  const current = move.to === "start" ? start : end;
  if (current !== null && dayOf(current, timezone) === day) return { set: {} };
  return write({ kind: "resize", endpoint: move.to, day });
}
