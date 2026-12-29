import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { stringify } from "yaml";
import { applyEdit } from "../src/folder-writes";
import { validateCollection, readingOf } from "../src/folder";
import { planEdit, type EditRequest } from "../src/edits";
import { instantiateSystem } from "../src/system";

const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Data = Record<string, unknown>;
function folder() {
  const root = mkdtempSync(join(tmpdir(), "typedmark-inverse-"));
  roots.push(root);
  return root;
}
function write(root: string, path: string, content: string | Data) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), typeof content === "string" ? content : `---\n${stringify(content, { version: "1.2" })}---\n`);
}
const read = (root: string, path: string) => readFileSync(join(root, path), "utf8");
const link = (targets: string[], extra: Data = {}) => ({ type: "link", format: "note_link", targets, ...extra });
const list = (targets: string[], extra: Data = {}) => ({ type: "list", items: link(targets), default_value: [], ...extra });
const allowed = (...types: string[]) => ({ allowed_note_types: Object.fromEntries(types.map((type) => [type, {}])) });

/** Projects list their tasks, tasks name one project, and notes of one type can point at each other. */
function collection(
  notes: Record<string, string | Data>,
  options: { project?: Data; task?: Data; config?: Data; storage?: Data; projectRelations?: Data } = {},
) {
  const root = folder();
  const version = { specification_version: "0.1.0" };
  write(root, "typedmark.md", { ...version, name: "inverse", description: "Inverse links.", ...options.config });
  write(root, ".typedmark/schemas/project.md", {
    ...version,
    description: "Project.",
    storage: { folder_pattern: "Projects", note_name_pattern: "{title}" },
    relationships: { belongs_to: allowed(), related_to: allowed("person"), contains: allowed("task"), ...options.projectRelations },
    frontmatter: {
      tasks: list(["task"], { relationship_kind: "contains", inverse: "project" }),
      lead: link(["person"], { relationship_kind: "related_to", inverse: "leads", nullable: true }),
      ...options.project,
    },
  });
  write(root, ".typedmark/schemas/task.md", {
    ...version,
    description: "Task.",
    storage: { folder_pattern: "Tasks", note_name_pattern: "{title}", ...options.storage },
    relationships: { belongs_to: allowed("project"), related_to: allowed("task"), depends_on: allowed() },
    frontmatter: {
      project: link(["project"], { relationship_kind: "belongs_to", inverse: "tasks", nullable: true }),
      see_also: list(["task"], { relationship_kind: "related_to", inverse: "see_also" }),
      ...options.task,
    },
  });
  write(root, ".typedmark/schemas/person.md", {
    ...version,
    description: "Person.",
    storage: { folder_pattern: "People", note_name_pattern: "{title}" },
    relationships: { belongs_to: allowed(), related_to: allowed("project") },
    frontmatter: { leads: link(["project"], { relationship_kind: "related_to", inverse: "lead", nullable: true }) },
  });
  for (const [path, note] of Object.entries(notes)) write(root, path, note);
  return root;
}
const project = (title: string, extra: Data = {}) => ({ note_type: "project", title, ...extra });
const task = (title: string, extra: Data = {}) => ({ note_type: "task", title, ...extra });
const plan = (root: string, path: string, set: Data, extra: Partial<EditRequest> = {}) => planEdit(readingOf(root, schemaDirectory), { path, set, ...extra });
const results = (root: string) => validateCollection({ collectionRoot: root, schemaDirectory }).results.map((result) => `${result.code}:${result.path}`);
function edit(root: string, path: string, set: Data) {
  const planned = plan(root, path, set);
  expect(planned.unresolved).toEqual([]);
  applyEdit(root, planned);
  return planned;
}

