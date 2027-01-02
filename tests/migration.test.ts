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
function one(was: string, is: string, operations: Array<Record<string, unknown>>, note: string, answers: Engine.Migration["answers"] = {}, config = "") {
  const at = (fields: string) => ({
    "typedmark.md": BEFORE["typedmark.md"]!.replace("name:", `${config}extensions: {"typedmark:expressions": 0.1.0}\nname:`),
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
  return { text: content.slice("---\nnote_type: task\ntitle: Call\n".length, -"---\n".length), open, applied: applied.map(({ op }) => op) };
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

describe("derived values are made after all operations (FDR-233, FDR-298)", () => {
  const CODE = "  code: {type: text, nullable: true}\n";
  const DUE = "  due: {type: date, nullable: true}\n";
  const SLUG = '  slug: {type: text, computed: "${lowercase(title)}-${code}"}\n';
  const YEAR = "  year: {type: integer, from_date: {field: due, part: YYYY}, nullable: true}\n";
  const add = (field: string) => ({ op: "add_field", field });
  const change = (field: string) => ({ op: "change_field", field });
  const rename = (from: string, to: string) => ({ op: "rename_field", from, to });
  const WARN = "validation_defaults: {invalid_field_value: warn}\n";
  const point = (kind: string, field: string, more: Record<string, unknown>) => ({ kind, field, type: "task", path: "Tasks/Call.md", ...more });
  const derived = (more: Record<string, unknown> = {}) => point("derived_value", "slug", { rule: "FDR-232", problem: expect.any(String), ...more });

  test("a new one is added with the values that the note has in the end", () => {
    const base = CODE + DUE;
    expect(one(base, base + SLUG + YEAR, [add("slug"), add("year")], "code: a1\ndue: 2027-03-04\n")).toMatchObject({
      text: "code: a1\ndue: 2027-03-04\nslug: call-a1\nyear: 2027\n",
      applied: ["add_field", "add_field"],
      open: [],
    });
    // The source is renamed later in the history, is new itself, or is derived from a date.
    const kode = (text: string) => text.replaceAll("code", "kode");
    expect(one(CODE, kode(CODE + SLUG), [add("slug"), rename("code", "kode")], "code: a1\n").text).toBe("kode: a1\nslug: call-a1\n");
    const kind = "  kind: {type: text, default_value: big}\n";
    const reads = (field: string) => SLUG.replace("${code}", `\${${field}}`);
    expect(one("", reads("kind") + kind, [add("slug"), add("kind")], "").text).toBe("slug: call-big\nkind: big\n");
    const quarter = "  quarter: {type: text, from_date: {field: due, part: Q}}\n";
    expect(one(DUE, DUE + reads("quarter") + quarter, [add("slug"), add("quarter")], "due: 2027-03-04\n").text).toBe(
      'due: 2027-03-04\nslug: call-1\nquarter: "1"\n',
    );
    expect(one("", reads("note_type"), [add("slug")], "").text).toBe("slug: call-task\n");
  });

  test("the zone of the collection decides the day of an instant", () => {
    const at = "  at: {type: datetime, nullable: true}\n";
    const day = "  day: {type: integer, from_date: {field: at, part: DD}, nullable: true}\n";
    const note = "at: 2027-03-04T20:00:00Z\n";
    expect(one(at, at + day, [add("day")], note, {}, "timezone: Pacific/Auckland\n").text).toBe(`${note}day: 5\n`);
    expect(one(at, at + day, [add("day")], note).text).toBe(`${note}day: 4\n`);
  });

  test("without a source, a date part is null, and one that cannot be null is asked about", () => {
    expect(one(DUE, DUE + YEAR, [add("year")], "")).toMatchObject({ text: "year: null\n", applied: ["add_field"], open: [] });
    const strict = YEAR.replace(", nullable: true", "");
    expect(one(DUE, DUE + strict, [add("year")], "")).toMatchObject({
      text: "",
      applied: [],
      open: [point("derived_value", "year", { rule: "MN-306", problem: "due has no value" })],
    });
    // A source with a value that is no date gives no result (FDR-299).
    expect(one(DUE, DUE + strict, [add("year")], "due: soon\n", {}, WARN).open).toEqual([
      point("derived_value", "year", { rule: "MN-306", problem: "due has no valid value" }) as never,
    ]);
    expect(one(DUE, DUE + YEAR, [add("year")], "due: soon\nyear: 1999\n", {}, WARN)).toMatchObject({ text: "due: soon\nyear: 1999\n", open: [] });
  });

  test("an expression without a result is asked about, and only once when its source is open too", () => {
    expect(one(CODE, CODE + SLUG, [add("slug")], "").open).toEqual([derived() as never]);
    const kind = "  kind: {type: text}\n";
    const slug = SLUG.replace("code", "kind");
    expect(one("", kind + slug, [add("kind"), add("slug")], "").open.map((open) => "field" in open && open.field)).toEqual(["kind"]);
    expect(one("", kind + slug, [add("kind"), add("slug")], "", { values: { "task.kind": "k" } }).text).toBe("kind: k\nslug: call-k\n");
    // What had no result before is no question of this change.
    const more = "  more: {type: text, nullable: true}\n";
    expect(one(CODE + SLUG, CODE + SLUG + more, [add("more")], "").open).toEqual([]);
    // A result that the field does not accept.
    const short = SLUG.replace("text,", "text, regex: '[a-z]+',");
    expect(one(CODE, CODE + short, [add("slug")], "code: a1\n").open).toEqual([derived({ rule: "FDR-235" }) as never]);
  });

  test("where such a finding is a warning, nothing is asked", () => {
    const free = SLUG.replace('"}', '", nullable: true}');
    expect(one(CODE, CODE + free, [add("slug")], "", {}, WARN)).toMatchObject({ text: "", open: [] });
    // A field that needs a value is missing then, and that is an error of its own.
    expect(one(CODE, CODE + SLUG, [add("slug")], "", {}, WARN).open).toEqual([derived() as never]);
    expect(one(CODE, CODE + SLUG, [add("slug")], "slug: own\n", {}, WARN)).toMatchObject({ text: "slug: own\n", open: [] });
    const missing = WARN.replace("}", ", missing_declared_field: warn}");
    expect(one(CODE, CODE + SLUG, [add("slug")], "", {}, missing)).toMatchObject({ text: "", open: [] });
    const short = SLUG.replace("text,", "text, regex: '[a-z]+',");
    expect(one(CODE, CODE + short, [add("slug")], "code: a1\n", {}, WARN)).toMatchObject({ text: "code: a1\nslug: call-a1\n", open: [] });
  });

  test("a value that somebody typed goes only with a yes, and one that was derived is made again", () => {
    const plain = "  year: {type: integer, nullable: true}\n";
    const typed = "due: 2027-03-04\n# mine\nyear: 1999 # old\n";
    const asks = [point("derived_over_value", "year", { rule: "ME-15", becomes: 2027, owner: undefined }) as never];
    const yes = { drop: ["task.year"] };
    const replaced = { text: "due: 2027-03-04\n# mine\nyear: 2027 # old\n", open: [] };
    // The field becomes derived, also with another type, or the note has an undeclared value under the new name.
    for (const [was, operation] of [
      [plain, change("year")],
      [plain.replace("integer", "number"), { op: "retype_field", field: "year", from_type: "number", to_type: "integer" }],
      ["", add("year")],
    ] as const) {
      expect(one(DUE + was, DUE + YEAR, [operation], typed)).toMatchObject({ text: typed, applied: expect.not.arrayContaining(["change_field"]), open: asks });
      expect(one(DUE + was, DUE + YEAR, [operation], typed, yes)).toMatchObject(replaced);
      // The derived value itself, null, and nothing are no loss.
      expect(one(DUE + was, DUE + YEAR, [operation], "due: 2027-03-04\nyear: 2027\n").open).toEqual([]);
      for (const none of ["year: null\n", ""])
        expect(one(DUE + was, DUE + YEAR, [operation], `due: 2027-03-04\n${none}`)).toMatchObject({ text: "due: 2027-03-04\nyear: 2027\n", open: [] });
    }
    // Without a date, null would take its place.
    expect(one(DUE + plain, DUE + YEAR, [change("year")], "year: 1999\n").open).toMatchObject([{ kind: "derived_over_value", becomes: null }]);
    expect(one(DUE + YEAR.replace("YYYY", "MM"), DUE + YEAR, [change("year")], "due: 2027-03-04\nyear: 3 # old\n")).toMatchObject({
      text: "due: 2027-03-04\nyear: 2027 # old\n",
      applied: ["change_field"],
      open: [],
    });
    expect(one(DUE + YEAR.replace("integer", "text"), DUE + YEAR, [{ op: "retype_field", field: "year" }], 'due: 2027-03-04\nyear: "2027"\n')).toMatchObject({
      text: "due: 2027-03-04\nyear: 2027\n",
      applied: ["retype_field"],
      open: [],
    });
    // The operation counts also where the value is new.
    expect(one(DUE + YEAR.replace("integer", "text"), DUE + YEAR, [{ op: "retype_field", field: "year" }], "due: 2027-03-04\n").applied).toEqual([
      "retype_field",
    ]);
    // No operation adds the field, so a note without a date stays as it is.
    expect(one(DUE + YEAR.replace("YYYY", "MM"), DUE + YEAR, [change("year")], "")).toMatchObject({ text: "", applied: [], open: [] });
    // A value that was not the derived one before was typed too.
    const wrong = one(CODE + SLUG, CODE + SLUG.replace("-$", "_$"), [change("slug")], "code: a1\nslug: mine\n", {}, WARN);
    expect(wrong).toMatchObject({ text: "code: a1\nslug: mine\n", open: [{ kind: "derived_over_value", becomes: "call_a1" }] });
  });

  test("a derived field keeps to its name, and follows each source that changes", () => {
    expect(one(CODE + SLUG, CODE + SLUG.replace("slug", "handle"), [rename("slug", "handle")], "code: a1\nslug: call-a1\n")).toMatchObject({
      text: "code: a1\nhandle: call-a1\n",
      open: [],
    });
    const renamed = SLUG.replace("slug", "handle").replace("-$", "_$");
    expect(one(CODE + SLUG, CODE + renamed, [rename("slug", "handle"), change("handle")], "code: a1\nslug: call-a1\n")).toMatchObject({
      text: "code: a1\nhandle: call_a1\n",
      open: [],
    });
    const kind = (value: string) => `  kind: {type: text, default_value: ${value}}\n`;
    const slug = SLUG.replace("code", "kind");
    expect(one(kind("big") + slug, kind("small") + slug, [change("kind")], "slug: call-big\n")).toMatchObject({ text: "slug: call-small\n", open: [] });
    // One that had a result, and has none any more.
    expect(
      one(CODE + SLUG, CODE.replace("text", "date") + YEAR.replace("due", "code"), [{ op: "remove_field", field: "slug" }], "slug: call\n").open,
    ).not.toEqual([]);
    const gone = one(kind("big") + slug, CODE.replace("code", "kind") + slug, [change("kind")], "slug: call-big\n");
    expect(gone).toMatchObject({ text: "slug: call-big\n", open: [derived()] });
  });

  test("a name that comes again is another field, and its old derived value is none of the new one", () => {
    const again = [{ op: "remove_field", field: "slug" }, rename("code", "slug")];
    const slug = '  slug: {type: text, computed: "${title}"}\n';
    expect(one(CODE + SLUG, slug, [{ op: "remove_field", field: "slug" }, add("slug")], "code: null\n").open).toEqual([]);
    expect(one(CODE + SLUG, slug, again, "code: call-x\nslug: call-call-x\n", { drop: ["task.slug"] }).text).toBe("slug: Call\n");
    // The old field had the same text, which is no reason to take the new one for a derived value.
    const copy = '  slug: {type: text, computed: "${code}", nullable: true}\n';
    const asks = [{ kind: "derived_over_value", field: "slug", becomes: "Call" }];
    expect(one(CODE + copy, slug, again, "code: a1\n").open).toMatchObject(asks);
    const apart = slug + copy.replace("slug", "handle").replace("${code}", "${title}!");
    expect(one(CODE + copy, apart, [rename("slug", "handle"), rename("code", "slug")], "code: a1\n").open).toMatchObject(asks);
  });

  test("a note that changes gets each derived value, and another one keeps what it has (FDR-233, MN-304)", () => {
    const slug = SLUG.replace('"}', '", nullable: true}');
    const more = "  more: {type: text, nullable: true}\n";
    expect(one(CODE + slug, CODE + slug + more, [add("more")], "code: a1\n").text).toBe("code: a1\nslug: call-a1\nmore: null\n");
    expect(one(CODE + slug, CODE + slug, [], "code: a1\n").text).toBe("code: a1\n");
    // A value that was wrong before is no question of this change, also in a note that changes.
    expect(one(CODE + slug, CODE + slug + more, [add("more")], "code: a1\nslug: mine\n", {}, WARN)).toMatchObject({
      text: "code: a1\nslug: mine\nmore: null\n",
      open: [],
    });
  });

  test("an answer for a derived field counts only when it is the derived value", () => {
    const answer = (year: number) => one(DUE, DUE + YEAR, [add("year")], "due: 2027-03-04\n", { values: { "task.year": year } });
    expect(answer(2026).open).toEqual([point("derived_answer", "year", { rule: "FDR-298", owner: undefined, problem: expect.any(String) }) as never]);
    expect(answer(2027)).toMatchObject({ text: "due: 2027-03-04\nyear: 2027\n", open: [] });
  });
});

test("each note without a place is named once, and nothing else before each one has a place", () => {
  const LINK = "  up: {type: link, format: note_link, targets: [task], nullable: true}\n  code: {type: text, nullable: true}\n";
  const stored = (folder: string) => type("task", "Tasks", LINK).replace("folder_pattern: Tasks", `folder_pattern: "${folder}"`);
  const places = (folder: string, notes: Record<string, string>) => {
    const text = (title: string, more: string) => `---\nnote_type: task\ntitle: ${title}\n${more}---\n`;
    const tasks = Object.fromEntries(Object.entries(notes).map(([title, more]) => [`Tasks/${title}.md`, text(title, more)]));
    const old = { "typedmark.md": BEFORE["typedmark.md"]!, ".typedmark/schemas/task.md": stored("Tasks"), ...tasks };
    const files = filesOf({ ...old, ".typedmark/schemas/task.md": stored(folder) });
    const reading = { files, registry, notes: new engine.NoteCache(), ignoresCase: false, windows: false, folder: "" };
    const { open } = engine.refile(reading, engine.readModel(filesOf(old), registry), engine.readModel(files, registry));
    return open.map((point) => [point.kind, "path" in point ? point.path : undefined]).sort();
  };
  const missing = [
    ["place", "Tasks/A.md"],
    ["place", "Tasks/B.md"],
  ];
  expect(places("Tasks/{code}", { A: "", B: "", C: "code: c\n" })).toEqual(missing);
  // A note that gets another place in the first round brings a second one.
  expect(places("{up:folder}/Sub", { A: "", B: "", C: 'up: "[[A]]"\n', D: 'up: "[[C]]"\n' })).toEqual(missing);
  expect(places("{up:folder}/Sub", { A: "", B: "", C: 'up: "[[D]]"\n', D: 'up: "[[C]]"\n' })).toEqual([...missing, ["unsettled", undefined]]);
  expect(places("tasks/{code}", { A: "code: a\n", B: "code: .\n" })).toEqual([["place", "Tasks/B.md"]]);
});

test("a type that comes from a mapping can be read by an expression", () => {
  const files = (fields: string) => ({
    "typedmark.md": BEFORE["typedmark.md"]!.replace(
      "name:",
      'note_type_mappings:\n  - {kind: folder, folder: Tasks/, note_type: task}\nextensions: {"typedmark:expressions": 0.1.0}\nname:',
    ),
    ".typedmark/schemas/task.md": type("task", "Tasks", fields),
    "Tasks/Call.md": "---\ntitle: Call\n---\n",
  });
  const operation = { op: "add_field", note_type: "task", field: "kind", version: "2.0.0" };
  const { notes } = migrate(files(""), files('  kind: {type: text, computed: "${note_type}"}\n'), [operation], {});
  expect(notes[0]).toMatchObject({ content: "---\ntitle: Call\nkind: task\n---\n", open: [] });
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
