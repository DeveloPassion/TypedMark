import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { applyEdit, applyRetype } from "../src/folder-writes";
import { validateCollection, readingOf } from "../src/folder";
import { planEdit, type EditRequest } from "../src/edits";
import { planRetype } from "../src/retype";

const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
const runtime = { instant: () => "2026-12-27T10:00:00Z", uuid: () => "00000000-0000-4000-8000-000000000000" };
const NOW = "2026-12-27T10:00:00+00:00";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const schema = (description: string, rest: string) => `---\nspecification_version: 0.3.0\ndescription: ${description}\n${rest}---\n`;
const TASK = schema(
  "Task.",
  `storage: {folder_pattern: Tasks, note_name_pattern: "{title}"}
relationships:
  belongs_to: {allowed_note_types: {project: {}}}
  related_to: {allowed_note_types: {}}
frontmatter:
  code: {type: text, immutable: true, nullable: true}
  place: {type: object, nullable: true, fields: {box: {type: text, immutable: true}, shelf: {type: text}}}
  changed_on: {type: date, generated: now_on_write, nullable: true}
  project: {type: link, format: note_link, targets: [project], relationship_kind: belongs_to, inverse: tasks, nullable: true}
`,
);
const EVENT = schema(
  "Event.",
  `storage: {folder_pattern: Events, note_name_pattern: "{title}"}
frontmatter:
  due: {type: date, nullable: true}
  due_year: {type: integer, from_date: {field: due, part: YYYY}, nullable: true}
  first: {type: text}
  loud: {type: text, computed: "\${uppercase(first)}!"}
  changed_on: {type: date, generated: now_on_write, nullable: true}
`,
);
const PROJECT = schema(
  "Project.",
  `storage: {folder_pattern: Projects, note_name_pattern: "{title}"}
relationships:
  belongs_to: {allowed_note_types: {}}
  related_to: {allowed_note_types: {}}
  contains: {allowed_note_types: {task: {}}}
frontmatter:
  tasks: {type: list, items: {type: link, format: note_link, targets: [task]}, relationship_kind: contains, inverse: project, default_value: []}
`,
);