test("an action that moves to another meeting leaves the list of the old one (issue #49)", async () => {
  const root = join(folder(), "meetings");
  await instantiateSystem({
    sourceRoot: resolve(import.meta.dir, "../../TypedMarkSystemsMarketplace/systems/meeting-management"),
    targetRoot: root,
    collectionName: "meetings",
    schemaDirectory,
  });
  const body = "\n## Agenda\n\nStart.\n\n## Minutes\n\nDone.\n";
  write(root, "People/Ann.md", { note_type: "person", title: "Ann" });
  const kickoff = `---\nnote_type: meeting\ntitle: Kickoff\nmeeting_date: 2026-12-01\nattendees: ["[[Ann]]"]\nactions:\n  # First\n  - "[[Draft the plan]]"\n  - '[[Book a room]]' # today\n---\n${body}`;
  write(root, "Meetings/2026-12-01 - Kickoff.md", kickoff);
  const review = `---\nnote_type: meeting\ntitle: Review\nmeeting_date: 2026-12-08\nattendees: ["[[Ann]]"]\n---\n${body}`;
  write(root, "Meetings/2026-12-08 - Review.md", review);
  for (const title of ["Draft the plan", "Book a room"])
    write(root, `Actions/${title}.md`, { note_type: "action", title, meeting: "[[2026-12-01 - Kickoff]]" });
  expect(results(root)).toEqual([]);

  const planned = edit(root, "Actions/Draft the plan.md", { meeting: "[[2026-12-08 - Review]]" });
  expect(planned.inverse).toEqual([
    { path: "Meetings/2026-12-01 - Kickoff.md", field: "actions", added: [], removed: ["[[Draft the plan]]"] },
    { path: "Meetings/2026-12-08 - Review.md", field: "actions", added: ["[[Draft the plan]]"], removed: [] },
  ]);
  expect(read(root, "Meetings/2026-12-08 - Review.md")).toBe(
    review.replace('attendees: ["[[Ann]]"]\n', 'attendees: ["[[Ann]]"]\nactions:\n  - "[[Draft the plan]]"\n'),
  );
  expect(read(root, "Meetings/2026-12-01 - Kickoff.md")).toContain("  - '[[Book a room]]' # today\n");
  expect(results(root)).toEqual([]);

  // An action needs a meeting, so its meeting cannot simply drop it.
  const dropped = plan(root, "Meetings/2026-12-01 - Kickoff.md", { actions: [] });
  expect(dropped.unresolved).toMatchObject([{ rule: "MN-99" }, { rule: "RHT-31" }]);
  expect(dropped.files).toEqual([]);
  // The other meeting can take it over.
  edit(root, "Meetings/2026-12-08 - Review.md", { actions: ["[[Draft the plan]]", "[[Book a room]]"] });
  expect(read(root, "Actions/Book a room.md")).toContain('meeting: "[[2026-12-08 - Review]]"');
  expect(read(root, "Meetings/2026-12-01 - Kickoff.md")).toContain("actions: []\n");
  expect(results(root)).toEqual([]);
});

test("removing a link empties the other side, and a link that stays is not touched (RHT-299)", () => {
  const root = collection({
    "Projects/P.md": project("P", { tasks: ["[[A]]", "[[B]]"] }),
    "Projects/Q.md": project("Q"),
    "Tasks/A.md": '---\nnote_type: task\ntitle: A\n# Agreed\nproject: "[[P]]" # for now\n---\n',
    // One-sided before the edit: B names Q.
    "Tasks/B.md": task("B", { project: "[[Q]]" }),
    "Tasks/C.md": task("C"),
  });
  const before = read(root, "Tasks/B.md");
  edit(root, "Projects/P.md", { tasks: ["[[B]]", "[[C]]"] });
  expect(read(root, "Tasks/A.md")).toBe("---\nnote_type: task\ntitle: A\n# Agreed\nproject: null # for now\n---\n");
  expect(read(root, "Tasks/B.md")).toBe(before);
  expect(read(root, "Tasks/C.md")).toContain('project: "[[P]]"');
  edit(root, "Projects/P.md", { tasks: undefined });
  expect(read(root, "Tasks/C.md")).toContain("project: null");
});

