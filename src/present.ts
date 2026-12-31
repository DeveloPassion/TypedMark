import type { CollectionFiles } from "./collection-files";
import { Temporal } from "@js-temporal/polyfill";
import { InputError } from "./errors";
import { arrangeCalendar, arrangeTimeline, dayOf } from "./calendar-views";
import type { CollectionModel, ManagedNote } from "./collection-model";
import { withoutCycles } from "./cycles";
import { withColumnsAsText } from "./exact-integers";
import { exactJson } from "./exact-reading";
import { compareFieldValues, compareNumbers, equalFieldValues, type FieldDefinition } from "./field-values";
import { parseMarkdown } from "./frontmatter";
import { isCopiedItem } from "./item-status";
import { namesOf } from "./names";
import { compareUnicodeCodePoints } from "./order";
import { dirname } from "./posix-path";
import { evaluateQueryWithColumns, folderRegex, type Descriptor, type LeftOutReason, type QueryEvaluation } from "./query-engine";
import { matchesNoteType } from "./reuse";
import { followsLine02 } from "./specification-lines";
import { inNoteFolder, namePart } from "./storage";
import type { SchemaRegistry } from "./schema-registry";
import { translator, usableTranslations } from "./translations";
import { viewRollups, viewTree, type RolledNode, type TreeNode } from "./tree-views";
import { ITEM_TREE, validateViews } from "./views";

type Data = Record<string, any>;
type Row = Record<string, unknown>;

export class ViewPresentationError extends InputError {
  constructor(
    readonly rule_id: string,
    message: string,
  ) {
    // The message of a finding about a view starts with its rule already.
    super(message.startsWith(`${rule_id}: `) ? message : `${rule_id}: ${message}`, { rule_id });
  }
}

/** One presented row: its note and its presented values. A row of an item has its line and the digest of its note as it was read, so `planItemStatus` can find the item again. */
export interface PresentedRow {
  path: string;
  line?: number;
  /** Also on a row that `planMove` can move. */
  digest?: string;
  /** The item is a copy in an expansion, so its status cannot change there, whatever `writable` says (RHT-160). */
  read_only?: true;
  values: Row;
}
export interface PresentedTreeNode extends PresentedRow {
  context: boolean;
  /** Rollup columns whose value came from children (CM-616). */
  derived: string[];
  children: PresentedTreeNode[];
}
export interface BoardColumn {
  label: string;
  value: unknown;
  unmapped: boolean;
  rows: PresentedRow[];
}
export interface Presentation {
  view: string;
  label: string;
  layout: string;
  /** What a person can move with `planMove`: each row that has a digest. Absent in a view that is not writable. */
  moves?: "board" | "tree" | "calendar" | "timeline";
  /** On a board with `moves`: a card can have a place between two others (CM-578). */
  ranked?: true;
  /** On a timeline with `moves`: a span has an end that can move. */
  ends?: true;
  /** The collection timezone that calendar days and timeline spans use. */
  timezone: string;
  /** With `writable`, a person can change the value of an item through the view: its status, or whether it is checked (CM-626). */
  fields: Array<{ column: string; label: string; writable?: "status" | "checked" }>;
  /** Calendar backlogs in the requested language; without one, the column names them. */
  backlog_labels?: Record<string, string>;
  rows?: PresentedRow[];
  groups?: Array<{ key: unknown[]; rows: PresentedRow[] }>;
  lanes?: Array<{ label: string; value: unknown; columns: BoardColumn[] }>;
  tree?: PresentedTreeNode[];
  days?: Array<{ day: string; entries: Array<PresentedRow & { dimension: string; column?: string }> }>;
  /** With `moves`, `days` has the days of the stored values. */
  spans?: Array<PresentedRow & { start: string; end: string; days?: { start: string; end?: string } }>;
  backlogs?: Record<string, PresentedRow[]>;
  /** Notes the query left out because their own model could not be resolved (CM-619 to CM-621). */
  skipped?: string[];
  /** The reasons behind `skipped`, in the same order (QRY-3). */
  skipped_details?: Array<{ path: string; results: LeftOutReason[] }>;
  /** Notes whose frontmatter cannot be parsed and whose type cannot be known (QRY-5, QRY-6). */
  unreadable?: Array<{ path: string; results: LeftOutReason[] }>;
  /** Notes without a type below the folder of a type that the view shows. A note may have no type (CM-72), so this is no finding. */
  untyped?: string[];
}

