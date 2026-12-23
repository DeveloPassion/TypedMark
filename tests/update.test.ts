import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseMarkdown } from "../src/frontmatter";
import { instantiateSystem } from "../src/system";
import { applyUpdate, planUpdate, type UpdateOptions } from "../src/update";
import { validateCollection } from "../src/validator";

const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const HISTORY = [
  "  - version: 0.1.0",
  "    changes:",
  "      - {op: add_note_type, note_type: person}",
  "      - {op: add_field, note_type: person, field: title}",
  "      - {op: add_field, note_type: person, field: email}",
  "      - {op: add_note_type, note_type: task}",
  "      - {op: add_field, note_type: task, field: title}",
  "      - {op: add_field, note_type: task, field: owner}",
  "      - {op: add_field, note_type: task, field: due}",
  "      - {op: add_field, note_type: task, field: effort}",
];
const CHANGES = [
  "      - {op: add_field, note_type: task, field: place}",
  "      - {op: rename_field, note_type: task, from: due, to: due_date}",
  "      - {op: remove_field, note_type: person, field: email}",
];

function write(root: string, path: string, content: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}
const read = (root: string, path: string) => readFileSync(join(root, path), "utf8");

function schema(type: string, storage: string, fields: string[]) {
  return `---\nspecification_version: 0.1.0\nnote_type: ${type}\ndescription: A ${type}.\nstorage: ${storage}\nfrontmatter:\n${fields.map((field) => `  ${field}\n`).join("")}---\n`;
}
const PERSON = ["title: {type: text, not_blank: true}", "email: {type: text, nullable: true}"];
const TASK = [
  "title: {type: text, not_blank: true}",
  "owner: {type: link, format: note_link, validate_exists: true, targets: [person], nullable: true}",
  "due: {type: date, nullable: true}",
  "effort: {type: integer, nullable: true}",
];
const STORAGE = { person: '{folder_pattern: People, note_name_pattern: "{title}"}', task: '{folder_pattern: Tasks, note_name_pattern: "{title}"}' };

interface Release {
  version?: string;
  person?: string[];
  task?: string[];
  storage?: Partial<typeof STORAGE>;
  changes?: string[];
  config?: string;
  history?: string[];
}
function system(release: Release = {}): string {
  const root = mkdtempSync(join(tmpdir(), "typedmark-update-system-"));
  roots.push(root);
  const { version = "0.1.0", changes } = release;
  write(
    root,
    "typedmark.md",
    `---\nspecification_version: 0.1.0\nextensions: {"typedmark:systems": 0.1.0}\nname: tasks\ndescription: Tasks.\nversion: ${version}\n${release.config ?? ""}scaffold:\n  folders: [Tasks]\n---\n`,
  );
  const history = release.history ?? [...HISTORY, ...(changes ? [`  - version: ${version}`, "    changes:", ...changes] : [])];
  if (history.length) write(root, ".typedmark/history.md", `---\nspecification_version: 0.1.0\nhistory:\n${history.join("\n")}\n---\n`);
  write(root, ".typedmark/schemas/person.md", schema("person", release.storage?.person ?? STORAGE.person, release.person ?? PERSON));
  write(root, ".typedmark/schemas/task.md", schema("task", release.storage?.task ?? STORAGE.task, release.task ?? TASK));
  return root;
}
const second = (release: Release = {}) =>
  system({
    version: "0.2.0",
    person: PERSON.slice(0, 1),
    task: [...TASK.slice(0, 2), "due_date: {type: date, nullable: true}", TASK[3]!, "place: {type: text, default_value: desk}"],
    changes: CHANGES,
    ...release,
  });