test("a field that holds one link gives up its old one, on both notes", () => {
  const root = collection({
    "Projects/P.md": project("P", { lead: "[[Ann]]" }),
    "Projects/Q.md": project("Q", { lead: "[[Bob]]" }),
    "People/Ann.md": { note_type: "person", title: "Ann", leads: "[[P]]" },
    "People/Bob.md": { note_type: "person", title: "Bob", leads: "[[Q]]" },
  });
  const planned = edit(root, "Projects/P.md", { lead: "[[Bob]]" });
  expect(planned.inverse).toEqual([
    { path: "People/Ann.md", field: "leads", added: [], removed: ["[[P]]"] },
    { path: "People/Bob.md", field: "leads", added: ["[[P]]"], removed: ["[[Q]]"] },
    { path: "Projects/Q.md", field: "lead", added: [], removed: ["[[Bob]]"] },
  ]);
  expect(results(root)).toEqual([]);
});

test("a field can be its own inverse, also for a link to the note itself", () => {
  const root = collection({ "Tasks/A.md": task("A", { see_also: ["[[B]]"] }), "Tasks/B.md": task("B", { see_also: ["[[A]]"] }), "Tasks/C.md": task("C") });
  edit(root, "Tasks/A.md", { see_also: ["[[A]]", "[[C]]"] });
  expect(read(root, "Tasks/B.md")).toContain("see_also: []");
  expect(read(root, "Tasks/C.md")).toContain('- "[[A]]"');
  expect(results(root)).toEqual([]);
});

test("deleted notes neither lose nor gain a back-link (RHT-300)", () => {
  const notes = {
    "Projects/P.md": project("P", { tasks: ["[[A]]"], deleted: true }),
    "Projects/Q.md": project("Q", { deleted: true }),
    "Projects/R.md": project("R", { tasks: ["[[B]]"] }),
    "Tasks/A.md": task("A", { project: "[[P]]" }),
    "Tasks/B.md": task("B", { project: "[[R]]" }),
  };
  const root = collection(notes);
  expect(edit(root, "Tasks/A.md", { project: "[[Q]]" }).inverse).toEqual([]);
  expect(edit(root, "Tasks/B.md", { project: null, deleted: true }).inverse).toEqual([]);
  expect(results(root)).toEqual([]);
});

test("the new link reaches a note that moves in the same edit, and a note whose storage reads the link moves too (ER-12)", () => {
  const storage = { folder_pattern: "{project:folder}/{project:name}" };
  const root = collection(
    {
      "Projects/P.md": project("P", { tasks: ["[[A]]"] }),
      "Projects/Q.md": project("Q"),
      "Projects/P/A.md": task("A", { project: "[[P]]" }),
      "Notes/Free.md": "See [[Projects/P/A]].\n",
    },
    { storage, task: { project: link(["project"], { relationship_kind: "belongs_to", inverse: "tasks", nullable: false }) } },
  );
  // The path in the new value is the one that the task leaves.
  const planned = edit(root, "Projects/Q.md", { title: "Next", tasks: ["[[Projects/P/A]]"] });
  expect(planned.moves).toEqual([
    { from: "Projects/Q.md", to: "Projects/Next.md" },
    { from: "Projects/P/A.md", to: "Projects/Next/A.md" },
  ]);
  expect(planned.inverse).toContainEqual({ path: "Projects/Next/A.md", field: "project", added: ["[[Next]]"], removed: ["[[P]]"] });
  expect(read(root, "Projects/Next.md")).toContain("[[Projects/Next/A]]");
  expect(read(root, "Notes/Free.md")).toBe("See [[Projects/Next/A]].\n");
  expect(existsSync(join(root, "Projects/P"))).toBe(false);
  expect(results(root)).toEqual([]);
});

