import { beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { bundleEngine, runEngine, schemaData } from "../scripts/check-engine";
import { bytesOf, textOf } from "../src/bytes";
import type * as Engine from "../src/engine";
import type { Inventory, MigrationOperation, OpenPoint } from "../src/engine";

/* The migration of notes without a folder and without Node: everything here runs in the bundle for a browser. */
const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
let engine: typeof Engine;
let registry: Engine.SchemaRegistry;
beforeAll(async () => {
  engine = runEngine(await bundleEngine()) as unknown as typeof Engine;
  registry = new engine.SchemaRegistry(schemaData(schemaDirectory));
});

const LINE = "specification_version: 0.5.0\n";
const type = (name: string, folder: string, fields: string) =>
  `---\n${LINE}note_type: ${name}\ndescription: D.\nstorage: {folder_pattern: ${folder}, note_name_pattern: "{title}"}\nfrontmatter:\n  title: {type: text, not_blank: true}\n${fields}---\n`;
const PROJECT = type("project", "Projects", "");
const BEFORE: Record<string, string> = {
  "typedmark.md": `---\n${LINE}name: mine\ndescription: M.\n---\n`,
  ".typedmark/schemas/project.md": PROJECT,
  ".typedmark/schemas/task.md": type(
    "task",
    "Tasks",
    "  due: {type: date, nullable: true}\n  effort: {type: integer, nullable: true}\n  size: {type: text, nullable: true}\n",
  ),
  "Projects/House.md": "---\nnote_type: project\ntitle: House\n---\nSee [[Tasks/Call]].\n",
  "Tasks/Call.md": "---\nnote_type: task\ntitle: Call\ndue: 2027-01-31 # soon\n---\nText.\n",
  "Tasks/Paint.md": "---\nnote_type: task\ntitle: Paint\neffort: 3\nsize: large\n---\n",
};
const AFTER = type("task", "To do", "  deadline: {type: date, nullable: true}\n  size: {type: integer, nullable: true}\n  state: {type: text}\n");
const OPERATIONS: MigrationOperation[] = [
  { op: "rename_field", note_type: "task", from: "due", to: "deadline" },
  { op: "remove_field", note_type: "task", field: "effort" },
  { op: "retype_field", note_type: "task", field: "size", from_type: "text", to_type: "integer" },
  { op: "add_field", note_type: "task", field: "state" },
  { op: "change_storage", note_type: "task" },
].map((operation) => ({ ...operation, version: "2.0.0" }));
/** The one note of `task`, before and after the type gets other fields. */
function one(was: string, is: string, operations: Array<Record<string, unknown>>, note: string, answers: Engine.Migration["answers"] = {}) {
  const at = (fields: string) => ({
    "typedmark.md": BEFORE["typedmark.md"]!,
    ".typedmark/schemas/task.md": type("task", "Tasks", fields),
    "Tasks/Call.md": `---\nnote_type: task\ntitle: Call\n${note}---\n`,
  });
  const [before, after] = [at(was), at(is)];
  const done = migrate(
    before,
    after,
    operations.map((operation) => ({ op: "", note_type: "task", version: "2.0.0", ...operation })),
    answers,
  );
  const { content, open, applied } = done.notes[0]!;
  return { text: content.slice("---\nnote_type: task\ntitle: Call\n".length, -"---\n".length), open, applied: applied.map(({ op }) => op), ...done };
}

const filesOf = (texts: Record<string, string>) => new engine.MemoryFiles(Object.entries(texts).map(([path, text]) => [path, bytesOf(text)] as const));
const migrated = (answers: Engine.Migration["answers"]) => migrate(BEFORE, { ...BEFORE, ".typedmark/schemas/task.md": AFTER }, OPERATIONS, answers);
function migrate(old: Record<string, string>, changed: Record<string, string>, operations: MigrationOperation[], answers: Engine.Migration["answers"]) {
  const before = engine.readModel(filesOf(old), registry);
  const after = engine.readModel(filesOf(changed), registry);
  const reach = engine.reachedTypes(operations, before, after, new Set(), engine.propertySetFields(after), true);
  const targets = new Map(after.notes.map((note) => [note.path, note]));
  const notes = before.notes.map((note) => ({
    path: note.path,
    ...engine.migrateNote(old[note.path]!, note, targets.get(note.path), { before, after, reach, inherits: true, answers }),
  }));
  const files = filesOf({ ...changed, ...Object.fromEntries(notes.map(({ path, content }) => [path, content])) });
  return { before, notes, files };
}

test("what a migration cannot decide is data, and the rest of the note changes all the same", () => {
  const { notes } = migrated({});
  const note = { type: "task", path: "Tasks/Paint.md" };
  const expected: OpenPoint[] = [
    { kind: "removed_value", rule: "ME-4", field: "effort", version: "2.0.0", owner: undefined, ...note },
    { kind: "incompatible_value", rule: "ME-17", field: "size", from: "text", to: "integer", problem: expect.any(String) as never, owner: undefined, ...note },
    { kind: "missing_value", rule: "MN-306", field: "state", owner: undefined, ...note },
  ];
  expect(notes.find(({ path }) => path === note.path)!.open).toEqual(expected);
  const call = notes.find(({ path }) => path === "Tasks/Call.md")!;
  expect(call.content).toContain("deadline: 2027-01-31 # soon\n");
  expect(call.applied.map(({ op }) => op)).toEqual(["rename_field"]);
  expect(call.open.map(({ kind }) => kind)).toEqual(["missing_value"]);
  expect(notes.find(({ path }) => path === "Projects/House.md")).toEqual({
    path: "Projects/House.md",
    content: BEFORE["Projects/House.md"]!,
    applied: [],
    open: [],
  });
});

test("answers settle the open points, and the new places are a plan with the links that follow", () => {
  const { before, notes, files } = migrated({ drop: ["task.effort", "task.size"], values: { "task.state": "open" } });
  expect(notes.flatMap(({ open }) => open)).toEqual([]);
  expect(notes.find(({ path }) => path === "Tasks/Paint.md")!.content).toBe("---\nnote_type: task\ntitle: Paint\nsize: null\nstate: open\n---\n");
  const texts = () => Object.fromEntries(["Projects/House.md", "Tasks/Call.md"].map((path) => [path, textOf(files.read(path))]));
  const kept = texts();
  const { open, edit } = engine.refile(
    { files, registry, notes: new engine.NoteCache(), ignoresCase: false, windows: false, folder: "" },
    before,
    engine.readModel(files, registry),
  );
  expect(open).toEqual([]);
  expect(edit!.moves.sort((left, right) => (left.from < right.from ? -1 : 1))).toEqual([
    { from: "Tasks/Call.md", to: "To do/Call.md" },
    { from: "Tasks/Paint.md", to: "To do/Paint.md" },
  ]);
  expect(edit!.files.find(({ path }) => path === "Projects/House.md")!.content).toContain("[[To do/Call]]");
  // Nothing is written.
  expect(texts()).toEqual(kept);
  expect(files.exists("To do")).toBe(false);
});

describe("a question is about the change alone", () => {
  const AREA = "  area: {type: text}\n";
  const asked = (is: string, operations: Array<Record<string, unknown>>, note: string, was = AREA) =>
    one(was, is, operations, note).open.map((point) => [point.kind, "field" in point ? point.field : undefined]);
  const more = { op: "add_field", field: "more" };
  const MORE = "  more: {type: text, nullable: true}\n";

  test("an old null in another field is not asked about", () => {
    expect(asked(AREA + MORE, [more], "area: null\n")).toEqual([]);
    expect(asked(`  area: {type: text, description: Where.}\n${MORE}`, [more], "area: null\n")).toEqual([]);
    expect(one(AREA, AREA + MORE, [more], "area: null\n").text).toBe("area: null\nmore: null\n");
  });

  test("a null is asked about when an operation reaches its field, or the field has another definition", () => {
    const area = [["null_value", "area"]];
    const open = "  area: {type: text, nullable: true}\n";
    expect(asked(AREA, [], "area: null\n", open)).toEqual(area);
    expect(asked(AREA, [{ op: "change_field", field: "area" }], "area: null\n")).toEqual(area);
    expect(asked("  place: {type: text}\n", [{ op: "rename_field", from: "area", to: "place" }], "area: null\n")).toEqual([["null_value", "place"]]);
    expect(asked(AREA, [{ op: "add_field", field: "area" }], "area: null\n", "")).toEqual(area);
    // The name that an operation took away can come back with another meaning.
    const swap = [
      { op: "rename_field", from: "area", to: "place" },
      { op: "remove_field", field: "place" },
      { op: "add_field", field: "area" },
    ];
    expect(asked(AREA, swap, "area: null\n")).toEqual([["missing_value", "area"]]);
  });

  test("tags that are no list are asked about only when a tag becomes mandatory", () => {
    const tagged = (tag: string) => `---\n${LINE}name: mine\ndescription: M.\n${tag}---\n`;
    const files = (tag: string, fields: string) => ({
      "typedmark.md": tagged(tag),
      ".typedmark/schemas/task.md": type("task", "Tasks", fields),
      "Tasks/Call.md": "---\nnote_type: task\ntitle: Call\ntags: home\n---\n",
    });
    const points = (tag: string) =>
      migrate(files("mandatory_tags: [own]\n", ""), files(tag, MORE), [{ note_type: "task", version: "2.0.0", ...more }], {}).notes[0]!.open.map(
        ({ kind }) => kind,
      );
    expect(points("mandatory_tags: [own]\n")).toEqual([]);
    expect(points("mandatory_tags: [own, new]\n")).toEqual(["tags"]);
  });
});

describe("the differences between two inventories", () => {
  const inventory = (given: Partial<Inventory> = {}): Inventory => ({
    schemas: new Map(),
    types: new Map(),
    templates: new Map(),
    keyed: { view: new Map(), dataset: new Map(), automation: new Map() },
    ...given,
  });
  const text = { type: "text" };
  test("each one has the name of the operation that records it", () => {
    const before = inventory({
      schemas: new Map([["task", { label: "Task", icon: "a", storage: { folder_pattern: "Tasks" }, headings: {}, aliases: [] }]]),
      types: new Map([
        ["old", new Map()],
        [
          "task",
          new Map<string, Record<string, unknown>>(Object.entries({ gone: text, kind: text, state: text, parts: { type: "object", fields: { a: text } } })),
        ],
      ]),
      templates: new Map([["task", "one"]]),
      keyed: { view: new Map([["all", { type: "task" }]]), dataset: new Map([["left", {}]]), automation: new Map() },
    });
    const after = inventory({
      schemas: new Map([["task", { label: "To do", icon: "b", storage: { folder_pattern: "To do" }, headings: { required_h2: ["Goal"] }, aliases: ["t"] }]]),
      types: new Map([
        [
          "task",
          new Map<string, Record<string, unknown>>(
            Object.entries({
              kind: { type: "integer" },
              state: { ...text, nullable: true, description: "New." },
              parts: { type: "object", fields: { b: text } },
              fresh: text,
            }),
          ),
        ],
        ["idea", new Map([["title", text]])],
      ]),
      templates: new Map([["task", "two"]]),
      keyed: { view: new Map([["all", { type: "idea" }]]), dataset: new Map(), automation: new Map([["come", {}]]) },
    });
    const task = { note_type: "task" };
    expect(engine.compareInventories(before, after)).toEqual([
      { op: "add_note_type", note_type: "idea" },
      { op: "remove_note_type", note_type: "old" },
      { op: "add_field", ...task, field: "fresh" },
      { op: "remove_field", ...task, field: "gone" },
      { op: "retype_field", ...task, field: "kind", from_type: "text", to_type: "integer" },
      { op: "change_field", ...task, field: "state" },
      { op: "change_nested_fields", ...task, field: "parts" },
      { op: "change_storage", ...task, key: "storage" },
      { op: "change_headings", ...task, key: "headings" },
      { op: "change_note_type", ...task, key: "aliases" },
      { op: "change_template", ...task },
      { op: "change_view", name: "all" },
      { op: "remove_dataset", name: "left" },
      { op: "add_automation", name: "come" },
    ]);
  });

  test("descriptions alone are none, and a definition that is not known gives none", () => {
    const fields = (definition: Record<string, unknown> | undefined) => inventory({ types: new Map([["task", new Map([["state", definition]])]]) });
    expect(engine.compareInventories(fields({ ...text, description: "Old." }), fields({ ...text, description: "New.", x_color: "red" }))).toEqual([]);
    expect(engine.compareInventories(fields(undefined), fields(text))).toEqual([]);
  });

  test("a set or an ordered map in a definition counts with what is in it", () => {
    const fields = (default_value: unknown) => inventory({ types: new Map([["task", new Map([["state", { type: "any", default_value }]])]]) });
    const change = [{ op: "change_field", note_type: "task", field: "state" }];
    expect(engine.compareInventories(fields(new Set(["a"])), fields(new Set(["b"])))).toEqual(change as never);
    expect(engine.compareInventories(fields(new Map([["a", 1]])), fields(new Map([["a", 2]])))).toEqual(change as never);
    expect(engine.compareInventories(fields(new Set(["a"])), fields(new Set(["a"])))).toEqual([]);
  });
});