/** The files of a collection with the model that was read from them. */
export interface ReadCollection {
  files: CollectionFiles;
  registry: SchemaRegistry;
  model: CollectionModel;
}

/** One saved view with its rows. It throws when the view is not valid, so no caller works with a part of it. */
export function evaluatedView({ files, registry, model }: ReadCollection, viewId: string): { data: Data; query: Descriptor; evaluation: QueryEvaluation } {
  const declared = typeof model.config.metadata_directory === "string" ? model.config.metadata_directory : ".typedmark";
  // The folder can have the other Unicode form on the disk; a finding has the normalized path.
  const metadata = namesOf(files).forms(declared, "folder")[0]!;
  const views = validateViews(files, metadata, model, registry);
  const path = `${metadata}/views/${viewId}.md`;
  const finding = views.results.find((result) => result.severity === "error" && result.path.normalize("NFC") === path.normalize("NFC"));
  if (finding) throw new ViewPresentationError(finding.rule_id, finding.message);
  const source = views.sources.get(`view:${viewId}`);
  if (!source) throw new ViewPresentationError("CM-409", `No saved view ${viewId}`);
  if (source.error) throw new ViewPresentationError(source.error.rule_id, source.error.message);
  if (!source.evaluation || !source.query) throw new ViewPresentationError("CM-421", `View ${viewId} could not be evaluated`);
  return { data: parseMarkdown(files.read(path)).data as Data, query: source.query, evaluation: source.evaluation };
}

/** The layout of a view that a person can change by moving rows. */
export const movesOf = ({ layout, ...presentation }: Data): Presentation["moves"] =>
  ["board", "tree", "calendar", "timeline"].includes(layout) && presentation[layout]?.writable === true ? layout : undefined;

/**
 * Evaluate and arrange one saved view for display, read-only. The view must
 * validate first; a finding on it is reported instead of a partial view. A language
 * changes only the texts about the structure (TRN-13); `notice` gets why a translation is not used.
 */
export function presentView(collection: ReadCollection, viewId: string, language?: string, notice: (message: string) => void = () => {}): Presentation {
  const { model } = collection;
  const { data, query, evaluation } = evaluatedView(collection, viewId);
  const known = <T extends Presentation>(presentation: T): T => {
    keys.set(presentation, {
      groups: query.group_by,
      lanes: (data.presentation as Data).board?.lanes?.column,
      board: (data.presentation as Data).board?.column,
    });
    return presentation;
  };
  if (language === undefined) return known(arrange(model, data, query, evaluation));
  const { artifacts, problems } = usableTranslations(model);
  for (const problem of problems) notice(`${problem.path}: ${problem.rule_id} ${problem.message}`);
  const find = translator(artifacts, language);
  const found = new Set<string>();
  const presentation = arrange(model, data, query, evaluation, (text) => {
    const translation = find(text);
    if (translation !== undefined) found.add(translation);
    return translation;
  });
  translated.set(presentation, found);
  return known(presentation);
}

/** A folder pattern of only placeholders names no folder, so a note below it is not expected to have the type. */
function untypedNotes(model: CollectionModel, types?: string[]): string[] {
  const folders = [...model.schemas]
    .filter(([type, schema]) => !schema.abstract && (!types || types.some((requested) => matchesNoteType(model.schemas, type, requested))))
    .flatMap(([, schema]) => [schema.storage?.folder_pattern, schema.storage?.archive?.folder_pattern])
    .filter((pattern): pattern is string => typeof pattern === "string" && /[^/]/u.test(pattern.replace(/\{[^{}]*\}/gu, "")))
    .map((pattern) => new RegExp(`^${folderRegex(pattern)}/`, "u"));
  const modeled = new Set(model.notes.map(({ path }) => path));
  // A note folder holds other files of its note (NTS-198).
  const ownsFolder = ({ noteType, values, fields, path }: ManagedNote): boolean => {
    const declared = model.schemas.get(noteType)?.storage;
    const storage = values.archived === true && declared?.archive ? declared.archive : declared;
    return !!storage?.note_folder && inNoteFolder(path, namePart(storage, path, values, fields, model.config.timezone ?? "UTC").name);
  };
  const noteFolders = new Set(model.notes.filter(ownsFolder).map(({ path }) => dirname(path)));
  const beside = (path: string): boolean => {
    for (let folder = dirname(path); folder !== "."; folder = dirname(folder)) if (noteFolders.has(folder)) return true;
    return false;
  };
  // A type that does not exist has its own finding (CM-114).
  const reported = new Set(model.report.results.filter(({ code }) => code === "invalid_note_type_mapping").map(({ path }) => path));
  return model.documents
    .filter(
      ({ path, frontmatterValid, candidates }) =>
        frontmatterValid !== false &&
        !candidates?.length &&
        !modeled.has(path) &&
        !reported.has(path) &&
        folders.some((folder) => folder.test(path)) &&
        !beside(path),
    )
    .map(({ path }) => path)
    .sort(compareUnicodeCodePoints);
}