test("the new link is a path when the name is ambiguous, and a Markdown link when a wikilink cannot hold the name", () => {
  const root = collection({
    "Projects/P.md": project("P"),
    "Tasks/A.md": task("A"),
    "Notes/A.md": "Another A.\n",
    "Tasks/Learn C# (1).md": task("Learn C# (1)"),
  });
  edit(root, "Tasks/A.md", { project: "[[P]]" });
  edit(root, "Tasks/Learn C# (1).md", { project: "[[P]]" });
  const text = read(root, "Projects/P.md");
  expect(text).toContain('- "[[Tasks/A]]"');
  expect(text).toContain("[Learn C# (1)](/Tasks/Learn%20C%23%20%281%29.md)");
  expect(results(root)).toEqual([]);
});

test("nothing is written when the other side cannot take the change (ER-14)", () => {
  const notes = {
    "Projects/P.md": project("P", { tasks: ["[[A]]"] }),
    "Tasks/A.md": task("A", { project: "[[P]]" }),
    "Tasks/B.md": task("B"),
    "Tasks/C.md": "---\nnote_type: task\ntitle: C\nproject: [wrong]\n---\n",
  };
  const full = collection(notes, { projectRelations: { contains: { allowed_note_types: { task: { max: 1 } } } } });
  expect(plan(full, "Tasks/B.md", { project: "[[P]]" })).toMatchObject({ unresolved: [{ rule: "RHT-31" }], files: [] });
  const short = collection(notes, { project: { tasks: list(["task"], { relationship_kind: "contains", inverse: "project", max: 1 }) } });
  expect(plan(short, "Tasks/B.md", { project: "[[P]]" })).toMatchObject({ unresolved: [{ rule: "FDR-192" }], files: [] });
  expect(plan(short, "Projects/P.md", { tasks: ["[[A]]", "[[C]]"] }).unresolved[0]).toMatchObject({ rule: "RHT-299" });
  // A finding that the collection lowers stops nothing (ER-26).
  const relaxed = (severity: string) =>
    collection(notes, {
      projectRelations: { contains: { allowed_note_types: { task: { max: 1 } } } },
      config: { validation_defaults: { invalid_relationship_instance: severity } },
    });
  expect(plan(relaxed("warn"), "Tasks/B.md", { project: "[[P]]" }).unresolved).toEqual([]);
  expect(plan(relaxed("off"), "Tasks/B.md", { project: "[[P]]" }).unresolved).toEqual([]);
});

test("two assigned sides that contradict each other are refused", () => {
  const root = collection(
    { "Tasks/A.md": task("A"), "Tasks/B.md": task("B") },
    {
      task: {
        parent: link(["task"], { relationship_kind: "belongs_to", inverse: "children", nullable: true }),
        children: list(["task"], { relationship_kind: "contains", inverse: "parent" }),
        project: link(["project"], { relationship_kind: "belongs_to", inverse: "tasks", nullable: true }),
      },
    },
  );
  write(
    root,
    ".typedmark/schemas/task.md",
    read(root, ".typedmark/schemas/task.md")
      .replace("depends_on:\n    allowed_note_types: {}", "contains:\n    allowed_note_types:\n      task: {}")
      .replace("project: {}", "project: {}\n      task: {}")
      .replace("related_to:\n    allowed_note_types:\n      task: {}", "related_to:\n    allowed_note_types: {}")
      .replace(/ {2}see_also:[\s\S]*?inverse: see_also\n/u, ""),
  );
  expect(results(root)).toEqual([]);
  expect(plan(root, "Tasks/A.md", { parent: "[[A]]", children: [] }).unresolved).toMatchObject([{ rule: "RHT-299" }]);
  edit(root, "Tasks/A.md", { parent: "[[A]]" });
  expect(read(root, "Tasks/A.md")).toContain('- "[[A]]"');
  expect(results(root)).toEqual([]);
});

