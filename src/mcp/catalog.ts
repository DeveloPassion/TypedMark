import { viewInFolder } from "../folder-view";
import { withColumnsAsText } from "../exact-integers";
import { randomUUID } from "node:crypto";
import { getCapabilities } from "../adapter";
import { findingsOfEdit } from "../added-findings";
import type { PlannedWrite } from "../change";
import type { CollectionModel } from "../collection-model";
import { planCapture } from "../capture";
import { planCreate } from "../create";
import { planDeletion } from "../deletion";
import { diffOf } from "../diff";
import { diskFiles } from "../disk-files";
import { planEdit, type EditPlan, type EditRequest } from "../edits";
import { exportEffectiveSchema } from "../effective-schema";
import { InputError, reasonOf } from "../errors";
import { readingOf } from "../folder";
import { applyCreate, applyEdit, applyRepair, applyRetype } from "../folder-writes";
import { planMetadataDirectory } from "../metadata-directory";
import { sharedNotes } from "../names";
import type { OpenCollection } from "../open-collection";
import { planItemStatus } from "../item-status";
import { type Move, planMove } from "../moves";
import { planRefresh } from "../plan-refresh";
import { viewAnswer } from "../present";
import { recoveryCommand } from "../program";
import { QueryError, readQuery } from "../query";
import { evaluateQuery } from "../query-engine";
import { checkedCollection, describeCollection, noteFindings, readNote, summarizeFindings } from "../read";
import type { Reading } from "../reading";
import { planRepair } from "../repair";
import { planRetype } from "../retype";
import { SnapshotChangedError, stableFiles } from "../snapshot";
import { followsLine02 } from "../specification-lines";
import { suggestTypes } from "../suggest-types";
import { reportTranslations } from "../translation-report";
import { LANGUAGE_TAG } from "../translations";
import { interruption } from "../work-folder";
import { signatureOf, type Signature } from "./arguments";

/*
 * The one list of operations. The tool `search`, the functions in the sandbox, and the table in
 * docs/mcp.md come from it, so they cannot disagree.
 */

export interface ServedCollection {
  collectionRoot: string;
  schemaDirectory: string;
  /** What the server keeps between two calls: the compiled schemas, the last model, and the work on each note. */
  open: OpenCollection;
  /** Whether the person who started the server allows writes. */
  writes: boolean;
}
/** Everything that a write changed, by path. */
export interface Written {
  operation: string;
  path: string;
  files: string[];
  removed: string[];
  carried: EditPlan["carried"];
}
type Answer = Record<string, any>;

export interface Operation extends Signature {
  description: string;
  /** Other words for the need, for `search`. */
  words: string;
  writes: boolean;
  /** The TypeScript of the types in the signature that JavaScript does not have. */
  types?: string;
  /** A complete code for `execute`. Its names are samples, so it begins with a line that says so. */
  example: string;
  /** Whether it reads nothing of the collection. */
  apart?: true;
  run(session: Session, given: Answer): unknown;
}

export const READ_ONLY =
  "This server is read-only, so it writes nothing. Only the person who runs it can allow writes, with --write in the command that starts the server";

/** What the answers say of a plan that can be written. */
type Writable = Pick<EditPlan, "files" | "moves" | "read" | "removed" | "carried"> & Pick<PlannedWrite, "folders">;
interface StoredPlan {
  operation: string;
  path: string;
  edit: Writable;
  write: () => void;
}
const slash = (path: string) => path.replaceAll("\\", "/");
/** Plans that wait for `apply`. They stay in this process, so no code can change one. */
export class Plans {
  readonly #plans = new Map<string, StoredPlan>();
  constructor(readonly limit = 20) {}

  keep(plan: StoredPlan): string {
    const id = `plan-${randomUUID().slice(0, 13)}`;
    this.#plans.set(id, plan);
    for (const oldest of this.#plans.keys()) {
      if (this.#plans.size <= this.limit) break;
      this.#plans.delete(oldest);
    }
    return id;
  }
  /** An id works once, also when the write is refused: the plan is out of date then. */
  take(id: string): StoredPlan {
    const plan = this.#plans.get(id);
    if (!plan)
      throw new InputError(`There is no plan ${JSON.stringify(id)}. An id works once, and the server keeps the last ${this.limit} plans. Make the plan again`);
    this.#plans.delete(id);
    return plan;
  }
}

/** What the operations of one `execute` share: one state of the collection until a write. */
export class Session {
  #model: CollectionModel | undefined;
  readonly written: Written[] = [];
  /** What the caller has to know about the state that the operations read. */
  notice: string | undefined;
  constructor(
    readonly collection: ServedCollection,
    readonly plans: Plans,
  ) {}