const ANN = "---\nnote_type: person\ntitle: Ann\n---\nMet in 2020.\n";
const CALL = '---\nnote_type: task\ntitle: Call\nowner: "[[People/Ann]]"\n# Agreed on the phone\ndue: 2026-12-24 # morning\n---\nAsk [[Ann]] first.\n';
async function collection(from: string, notes: Record<string, string> = { "People/Ann.md": ANN, "Tasks/Call.md": CALL }) {
  const parent = mkdtempSync(join(tmpdir(), "typedmark-update-"));
  roots.push(parent);
  const root = join(parent, "mine");
  await instantiateSystem({ sourceRoot: from, targetRoot: root, collectionName: "mine", schemaDirectory });
  for (const [path, content] of Object.entries(notes)) write(root, path, content);
  return root;
}
const plan = (collectionRoot: string, fromRoot: string, toRoot: string, options?: UpdateOptions) =>
  planUpdate({ collectionRoot, fromRoot, toRoot, schemaDirectory, options });
const problems = (result: ReturnType<typeof plan>) => result.unresolved.map(({ rule, message }) => `${rule} ${message}`);
function snapshot(root: string, prefix = ""): Record<string, string> {
  return Object.assign(
    {},
    ...readdirSync(join(root, prefix), { withFileTypes: true }).map((entry) =>
      entry.isDirectory() ? snapshot(root, `${prefix}${entry.name}/`) : { [prefix + entry.name]: read(root, prefix + entry.name) },
    ),
  );
}

test("an update adds, renames, and removes fields, and the collection conforms after it (SCE-115, SCE-119)", async () => {
  const from = system(),
    to = second();
  const root = await collection(from);
  const before = snapshot(root);
  const result = plan(root, from, to);
  expect(problems(result)).toEqual([]);
  expect(snapshot(root)).toEqual(before);
  expect(result.operations.map(({ op, notes }) => [op, notes])).toEqual([
    ["add_field", 1],
    ["rename_field", 1],
    ["remove_field", 0],
  ]);
  applyUpdate(root, result);
  // The renamed key keeps its comments, its place, and the bytes of its value.
  expect(read(root, "Tasks/Call.md")).toBe(CALL.replace("due:", "due_date:").replace("# morning\n", "# morning\nplace: desk\n"));
  expect(read(root, "People/Ann.md")).toBe(ANN);
  expect(read(root, ".typedmark/schemas/task.md")).toBe(read(to, ".typedmark/schemas/task.md"));
  const config = parseMarkdown(read(root, "typedmark.md")).data;
  expect(config).toMatchObject({ name: "mine", composition: { sources: [{ name: "tasks", version: "0.2.0" }] } });
  expect(config.version).toBeUndefined();
  expect(validateCollection({ collectionRoot: root, schemaDirectory }).results).toEqual([]);
  expect(Object.keys(snapshot(root)).filter((path) => /typedmark-(new|old)$/u.test(path))).toEqual([]);
});

test("a removed field that holds a value stops the update until it is dropped (SCE-120, ME-15)", async () => {
  const from = system(),
    to = second();
  const root = await collection(from, { "People/Ann.md": ANN.replace("title: Ann\n", "title: Ann\nemail: ann@example.com\n") });
  const stopped = plan(root, from, to);
  expect(problems(stopped)).toEqual([expect.stringContaining("ME-4 People/Ann.md: 0.2.0 removes email, which holds a value; use --drop person.email")]);
  expect(stopped.files).toEqual([]);
  expect(() => applyUpdate(root, stopped)).toThrow("unresolved");
  const dropped = plan(root, from, to, { drop: ["person.email"] });
  expect(problems(dropped)).toEqual([]);
  applyUpdate(root, dropped);
  expect(read(root, "People/Ann.md")).toBe(ANN);
});

test("missing, partial, or divergent history stops the update and writes nothing (SCE-117, SCE-156)", async () => {
  const from = system();
  const root = await collection(from);
  const cases: Array<[Release, string]> = [
    [{ history: [] }, "no change history from 0.1.0 to 0.2.0"],
    [{ history: ["  - version: 0.2.0", "    changes: []"] }, "no change history from 0.1.0 to 0.2.0"],
    // The rename is never guessed from a removal and an addition.
    [{ changes: [CHANGES[0]!, CHANGES[2]!] }, "no operation adds the field task.due_date"],
    [{ changes: [...CHANGES, "      - {op: remove_field, note_type: task, field: gone}"] }, "remove_field task.gone does not apply"],
  ];
  for (const [release, message] of cases) {
    const result = plan(root, from, second(release));
    expect(problems(result).join("\n")).toContain(message);
    expect(result.files).toEqual([]);
  }
});