test("a note with unreadable frontmatter elsewhere does not stop an edit, and another side without frontmatter does", () => {
  const notes = {
    "Projects/P.md": "No frontmatter.\n",
    "Projects/Q.md": project("Q"),
    "Tasks/A.md": task("A"),
    "Notes/Broken.md": "---\na: [\n---\nSee [[A]].\n",
  };
  const root = collection(notes, {
    config: {
      note_type_mappings: [
        { kind: "frontmatter_field", field: "note_type" },
        { kind: "folder", folder: "Projects/", note_type: "project" },
      ],
    },
  });
  const refused = plan(root, "Tasks/A.md", { project: "[[P]]" });
  expect(refused).toMatchObject({ unresolved: [{ rule: "ER-5" }], files: [] });
  expect(refused.unresolved[0]!.message).toStartWith("Projects/P.md: ");
  const planned = edit(root, "Tasks/A.md", { project: "[[Q]]" });
  expect(planned.files.map((file) => file.path).sort()).toEqual(["Projects/Q.md", "Tasks/A.md"]);
});

test("a note that its back-link moves gets its new name once (ER-12)", () => {
  const root = collection(
    { "Projects/P.md": project("P", { tasks: ["[[P - A]]"] }), "Projects/Q.md": project("Q"), "Tasks/P - A.md": task("A", { project: "[[P]]" }) },
    { storage: { folder_pattern: "Tasks", note_name_prefix: { pattern: "{project:name} - " }, note_name_pattern: undefined } },
  );
  expect(edit(root, "Projects/Q.md", { tasks: ["[[P - A]]"] }).moves).toEqual([{ from: "Tasks/P - A.md", to: "Tasks/Q - A.md" }]);
  expect(results(root)).toEqual([]);
  // Its name needs a project, so no project can drop it.
  expect(plan(root, "Projects/Q.md", { tasks: [] })).toMatchObject({ unresolved: [{ rule: "NTS-130" }], files: [] });
});

test("a name that two types share follows the note that the field admits (ER-10)", () => {
  const root = collection({ "Projects/Launch.md": project("Launch"), "Tasks/Launch.md": task("Launch") });
  edit(root, "Projects/Launch.md", { title: "Go-live", tasks: ["[[Launch]]"] });
  expect(read(root, "Projects/Go-live.md")).toContain('- "[[Launch]]"');
  expect(read(root, "Tasks/Launch.md")).toContain('project: "[[Go-live]]"');
  expect(results(root)).toEqual([]);
});

test("a field with the name of the inverse on another type is not the other side (RHT-297)", () => {
  const root = collection(
    { "Projects/P.md": project("P"), "Notes/Ann.md": { note_type: "contract", title: "Ann", project: "Paid until March" } },
    {
      project: { tasks: { type: "list", items: { type: "link", format: "note_link" }, default_value: [], relationship_kind: "contains", inverse: "project" } },
    },
  );
  write(root, ".typedmark/schemas/contract.md", {
    specification_version: "0.1.0",
    description: "Contract.",
    storage: { folder_pattern: "Notes", note_name_pattern: "{title}" },
    frontmatter: { project: { type: "text" } },
  });
  expect(plan(root, "Projects/P.md", { tasks: ["[[Ann]]"] })).toMatchObject({ unresolved: [], inverse: [] });
});

test("a value that is not a link, or not the right number of links, changes nothing", () => {
  const root = collection({ "Projects/P.md": project("P", { tasks: ["[[A]]"] }), "Tasks/A.md": task("A", { project: "[[P]]" }) });
  for (const value of [[["Q"]], "Q", ["[[P]]"], "![[P]]", 3])
    expect(plan(root, "Tasks/A.md", { project: value })).toMatchObject({ unresolved: [{ rule: "RHT-299" }], files: [] });
  expect(plan(root, "Projects/P.md", { tasks: "[[A]]" })).toMatchObject({ unresolved: [{ rule: "RHT-299" }], files: [] });
  expect(plan(root, "Projects/P.md", { tasks: [null, "[[A]]"] }).unresolved).toEqual([]);
});