type Find = (text: string) => string | undefined;
/** The columns of the group keys, of the lanes, and of the board. Their values can stand outside the presented rows. */
const keys = new WeakMap<Presentation, { groups?: string[]; lanes?: string; board?: string }>();

/**
 * A view for JSON, with the columns whose large integers are text there. It takes the object that
 * `presentView` gave and no copy of it, so a worker calls it before it sends the answer.
 */
export function viewAnswer(presentation: Presentation): Presentation & { numbers_as_text?: string[] } {
  const { fields, rows = [], groups = [], lanes = [], tree = [], days = [], spans = [], backlogs = {} } = presentation;
  const inTree = (nodes: PresentedTreeNode[]): PresentedRow[] => nodes.flatMap((node) => [node, ...inTree(node.children)]);
  const shown = [
    ...rows,
    ...groups.flatMap((group) => group.rows),
    ...lanes.flatMap((lane) => lane.columns.flatMap((column) => column.rows)),
    ...inTree(tree),
    ...days.flatMap((day) => day.entries),
    ...spans,
    ...Object.values(backlogs).flat(),
  ].map(({ values }) => values);
  const own = keys.get(presentation) ?? {};
  const apart = [
    ...groups.map(({ key }) => Object.fromEntries(key.map((value, index) => [own.groups?.[index] ?? "", value]))),
    ...(own.lanes === undefined ? [] : lanes.map(({ value }) => ({ [own.lanes!]: value }))),
    ...(own.board === undefined ? [] : lanes.flatMap((lane) => lane.columns.map(({ value }) => ({ [own.board!]: value })))),
  ];
  return withColumnsAsText(presentation, [Object.fromEntries(fields.map(({ column }) => [column, null])), ...shown, ...apart]);
}

/** The texts of a presentation that come from a translation file. */
const translated = new WeakMap<Presentation, Set<string>>();