test("local changes survive, and a file changed on both sides is a conflict (SCE-57, SCE-112, SCE-116)", async () => {
  const from = system(),
    to = second({ person: PERSON, changes: CHANGES.slice(0, 2) });
  const root = await collection(from);
  // The release leaves person alone; line endings alone are not a local change.
  const person = schema("person", STORAGE.person, [...PERSON, "phone: {type: text, nullable: true}"]);
  write(root, ".typedmark/schemas/person.md", person);
  write(root, ".typedmark/history.md", read(root, ".typedmark/history.md").replaceAll("\n", "\r\n"));
  const local = plan(root, from, to);
  expect(problems(local)).toEqual([]);
  expect(local.artifacts).toEqual([
    { path: ".typedmark/history.md", action: "replace" },
    { path: ".typedmark/schemas/person.md", action: "keep" },
    { path: ".typedmark/schemas/task.md", action: "replace" },
  ]);

  const mine = schema("task", STORAGE.task, [...TASK, "mood: {type: text, nullable: true}"]);
  write(root, ".typedmark/schemas/task.md", mine);
  const path = ".typedmark/schemas/task.md";
  expect(problems(plan(root, from, to))).toEqual([expect.stringContaining(`${path}: Both the collection and the release changed it`)]);
  expect(problems(plan(root, from, to, { keep: [path], take: [".typedmark/schemas/person.md"] }))).toEqual([
    expect.stringContaining("person.md is not a conflict"),
  ]);

  // A kept schema keeps its notes as they are.
  const keep = plan(root, from, to, { keep: [path] });
  expect(problems(keep)).toEqual([]);
  expect(keep.files.map((file) => file.path).sort()).toEqual([".typedmark/history.md", "typedmark.md"]);

  // A schema merged by hand takes the release's operations.
  const merged = schema("task", STORAGE.task, [
    ...TASK.slice(0, 2),
    "due_date: {type: date, nullable: true}",
    TASK[3]!,
    "place: {type: text, default_value: desk}",
    "mood: {type: text, nullable: true}",
  ]);
  const reviewed = plan(root, from, to, { replace: { [path]: Buffer.from(merged) } });
  expect(problems(reviewed)).toEqual([]);
  applyUpdate(root, reviewed);
  expect(read(root, path)).toBe(merged);
  expect(read(root, ".typedmark/schemas/person.md")).toBe(person);
  expect(read(root, "Tasks/Call.md")).toContain("due_date: 2026-12-24 # morning\nplace: desk\n");
});

test("configuration merges by key, and validation defaults by entry (SCE-66)", async () => {
  const from = system({ config: "keywords: [a]\nvalidation_defaults: {path: error, unknown_field: warn}\n" });
  const to = second({ config: "keywords: [a, b]\nvalidation_defaults: {path: warn, unknown_field: warn}\n" });
  const root = await collection(from);
  write(root, "typedmark.md", read(root, "typedmark.md").replace("unknown_field: warn", "unknown_field: error"));
  const result = plan(root, from, to);
  expect(problems(result)).toEqual([]);
  applyUpdate(root, result);
  expect(parseMarkdown(read(root, "typedmark.md")).data).toMatchObject({ keywords: ["a", "b"], validation_defaults: { path: "warn", unknown_field: "error" } });
});

test("storage changes move notes and rewrite their links (ME-9)", async () => {
  const from = system();
  const to = system({
    version: "0.2.0",
    storage: { person: '{folder_pattern: Contacts, note_name_pattern: "{title}"}' },
    changes: ["      - {op: change_storage, note_type: person}"],
  });
  const root = await collection(from);
  const result = plan(root, from, to);
  expect(problems(result)).toEqual([]);
  expect(result.moves).toEqual([{ from: "People/Ann.md", to: "Contacts/Ann.md" }]);
  applyUpdate(root, result);
  expect(existsSync(join(root, "People"))).toBe(false);
  expect(read(root, "Contacts/Ann.md")).toBe(ANN);
  expect(read(root, "Tasks/Call.md")).toBe(CALL.replace("[[People/Ann]]", "[[Contacts/Ann]]"));
});