test("a bound that a note already misses stops only the edits that make it worse (RHT-31)", () => {
  const bounds = (range: Data) => ({ projectRelations: { contains: { allowed_note_types: { task: range } } } });
  const full = collection(
    {
      "Projects/P.md": project("P", { tasks: ["[[A]]", "[[B]]", "[[C]]"] }),
      ...Object.fromEntries(["A", "B", "C"].map((title) => [`Tasks/${title}.md`, task(title, { project: "[[P]]" })])),
      "Tasks/D.md": task("D"),
    },
    bounds({ max: 1 }),
  );
  expect(plan(full, "Tasks/A.md", { project: null }).unresolved).toEqual([]);
  expect(plan(full, "Tasks/D.md", { project: "[[P]]" }).unresolved).toMatchObject([{ rule: "RHT-31" }]);
  const empty = collection({ "Projects/P.md": project("P"), "Tasks/A.md": task("A") }, bounds({ min: 2 }));
  expect(plan(empty, "Tasks/A.md", { project: "[[P]]" }).unresolved).toEqual([]);
});

test("a finding that the collection does not report does not stop an edit", () => {
  const config = { validation_defaults: { missing_required_field: "off", invalid_field_value: "off" } };
  const required = { project: link(["project"], { relationship_kind: "belongs_to", inverse: "tasks" }) };
  const root = collection({ "Projects/P.md": project("P", { tasks: ["[[A]]"] }), "Tasks/A.md": task("A", { project: "[[P]]" }) }, { config, task: required });
  expect(plan(root, "Projects/P.md", { tasks: [] }).unresolved).toEqual([]);
});

test("a restored note gets its back-links again, but takes no place that another note has (RHT-300)", () => {
  const notes = {
    "Projects/P.md": project("P", { tasks: ["[[A]]", "[[B]]"], deleted: true }),
    "Projects/Q.md": project("Q", { tasks: ["[[B]]"] }),
    "Tasks/A.md": task("A"),
    "Tasks/B.md": task("B", { project: "[[Q]]" }),
  };
  const root = collection(notes);
  expect(edit(root, "Projects/P.md", { deleted: undefined }).inverse).toEqual([{ path: "Tasks/A.md", field: "project", added: ["[[P]]"], removed: [] }]);
  expect(results(root)).toEqual(["inverse_mismatch:Tasks/B.md"]);
});

test("a link that reaches nothing holds its place too: an edit replaces it, and a restore does not (ER-21, ER-24)", () => {
  const held = task("B", { project: "[[Gone]]" });
  const notes = { "Projects/P.md": project("P", { deleted: true, tasks: ["[[B]]"] }), "Tasks/B.md": held };
  const restored = collection(notes);
  expect(edit(restored, "Projects/P.md", { deleted: undefined }).inverse).toEqual([]);
  expect(read(restored, "Tasks/B.md")).toContain("[[Gone]]");
  const edited = collection({ ...notes, "Projects/P.md": project("P") });
  expect(edit(edited, "Projects/P.md", { tasks: ["[[B]]"] }).inverse).toEqual([
    { path: "Tasks/B.md", field: "project", added: ["[[P]]"], removed: ["[[Gone]]"] },
  ]);
});

test("comments of the other note stay with their key or their item (ER-2)", () => {
  const note = (tasks: string) => `---\nnote_type: project\ntitle: P\n${tasks}---\n`;
  const tasks = Object.fromEntries(["A", "B"].map((title) => [`Tasks/${title}.md`, task(title, { project: "[[P]]" })]));
  const [one, two] = ['  # for A\n  - "[[A]]" # a\n', '  # for B\n  - "[[B]]" # b\n'];
  const root = collection({ ...tasks, "Projects/P.md": note(`tasks: # open work\n${one}${two}`) });
  edit(root, "Tasks/A.md", { project: null });
  expect(read(root, "Projects/P.md")).toBe(note(`tasks: # open work\n${two}`));
  edit(root, "Tasks/B.md", { project: null });
  expect(read(root, "Projects/P.md")).toBe(note("tasks: [] # open work\n"));
  edit(root, "Tasks/A.md", { project: "[[P]]" });
  expect(read(root, "Projects/P.md")).toBe(note('tasks: # open work\n  - "[[A]]"\n'));
});