function arrange(model: CollectionModel, data: Data, query: Descriptor, evaluation: QueryEvaluation, find?: Find): Presentation {
  const shown = (text: string) => find?.(text) ?? text;
  const presentation = data.presentation as Data;
  const timezone = model.config.timezone ?? "UTC";
  // Display names are labels, or the column alias (CM-417, CM-427).
  const fields = (presentation.fields as Data[]).map((field) => {
    const column = field.writable === true ? query.select.find(({ as }) => as === field.column) : undefined;
    return {
      column: field.column as string,
      label: shown((field.label as string) ?? field.column),
      ...(column?.kind === "item" ? { writable: column.property as "status" | "checked" } : {}),
    };
  });
  const moves = movesOf(presentation);
  const notes = new Map(evaluation.lines || moves ? model.documents.map((document) => [document.path, document]) : []);
  const itemOf = (path: string, line: number) => {
    const note = notes.get(path)!;
    return { line, digest: note.digest, ...(isCopiedItem(note, line) ? { read_only: true as const } : {}) };
  };
  const presented = (values: Row): Row => Object.fromEntries(fields.map(({ column }) => [column, values[column] ?? null]));
  const rows: PresentedRow[] = evaluation.result.rows.map((values, index) => ({
    path: evaluation.paths[index]!,
    ...(evaluation.lines ? itemOf(evaluation.paths[index]!, evaluation.lines[index]!) : moves ? { digest: notes.get(evaluation.paths[index]!)!.digest } : {}),
    values: presented(values),
  }));
  const untyped = untypedNotes(model, query.note_types);
  const base: Presentation = {
    view: data.view,
    label: shown(data.label ?? data.view),
    layout: presentation.layout,
    ...(moves ? { moves } : {}),
    ...(moves === "board" && presentation.board.rank !== undefined ? { ranked: true as const } : {}),
    ...(moves === "timeline" && presentation.timeline.end !== undefined ? { ends: true as const } : {}),
    timezone,
    fields,
    ...(evaluation.result.skipped ? { skipped: evaluation.result.skipped } : {}),
    ...(evaluation.result.skipped_details ? { skipped_details: evaluation.result.skipped_details } : {}),
    ...(evaluation.result.unreadable ? { unreadable: evaluation.result.unreadable } : {}),
    ...(untyped.length ? { untyped } : {}),
  };
  // Calendar and timeline placement keys rows by index, so item rows of one note stay distinct.
  const dated = evaluation.result.rows.map((values, index) => ({ path: String(index), values }));
  const byPath = new Map<string, PresentedRow>();
  for (const row of rows) if (!byPath.has(row.path)) byPath.set(row.path, row);

  switch (presentation.layout) {
    case "board":
      return { ...base, lanes: arrangeBoard(rows, evaluation, presentation.board, timezone, data.specification_version, shown) };
    case "tree": {
      // A view of an older line can be valid, but the nodes have the path of a note as their key, so items would be lost.
      if (evaluation.lines) throw new ViewPresentationError("ITM-18", ITEM_TREE);
      const tree = presentation.tree as Data;
      const forest = viewTree(model, query, evaluation, { parent: tree.parent, context: tree.context });
      const rolled = tree.rollups ? viewRollups(model, query, evaluation, forest, tree.rollups) : undefined;
      // A context row presents the view's projections evaluated on its own note (CM-592), all in one query.
      const contextPaths: string[] = [];
      const collect = (nodes: TreeNode[]) => {
        for (const node of nodes) {
          if (node.context && !contextPaths.includes(node.path)) contextPaths.push(node.path);
          collect(node.children);
        }
      };
      collect(forest);
      const contextValues = new Map<string, Row>();
      if (contextPaths.length) {
        try {
          const evaluated = evaluateQueryWithColumns(model, {
            specification_version: query.specification_version,
            where: { kind: "any", predicates: contextPaths.map((path) => ({ kind: "path", operator: "equals", value: path })) },
            select: query.select,
          } as Descriptor);
          evaluated.paths.forEach((path, index) => contextValues.set(path, presented(evaluated.result.rows[index]!)));
        } catch {
          // Projections that do not apply to a context row's type leave only its path.
        }
      }
      const context = (path: string): Row => contextValues.get(path) ?? presented({ path });
      const node = (tree: TreeNode | RolledNode): PresentedTreeNode => {
        const values = tree.context ? context(tree.path) : { ...byPath.get(tree.path)!.values };
        const derived: string[] = [];
        for (const [column, rollup] of Object.entries((tree as RolledNode).values ?? {})) {
          values[column] = rollup.value;
          if (rollup.derived) derived.push(column);
        }
        const own = moves && !tree.context ? { digest: byPath.get(tree.path)!.digest } : {};
        return { path: tree.path, ...own, values, context: tree.context, derived, children: tree.children.map(node) };
      };
      return { ...base, tree: (rolled ?? forest).map(node) };
    }
    case "calendar": {
      const calendar = presentation.calendar as Data;
      const dates = (calendar.dates as Array<{ column: string; label?: string }>).map(({ column, label }) => ({ column, label: shown(label ?? column) }));
      const arranged = arrangeCalendar(dated, dates, { timezone, backlog: calendar.backlog === true });
      const backlogLabels = (calendar.dates as Array<{ column: string; label?: string }>).flatMap(({ column, label }) => {
        const found = find?.(label ?? column);
        return found === undefined ? [] : [[column, found]];
      });
      return {
        ...base,
        days: arranged.days.map(({ day, entries }) => ({
          day,
          entries: entries.map(({ path, label, column }) => ({ ...rows[Number(path)]!, dimension: label, ...(moves ? { column } : {}) })),
        })),
        backlogs: Object.fromEntries(Object.entries(arranged.backlogs).map(([column, keys]) => [column, keys.map((key) => rows[Number(key)]!)])),
        ...(backlogLabels.length ? { backlog_labels: Object.fromEntries(backlogLabels) } : {}),
      };
    }
    case "timeline": {
      const timeline = presentation.timeline as Data;
      const arranged = arrangeTimeline(dated, { start: timeline.start, end: timeline.end }, { timezone, backlog: timeline.backlog === true });
      const daysOf = (index: number) => {
        const [start, end] = [timeline.start, timeline.end].map((column) => evaluation.result.rows[index]![column] ?? null);
        return { start: dayOf(String(start), timezone), ...(end === null ? {} : { end: dayOf(String(end), timezone) }) };
      };
      return {
        ...base,
        spans: arranged.spans.map(({ path, start, end }) => ({ ...rows[Number(path)]!, start, end, ...(moves ? { days: daysOf(Number(path)) } : {}) })),
        backlogs: timeline.backlog === true ? { [timeline.start]: arranged.backlog.map((key) => rows[Number(key)]!) } : {},
      };
    }
    default: {
      // Tables, lists and cards keep query groups as ordered sections (CM-429 to CM-432).
      if (!evaluation.result.groups) return { ...base, rows };
      const position = new Map(evaluation.result.rows.map((row, index) => [row, index]));
      return { ...base, rows, groups: evaluation.result.groups.map((group) => ({ key: group.key, rows: group.rows.map((row) => rows[position.get(row)!]!) })) };
    }
  }
}