function collection(notes: Record<string, string>, schemas: Record<string, string> = {}, config = "") {
  const folder = mkdtempSync(join(tmpdir(), "typedmark-values-"));
  roots.push(folder);
  const root = join(folder, "My notes");
  const files = {
    "typedmark.md":
      "---\nspecification_version: 0.3.0\nname: values\ndescription: Values that a writer completes.\nextensions: {typedmark:authoring: 0.1.0, typedmark:expressions: 0.1.0, typedmark:archive-markers: 0.1.0}\n" +
      config +
      "---\n",
    ".typedmark/schemas/task.md": TASK,
    ".typedmark/schemas/project.md": PROJECT,
    ".typedmark/schemas/event.md": EVENT,
    ...Object.fromEntries(Object.entries(schemas).map(([name, text]) => [`.typedmark/schemas/${name}.md`, text])),
    ...notes,
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const note = (type: string, ...lines: string[]) => `---\n${[`note_type: ${type}`, ...lines].join("\n")}\n---\nText.\n`;
const read = (root: string, path: string) => readFileSync(join(root, path), "utf8");
const errors = (root: string) => validateCollection({ collectionRoot: root, schemaDirectory }).results.map(({ rule_id, path }) => `${rule_id} ${path}`);
function edit(root: string, request: EditRequest) {
  const plan = planEdit(readingOf(root, schemaDirectory), { runtime, ...request });
  if (!plan.unresolved.length) applyEdit(root, plan);
  return plan;
}
const rules = (plan: { unresolved: Array<{ rule: string }> }) => plan.unresolved.map(({ rule }) => rule);

test("a write refreshes updated_at, and a write without a change leaves it (MN-303, MN-304)", () => {
  const old = note("task", "title: One", "description: a", "changed_on: 2026-01-01", "updated_at: 2026-01-01T00:00:00Z");
  const root = collection({ "Tasks/One.md": old });
  expect(errors(root)).toEqual([]);
  expect(edit(root, { path: "Tasks/One.md", set: { description: "a" } }).files).toEqual([]);
  expect(read(root, "Tasks/One.md")).toBe(old);
  const plan = edit(root, { path: "Tasks/One.md", set: { description: "b" } });
  expect(plan.completed).toEqual([{ path: "Tasks/One.md", fields: ["changed_on", "updated_at"] }]);
  expect(read(root, "Tasks/One.md")).toBe(note("task", "title: One", "description: b", "changed_on: 2026-12-27", `updated_at: ${NOW}`));
  expect(errors(root)).toEqual([]);
});

test("an absent updated_at and an explicit null stay, and a declared field is added (MN-303, MN-305, FDR-69)", () => {
  const root = collection({
    "Tasks/One.md": note("task", "title: One"),
    "Tasks/Two.md": note("task", "title: Two", "changed_on: null", "updated_at: null"),
  });
  edit(root, { path: "Tasks/One.md", set: { description: "b" } });
  expect(read(root, "Tasks/One.md")).toBe(note("task", "title: One", "description: b", "changed_on: 2026-12-27"));
  edit(root, { path: "Tasks/Two.md", set: { description: "b" } });
  expect(read(root, "Tasks/Two.md")).toBe(note("task", "title: Two", "description: b", "changed_on: null", "updated_at: null"));
});

test("a value of updated_at that the person gives is written as it is", () => {
  const root = collection({ "Tasks/One.md": note("task", "title: One", "updated_at: 2026-01-01T00:00:00Z") });
  edit(root, { path: "Tasks/One.md", set: { updated_at: "2026-02-02T00:00:00Z" } });
  expect(read(root, "Tasks/One.md")).toContain("updated_at: 2026-02-02T00:00:00Z\n");
});

test("derived fields follow the fields that they come from (FDR-233, FDR-297, FDR-298)", () => {
  const root = collection({ "Events/One.md": note("event", "title: One", "due: 2026-05-01", "due_year: 2026", "first: a", "loud: A!", "changed_on: null") });
  expect(errors(root)).toEqual([]);
  const plan = edit(root, { path: "Events/One.md", set: { due: "2027-05-01", first: "b" } });
  expect(plan.completed).toEqual([{ path: "Events/One.md", fields: ["due_year", "loud"] }]);
  expect(read(root, "Events/One.md")).toBe(note("event", "title: One", "due: 2027-05-01", "due_year: 2027", "first: b", "loud: B!", "changed_on: null"));
  expect(errors(root)).toEqual([]);
  edit(root, { path: "Events/One.md", set: { due: undefined } });
  expect(read(root, "Events/One.md")).toContain("title: One\ndue_year: null\n");
});

test("a derived field takes no other value (FDR-233, FDR-298)", () => {
  const root = collection({ "Events/One.md": note("event", "title: One", "due: 2026-05-01", "due_year: 2026", "first: a", "loud: A!") });
  const path = "Events/One.md";
  expect(rules(edit(root, { path, set: { due_year: 2030 } }))).toEqual(["FDR-298"]);
  expect(rules(edit(root, { path, set: { due_year: undefined } }))).toEqual(["FDR-298"]);
  expect(rules(edit(root, { path, set: { loud: "Other" } }))).toEqual(["FDR-233"]);
  expect(rules(edit(root, { path, set: { due: "2030-05-01", due_year: 2030 } }))).toEqual([]);
  // A form can send each value back.
  expect(rules(edit(root, { path, set: { due: "2031-05-01", due_year: 2030, first: "a" } }))).toEqual([]);
  expect(errors(root)).toEqual([]);
});

test("a derived field follows a title that comes from the name of the note (NTS-192, FDR-233)", () => {
  const named = schema(
    "Named.",
    `storage: {folder_pattern: Named}\nfrontmatter:\n  title: {type: text, nullable: true}\n  loud: {type: text, computed: "\${uppercase(title)}"}\n`,
  );
  const root = collection({ "Named/one.md": note("named", "loud: ONE") }, { named });
  expect(errors(root)).toEqual([]);
  edit(root, { path: "Named/one.md", renameTo: "Named/two.md" });
  expect(read(root, "Named/two.md")).toBe(note("named", "loud: TWO"));
  expect(errors(root)).toEqual([]);
});

test("an immutable value stays, and an empty one can get its value (FDR-98, FDR-102, FDR-103, MN-302)", () => {
  const root = collection({
    "Tasks/One.md": note("task", "title: One", "id: one", "code: A1", "place: {box: B, shelf: S}", "created_at: 2026-01-01T00:00:00Z"),
    "Tasks/Two.md": note("task", "title: Two", "code: null"),
  });
  const old = read(root, "Tasks/One.md");
  const path = "Tasks/One.md";
  expect(rules(edit(root, { path, set: { code: "B2" } }))).toEqual(["FDR-98"]);
  expect(rules(edit(root, { path, set: { code: undefined } }))).toEqual(["FDR-98"]);
  expect(rules(edit(root, { path, set: { code: null } }))).toEqual(["FDR-98"]);
  expect(rules(edit(root, { path, set: { id: "other" } }))).toEqual(["FDR-102"]);
  expect(rules(edit(root, { path, set: { created_at: "2026-02-01T00:00:00Z" } }))).toEqual(["MN-302"]);
  expect(rules(edit(root, { path, set: { place: { box: "C", shelf: "S" } } }))).toEqual(["FDR-98"]);
  expect(rules(edit(root, { path, set: { place: { shelf: "S" } } }))).toEqual(["FDR-98"]);
  expect(read(root, path)).toBe(old);
  expect(rules(edit(root, { path, set: { code: "A1", place: { box: "B", shelf: "T" } } }))).toEqual([]);
  expect(rules(edit(root, { path: "Tasks/Two.md", set: { code: "A2", id: "two" } }))).toEqual([]);
  expect(errors(root)).toEqual([]);
});

test("the other side of a relationship is a write too (MN-303, FDR-98)", () => {
  const notes = {
    "Tasks/One.md": note("task", "title: One", "changed_on: null"),
    "Projects/Launch.md": note("project", "title: Launch", "updated_at: 2026-01-01T00:00:00Z"),
    "Projects/Other.md": note("project", "title: Other", "updated_at: 2026-01-01T00:00:00Z"),
  };
  const root = collection(notes);
  edit(root, { path: "Tasks/One.md", set: { project: "[[Launch]]" } });
  expect(read(root, "Projects/Launch.md")).toContain(`updated_at: ${NOW}\n`);
  expect(read(root, "Projects/Other.md")).toBe(notes["Projects/Other.md"]);
  expect(errors(root)).toEqual([]);
  const fixed = collection(
    { ...notes, "Projects/Launch.md": note("project", "title: Launch", "tasks: []") },
    { project: PROJECT.replace("inverse: project,", "inverse: project, immutable: true,") },
  );
  expect(rules(edit(fixed, { path: "Tasks/One.md", set: { project: "[[Launch]]" } }))).toEqual(["FDR-98"]);
});

test("a rename refreshes the renamed note and no note that links to it (MN-303, ER-7)", () => {
  const root = collection(
    {
      "Free/One.md": note("free", "updated_at: 2026-01-01T00:00:00Z"),
      "Free/Two.md": `---\nnote_type: free\nupdated_at: 2026-01-01T00:00:00Z\n---\n[[One]]\n`,
    },
    { free: schema("Free.", "storage: {folder_pattern: Free}\n") },
  );
  edit(root, { path: "Free/One.md", renameTo: "Free/Uno.md" });
  expect(read(root, "Free/Uno.md")).toContain(`updated_at: ${NOW}\n`);
  expect(read(root, "Free/Two.md")).toBe(`---\nnote_type: free\nupdated_at: 2026-01-01T00:00:00Z\n---\n[[Uno]]\n`);
});

test("only a change of a value that the storage reads files a note again (ER-12)", () => {
  const dated = schema("Dated.", `storage: {folder_pattern: "Dated/{day:YYYY}", archive: {folder_pattern: Archive}}\nfrontmatter:\n  day: {type: date}\n`);
  const root = collection({ "Wrong/One.md": note("dated", "day: 2026-05-01"), "Wrong/Two.md": note("dated", "day: 2026-05-01") }, { dated });
  expect(edit(root, { path: "Wrong/One.md", set: { description: "b" } }).moves).toEqual([]);
  expect(edit(root, { path: "Wrong/One.md", set: { day: "2026-05-01" } }).moves).toEqual([]);
  // The folder is the same for both days, but the note has to be in it now.
  expect(edit(root, { path: "Wrong/One.md", set: { day: "2026-06-01" } }).moves).toEqual([{ from: "Wrong/One.md", to: "Dated/2026/One.md" }]);
  expect(edit(root, { path: "Wrong/Two.md", set: { archived: true } }).moves).toEqual([{ from: "Wrong/Two.md", to: "Archive/Two.md" }]);
  expect(errors(root)).toEqual([]);
});

test("the plan names the canvases and bases that still have the old place of a note", () => {
  const root = collection(
    {
      "Free/One.md": note("free"),
      "Free/Uno.md": note("free"),
      "Boards/file.canvas": '{"nodes":[{"id":"1","type":"file","file":"Free/One.md"}]}',
      "Boards/vault.canvas": '{"nodes":[{"id":"1","type":"file","file":"My notes/Free/One.md"}]}',
      "Boards/link.canvas": '{"nodes":[{"id":"1","type":"text","text":"See [[One|the first]]"}]}',
      "Boards/escaped.canvas": '{"nodes":[{"id":"1","type":"file","file":"Free\\/One.md"}]}',
      "Boards/markdown.canvas": '{"nodes":[{"id":"1","type":"text","text":"See [one](../Free/One.md)"}]}',
      "Boards/bare.base": "filters:\n  or:\n    - '!(file.path == \"Free/One.md\")'\n",
      "Boards/status.base": 'filters: status == "one"\n',
      "Boards/name.base": 'filters: file.name == "One"\n',
      "Boards/else.canvas": '{"nodes":[{"id":"1","type":"file","file":"Old/Free/One.md"},{"id":"2","type":"file","file":"Not Free/One.md"}]}',
      "Boards/other.canvas": '{"nodes":[{"id":"1","type":"file","file":"Free/Someone.md"},{"id":"2","type":"text","text":"[[Uno]]"}]}',
      "Boards/list.base": 'filters: file.path == "Free/One.md"\n',
    },
    { free: schema("Free.", 'storage: {folder_pattern: "{area}"}\nfrontmatter:\n  area: {type: text, default_value: Free, nullable: false}\n') },
  );
  const plan = planEdit(readingOf(root, schemaDirectory), { path: "Free/One.md", renameTo: "Free/Dos.md" });
  expect(plan.unresolved).toEqual([]);
  expect(plan.notRewritten).toEqual([
    "Boards/bare.base",
    "Boards/escaped.canvas",
    "Boards/file.canvas",
    "Boards/link.canvas",
    "Boards/list.base",
    "Boards/markdown.canvas",
    "Boards/name.base",
    "Boards/vault.canvas",
  ]);
  // A name still reaches the note in its new folder.
  expect(planEdit(readingOf(root, schemaDirectory), { path: "Free/One.md", renameTo: "New/One.md" }).notRewritten).toEqual([
    "Boards/bare.base",
    "Boards/escaped.canvas",
    "Boards/file.canvas",
    "Boards/list.base",
    "Boards/markdown.canvas",
    "Boards/vault.canvas",
  ]);
  expect(planEdit(readingOf(root, schemaDirectory), { path: "Free/One.md", set: { description: "b" } }).notRewritten).toEqual([]);
});

test("a re-typing completes the same values and keeps an immutable one (MN-303, FDR-98, FDR-233)", () => {
  const other = schema("Free.", "storage: {folder_pattern: Free}\nfrontmatter:\n  due: {type: date, nullable: true}\n  first: {type: text}\n");
  const root = collection({ "Free/One.md": note("free", "due: 2026-05-01", "first: a", "id: one", "updated_at: 2026-01-01T00:00:00Z") }, { free: other });
  expect(planRetype(readingOf(root, schemaDirectory), "Free/One.md", "event", { runtime, values: { id: "two" } }).unresolved.map(({ rule }) => rule)).toEqual([
    "FDR-102",
  ]);
  const plan = planRetype(readingOf(root, schemaDirectory), "Free/One.md", "event", { runtime });
  expect(plan.unresolved).toEqual([]);
  applyRetype(root, plan);
  const text = read(root, "Events/One.md");
  for (const line of ["due_year: 2026", "loud: A!", "changed_on: 2026-12-27", `updated_at: ${NOW}`]) expect(text).toContain(`${line}\n`);
  expect(errors(root)).toEqual([]);
});

test("times come before date parts, and date parts before expressions, on both sides (FDR-231, FDR-298)", () => {
  const chain =
    '  changed_on: {type: date, generated: now_on_write, nullable: true}\n  year: {type: text, from_date: {field: changed_on, part: YYYY}, nullable: true}\n  label: {type: text, computed: "${year}!"}\n';
  const root = collection(
    {
      "Tasks/One.md": note("task", "title: One", "changed_on: null"),
      "Projects/Launch.md": note("project", "title: Launch", "changed_on: 2020-01-01", 'year: "2020"', "label: 2020!"),
    },
    { project: PROJECT.replace("frontmatter:\n", `frontmatter:\n${chain}`) },
  );
  expect(errors(root)).toEqual([]);
  expect(edit(root, { path: "Tasks/One.md", set: { project: "[[Launch]]" } }).completed).toEqual([
    { path: "Projects/Launch.md", fields: ["changed_on", "label", "year"] },
  ]);
  expect(read(root, "Projects/Launch.md")).toContain('changed_on: 2026-12-27\nyear: "2026"\nlabel: 2026!\n');
  expect(errors(root)).toEqual([]);
});

test("a time inside an object changes only its own text (ER-1, FDR-69)", () => {
  const log = schema(
    "Log.",
    "storage: {folder_pattern: Logs}\nfrontmatter:\n  meta: {type: object, fields: {serial: {type: any}, rate: {type: number}, at: {type: date, generated: now_on_write}}}\n",
  );
  const lines = ["meta: {serial: 12345678901234567890, rate: 1.50, at: 2020-01-01} # kept", "description: a"];
  const root = collection(
    { "Logs/One.md": note("log", ...lines), "Logs/Two.md": note("log", "meta: &m {serial: 1, rate: 1.5, at: 2020-01-01}", "description: a") },
    { log },
  );
  const plan = edit(root, { path: "Logs/One.md", set: { description: "b" } });
  expect(plan.completed).toEqual([{ path: "Logs/One.md", fields: ["meta.at"] }]);
  expect(read(root, "Logs/One.md")).toBe(note("log", "meta: {serial: 12345678901234567890, rate: 1.50, at: 2026-12-27} # kept", "description: b"));
  expect(edit(root, { path: "Logs/Two.md", set: { description: "b" } }).unresolved).toEqual([]);
  expect(read(root, "Logs/Two.md")).toContain("meta: &m {serial: 1, rate: 1.5, at: 2026-12-27}\n");
  // An object that a form sends back with its old time gets the new one.
  edit(root, {
    path: "Logs/Two.md",
    set: { meta: { serial: 2, rate: 1.5, at: "2026-12-27" } },
    runtime: { ...runtime, instant: () => "2026-12-28T10:00:00Z" },
  });
  expect(read(root, "Logs/Two.md")).toContain("meta: &m {serial: 2, rate: 1.5, at: 2026-12-28}\n");
});

test("a value that its type cannot read blocks no other edit (FDR-98, MN-302)", () => {
  const root = collection({ "Tasks/One.md": note("task", "title: One", "created_at: yesterday", "changed_on: null") });
  const path = "Tasks/One.md";
  expect(rules(edit(root, { path, set: { description: "b" } }))).toEqual([]);
  expect(read(root, path)).toContain("description: b\n");
  expect(rules(edit(root, { path, set: { created_at: "garbage" } }))).toEqual(["MN-302"]);
});

test("a date part of a source that is no date stays as it is", () => {
  const root = collection({ "Events/One.md": note("event", "title: One", "due: 2026-02-30", "due_year: 2026", "first: a", "loud: A!") });
  edit(root, { path: "Events/One.md", set: { description: "b" } });
  expect(read(root, "Events/One.md")).toContain("due_year: 2026\n");
});

test("a title from the name of the note stays the same when its prefix changes (NTS-192, ER-12)", () => {
  const coded = schema(
    "Coded.",
    `storage: {folder_pattern: "N/{slug}", note_name_prefix: {pattern: "{code} - "}}\nfrontmatter:\n  title: {type: text, nullable: true}\n  code: {type: text}\n  slug: {type: text, computed: "\${lowercase(title)}"}\n`,
  );
  const root = collection({ "N/foo/A - Foo.md": note("coded", "code: A", "slug: foo") }, { coded });
  expect(errors(root)).toEqual([]);
  expect(edit(root, { path: "N/foo/A - Foo.md", set: { code: "B" } }).moves).toEqual([{ from: "N/foo/A - Foo.md", to: "N/foo/B - Foo.md" }]);
  expect(read(root, "N/foo/B - Foo.md")).toBe(note("coded", "code: B", "slug: foo"));
  expect(errors(root)).toEqual([]);
});

test("a marker that reads the changed value archives and restores the note (ER-12, ARC-8, ARC-9)", () => {
  const todo = schema("Todo.", "storage: {folder_pattern: T, archive: {folder_pattern: Old}}\nfrontmatter:\n  status: {type: text}\n");
  const root = collection({ "T/One.md": note("todo", "status: open") }, { todo }, "archive_markers: [{frontmatter: {status: {equals: done}}}]\n");
  expect(errors(root)).toEqual([]);
  expect(edit(root, { path: "T/One.md", set: { status: "done" } }).moves).toEqual([{ from: "T/One.md", to: "Old/One.md" }]);
  expect(read(root, "Old/One.md")).toBe(note("todo", "status: done"));
  expect(edit(root, { path: "Old/One.md", set: { status: "open" } }).moves).toEqual([{ from: "Old/One.md", to: "T/One.md" }]);
  expect(read(root, "T/One.md")).toBe(note("todo", "status: open"));
});

test("moves for a new release complete no note", () => {
  const named = schema(
    "Named.",
    `storage: {folder_pattern: Named}\nfrontmatter:\n  title: {type: text, nullable: true}\n  loud: {type: text, computed: "\${uppercase(title)}"}\n`,
  );
  const root = collection({ "Named/a.md": note("named", "loud: A"), "Named/b.md": note("named", "loud: B") }, { named });
  const plan = planEdit(readingOf(root, schemaDirectory), {
    path: "Named/a.md",
    renameTo: "Named/c.md",
    alsoRename: [{ from: "Named/b.md", to: "Named/d.md" }],
    runtime,
  });
  expect(plan.completed).toEqual([]);
  expect(plan.files.map(({ content }) => content)).toEqual([note("named", "loud: A"), note("named", "loud: B")]);
});

test("a re-typing preserves a value that the new type derives, and keeps mapped values (RT-3, RT-4, FDR-98)", () => {
  const free = schema(
    "Free.",
    "storage: {folder_pattern: Free}\nfrontmatter:\n  due: {type: date, nullable: true}\n  due_year: {type: integer, nullable: true}\n  first: {type: text}\n  a: {type: text, nullable: true}\n  code: {type: text, nullable: true}\n",
  );
  const root = collection(
    {
      "Free/One.md": note("free", "due: 2026-05-01", "due_year: 1999", "first: a"),
      "Free/Two.md": note("free", "due: 2026-05-01", "due_year: 2026", "first: a"),
      "Free/Three.md": note("free", "first: a", "a: X", "code: Y"),
    },
    { free },
  );
  const plan = (path: string, to: string, options = {}) => planRetype(readingOf(root, schemaDirectory), path, to, { runtime, ...options });
  const lost = plan("Free/One.md", "event");
  expect([lost.carried.includes("due_year"), lost.preservedFields]).toEqual([false, ["due_year"]]);
  expect(lost.content).toContain("    due_year: 1999\n");
  expect(plan("Free/Two.md", "event")).toMatchObject({ preservedFields: [], unresolved: [] });
  expect(plan("Free/One.md", "event", { values: { due_year: 1990 } }).unresolved.map(({ rule }) => rule)).toEqual(["FDR-298"]);
  const map = { a: "code" };
  expect(plan("Free/Three.md", "task", { map: { ...map, code: "description" } }).unresolved).toEqual([]);
  expect(plan("Free/Three.md", "task", { map: { ...map, code: "description" }, values: { code: "Z" } }).unresolved.map(({ rule }) => rule)).toEqual(["FDR-98"]);
});

test("a note that an edit archives stays archived when the move leaves the marker (ARC-12)", () => {
  const todo = schema("Todo.", "storage: {folder_pattern: T, archive: {folder_pattern: Old}}\nfrontmatter:\n  status: {type: text}\n");
  const root = collection(
    { "T/One.md": note("todo", "status: open") },
    { todo },
    "archive_markers: [{path: {under: T/}, frontmatter: {status: {equals: done}}}]\n",
  );
  expect(edit(root, { path: "T/One.md", set: { status: "done" } }).moves).toEqual([{ from: "T/One.md", to: "Old/One.md" }]);
  expect(read(root, "Old/One.md")).toContain("archived: true\n");
  expect(errors(root)).toEqual([]);
});

const SLUG = '  slug: {type: text, computed: "${lowercase(title)}"}\n';
test("a note that follows another one gets the time of the move, and keeps a stale value that does not read its name (MN-303)", () => {
  const parent = schema("Parent.", 'storage: {folder_pattern: "P/{area}"}\nfrontmatter:\n  area: {type: text}\n');
  const child = schema(
    "Child.",
    'storage: {folder_pattern: "{up:folder}/sub"}\nfrontmatter:\n  up: {type: link, format: note_link}\n  due: {type: date, nullable: true}\n  year: {type: integer, nullable: true, from_date: {field: due, part: YYYY}}\n',
  );
  const text = note("child", 'up: "[[P/a/p]]"', "due: 2026-01-01", "year: 1999", "updated_at: 2026-01-01T00:00:00Z");
  const root = collection({ "P/a/p.md": note("parent", "area: a"), "P/a/sub/c.md": text }, { parent, child });
  expect(edit(root, { path: "P/a/p.md", set: { area: "b" } }).completed).toEqual([{ path: "P/b/sub/c.md", fields: ["updated_at"] }]);
  const moved = read(root, "P/b/sub/c.md");
  expect(moved).not.toContain("2026-01-01T00:00:00Z");
  expect(moved.replace(/updated_at: .*/u, "updated_at: 2026-01-01T00:00:00Z")).toBe(text.replace("P/a/p", "P/b/p"));
  // Without a time there is nothing to refresh, and a frontmatter that cannot be edited does not stop the move.
  const plain = note("child", 'up: "[[p]]"', "due: 2026-01-01");
  const flow = '---\n{note_type: child, up: "[[p]]", updated_at: "2026-01-01T00:00:00Z"}\n---\n';
  const other = collection({ "P/a/p.md": note("parent", "area: a"), "P/a/sub/c.md": plain, "P/a/sub/f.md": flow }, { parent, child });
  const plan = edit(other, { path: "P/a/p.md", set: { area: "b" } });
  expect(plan.completed).toEqual([]);
  expect(plan.notCompleted).toEqual([{ path: "P/b/sub/f.md", fields: ["updated_at"] }]);
  expect(read(other, "P/b/sub/c.md")).toBe(plain);
  expect(read(other, "P/b/sub/f.md")).toBe(flow);
});

test("an assigned derived value is judged with the final name, and the place follows a derived name (FDR-233, ER-12)", () => {
  const named = schema("Named.", `storage: {folder_pattern: Named}\nfrontmatter:\n  title: {type: text, nullable: true}\n${SLUG}`);
  const coded = schema(
    "Coded.",
    `storage: {folder_pattern: "C/{slug}", note_name_pattern: "{code}"}\nfrontmatter:\n  title: {type: text, nullable: true}\n  code: {type: text}\n${SLUG}`,
  );
  const root = collection({ "Named/a.md": note("named", "slug: a"), "C/a/A.md": note("coded", "code: A", "slug: a") }, { named, coded });
  expect(errors(root)).toEqual([]);
  expect(rules(planEdit(readingOf(root, schemaDirectory), { path: "Named/a.md", renameTo: "Named/b.md", set: { slug: "x" } }))).toEqual(["FDR-233"]);
  expect(rules(edit(root, { path: "Named/a.md", renameTo: "Named/b.md", set: { slug: "b" } }))).toEqual([]);
  expect(edit(root, { path: "C/a/A.md", set: { code: "B" } }).moves).toEqual([{ from: "C/a/A.md", to: "C/b/B.md" }]);
  expect(read(root, "C/b/B.md")).toBe(note("coded", "code: B", "slug: b"));
  expect(errors(root)).toEqual([]);
});

test("a re-typing reads the title of the new name, and a round trip leaves no block (RT-4, NTS-192)", () => {
  const free = schema("Free.", "storage: {folder_pattern: Free}\nfrontmatter:\n  up: {type: link, format: note_link, nullable: true}\n");
  const child = schema(
    "Child.",
    `storage: {folder_pattern: Child, note_name_prefix: {pattern: "{up:name} "}}\nfrontmatter:\n  title: {type: text, nullable: true}\n  up: {type: link, format: note_link}\n${SLUG}`,
  );
  const root = collection({ "Free/p0.md": note("free"), "Free/One.md": note("free", 'up: "[[p0]]"') }, { free, child });
  let path = "Free/One.md";
  for (const [to, place] of [
    ["child", "Child/p0 One.md"],
    ["free", "Free/One.md"],
    ["child", "Child/p0 One.md"],
  ] as const) {
    const plan = planRetype(readingOf(root, schemaDirectory), path, to, { runtime });
    expect(plan.unresolved).toEqual([]);
    expect(plan.targetPath).toBe(place);
    applyRetype(root, plan);
    expect(errors(root)).toEqual([]);
    path = place;
  }
});

test("an expression value comes back without a block (RT-4)", () => {
  const plain = schema("Plain.", "storage: {folder_pattern: Plain}\nfrontmatter:\n  first: {type: text}\n");
  const root = collection({ "Events/One.md": note("event", "title: One", "first: a", "loud: A!", "changed_on: null") }, { plain });
  for (const [path, to] of [
    ["Events/One.md", "plain"],
    ["Plain/One.md", "event"],
  ] as const)
    applyRetype(root, planRetype(readingOf(root, schemaDirectory), path, to, { runtime }));
  expect(read(root, "Events/One.md")).toContain("loud: A!\n");
  expect(read(root, "Events/One.md")).not.toContain("loud: A!\n```");
});

test("a re-typing completes a note that follows the re-typed one (FDR-233, RT-9)", () => {
  const area = schema("Area.", "storage: {folder_pattern: A}\n");
  const region = schema("Region.", 'storage: {folder_pattern: R, note_name_suffix: {pattern: " (R)"}}\n');
  const child = schema(
    "Child.",
    `storage: {folder_pattern: Child, note_name_prefix: {pattern: "{up:name} "}}\nfrontmatter:\n  title: {type: text, nullable: true}\n  up: {type: link, format: note_link}\n${SLUG}`,
  );
  const root = collection({ "A/p.md": note("area"), "Child/p one.md": note("child", 'up: "[[p]]"', "slug: p one") }, { area, region, child });
  expect(errors(root)).toEqual([]);
  const plan = planRetype(readingOf(root, schemaDirectory), "A/p.md", "region", { runtime });
  expect(plan.unresolved).toEqual([]);
  applyRetype(root, plan);
  expect(read(root, "Child/p (R) one.md")).toBe(note("child", 'up: "[[p (R)]]"', "slug: p (r) one"));
  expect(errors(root)).toEqual([]);
});

test("the place and the derived values of a note that follows another one read the time of the move (MN-303, ER-13)", () => {
  const parent = schema("Parent.", 'storage: {folder_pattern: "P/{area}"}\nfrontmatter:\n  area: {type: text}\n');
  const child = schema(
    "Child.",
    'storage: {folder_pattern: "{up:folder}/{updated_at:YYYY}"}\nfrontmatter:\n  up: {type: link, format: note_link}\n  year: {type: text, nullable: true, from_date: {field: updated_at, part: YYYY}}\n',
  );
  const files = { "P/a/p.md": note("parent", "area: a"), "P/a/2020/c.md": note("child", 'up: "[[p]]"', "updated_at: 2020-01-01T00:00:00Z", 'year: "2020"') };
  const root = collection(files, { parent, child });
  expect(errors(root)).toEqual([]);
  const plan = edit(root, { path: "P/a/p.md", set: { area: "b" } });
  const year = /year: "?(\d+)/u.exec(plan.files.find(({ path }) => path.endsWith("c.md"))!.content)![1];
  expect(year).not.toBe("2020");
  expect(plan.moves).toContainEqual({ from: "P/a/2020/c.md", to: `P/b/${year}/c.md` });
  expect(errors(root)).toEqual([]);
});

test("a note that follows another one keeps everything that reads its time, when it does not move or cannot take a new time", () => {
  const parent = schema("Parent.", 'storage: {folder_pattern: "P/{area}", note_folder: required}\nfrontmatter:\n  area: {type: text}\n');
  const year = "  year: {type: text, nullable: true, from_date: {field: updated_at, part: YYYY}}\n";
  const child = schema("Child.", `storage: {folder_pattern: "{up:folder}/{updated_at:YYYY}"}\nfrontmatter:\n  up: {type: link, format: note_link}\n${year}`);
  const fixed = schema("Fixed.", `storage: {folder_pattern: "P/a/p/{updated_at:YYYY}"}\nfrontmatter:\n${year}`);
  const time = 'updated_at: 2020-01-01T00:00:00Z\nyear: "2020"';
  const files = {
    "P/a/p/p.md": note("parent", "area: a"),
    "P/a/p/2020/flow.md": '---\n{note_type: child, up: "[[p]]", updated_at: 2020-01-01T00:00:00Z, year: "2020"}\n---\n',
    "P/a/p/2020/stays.md": note("fixed", time),
  };
  const root = collection(files, { parent, child, fixed });
  expect(errors(root)).toEqual([]);
  const plan = edit(root, { path: "P/a/p/p.md", set: { area: "b" } });
  expect(plan.unresolved).toEqual([]);
  expect(plan.notCompleted).toEqual([{ path: "P/b/p/2020/flow.md", fields: ["updated_at"] }]);
  expect(read(root, "P/b/p/2020/flow.md")).toBe(files["P/a/p/2020/flow.md"]);
  expect(read(root, "P/a/p/2020/stays.md")).toBe(files["P/a/p/2020/stays.md"]);
  expect(errors(root)).toEqual([]);
});