test("a back-link is written for the new name of its note (ER-9)", () => {
  const root = collection({ "Projects/P.md": project("P"), "Tasks/A.md": task("A"), "Tasks/C#.md": task("C#"), "Tasks/Old.md": task("Old") });
  expect(edit(root, "Tasks/A.md", { title: "Learn C#", project: "[[P]]" }).inverse[0]!.added).toEqual(["[Learn C#](/Tasks/Learn%20C%23.md)"]);
  edit(root, "Tasks/C#.md", { title: "Csharp", project: "[[P]]" });
  edit(root, "Tasks/Old.md", { title: "New", id: "new", project: "[[P]]" });
  expect(read(root, "Projects/P.md")).toContain('  - "[[Csharp]]"\n  - "[[New]]"\n');
  expect(results(root)).toEqual([]);
});

test("links follow a rename in frontmatter without a type, beside a folder of the same name, and unreadable ones are reported (ER-7)", () => {
  const notes = {
    "Projects/P.md": project("P"),
    "Projects/P/Log.md": "See [the project](../P.md).\n",
    "Notes/Free.md": '---\nabout: "[[P]]"\n---\n',
  };
  const root = collection(notes);
  edit(root, "Projects/P.md", { title: "Q" });
  expect(read(root, "Projects/P/Log.md")).toBe("See [the project](../Q.md).\n");
  expect(read(root, "Notes/Free.md")).toContain('about: "[[Q]]"');
  write(root, "Notes/Broken.md", '---\nabout: "[[Q]]"\na: [\n---\n');
  expect(plan(root, "Projects/Q.md", { title: "R" })).toMatchObject({ unresolved: [{ rule: "ER-7" }], files: [] });
});

/** Ten random edits; after each one the collection must have no finding. */
function series(seed: number) {
  const random = (limit: number) => {
    seed = (seed * 48271) % 2147483647;
    return seed % limit;
  };
  const some = (names: string[]) => names.filter(() => random(3) === 0).map((name) => `[[${name}]]`);
  const one = (names: string[]) => (random(4) ? `[[${names[random(names.length)]}]]` : null);
  const [projects, tasks, people] = [
    ["P", "Q", "R"],
    ["A", "B", "C", "D"],
    ["Ann", "Bob"],
  ];
  const root = collection({
    ...Object.fromEntries(projects.map((title) => [`Projects/${title}.md`, project(title)])),
    ...Object.fromEntries(tasks.map((title) => [`Tasks/${title}.md`, task(title)])),
    ...Object.fromEntries(people.map((title) => [`People/${title}.md`, { note_type: "person", title }])),
  });
  for (let round = 0; round < 10; round++) {
    const [path, set] = (
      [
        [`Projects/${projects[random(3)]}.md`, random(2) ? { tasks: some(tasks) } : { lead: one(people), tasks: some(tasks) }],
        [`Tasks/${tasks[random(4)]}.md`, random(2) ? { project: one(projects) } : { see_also: some(tasks) }],
        [`People/${people[random(2)]}.md`, { leads: one(projects) }],
      ] as Array<[string, Data]>
    )[random(3)]!;
    edit(root, path, set);
    expect([round, path, set, results(root)]).toEqual([round, path, set, []]);
  }
}
test("any series of edits keeps a collection without one-sided links, series 1 (RHT-299)", () => series(7));
test("any series of edits keeps a collection without one-sided links, series 2 (RHT-299)", () => series(1001));
test("any series of edits keeps a collection without one-sided links, series 3 (RHT-299)", () => series(52391));
test("any series of edits keeps a collection without one-sided links, series 4 (RHT-299)", () => series(909090));
