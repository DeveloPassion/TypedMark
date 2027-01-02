import { expect, test } from "bun:test";
import { applyUpdate } from "../src/update";
import { collection, HISTORY, type plan as Plan, plan, problems, read, type Release, schema, snapshot, STORAGE, system, TASK, write } from "./update-fixture";

/* Open points of an update that no other test has: each one with its complete sentence. */

const PLACE = "place: {type: text}";
const storage = (pattern: string, folder = "") => `{folder_pattern: Tasks, note_name_pattern: "${pattern}"${folder}}`;
const history = [...HISTORY, "      - {op: add_field, note_type: task, field: place}"];
const MOVED = "      - {op: change_storage, note_type: task}";
const placed = (release: Release, next?: Release) =>
  system({ task: [...TASK, PLACE], ...release, history: [...history, ...(next ? ["  - version: 0.2.0", "    changes:", ...next.changes!] : [])] });
const pair = (from: string, to: string, changes = [MOVED]) => {
  const next = { version: "0.2.0", storage: { task: to }, changes };
  return [placed({ storage: { task: from } }), placed(next, next)] as const;
};
const task = (title: string, more = "") => `---\nnote_type: task\ntitle: ${title}\n${more}---\nText.\n`;
const counts = (result: ReturnType<typeof Plan>) => result.operations.map(({ notes }) => notes);

test("a text that the editor refuses is named with its reason, and the changes before it still count (ER-1)", async () => {
  const from = system();
  const to = system({
    version: "0.2.0",
    task: [...TASK.slice(0, 2), "size: {type: integer, nullable: true}"],
    changes: ["      - {op: rename_field, note_type: task, from: effort, to: size}", "      - {op: remove_field, note_type: task, field: due}"],
  });
  const text = task("Call", "effort: 3\ndue: &day 2026-12-24\nx_same: *day\n");
  const root = await collection(from, { "Tasks/Call.md": text });
  const result = plan(root, from, to, { drop: ["task.due"] });
  expect(problems(result)).toEqual(["ER-1 Tasks/Call.md: Changing due would also change another key of the frontmatter"]);
  expect(counts(result)).toEqual([1, 0]);
  expect(read(root, "Tasks/Call.md")).toBe(text);
});

test("a note that the release gives another type is named with both types (ME-15)", async () => {
  const mapping = (type: string) => `note_type_mappings:\n  - {kind: folder, folder: Tasks/, note_type: ${type}}\n`;
  const from = system({ config: mapping("task") });
  const to = system({ version: "0.2.0", config: mapping("person"), changes: ["      - {op: change_collection}"] });
  const root = await collection(from, { "Tasks/Call.md": "---\ntitle: Call\n---\n" });
  expect(problems(plan(root, from, to))).toEqual(["ME-15 Tasks/Call.md: it is a task note, and the release makes it a person note"]);
});

test("two notes that swap their folders cannot swap a file of the same name (ME-9)", async () => {
  const folder = ", note_folder: required";
  const [from, to] = pair(storage("{title}", folder), storage("{place}", folder));
  const notes = { "Tasks/A/A.md": task("A", "place: B\n"), "Tasks/B/B.md": task("B", "place: A\n") };
  const root = await collection(from, { ...notes, "Tasks/A/plan.txt": "a", "Tasks/B/plan.txt": "b" });
  const swap = (path: string) => `ME-9 ${path} is replaced by a file of another note folder; this tool cannot swap them`;
  expect(problems(plan(root, from, to)).sort()).toEqual([swap("Tasks/A/plan.txt"), swap("Tasks/B/plan.txt")]);
  // With other names, both go along.
  const other = await collection(from, { ...notes, "Tasks/A/a.txt": "a", "Tasks/B/b.txt": "b" });
  const result = plan(other, from, to);
  expect(problems(result)).toEqual([]);
  applyUpdate(other, result);
  expect([read(other, "Tasks/B/a.txt"), read(other, "Tasks/B/B.md"), read(other, "Tasks/A/b.txt")]).toEqual(["a", notes["Tasks/A/A.md"], "b"]);
});

test("a note in a folder of its own stays in one where that is optional (NTS-199)", async () => {
  const optional = ', note_folder: optional, note_name_suffix: {pattern: " (to do)", optional: true}';
  const [from, to] = pair(storage("{title}", ", note_folder: optional"), storage("{title}", optional).replace("Tasks", "To do"));
  const root = await collection(from, { "Tasks/A/A.md": task("A", "place: x\n"), "Tasks/B.md": task("B", "place: y\n") });
  const result = plan(root, from, to);
  expect(problems(result)).toEqual([]);
  expect(result.moves.map((move) => move.to).sort()).toEqual(["To do/A/A.md", "To do/B.md"]);
});