  /** The collection with its report, read once. It is the model behind `validate`, `describe`, `read`, `query`, and `effective-schema` of the CLI. */
  model(): CollectionModel {
    const { collectionRoot, open } = this.collection;
    return (this.#model ??= open.load(stableFiles(collectionRoot)).model());
  }

  /** The collection for a planner, as it is on the disk now. */
  reading(): Reading {
    const { collectionRoot, schemaDirectory, open } = this.collection;
    return readingOf(collectionRoot, schemaDirectory, open.reuse);
  }

  /**
   * A write that runs, or that a stopped process left, makes the collection a mix of two states.
   * Its files can be read, so an operation answers, and the caller gets this with the answer.
   */
  look(): void {
    if (this.notice) return;
    const { collectionRoot } = this.collection;
    const reason = interruption(collectionRoot);
    if (!reason) return;
    const cure = reason.includes("--recover") ? "Ask the person who runs this server to do that" : "Read again later";
    this.notice = `The collection can be a mix of old and new files, so do not trust this answer. ${reason.replace("update <collection> --recover", () => recoveryCommand(collectionRoot))}. ${cure}`;
  }

  /** The answer of a planner, with an id for `apply` when the plan can be written. */
  planned(operation: string, answer: Answer, plan: { path: string; edit?: Writable; write: () => void }): Answer {
    const { path, edit, write } = plan;
    if (answer.unresolved.length || !edit) return { ...answer, written: false };
    // The text of a new note is in the answer already.
    const diff = diffOf({ files: diskFiles(this.collection.collectionRoot) }, edit, path).filter((file) => operation !== "create" || file.path !== path);
    const preview = { ...answer, diff, written: false };
    return this.collection.writes ? { ...preview, plan: this.plans.keep({ operation, path, edit, write }) } : { ...preview, notice: READ_ONLY };
  }

  apply(id: string): Answer {
    if (!this.collection.writes) throw new InputError(READ_ONLY);
    const { operation, path, edit, write } = this.plans.take(id);
    try {
      write();
    } catch (error) {
      const reason = reasonOf(error);
      if (!reason) throw error;
      const { message, ...details } = reason;
      throw new InputError(`${message}. The plan is used up. Make it again from the collection as it is now`, details, { cause: error });
    } finally {
      this.#model = undefined;
    }
    const files = edit.files.map((file) => file.path);
    const written = {
      operation,
      path,
      files,
      removed: edit.removed.filter((file) => !files.includes(file)),
      carried: [...(edit.folders ?? []), ...edit.carried],
    };
    this.written.push(written);
    return { written: true, ...written };
  }
}

const languageOf = (language: string | undefined): string | undefined => {
  if (language !== undefined && !LANGUAGE_TAG.test(language))
    throw new InputError(`${JSON.stringify(language)} is no language tag. Give one such as fr or pt-BR`);
  return language;
};
/** Paths in a plan use forward slashes on every system, as in the CLI. */
const slashed = (paths: string[] = []) => paths.map(slash);

/** The plan of an edit or a rename, with the same data as the CLI prints. */
function edited(session: Session, operation: string, request: EditRequest, fields: string[]): Answer {
  const { collectionRoot } = session.collection;
  const reading = session.reading();
  const plan = planEdit(reading, request);
  const findings = findingsOfEdit(reading, request.path, plan, fields);
  const { files, read, state, before, after, ...summary } = plan;
  const path = plan.moves[0]?.to ?? request.path;
  return session.planned(operation, { ...summary, ...(findings ? { findings } : {}) }, { path, edit: plan, write: () => applyEdit(collectionRoot, plan) });
}

const VALUE = `/** A value of JSON. An integer above 2^53 is a BigInt with each digit, such as 9007199254740993n. */
type Value = null | boolean | number | bigint | string | Value[] | { [name: string]: Value };`;
const FINDING = `interface Finding {
  code: string; severity: "error" | "warn" | "info"; path: string; rule_id: string; message: string;
  note_type?: string; field?: string; relationship?: string; heading?: string; expansion?: string; dataset?: string; view?: string;
  template_region?: string; drift_kind?: string; extension?: string; fix?: { kind: string; [detail: string]: unknown };
}`;
const CHECKED = `interface Checked { specification_version: string; mode: string; evaluation: "complete" | "incomplete"; valid: boolean }`;
/** What a query and a view give for a value that is not in the file as a safe number. */
const PROJECTED = `// A value here is the one in the file. A field that only has its default is null, although equals in where compares with the default: read() gives it in effective.
// An integer above 2^53 is a text with each digit here, and numbers_as_text names its column. In where, give it as a BigInt.`;
const REASONS = `type Reasons = Array<{ path: string; results: Array<{ code: string; rule_id: string; field?: string; message: string }> }>;`;
const PLAN = `interface Plan {
  unresolved: Array<{ rule: string; message: string }>; // why the plan cannot be written; empty when it can
  diff?: FileDiff[]; // what each file gets, this note first; absent when something is unresolved
  written: false;
  plan?: string;     // for apply(plan); absent when something is unresolved, and on a read-only server
  notice?: string;
}
interface FileDiff {
  path: string; from?: string; created?: true;                    // from: the old path of a note that moves
  parts?: Array<{ line: number; old: string[]; new: string[] }>;  // the lines that change, from this line of the old text; empty for a move alone
  lines?: { old: number; new: number };                           // in place of parts when they are too long: how many lines the parts have
}
interface AddedFinding { path: string; severity: string; rule: string; field?: string; message: string }`;
const CHANGES = `interface Changes {
  moves: Array<{ from: string; to: string }>;
  rewrites: Array<{ path: string; links: number }>;                                  // links that keep their note
  inverse: Array<{ path: string; field: string; added: string[]; removed: string[] }>; // links on the other side
  completed: Array<{ path: string; fields: string[] }>; notCompleted: Array<{ path: string; fields: string[] }>;
  notRewritten: string[];
  refreshed: unknown[]; notEvaluated: unknown[];                // expansions
  carried: Array<{ from: string; to: string }>; leftBehind: string[];
}
${PLAN}`;
const EDITED = `${CHANGES}
interface EditPlan extends Changes, Plan {
  removed: string[];                                  // paths that get empty by a move or a deletion
  recased?: Array<{ from: string; to: string }>;
  noEffect?: Array<{ field: string; item: unknown; action: "add" | "remove" }>; // items that the list has, or has not, already, or that are given twice
  digest?: string;                                    // the note as the plan read it, in capture and delete
  findings?: AddedFinding[];                          // what the change makes worse; it does not stop the write
}`;

const SAMPLE = "// The names here are samples. Take the types, fields, and views of this collection from typedmark.describe() and effectiveSchema(type).\n";

export const OPERATIONS: readonly Operation[] = [
  {
    name: "capabilities",
    description: "Says which versions of the specification, extensions, and contracts this tool has. It does not read the collection.",
    words: "version versions supported extension contract query version features",
    writes: false,
    parameters: [],
    returns: "Capabilities",
    types: "interface Capabilities { core: Record<string, string>; extensions: Record<string, string>; operations: Record<string, string> }",
    example: 'return typedmark.capabilities().operations["typedmark:queries"];',
    apart: true,
    run: () => getCapabilities(),
  },
  {
    name: "describe",
    description: "Says what the collection holds: its types with their folders and inputs, its saved views, and its numbers of notes and findings. Start here.",
    words: "overview collection structure types list folders views count how many notes schema start explore",
    writes: false,
    parameters: [],
    options: [{ name: "language", type: "text", about: "the language of the labels and descriptions, such as fr" }],
    returns: "Description",
    types: `interface Description {
  name: string; label: string; description?: string; specification_version: string;
  sources?: Array<{ name: string; version: string }>; extensions: Record<string, string>;
  notes?: number; without_type?: number; unreadable?: number; problem?: string;
  types: Array<{ type: string; label: string; description?: string; abstract?: true; extends?: string; storage?: object; inputs?: string[]; notes?: number; archived?: number; deleted?: number; problem?: string }>;
  views: Array<{ view: string; label: string; description?: string; layout?: string; types?: string[]; problem?: string }>;
  findings: { evaluation: string; valid: boolean; error: number; warn: number; info: number };
  translation_problems?: Array<{ path: string; rule_id: string; message: string }>;
}`,
    example: "const { types, findings } = typedmark.describe();\nreturn { types: types.map(({ type, notes }) => [type, notes]), findings };",
    run: (session, { language }) => describeCollection(session.model(), { language: languageOf(language) }),
  },
  {
    name: "effectiveSchema",
    description:
      "Gives the complete schema of one note type: each field with its definition and its origin, the storage, the headings, and the mandatory tags.",
    words: "type fields definition allowed values required properties frontmatter headings template vocabulary",
    writes: false,
    parameters: [{ name: "type", type: "text", about: "the name of a type that is not abstract" }],
    returns: "EffectiveSchema",
    types: `// An integer above 2^53, such as in min or allowed_values, is a text with each digit here.
interface EffectiveSchema {
  contract: string; version: string; specification_version: string;
  note_type: string; label: string; description: string; ancestors?: string[];
  fields: Record<string, { definition: { type: string; [key: string]: unknown }; origin: { kind: string; [key: string]: unknown } }>;
  storage: object; headings?: object; relationships?: object; mandatory_tags: string[]; unknown_field: string;
  icon?: string; template?: unknown; inputs?: string[]; count?: object; guidance?: object; conditions?: unknown[];
}`,
    example: `${SAMPLE}const { fields } = typedmark.effectiveSchema("task");\nreturn Object.entries(fields).map(([name, { definition }]) => [name, definition.type]);`,
    run: (session, { type }) => exportEffectiveSchema(session.model(), type),
  },
  {
    name: "read",
    description: "Reads one note: its frontmatter, its effective values, its body, its links in both directions, and its findings.",
    words: "open get show content text body note backlinks links properties frontmatter one",
    writes: false,
    parameters: [{ name: "note", type: "text", about: "the path of the note, or its id, name, or alias when only one note has it" }],
    returns: "Note",
    types: `interface Note {
  path: string; digest: string; type: string | null; title: string | null; archived?: true; deleted?: true;
  problem?: string;                      // why the note is not checked, or not completely
  stored: Record<string, unknown>;       // the frontmatter of the file
  effective: Record<string, unknown>;    // values that count and that the file does not show, such as defaults
  numbers_as_text?: string[];            // fields that hold a number of the file as text, because JSON would change it
  body: string;
  links_out: Array<{ raw: string; field?: string; label?: string; embed?: true; path?: string; asset?: true; problem?: string }>;
  links_in: Array<{ path: string; field?: string }>;
  findings: Finding[];
}
${FINDING}`,
    example: `${SAMPLE}const { stored, links_in } = typedmark.read("Tasks/Call Ana.md");\nreturn { status: stored.status, linked_from: links_in.map(({ path }) => path) };`,
    run: (session, { note }) => readNote(session.model(), note),
  },
  {
    name: "validate",
    description: "Checks the collection against its schemas and gives the findings: all of them, those of one note, or their numbers for each problem.",
    words: "check errors warnings findings problems valid conformance report broken links wrong lint repair fix",
    writes: false,
    parameters: [],
    options: [
      { name: "note", type: "text", about: "only the findings on this note: its path, id, name, or alias" },
      { name: "summary", type: "flag", about: "the number of findings for each problem, with a few paths" },
    ],
    returns: "Report | NoteFindings | Summary",
    types: `// without an option
interface Report extends Checked { required_extensions: Record<string, string>; evaluated_extensions: Record<string, string>; results: Finding[]; notices?: string[] }
// with note
interface NoteFindings { path: string; type: string | null; problem?: string; findings: Finding[]; collection: Checked; notices?: string[] }
// with summary
interface Summary {
  collection: Checked; counts: { error: number; warn: number; info: number };
  problems: Array<{ severity: string; code: string; rule_id: string; count: number; files: number; example: string; paths: string[] }>;
  notices?: string[];
}
${CHECKED}
${FINDING}`,
    example:
      'const { results } = typedmark.validate();\nreturn results.filter(({ severity }) => severity === "error").slice(0, 10).map(({ path, message }) => [path, message]);',
    run: (session, { note, summary }) => {
      if (note !== undefined && summary) throw new InputError("validate takes note or summary, not both");
      const model = session.model();
      const { report, documents, config } = model;
      const answer =
        note !== undefined ? noteFindings(model, note) : summary ? { collection: checkedCollection(report), ...summarizeFindings(report) } : report;
      // Line 0.1 has no rule about notes that share a path, so its report does not name them.
      const notices = followsLine02(config.specification_version) ? [] : sharedNotes(documents);
      return notices.length ? { ...answer, notices } : answer;
    },
  },
  {
    name: "query",
    description: "Finds notes by their values, folder, or relationships, and gives the chosen fields as rows. It can sort, group, and limit.",
    words: "find search filter list select notes where sort order group tasks items status count table by field tag relationship",
    writes: false,
    parameters: [
      { name: "query", type: "query", about: "the portable query descriptor" },
      { name: "version", type: "text", about: "the exact version of the query contract, from capabilities()" },
    ],
    returns: "QueryResult",
    types: `interface Query {
  specification_version: string;           // as in describe()
  note_types?: string[]; rows?: "notes" | "items"; include_deleted?: boolean; where?: Predicate;
  select: Array<{ kind: "path" | "note_type"; as: string } | { kind: "field"; field: string; as: string } | { kind: "item"; property: ItemProperty; as: string }
    | { kind: "mapped_field"; as: string; definition: object; sources: Array<{ note_types: string[]; field: string; conversion?: "lossless" | "conditional" }> }>;
  order_by?: Array<{ column: string; direction?: "asc" | "desc"; nulls?: "first" | "last" }>;
  group_by?: string[]; limit?: number;     // group_by takes columns of select
}
type Order = "less_than" | "less_than_or_equal" | "greater_than" | "greater_than_or_equal";
type Predicate =
  | { kind: "all" | "any"; predicates: Predicate[] } | { kind: "not"; predicate: Predicate }
  | { kind: "path"; operator: "equals" | "under" | "regex"; value: string }  // under: a folder with "/" at its end
  | { kind: "field"; field: string; operator: "exists"; value: boolean }
  | { kind: "field"; field: string; operator: "equals" | Order | "regex"; value: unknown }
  | { kind: "field"; field: string; operator: "contains_any" | "contains_all"; value: unknown[] }
  | { kind: "relationship"; relationship: "belongs_to" | "related_to" | "contains" | "depends_on"; direction?: "outbound" | "inbound"; note_types?: string[]; where?: Predicate; count?: { min?: number; max?: number } }
  | { kind: "item"; property: ItemProperty; operator: "equals" | Order | "regex" | "contains_any" | "contains_all"; value: unknown };
type ItemProperty = "text" | "status" | "checked" | "line" | "depth" | "parent_line" | "heading" | "links";
${PROJECTED}
interface QueryResult {
  evaluation: "complete" | "incomplete";
  rows: Array<Record<string, unknown>>;
  provenance: Array<Record<string, { path: string; field: string; source_backed: boolean } | null>>;
  groups?: Array<{ key: unknown[]; rows: Array<Record<string, unknown>> }>;
  skipped?: string[]; skipped_details?: Reasons; unreadable?: Reasons;       // notes that the query left out
  numbers_as_text?: string[];                                                // columns with an integer above 2^53 as text
}
${REASONS}`,
    example: `${SAMPLE}const { rows } = typedmark.query({
  specification_version: "0.5.0",
  note_types: ["task"],
  where: { kind: "field", field: "status", operator: "equals", value: "open" },
  select: [{ kind: "path", as: "path" }, { kind: "field", field: "title", as: "title" }],
  order_by: [{ column: "title" }],
  limit: 10,
}, "0.1.0");
return rows;`,
    run: (session, { query, version }) => {
      const descriptor = readQuery({ queryVersion: version, query }, () => session.collection.open.reuse.registry);
      try {
        const result = evaluateQuery(session.model(), descriptor);
        return withColumnsAsText(result, result.rows);
      } catch (error) {
        if (error instanceof SnapshotChangedError) throw new QueryError("CM-305", error.message);
        throw error;
      }
    },
  },
  {
    name: "view",
    description: "Evaluates one saved view and gives its rows, groups, board, tree, calendar, or timeline. describe() lists the views.",
    words: "saved view board table kanban calendar timeline tree gallery list show display dashboard",
    writes: false,
    parameters: [{ name: "view", type: "text", about: "the id of the view" }],
    options: [{ name: "language", type: "text", about: "the language of the labels, such as fr" }],
    returns: "Presentation",
    types: `${PROJECTED}
interface Row { path: string; line?: number; digest?: string; read_only?: true; values: Record<string, unknown> } // a row of an item has line and digest, for setItem(), which refuses one with read_only; with moves, a row that move() can move has a digest
interface TreeNode extends Row { context: boolean; derived: string[]; children: TreeNode[] }
interface Presentation {
  view: string; label: string; layout: string; timezone: string;
  moves?: "board" | "tree" | "calendar" | "timeline"; // move() may move rows here; ranked: a card can have a place between two others; ends: a span has an end
  ranked?: true; ends?: true;
  fields: Array<{ column: string; label: string; writable?: "status" | "checked" }>; // writable: setItem() may change it through this view
  rows?: Row[]; groups?: Array<{ key: unknown[]; rows: Row[] }>;
  lanes?: Array<{ label: string; value: unknown; columns: Array<{ label: string; value: unknown; unmapped: boolean; rows: Row[] }> }>;
  tree?: TreeNode[]; days?: Array<{ day: string; entries: Array<Row & { dimension: string; column?: string }> }>;
  spans?: Array<Row & { start: string; end: string; days?: { start: string; end?: string } }>; backlogs?: Record<string, Row[]>; backlog_labels?: Record<string, string>;
  skipped?: string[]; skipped_details?: Reasons; unreadable?: Reasons; untyped?: string[];
  numbers_as_text?: string[];              // columns with an integer above 2^53 as text
  notices?: string[];                      // why a translation is not used
}
${REASONS}`,
    example: `${SAMPLE}const { layout, rows = [] } = typedmark.view("open");\nreturn { layout, paths: rows.map(({ path }) => path) };`,
    run: ({ collection }, { view, language }) => {
      const notices: string[] = [];
      const presentation = viewAnswer(
        viewInFolder(
          collection.collectionRoot,
          collection.schemaDirectory,
          view,
          languageOf(language),
          (notice) => notices.push(notice),
          collection.open.reuse,
        ),
      );
      return notices.length ? { ...presentation, notices } : presentation;
    },
  },
  {
    name: "translations",
    description: "Says which texts of the collection a language does not translate yet, and which entries of its translation files match no text.",
    words: "translate language missing labels locale localization untranslated",
    writes: false,
    parameters: [{ name: "language", type: "text", about: "a language tag, such as fr or pt-BR" }],
    returns: "TranslationReport",
    types: `interface TranslationReport {
  language: string; missing: Array<{ text: string; paths: string[] }>; unmatched: Array<{ path: string; text: string }>;
  problems: Array<{ path: string; rule_id: string; message: string }>;
}`,
    example: 'return typedmark.translations("fr").missing.map(({ text }) => text).slice(0, 20);',
    run: ({ collection }, { language }) =>
      reportTranslations(collection.collectionRoot, collection.schemaDirectory, languageOf(language)!, collection.open.reuse),
  },
  {
    name: "suggestTypes",
    description: "Suggests a note type for each note without one, with a score and the reasons. It is advice only, and it writes nothing.",
    words: "suggest guess type untyped notes without type classify missing note_type",
    writes: false,
    parameters: [],
    returns: "Suggestion[]",
    types: `interface Suggestion {
  path: string; stored_type?: string; confidence: "high" | "medium" | "low";
  candidates: Array<{ type: string; score: number; reasons: string[] }>;
}`,
    example: 'return typedmark.suggestTypes().filter(({ confidence }) => confidence !== "low").map(({ path, candidates }) => [path, candidates[0].type]);',
    run: (session) => suggestTypes(session.reading()),
  },
  {
    name: "create",
    description:
      "Plans one new note of a type, with its path, its text, and the changes to other notes. It writes nothing before apply(plan). needs says what to give next.",
    words: "new note add make write insert capture task from type template",
    writes: true,
    parameters: [{ name: "type", type: "text", about: "the name of the note type" }],
    options: [
      { name: "values", type: "values", about: "the values of fields" },
      { name: "name", type: "text", about: "the name of the note, for a type that leaves it to the author" },
    ],
    returns: "CreatePlan",
    types: `${VALUE}
${CHANGES}
interface CreatePlan extends Partial<Changes>, Plan {
  noteType: string; path?: string; content?: string;  // the text of the note, a draft while something is unresolved; diff has only the other notes
  exists?: string;                                    // the note that is at the path already
  needs: { name?: { message: string; regex?: string }; fields: Array<{ field: string; required: boolean; input: boolean; type: string; rule?: string; message?: string; [hint: string]: unknown }> };
  findings: AddedFinding[];
}`,
    example: `${SAMPLE}const plan = typedmark.create("task", { values: { title: "Write the report", status: "open" } });
return { path: plan.path, needs: plan.needs, unresolved: plan.unresolved, plan: plan.plan };`,
    run: (session, { type, values, name }) => {
      const { collectionRoot } = session.collection;
      const plan = planCreate(session.reading(), { noteType: type, values, name });
      const { edit, findings, unresolved, ...summary } = plan;
      const { moves, rewrites, inverse, completed, notCompleted, notRewritten, refreshed, notEvaluated, carried, leftBehind } = edit ?? {};
      const changes = { moves, rewrites, inverse, completed, notCompleted, notRewritten, refreshed, notEvaluated, carried, leftBehind };
      const answer = { ...summary, ...changes, findings, unresolved };
      return session.planned("create", answer, { path: plan.path!, edit, write: () => applyCreate(collectionRoot, plan) });
    },
  },
  {
    name: "edit",
    description:
      "Plans new values, or items to add to lists and to remove from them, for the frontmatter of one note, with the move, the links, and the other notes that follow from them. It writes nothing before apply(plan). It does not change the body.",
    words:
      "change update set unset remove delete deleted erase trash restore undelete field value property status frontmatter archive add tag untag item items list modify mark complete done",
    writes: true,
    parameters: [{ name: "path", type: "text", about: "the path of the note from the root of the collection, with .md" }],
    options: [
      { name: "set", type: "values", about: "the new values of fields" },
      { name: "unset", type: "texts", about: "the fields to remove" },
      { name: "add", type: "items", about: "for a list or for tags, the items to add; the other items stay" },
      { name: "remove", type: "items", about: "for a list or for tags, the items to remove; the other items stay" },
      { name: "onlyNote", type: "flag", about: "move only the note, and not the rest of its own folder" },
    ],
    returns: "EditPlan",
    types: `${VALUE}\n${EDITED}`,
    example: `${SAMPLE}const plan = typedmark.edit("Tasks/Call Ana.md", { set: { status: "done" }, unset: ["note"], add: { tags: ["urgent"] } });
return { moves: plan.moves, findings: plan.findings, unresolved: plan.unresolved, plan: plan.plan };`,
    run: (session, { path, set = {}, unset = [], add = {}, remove = {}, onlyNote }) => {
      const twice = unset.find((field: string) => Object.hasOwn(set, field));
      if (twice !== undefined) throw new InputError(`edit cannot both set and unset ${twice}`);
      // The engine removes a field that has the value undefined.
      const values = { ...set, ...Object.fromEntries(unset.map((field: string) => [field, undefined])) };
      const lists = [...Object.keys(add), ...Object.keys(remove)];
      const items = lists.length ? { items: { add, remove } } : {};
      return edited(session, "edit", { path, set: values, ...items, onlyNote }, [...Object.keys(values), ...lists]);
    },
  },
  {
    name: "setItem",
    description:
      "Plans another status for one checklist item in the text of a note: the character between its brackets. The path, the digest, and the line come from a row of view(), or from read() and the lines of the file. It writes nothing before apply(plan). When the note has another text by now, or no item on the line, unresolved has the rule ITM-22: read it again. An item that has the status already gives no plan.",
    words: "check tick uncheck toggle checkbox checklist task item todo done complete status body",
    writes: true,
    parameters: [
      { name: "path", type: "text", about: "the path of the note from the root of the collection, with .md" },
      { name: "digest", type: "text", about: "the digest of the note as it was read" },
      { name: "line", type: "line", about: "the line of the item in the file, from 1 and with the frontmatter" },
    ],
    options: [
      { name: "checked", type: "flag", about: "true writes x into an open item, and false a space into another one" },
      { name: "status", type: "text", about: "in place of checked, the new character" },
    ],
    returns: "EditPlan",
    types: EDITED,
    example: `${SAMPLE}const { path, digest } = typedmark.read("Tasks/Call Ana.md");
const { unresolved, plan } = typedmark.setItem(path, digest, 7, { checked: true }); // the line 7 of the file
return { unresolved, plan };`,
    run: (session, { path, digest, line, checked, status }) => {
      const { collectionRoot } = session.collection;
      const plan = planItemStatus(session.reading(), { path, digest, line, checked, status });
      const { files, read, state, before, after, ...summary } = plan;
      return session.planned("setItem", summary, { path, ...(files.length ? { edit: plan } : {}), write: () => applyEdit(collectionRoot, plan) });
    },
  },
  {
    name: "move",
    description:
      "Plans the move of one row in a view with moves: a card to another column or place, a row under another one, a date to another day, or a span. It is an edit of the fields that the view shows. The path and the digest come from a row of view(). It writes nothing before apply(plan). When the view is out of date, unresolved has the rule CM-421: call view() again. A move to the place that the row has already gives no plan.",
    words: "drag drop card kanban column lane rank order position parent child calendar day reschedule postpone timeline span backlog",
    writes: true,
    parameters: [
      { name: "view", type: "text", about: "the id of the view" },
      { name: "path", type: "text", about: "the path of the note from the root of the collection, with .md" },
      { name: "digest", type: "text", about: "the digest of its row in the view" },
      { name: "move", type: "move", about: "where the row goes" },
    ],
    returns: "EditPlan",
    types: `type Move =
  | { to: "column"; value: unknown; lane?: unknown; before?: string | null; after?: string | null } // the value of a column. With ranked, before is the path of the card that comes directly behind this one, and after the one in front of it. before: null is the end, and after: null the start
  | { to: "parent"; from: string | null; under: string | null }                                    // the paths of the old and the new parent; null is the root
  | { to: "day"; dimension: string; day: string | null }                                           // the column of the entry, and a day such as "2027-01-31"; null is the backlog
  | { to: "span"; days: number } | { to: "start" | "end"; day: string } | { to: "backlog" };       // a timeline
${EDITED}`,
    example: `${SAMPLE}const { lanes } = typedmark.view("board");
const { path, digest } = lanes[0].columns[0].rows[0];
const { unresolved, plan } = typedmark.move("board", path, digest, { to: "column", value: "done" });
return { unresolved, plan };`,
    run: (session, { view, path, digest, move }) => {
      const { collectionRoot } = session.collection;
      const reading = session.reading();
      const plan = planMove(reading, { view, path, digest, move: move as Move });
      const findings = findingsOfEdit(reading, path, plan, Object.keys(plan.undo?.set ?? {}));
      const { files, read, state, before, after, undo, ...summary } = plan;
      const answer = { ...summary, ...(findings ? { findings } : {}) };
      return session.planned("move", answer, {
        path: undo?.path ?? path,
        ...(files.length ? { edit: plan } : {}),
        write: () => applyEdit(collectionRoot, plan),
      });
    },
  },
  {
    name: "capture",
    description:
      "Plans new text in the body of one note, at the end of what stands directly under a heading. Without heading, it goes under the one that the type of the note names with capture_h2. A heading that the type declares is added at its place when the note has none. Every other line of the body stays, and a text that would change how one is read is refused. It writes nothing before apply(plan).",
    words: "append insert log journal quick note thought paragraph section heading body text content line task under",
    writes: true,
    parameters: [
      { name: "path", type: "text", about: "the path of the note from the root of the collection, with .md" },
      { name: "text", type: "text", about: "the Markdown to add, such as a paragraph, or an item of the list that ends there" },
    ],
    options: [
      { name: "heading", type: "text", about: "the heading that the text goes under: Log for an H2, or ### Log for another level" },
      { name: "addHeading", type: "flag", about: "add that heading at the end of the body when the note has none and its type does not declare it" },
      { name: "digest", type: "text", about: "the digest of the note as it was read; another text is refused" },
    ],
    returns: "EditPlan",
    types: EDITED,
    example: `${SAMPLE}const { unresolved, diff, plan } = typedmark.capture("Tasks/Call Ana.md", "- Ana called back", { heading: "Log" });
return { unresolved, diff, plan };`,
    run: (session, { path, text, heading, addHeading, digest }) => {
      const { collectionRoot } = session.collection;
      const reading = session.reading();
      const plan = planCapture(reading, { path, text, heading, addHeading, digest });
      const findings = findingsOfEdit(reading, path, plan);
      const { files, read, state, before, after, ...summary } = plan;
      const answer = { ...summary, ...(findings ? { findings } : {}) };
      return session.planned("capture", answer, { path: plan.moves[0]?.to ?? path, edit: plan, write: () => applyEdit(collectionRoot, plan) });
    },
  },
  {
    name: "delete",
    description:
      "Plans to remove the file of one note for good. Its links leave the fields with an inverse in other notes. Each other link to it stays as it is, and so does each other file in its own folder: left.links and leftBehind name them, and notRewritten names each canvas, base, template, and view with the note, and each note whose link only a program such as Obsidian opens. unresolved has the rule ER-38 until accept gives back left.accept. Show this list to the person first. When the list or the text of the note changed since then, it is refused. When nothing stays behind, give back digest instead, so that only the text of this plan goes. It writes nothing before apply(plan). To only mark a note as deleted, use edit with deleted: true.",
    words: "remove erase trash destroy file note hard permanently",
    writes: true,
    parameters: [{ name: "path", type: "text", about: "the path of the note from the root of the collection, with .md" }],
    options: [
      { name: "digest", type: "text", about: "the digest of the note as it was read; another text is refused" },
      { name: "accept", type: "text", about: "left.accept of the plan whose links and files may stay, and whose text of the note may go" },
    ],
    returns: "DeletionPlan",
    types: `${EDITED}
interface DeletionPlan extends EditPlan {
  left?: {
    links: LeftLink[];    // links to the note that stay
    nowReach: LeftLink[]; // links that stood for several files, and that reach one without the note
    accept?: string;      // the name of this list and of the text of the note, for the option accept; absent when nothing stays
  };
}
interface LeftLink {
  path: string; link: string;            // the note with the link, and the link
  field?: string; type?: string;         // the field; with type, it is the default value of that type
  line?: number; expansion?: string;     // the line in the file; with expansion, the link is in its start marker
  after: string | null; problem?: string; // the file that it reaches then
}`,
    example: `${SAMPLE}const { digest, left, leftBehind, notRewritten, unresolved, plan } = typedmark.delete("Tasks/Call Ana.md");
return { digest, left, leftBehind, notRewritten, unresolved, plan }; // then typedmark.delete(path, { accept: left.accept })`,
    run: (session, { path, digest, accept }) => {
      const { collectionRoot } = session.collection;
      const reading = session.reading();
      const plan = planDeletion(reading, { path, digest, accept });
      const findings = findingsOfEdit(reading, path, plan);
      const { files, read, state, before, after, ...summary } = plan;
      const answer = { ...summary, ...(findings ? { findings } : {}) };
      return session.planned("delete", answer, { path, edit: plan, write: () => applyEdit(collectionRoot, plan) });
    },
  },
  {
    name: "rename",
    description: "Plans a new path for one note, and rewrites the links of the other notes to it. It writes nothing before apply(plan).",
    words: "move file folder path name relocate links",
    writes: true,
    parameters: [
      { name: "path", type: "text", about: "the path of the note from the root of the collection, with .md" },
      { name: "to", type: "text", about: "its new path from the root of the collection, with .md" },
    ],
    options: [{ name: "onlyNote", type: "flag", about: "move only the note, and not the rest of its own folder" }],
    returns: "EditPlan",
    types: EDITED,
    example: `${SAMPLE}const plan = typedmark.rename("Tasks/Call Ana.md", "Tasks/Call Ana again.md");
return { rewrites: plan.rewrites, unresolved: plan.unresolved, plan: plan.plan };`,
    run: (session, { path, to, onlyNote }) => edited(session, "rename", { path, renameTo: to, onlyNote }, []),
  },
  {
    name: "retype",
    description:
      "Plans another type for one note. Values and sections that the new type does not have stay in the note, in a block. A note without a type gets its first one, and a note that has the type already gets the headings, tags, and place that it lacks. It writes nothing before apply(plan).",
    words: "change type convert note_type turn into transform first type untyped missing headings",
    writes: true,
    parameters: [
      { name: "path", type: "text", about: "the path of the note from the root of the collection, with .md" },
      { name: "to", type: "text", about: "the name of the new type" },
    ],
    options: [
      { name: "map", type: "names", about: "for a field that the note has, the field of the new type that gets its value" },
      { name: "values", type: "values", about: "values that the new type needs" },
      { name: "accept", type: "texts", about: "the paths of other notes that may get an error by this change" },
    ],
    returns: "RetypePlan",
    types: `${VALUE}
${CHANGES}
interface RetypePlan extends Plan {
  path: string; targetPath: string; from: string; to: string;
  carried: string[]; preservedFields: string[]; preservedSections: string[]; restoredFields: string[]; restoredSections: string[];
  addedTags: string[]; addedHeadings: string[]; undeclared: string[]; carriedFiles: Changes["carried"]; leftBehind: string[]; inverse: Changes["inverse"]; notCompleted: Changes["notCompleted"]; completed: string[]; notRewritten: string[];
  moves: Changes["moves"]; rewrites: Changes["rewrites"]; refreshed: unknown[]; notEvaluated: unknown[];
  affected: Array<{ path: string; severity: string; stops: boolean; rule: string; field?: string; message: string }>; // what gets worse on other notes
}`,
    example: `${SAMPLE}const plan = typedmark.retype("Tasks/Call Ana.md", "project");
return { path: plan.targetPath, kept_in_a_block: plan.preservedFields, unresolved: plan.unresolved, plan: plan.plan };`,
    run: (session, { path, to, map, values, accept }) => {
      const { collectionRoot } = session.collection;
      // Such a path is a wrong call, and no note that is missing.
      if (/\0|(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(path)) throw new InputError(`${JSON.stringify(path)} is no path of a note in the collection`);
      const plan = planRetype(session.reading(), path, to, { map, values, accept: slashed(accept) });
      const { content, edit, ...summary } = plan;
      return session.planned("retype", summary, { path: plan.targetPath, edit, write: () => applyRetype(collectionRoot, plan) });
    },
  },
  {
    name: "repair",
    description:
      "Plans the fixes that validate() shows in fix, for all notes or for a part of them, as one change: missing tags, constant and derived values, a null that must go, and notes in a wrong place. A fix that would bring a new error or that has no free place is in skipped with the reason, and the other ones are done. It writes nothing before apply(plan). A finding without a fix needs a person, or edit, and an outdated expansion (RHT-164) needs refresh.",
    words: "fix repair correct clean heal findings errors problems mandatory tag misplaced folder all bulk mass",
    writes: true,
    parameters: [],
    options: [
      { name: "note", type: "text", about: "only this note: its path, id, name, or alias" },
      { name: "type", type: "text", about: "only the notes of this type, and of the types that extend it" },
      { name: "rules", type: "texts", about: "only the findings with one of these rule_id; a rule without a fix gives an empty repair" },
      { name: "field", type: "text", about: "only the findings with this field" },
      { name: "tag", type: "text", about: "only the findings whose fix adds this tag; path, rule_id, field, and tag name one finding" },
      { name: "skip", type: "texts", about: "the paths of notes that are not repaired themselves; such a note can still move with a note that it depends on" },
    ],
    returns: "RepairPlan",
    types: `${EDITED}
interface Repair { path: string; rule_id: string; field?: string; fix: { kind: "set_field" | "unset_field" | "add_tag" | "move_note"; [detail: string]: unknown } }
interface RepairPlan extends EditPlan { // without a fix to do, diff is absent, and so is plan
  repairs: Repair[];                            // what the plan fixes; path is the one before the repair
  skipped: Array<Repair & { reason: string }>;  // fixes that the plan leaves out
  left?: Array<Repair & { message: string }>;   // findings that have a fix after the plan; absent when something is unresolved
}`,
    example: `const { repairs, skipped, unresolved, plan } = typedmark.repair({ rules: ["MN-128"] });
return { count: repairs.length, first: repairs.slice(0, 10), skipped, unresolved, plan };`,
    run: (session, { note, type, rules, field, tag, skip }) => {
      const { collectionRoot } = session.collection;
      const reading = session.reading();
      const plan = planRepair(reading, { note, type, rules, field, tag, skip: slashed(skip) });
      const { edit, ...fixes } = plan;
      const findings = findingsOfEdit(reading, "", edit);
      const { files, read, state, before, after, ...summary } = edit;
      const answer = { ...fixes, ...summary, ...(findings ? { findings } : {}) };
      // Without a file there is nothing to apply.
      return session.planned("repair", answer, {
        path: files[0]?.path ?? "",
        ...(files.length ? { edit } : {}),
        write: () => applyRepair(collectionRoot, plan),
      });
    },
  },
  {
    name: "refresh",
    description:
      "Plans the current text of expansions, the copied values and lists between typedmark:expansion markers: one, all of a note, or all of the collection. It is the way to end a finding expansion_drift (RHT-164). What a person wrote between the markers is lost, so look at the diff first. A file with lines and no parts there is too long to show: plan the refresh of that note alone, or of one expansion. When there are still no parts, ask the person before you apply it. An expansion with the mode once or once_and_eject stays, and one that has no new text is in notEvaluated with the reason. It writes nothing before apply(plan).",
    words: "expansion expansions drift outdated stale list region markers update current materialize",
    writes: true,
    parameters: [],
    options: [
      { name: "note", type: "text", about: "only the expansions of this note: its path, id, name, or alias" },
      { name: "expansion", type: "text", about: "only the expansion of that note with this id" },
    ],
    returns: "EditPlan",
    types: EDITED,
    example: `const { refreshed, notEvaluated, diff, plan } = typedmark.refresh();
return { refreshed, notEvaluated, diff, plan }; // without an outdated expansion, there is no diff and no plan`,
    run: (session, { note, expansion }) => {
      const { collectionRoot } = session.collection;
      const reading = session.reading();
      const plan = planRefresh(reading, { path: note, expansion });
      const findings = findingsOfEdit(reading, "", plan);
      const { files, read, state, before, after, ...summary } = plan;
      return session.planned(
        "refresh",
        { ...summary, ...(findings ? { findings } : {}) },
        { path: files[0]?.path ?? "", ...(files.length ? { edit: plan } : {}), write: () => applyEdit(collectionRoot, plan) },
      );
    },
  },
  {
    name: "renameMetadata",
    description:
      "Plans another name for the metadata directory, which holds the types and the views: the folder with everything in it, and metadata_directory in typedmark.md. A name with a dot at its start is hidden in many programs. No link is rewritten: notRewritten has the files that name the directory by its old path. It writes nothing before apply(plan).",
    words: "metadata directory folder .typedmark hidden hide visible show schemas types",
    writes: true,
    parameters: [{ name: "to", type: "text", about: "the new name, without a separator. .typedmark is the default" }],
    returns: "MetadataPlan",
    types: `${PLAN}
interface MetadataPlan extends Plan { from: string; to: string; notRewritten: string[] }`,
    example: `const { from, notRewritten, unresolved, plan } = typedmark.renameMetadata("typedmark");
return { from, notRewritten, unresolved, plan };`,
    run: (session, { to }) => {
      const { collectionRoot } = session.collection;
      const plan = planMetadataDirectory(session.reading(), to);
      const { from, notRewritten, unresolved } = plan;
      return session.planned(
        "renameMetadata",
        { from, to: plan.to, notRewritten, unresolved },
        { path: "typedmark.md", edit: plan, write: () => applyEdit(collectionRoot, plan) },
      );
    },
  },
  {
    name: "apply",
    description:
      "Writes a plan of create, edit, setItem, capture, move, rename, delete, retype, repair, refresh, or renameMetadata, completely or not at all. It refuses when anything in the collection changed since the plan, and your own apply is such a change too: it makes each other plan useless. So for several changes, plan and apply one, and then plan and apply the next one. Look at the diff of a plan before you apply it.",
    words: "write save commit execute confirm plan perform several many",
    writes: true,
    parameters: [{ name: "plan", type: "text", about: "the id in the field plan of a plan. It works once" }],
    returns: "Applied",
    types:
      "interface Applied { written: true; operation: string; path: string; /* of a repair or a refresh: its first note */ files: string[]; removed: string[]; carried: Array<{ from: string; to: string }> /* of renameMetadata: the folder */ }",
    example: `${SAMPLE}const { plan, unresolved } = typedmark.edit("Tasks/Call Ana.md", { set: { status: "done" } });
return plan ? typedmark.apply(plan) : unresolved;`,
    run: (session, { plan }) => session.apply(plan),
  },
];

const stem = (word: string) => word.replace(/(?:ing|ed|es|s|e)$/u, "");
const wordsOf = (text: string): string[] =>
  text
    .replace(/([a-z])([A-Z])/gu, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length > 1)
    .map(stem);
/** Words that say nothing about the need. */
const EMPTY = new Set(
  wordsOf(
    "the an of to in for and or is are be my me with how do does can what which all it its this that from on by at as want need please operation typedmark",
  ),
);

const HINTS: ReadonlyArray<readonly [words: string, hint: string]> = [
  [
    "delete deleted remove erase trash destroy",
    'delete(path) removes the file of a note, and no other file. edit(path, { set: { deleted: true } }) only marks a note as deleted, and queries leave it out then. edit(path, { unset: ["field"] }) removes a field, and edit(path, { remove: { tags: ["old"] } }) an item of a list',
  ],
  [
    "undo revert rollback back restore undelete recover",
    "No operation undoes a write. Plan the opposite change with the old values, which the diff of the plan showed. The person can have another copy of the files",
  ],
  [
    "body content text append paragraph section write",
    "capture adds text to the body of a note, at the end of a section. No operation changes or removes text there. setItem changes the status of a checklist item. refresh writes the current text of expansions. create, edit, rename, retype, and repair change the frontmatter, the path, the type, and the links",
  ],
  [
    "overdue date today",
    'A query compares a date with a text such as "2027-01-31". The sandbox knows the time of today: new Date().toISOString().slice(0, 10)',
  ],
];
/** What this server cannot do, for a need that names it. */
export const hintsFor = (need: string): string[] => {
  const wanted = new Set(wordsOf(need));
  return HINTS.filter(([words]) => wordsOf(words).some((word) => wanted.has(word))).map(([, hint]) => hint);
};

/** The operations for a need, the best one first. Without a word that helps, it is each operation. */
export function findOperations(need: string): Operation[] {
  const wanted = [...new Set(wordsOf(need))].filter((word) => !EMPTY.has(word));
  if (!wanted.length) return [...OPERATIONS];
  const scored = OPERATIONS.map((operation) => {
    const [name, words, description] = [operation.name, operation.words, operation.description].map((text) => new Set(wordsOf(text)));
    // Two words of the need count more than one word in a good place.
    const weigh = (word: string) => (name!.has(word) ? 5 : 0) + (words!.has(word) ? 3 : 0) + (description!.has(word) ? 1 : 0);
    const score = wanted.reduce((sum, word) => sum + (weigh(word) && weigh(word) + 2), 0);
    return { operation, score };
  });
  return scored
    .filter(({ score }) => score > 0)
    .sort((left, right) => right.score - left.score)
    .map(({ operation }) => operation);
}

/** The operations as the table of docs/mcp.md. */
export function operationsTable(): string {
  const cell = (text: string) => text.replaceAll("|", "\\|");
  const rows = OPERATIONS.map((operation) => [`\`${cell(signatureOf(operation))}\``, operation.writes ? "yes" : "no", cell(operation.description)]);
  return [["Call", "Writes", "What it does"], ["---", "---", "---"], ...rows].map((row) => `| ${row.join(" | ")} |`).join("\n");
}