/**
 * The value of each row that decides its column or its lane on a board. In line 0.2 it is
 * the effective value, so storing a default does not move a card (CM-623). In line 0.1 it
 * is the projected value, and a note that omits a field with a default has null.
 */
export function boardValues(evaluation: QueryEvaluation, column: string, version: unknown): unknown[] {
  const place = followsLine02(version) ? evaluation.effective : (row: number) => evaluation.result.rows[row]![column];
  return evaluation.result.rows.map((_, row) => place(row, column) ?? null);
}

/** Partition rows into lanes and declared columns, then an unmapped column, ordered by rank (CM-434, CM-439 to CM-444, CM-568 to CM-572, CM-578, CM-623 to CM-625). */
export function arrangeBoard(
  rows: PresentedRow[],
  evaluation: QueryEvaluation,
  board: Data,
  timezone: string,
  version: unknown,
  shown: (text: string) => string = (text) => text,
): Array<{ label: string; value: unknown; columns: BoardColumn[] }> {
  const definition = (index: number, column: string): FieldDefinition => evaluation.rowDefinitions[index]?.[column] ?? { type: "text" };
  const raw = (index: number, column: string) => evaluation.result.rows[index]![column] ?? null;
  const columnValues = boardValues(evaluation, board.column, version);
  const indexes = rows.map((_, index) => index);
  // Lanes: distinct non-null values ascending, then one null lane (CM-570, CM-571).
  const laneColumn = board.lanes?.column as string | undefined;
  const ownLanes = laneColumn ? boardValues(evaluation, laneColumn, version) : [];
  const laneValues: Array<{ value: unknown; index: number }> = [];
  if (laneColumn)
    for (const index of indexes) {
      const value = ownLanes[index];
      if (value !== null && !laneValues.some((lane) => equalFieldValues(lane.value, value, definition(index, laneColumn), timezone)))
        laneValues.push({ value, index });
    }
  laneValues.sort((left, right) => compareFieldValues(left.value, right.value, definition(left.index, laneColumn!), timezone));
  const lanes: Array<{ label: string; value: unknown; members: number[] }> = laneColumn
    ? laneValues.map(({ value }) => ({
        label: String(value),
        value,
        members: indexes.filter((index) => {
          const own = ownLanes[index];
          return own !== null && equalFieldValues(own, value, definition(index, laneColumn), timezone);
        }),
      }))
    : [{ label: "", value: null, members: indexes }];
  const nulls = laneColumn ? indexes.filter((index) => ownLanes[index] === null) : [];
  if (nulls.length) lanes.push({ label: shown(board.lanes.empty_label ?? "None"), value: null, members: nulls });

  const rank = board.rank as string | undefined;
  const ranked = (members: number[]) =>
    rank === undefined
      ? members
      : [...members].sort((left, right) => {
          const a = raw(left, rank);
          const b = raw(right, rank);
          if (a === null || b === null) return a === null && b === null ? left - right : a === null ? 1 : -1;
          return compareNumbers(a, b) || left - right;
        });
  return lanes.map((lane) => {
    const placed = new Set<number>();
    const columns: BoardColumn[] = (board.columns as Data[]).map((declared) => {
      const members = lane.members.filter((index) => {
        const value = columnValues[index];
        const match =
          value === null
            ? declared.value === null
            : declared.value !== null && equalFieldValues(value, declared.value, definition(index, board.column), timezone);
        if (match) placed.add(index);
        return match;
      });
      // Without a label the column shows the value, which is never translated (TRN-13).
      return {
        label: declared.label === undefined ? String(declared.value) : shown(declared.label),
        value: declared.value,
        unmapped: false,
        rows: ranked(members).map((index) => rows[index]!),
      };
    });
    const unmapped = lane.members.filter((index) => !placed.has(index));
    if (unmapped.length)
      columns.push({
        label: shown(board.unmapped_label ?? "Other"),
        value: null,
        unmapped: true,
        rows: ranked(unmapped).map((index) => rows[index]!),
      });
    return { label: lane.label, value: lane.value, columns };
  });
}