test("two notes that would get one path stop the update, and nothing else is asked beside another open point (ER-14, ME-9)", async () => {
  const [from, to] = pair(storage("{title}"), storage("{place}"));
  const same = { "Tasks/A.md": task("A", "place: x\n"), "Tasks/B.md": task("B", "place: x\n") };
  const both = problems(plan(await collection(from, same), from, to));
  expect(both).toEqual([expect.stringMatching(/^ER-14 .*Tasks\/x\.md/u)]);
  const more = await collection(from, { ...same, "Tasks/C.md": task("C", "place: c\n") });
  expect(problems(plan(more, from, to))).toEqual(["ME-9 Tasks/C.md would become Tasks/c.md; a path that only changes case is not supported by this tool"]);
});

test("notes that are stored beside each other without an end stop the update (ME-9)", async () => {
  const up = "up: {type: link, format: note_link, targets: [task]}";
  const fields = [...TASK, up];
  const lines = [...HISTORY, "      - {op: add_field, note_type: task, field: up}"];
  const from = system({ task: fields, history: lines });
  const to = system({
    version: "0.2.0",
    task: fields,
    storage: { ...STORAGE, task: '{folder_pattern: "{up:folder}/sub", note_name_pattern: "{title}"}' },
    history: [...lines, "  - version: 0.2.0", "    changes:", MOVED],
  });
  const root = await collection(from, { "Tasks/A.md": task("A", 'up: "[[B]]"\n') });
  write(root, "Tasks/B.md", task("B", 'up: "[[A]]"\n'));
  expect(problems(plan(root, from, to))).toEqual(["ME-9 The notes do not settle under the new storage rules"]);
});

test("a note that stores the old and the new name of a field is named with both (ME-5)", async () => {
  const from = system();
  const to = system({
    version: "0.2.0",
    task: [...TASK.slice(0, 2), "day: {type: date, nullable: true}", TASK[3]!],
    changes: ["      - {op: rename_field, note_type: task, from: due, to: day}"],
  });
  const root = await collection(from, { "Tasks/Call.md": task("Call", "due: 2026-12-24\nday: 2026-12-25\n") });
  expect(problems(plan(root, from, to))).toContain("ME-5 Tasks/Call.md: due becomes day, but the note already stores day");
});

test("a generator that gives no value is named with its reason (ME-3)", async () => {
  const from = system();
  const field = "code: {type: text, generated: ulid}";
  const to = system({
    version: "0.2.0",
    task: [...TASK, field],
    changes: ["      - {op: add_field, note_type: task, field: code}", "      - {op: change_collection}"],
  });
  write(to, "typedmark.md", read(to, "typedmark.md").replace("extensions: {", 'extensions: {"typedmark:authoring": 0.1.0, '));
  const root = await collection(from, { "Tasks/Call.md": task("Call") });
  expect(problems(plan(root, from, to))).toEqual([expect.stringMatching(/^ME-3 Tasks\/Call\.md: code: .+; use --value task\.code=<yaml>$/u)]);
});

test("a note without a value for its new place is named (ER-14)", async () => {
  const optional = (release: Release) => system({ task: [...TASK, "place: {type: text, nullable: true}"], ...release });
  const from = optional({ history });
  const to = optional({ version: "0.2.0", storage: { task: storage("{place}") }, history: [...history, "  - version: 0.2.0", "    changes:", MOVED] });
  const root = await collection(from, { "Tasks/Call.md": task("Call") });
  expect(problems(plan(root, from, to))).toEqual([expect.stringMatching(/^[A-Z]+-\d+ Tasks\/Call\.md: .*place/u)]);
  // Each note without one is named, and not only the first. Where the others meet comes after that.
  const same = { "Tasks/A.md": task("A", "place: x\n"), "Tasks/B.md": task("B", "place: x\n") };
  const more = await collection(from, {
    ...same,
    "Tasks/Call.md": task("Call"),
    "Tasks/Paint.md": task("Paint"),
    "Tasks/Rest.md": task("Rest", "place: rest\n"),
  });
  const without = (title: string) => expect.stringMatching(new RegExp(`^[A-Z]+-\\d+ Tasks/${title}\\.md: .*place`, "u"));
  const before = snapshot(more);
  expect(problems(plan(more, from, to))).toEqual([without("Call"), without("Paint")]);
  expect(snapshot(more)).toEqual(before);
  for (const title of ["Call", "Paint"]) write(more, `Tasks/${title}.md`, task(title, `place: ${title}\n`));
  write(more, "Tasks/Rest.md", task("Rest", "place: y\n"));
  expect(problems(plan(more, from, to))).toEqual([expect.stringMatching(/^ER-14 .*Tasks\/x\.md/u)]);
});