test("retyped values convert only without loss, and required values are asked for (ME-17, ME-36, MN-306)", async () => {
  const from = system();
  const retyped = (type: string, changes: string[] = [], fields: string[] = []) =>
    system({
      version: "0.2.0",
      task: [...TASK.slice(0, 3), `effort: {type: ${type}, nullable: true}`, ...fields],
      changes: [`      - {op: retype_field, note_type: task, field: effort, from_type: integer, to_type: ${type}}`, ...changes],
    });
  const root = await collection(from, { "Tasks/Call.md": "---\nnote_type: task\ntitle: Call\neffort: 3\n---\n" });
  expect(problems(plan(root, from, retyped("number")))).toEqual([]);
  expect(problems(plan(root, from, retyped("date")))).toEqual([expect.stringContaining("ME-17 Tasks/Call.md: effort cannot change from integer to date")]);

  const required = retyped("number", ["      - {op: add_field, note_type: task, field: size}"], ["size: {type: text, allowed_values: [s, l]}"]);
  expect(problems(plan(root, from, required))).toEqual([expect.stringContaining("use --value task.size=<yaml>")]);
  expect(problems(plan(root, from, required, { values: { "task.size": "xl" } })).length).toBeGreaterThan(0);
  const supplied = plan(root, from, required, { values: { "task.size": "s" } });
  expect(problems(supplied)).toEqual([]);
  applyUpdate(root, supplied);
  expect(read(root, "Tasks/Call.md")).toBe("---\nnote_type: task\ntitle: Call\neffort: 3\nsize: s\n---\n");
});

test("a stored field that no operation explains is never left behind undeclared (ME-15)", async () => {
  const from = system(),
    to = second({ person: PERSON, changes: CHANGES.slice(0, 2) });
  const root = await collection(from, { "People/Ann.md": ANN.replace("title: Ann\n", "title: Ann\nemail: ann@example.com\n") });
  const replace = { ".typedmark/schemas/person.md": Buffer.from(schema("person", STORAGE.person, PERSON.slice(0, 1))) };
  expect(problems(plan(root, from, to, { replace }))).toEqual([expect.stringContaining("ME-15 People/Ann.md: email is no longer declared for person")]);
});

test("the releases must match the recorded source, and the collection must conform first (SCE-50, SCE-110)", async () => {
  const from = system(),
    to = second();
  const root = await collection(from);
  expect(problems(plan(root, to, to)).join()).toContain("the old release is tasks 0.2.0");
  expect(problems(plan(root, from, from)).join()).toContain("Version 0.1.0 is not newer than 0.1.0");
  write(root, "Tasks/Bad.md", "---\nnote_type: task\ntitle: Bad\ndue: soon\n---\n");
  expect(problems(plan(root, from, to)).join()).toContain("The collection does not conform before the update: Tasks/Bad.md");
});

test("applying refuses a collection that changed since the plan, and a failure puts every file back", async () => {
  const from = system(),
    to = second();
  const root = await collection(from);
  const result = plan(root, from, to);
  write(root, "Tasks/Call.md", `${CALL}One more line.\n`);
  const edited = snapshot(root);
  expect(() => applyUpdate(root, result)).toThrow("Tasks/Call.md changed after the update was planned");
  expect(snapshot(root)).toEqual(edited);

  // A folder in the way of a staged file fails the write half way.
  const again = plan(root, from, to);
  mkdirSync(join(root, "typedmark.md.typedmark-new"));
  expect(() => applyUpdate(root, again)).toThrow();
  rmSync(join(root, "typedmark.md.typedmark-new"), { recursive: true, force: true });
  expect(snapshot(root)).toEqual(edited);
});