const show = (value: unknown): string => shownValue(withoutCycles(value));
const shownValue = (value: unknown): string =>
  value === null || value === undefined
    ? ""
    : Array.isArray(value)
      ? value.map(shownValue).join(", ")
      : typeof value === "object"
        ? exactJson(value)
        : String(value);

// Whole-day spans read as inclusive days; other spans as local times in the collection timezone.
function spanText(start: string, end: string, timezone: string): string {
  const local = (instant: string) => Temporal.Instant.from(instant).toZonedDateTimeISO(timezone);
  const from = local(start);
  const until = local(end);
  const midnight = (value: Temporal.ZonedDateTime) => value.toPlainTime().equals(Temporal.PlainTime.from("00:00"));
  if (midnight(from) && midnight(until) && Temporal.ZonedDateTime.compare(from, until) < 0) {
    const last = until.toPlainDate().subtract({ days: 1 });
    return last.equals(from.toPlainDate()) ? from.toPlainDate().toString() : `${from.toPlainDate()} → ${last}`;
  }
  const text = (value: Temporal.ZonedDateTime) => `${value.toPlainDate()} ${value.toPlainTime().toString({ smallestUnit: "minute" })}`;
  return start === end ? text(from) : `${text(from)} → ${text(until)}`;
}

/** A plain-text rendering of a presentation for terminals. */
export function renderPresentation(presentation: Presentation): string {
  // A translation stays on its line, so it cannot pass for a heading or send codes to the terminal.
  const found = translated.get(presentation);
  const plain = (text: string) => (found?.has(text) ? text.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ") : text);
  const fields = presentation.fields.map(({ column, label }) => ({ column, label: plain(label) }));
  const [primary, ...secondary] = fields;
  const line = (row: PresentedRow, marks: string[] = []) => {
    const rest = secondary
      .map(({ column, label }) => (show(row.values[column]) ? `${label}: ${show(row.values[column])}${marks.includes(column) ? "*" : ""}` : ""))
      .filter(Boolean);
    const first = show(row.values[primary!.column]);
    return [first ? `${first}${marks.includes(primary!.column) ? "*" : ""}` : row.path, ...rest].join("  ·  ");
  };
  const out: string[] = [`${plain(presentation.label)} (${presentation.layout})`, ""];
  const section = (title: string, rows: PresentedRow[]) => out.push(`## ${title}`, ...rows.map((row) => `- ${line(row)}`), "");
  switch (presentation.layout) {
    case "table": {
      const header = fields.map((field) => field.label);
      const body = presentation.rows!.map((row) => fields.map(({ column }) => show(row.values[column])));
      const widths = header.map((cell, index) => Math.max(cell.length, ...body.map((cells) => cells[index]!.length)));
      const format = (cells: string[]) =>
        cells
          .map((cell, index) => cell.padEnd(widths[index]!))
          .join("  ")
          .trimEnd();
      out.push(format(header), widths.map((width) => "-".repeat(width)).join("  "), ...body.map(format));
      break;
    }
    case "board":
      for (const lane of presentation.lanes!) {
        if (presentation.lanes!.length > 1 || lane.label) out.push(`# ${plain(lane.label)}`, "");
        for (const column of lane.columns) section(`${plain(column.label)} (${column.rows.length})`, column.rows);
      }
      break;
    case "tree": {
      const walk = (nodes: PresentedTreeNode[], depth: number) => {
        for (const node of nodes) {
          out.push(`${"  ".repeat(depth)}- ${line(node, node.derived)}${node.context ? "  (context)" : ""}`);
          walk(node.children, depth + 1);
        }
      };
      walk(presentation.tree!, 0);
      break;
    }
    case "calendar":
      for (const { day, entries } of presentation.days!) out.push(`## ${day}`, ...entries.map((entry) => `- [${plain(entry.dimension)}] ${line(entry)}`), "");
      for (const [column, rows] of Object.entries(presentation.backlogs ?? {}))
        section(`Backlog: ${Object.hasOwn(presentation.backlog_labels ?? {}, column) ? plain(presentation.backlog_labels![column]!) : column}`, rows);
      break;
    case "timeline":
      for (const span of presentation.spans!) out.push(`- ${spanText(span.start, span.end, presentation.timezone)}  ${line(span)}`);
      if (Object.values(presentation.backlogs ?? {}).some((rows) => rows.length)) out.push("");
      for (const rows of Object.values(presentation.backlogs ?? {})) if (rows.length) section("Backlog", rows);
      break;
    default:
      if (presentation.groups) for (const group of presentation.groups) section(group.key.map(show).join(" / ") || "(none)", group.rows);
      // A card is a block of its fields; a list entry is one line (CM-430, CM-431).
      else if (presentation.layout === "cards")
        for (const row of presentation.rows!) out.push(...fields.map(({ column, label }) => `${label}: ${show(row.values[column])}`), "");
      else out.push(...presentation.rows!.map((row) => `- ${line(row)}`));
  }
  // Say how many notes were left out rather than hiding them (CM-621).
  // Long lists name the first few; `validate` reports every note with its findings.
  const skipped = presentation.skipped ?? [];
  if (skipped.length) {
    // Name each shown note with its first reason (QRY-4).
    const reasons = new Map((presentation.skipped_details ?? []).map((detail) => [detail.path, detail.results[0]]));
    const shown = skipped
      .slice(0, 5)
      .map((path) => {
        const reason = reasons.get(path);
        if (!reason) return path;
        // Messages often start with the field name; say it once.
        const message = reason.field && reason.message.startsWith(`${reason.field} `) ? reason.message.slice(reason.field.length + 1) : reason.message;
        return `${path} (${reason.field ? `${reason.field}: ` : ""}${message})`;
      })
      .join(", ");
    const more = skipped.length > 5 ? `, and ${skipped.length - 5} more (run validate for the full list)` : "";
    out.push("", `${skipped.length} note${skipped.length === 1 ? "" : "s"} left out: ${shown}${more}`);
  }
  // Notes whose type cannot be known could belong here; say so with their first reason (QRY-6).
  const unreadable = presentation.unreadable ?? [];
  if (unreadable.length) {
    const shown = unreadable
      .slice(0, 5)
      .map((detail) => `${detail.path} (${detail.results[0]!.message.split("\n")[0]!.trim()})`)
      .join(", ");
    const more = unreadable.length > 5 ? `, and ${unreadable.length - 5} more (run validate for the full list)` : "";
    out.push(
      "",
      `${unreadable.length} note${unreadable.length === 1 ? "" : "s"} could not be read, so ${unreadable.length === 1 ? "its type is" : "their types are"} unknown: ${shown}${more}`,
    );
  }
  // A forgotten note_type hides a note from every view, and nothing else says so.
  const untyped = presentation.untyped ?? [];
  if (untyped.length) {
    const more = untyped.length > 5 ? `, and ${untyped.length - 5} more` : "";
    const one = untyped.length === 1;
    out.push("", `${untyped.length} note${one ? " has" : "s have"} no type, so no view shows ${one ? "it" : "them"}: ${untyped.slice(0, 5).join(", ")}${more}`);
  }
  return `${out.join("\n").trimEnd()}\n`;
}