test("a note beside one without a place keeps to it, and its own place is no open point (ME-9)", async () => {
  const fields = [...TASK, "place: {type: text, nullable: true}", "up: {type: link, format: note_link, targets: [person], nullable: true}"];
  const lines = [...history, "      - {op: add_field, note_type: task, field: up}"];
  const release = (more: Partial<Release>, changes: string[] = []) => system({ task: fields, history: [...lines, ...changes], ...more });
  const beside = '{folder_pattern: "{up:folder}/Tasks", note_name_pattern: "{title}"}';
  const from = release({});
  const moved = ["  - version: 0.2.0", "    changes:", MOVED, MOVED.replace("task", "person")];
  const to = release({ version: "0.2.0", storage: { person: '{folder_pattern: "People/{email}", note_name_pattern: "{title}"}', task: beside } }, moved);
  const person = (title: string, more = "") => task(title, more).replace("note_type: task", "note_type: person");
  const notes = { "People/Ann.md": person("Ann"), "People/Bob.md": person("Bob", "email: b\n"), "Tasks/Free.md": task("Free") };
  const root = await collection(from, { ...notes, "Tasks/Call.md": task("Call", 'up: "[[Ann]]"\n'), "Tasks/Paint.md": task("Paint", 'up: "[[Bob]]"\n') });
  const named = problems(plan(root, from, to));
  expect(named.map((line) => /(People|Tasks)\/\w+\.md/u.exec(line)?.[0])).toEqual(["People/Ann.md", "Tasks/Free.md"]);
  write(root, "People/Ann.md", person("Ann", "email: a\n"));
  write(root, "Tasks/Free.md", task("Free", 'up: "[[Bob]]"\n'));
  const result = plan(root, from, to);
  expect(problems(result)).toEqual([]);
  expect(result.moves.map((move) => move.to).sort()).toEqual([
    "People/a/Ann.md",
    "People/a/Tasks/Call.md",
    "People/b/Bob.md",
    "People/b/Tasks/Free.md",
    "People/b/Tasks/Paint.md",
  ]);
});

test("a tag that was mandatory before is not added to a note that leaves it out (ME-22)", async () => {
  const off = "validation_defaults: {invalid_field_value: warn}\n";
  const from = system({ config: `${off}mandatory_tags: [work]\n` });
  const to = system({ version: "0.2.0", config: `${off}mandatory_tags: [work, new]\n`, changes: ["      - {op: change_collection}"] });
  const root = await collection(from, { "Tasks/Call.md": task("Call", "tags: [mine]\n") });
  const result = plan(root, from, to);
  expect(problems(result)).toEqual([]);
  applyUpdate(root, result);
  expect(read(root, "Tasks/Call.md")).toMatch(/mine[\s\S]*new/u);
  expect(read(root, "Tasks/Call.md")).not.toContain("work");
  // One that the note has already does not come twice.
  const two = system({ version: "0.2.0", config: `${off}mandatory_tags: [work, new, other]\n`, changes: ["      - {op: change_collection}"] });
  const has = await collection(from, { "Tasks/Call.md": task("Call", "tags: [new]\n") });
  applyUpdate(has, plan(has, from, two));
  expect(read(has, "Tasks/Call.md").match(/new/gu)).toHaveLength(1);
  expect(read(has, "Tasks/Call.md")).toContain("other");
});

test("a link that would go elsewhere is named beside a note without a place (ER-10)", async () => {
  const link = (targets: string) => TASK.map((field) => (field.startsWith("owner") ? field.replace("[person]", targets) : field));
  const change = "      - {op: change_field, note_type: task, field: owner}";
  const moved = { person: '{folder_pattern: "People/{email}", note_name_pattern: "{title}"}' };
  const to = system({ version: "0.2.0", task: link("[person, task]"), storage: moved, changes: [change, MOVED.replace("task", "person")] });
  const from = system();
  const root = await collection(from, {
    "People/Ann.md": task("Ann").replace("note_type: task", "note_type: person"),
    "Tasks/Ann.md": task("Ann"),
    "Tasks/Call.md": task("Call", 'owner: "[[Ann]]"\n'),
  });
  expect(problems(plan(root, from, to)).map((line) => line.split(":")[0])).toEqual(["ER-10 Tasks/Call.md", expect.stringContaining("People/Ann.md")]);
});

test("a type that no operation of the history adds is named in plain words (SCE-156)", async () => {
  const from = system();
  const to = system({ version: "0.2.0", changes: ["      - {op: change_collection}"] });
  write(to, ".typedmark/schemas/place.md", schema("place", "{folder_pattern: Places}", ["title: {type: text}"]));
  const root = await collection(from, {});
  expect(problems(plan(root, from, to)).join("\n")).toContain("no operation adds the note type place");
});
