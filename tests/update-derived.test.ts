import { expect, test } from "bun:test";
import { validateCollection } from "../src/folder";
import { applyUpdate } from "../src/update";
import {
  collection,
  HISTORY,
  PERSON,
  plan,
  problems,
  read,
  type Release,
  schema,
  schemaDirectory,
  snapshot,
  STORAGE,
  system,
  TASK,
  write,
} from "./update-fixture";

/* A release with fields that are derived from others: each note of the type has the value after the update. */

const CODE = "code: {type: text, nullable: true}";
const SLUG = 'slug: {type: text, computed: "${lowercase(title)}-${code}"}';
const YEAR = "year: {type: integer, from_date: {field: due, part: YYYY}, nullable: true}";
const add = (field: string) => `      - {op: add_field, note_type: task, field: ${field}}`;
const MOVED = "      - {op: change_storage, note_type: task}";
const first = [...HISTORY, add("code")];
/** A system at line 0.5 whose tasks have a code. */
function derived(release: Release = {}): string {
  const { changes, version = "0.1.0" } = release;
  const history = [...first, ...(changes ? [`  - version: ${version}`, "    changes:", ...changes] : [])];
  const root = system({ task: [...TASK, CODE], history, ...release });
  for (const path of Object.keys(snapshot(root)))
    write(
      root,
      path,
      read(root, path).replaceAll("0.1.0\n", (line, at, text) => (text.slice(0, at).endsWith("specification_version: ") ? "0.5.0\n" : line)),
    );
  return extended(root, '"typedmark:expressions": 0.1.0');
}
function extended(root: string, extension: string): string {
  write(root, "typedmark.md", read(root, "typedmark.md").replace("extensions: {", `extensions: {${extension}, `));
  return root;
}
const next = (task: string[], changes: string[], more: Release = {}) => derived({ version: "0.2.0", task, changes, ...more });
const both = ({ changes = [], ...more }: Release = {}) => next([...TASK, CODE, SLUG, YEAR], [add("slug"), add("year"), ...changes], more);
const task = (title: string, more = "") => `---\nnote_type: task\n${title && `title: ${title}\n`}${more}---\nText.\n`;
const findings = (root: string) => validateCollection({ collectionRoot: root, schemaDirectory }).results;
function update(root: string, ...given: [string, string, Parameters<typeof plan>[3]?]) {
  const result = plan(root, ...given);
  expect(problems(result)).toEqual([]);
  applyUpdate(root, result);
  expect(findings(root)).toEqual([]);
  return result;
}

test("a release that adds derived fields brings the value into each note, and the next one changes none (FDR-233, FDR-298)", async () => {
  const [from, to] = [derived(), both()];
  const marked = `\ufeff${task("B", "# When\ndue: 2026-12-24\ncode: b2 # of the client\n").replaceAll("\n", "\r\n")}`;
  const root = await collection(from, { "Tasks/A.md": task("A", "code: a1\n"), "Tasks/B.md": marked });
  const result = update(root, from, to);
  expect(result.operations.map(({ notes }) => notes)).toEqual([2, 2]);
  expect(read(root, "Tasks/A.md")).toBe(task("A", "code: a1\nslug: a-a1\nyear: null\n"));
  expect(read(root, "Tasks/B.md")).toBe(marked.replace("# of the client\r\n", "# of the client\r\nslug: b-b2\r\nyear: 2026\r\n"));
  const changes = [add("slug"), add("year"), "  - version: 0.3.0", "    changes:", "      - {op: change_collection}"];
  const later = next([...TASK, CODE, SLUG, YEAR], changes, { version: "0.3.0", history: [...first, "  - version: 0.2.0", "    changes:", ...changes] });
  const notes = [read(root, "Tasks/A.md"), read(root, "Tasks/B.md")];
  expect(update(root, to, later).files.filter(({ path }) => path.startsWith("Tasks/"))).toEqual([]);
  expect([read(root, "Tasks/A.md"), read(root, "Tasks/B.md")]).toEqual(notes);
});

test("one note of many without a result stops the update, with its name and the reason (FDR-232)", async () => {
  const [from, to] = [derived(), both()];
  const root = await collection(from, { "Tasks/A.md": task("A", "code: a\n"), "Tasks/B.md": task("B"), "Tasks/C.md": task("C", "code: c\n") });
  const before = snapshot(root);
  const result = plan(root, from, to);
  expect(problems(result)).toEqual([
    "FDR-232 Tasks/B.md: slug cannot be derived from other fields: Reference code has no concrete text value; correct those fields in the note first",
  ]);
  expect(result.files).toEqual([]);
  expect(snapshot(root)).toEqual(before);
});

test("a value that somebody typed is replaced only after --drop, with its comments in place (ME-15)", async () => {
  const [from, to] = [derived(), both()];
  const typed = (slug: string, year: string) => task("A", `code: a1\ndue: 2026-12-24\n# Mine\nslug: ${slug} # old\nyear: ${year}\n`);
  const root = await collection(from, { "Tasks/A.md": typed("own", "1999") });
  const asks = (field: string, value: string) =>
    `ME-15 Tasks/A.md: ${field} is derived from other fields now, as ${value}, and the note stores another value; use --drop task.${field} to replace it`;
  expect(problems(plan(root, from, to))).toEqual([asks("slug", '"a-a1"'), asks("year", "2026")]);
  expect(problems(plan(root, from, to, { drop: ["task.slug"] }))).toEqual([asks("year", "2026")]);
  update(root, from, to, { drop: ["task.slug", "task.year"] });
  expect(read(root, "Tasks/A.md")).toBe(typed("a-a1", "2026"));
});

test("an answer for a derived field is refused once for all notes, and the derived value is none", async () => {
  const [from, to] = [derived(), both()];
  const root = await collection(from, { "Tasks/A.md": task("A", "code: a\ndue: 2026-12-24\n"), "Tasks/B.md": task("B", "code: b\ndue: 2026-12-25\n") });
  expect(problems(plan(root, from, to, { values: { "task.year": 2027 } }))).toEqual([
    "FDR-298 --value task.year: year is derived from other fields. Change those, and it follows",
  ]);
  update(root, from, to, { values: { "task.year": 2026 } });
});

test("another zone of the collection changes the day that a date part has", async () => {
  const fields = [...TASK, CODE, "at: {type: datetime, nullable: true}", "day: {type: integer, from_date: {field: at, part: DD}, nullable: true}"];
  const history = [...first, add("at"), add("day")];
  const from = derived({ task: fields, history, config: "timezone: UTC\n" });
  const zone = ["  - version: 0.2.0", "    changes:", "      - {op: change_collection}"];
  const to = derived({ version: "0.2.0", task: fields, history: [...history, ...zone], config: "timezone: Pacific/Auckland\n" });
  const note = (day: number) => task("A", `at: 2027-03-04T20:00:00Z\nday: ${day}\n`);
  const root = await collection(from, { "Tasks/A.md": note(4) });
  update(root, from, to);
  expect(read(root, "Tasks/A.md")).toBe(note(5));
});

test("the new place of a note reads the derived value (ME-9)", async () => {
  const storage = { ...STORAGE, task: '{folder_pattern: "Tasks/{year}", note_name_pattern: "{title}"}' };
  const [from, to] = [derived(), both({ changes: [MOVED], storage })];
  const root = await collection(from, { "Tasks/A.md": task("A", "code: a\ndue: 2026-12-24\n"), "Log.md": "[[Tasks/A]]\n" });
  expect(update(root, from, to).moves).toEqual([{ from: "Tasks/A.md", to: "Tasks/2026/A.md" }]);
  expect(read(root, "Log.md")).toBe("[[Tasks/2026/A]]\n");
});

test("a derived value reads the title that a new name gives, and a place that reads this value follows (FDR-233)", async () => {
  const free = ["title: {type: text}", ...TASK.slice(1), CODE];
  const from = derived({ task: free, storage: { ...STORAGE, task: "{folder_pattern: Tasks}" } });
  const to = (storage: string, slug = SLUG) => next([...free, slug], [add("slug"), MOVED], { storage: { ...STORAGE, task: storage } });
  const notes = { "Tasks/A.md": task("", "code: a1\n"), "Tasks/B (x).md": task("", "code: b2\n"), "Tasks/C (x).md": task("Own", "code: c3\n") };
  const named = await collection(from, notes);
  update(named, from, to('{folder_pattern: Tasks, note_name_pattern: "{code}"}'));
  expect([read(named, "Tasks/a1.md"), read(named, "Tasks/b2.md")]).toEqual([task("", "code: a1\nslug: a1-a1\n"), task("", "code: b2\nslug: b2-b2\n")]);
  const beside = await collection(from, notes);
  update(beside, from, to('{folder_pattern: "Tasks/{slug}", note_name_pattern: "{code}"}'));
  expect(read(beside, "Tasks/a1-a1/a1.md")).toBe(task("", "code: a1\nslug: a1-a1\n"));
  // The title can change without a move, because a part of the name is a suffix now.
  const suffix = await collection(from, notes);
  expect(update(suffix, from, to('{folder_pattern: Tasks, note_name_suffix: {pattern: " (x)", optional: true}}')).moves).toEqual([]);
  expect(read(suffix, "Tasks/B (x).md")).toBe(task("", "code: b2\nslug: b-b2\n"));
  expect(read(suffix, "Tasks/A.md")).toBe(task("", "code: a1\nslug: a-a1\n"));
  expect(read(suffix, "Tasks/C (x).md")).toBe(task("Own", "code: c3\nslug: own-c3\n"));
  // A name that is made from itself has no end.
  const endless = to('{folder_pattern: Tasks, note_name_pattern: "{slug}"}', 'slug: {type: text, computed: "${title}+"}');
  expect(problems(plan(await collection(from, notes), from, endless))).toEqual(["ME-9 The notes do not settle under the new storage rules"]);
});

test("a new name leaves a wrong derived value alone, and names a text that it cannot change", async () => {
  const fields = ["title: {type: text}", ...TASK.slice(1), CODE, SLUG];
  const history = [...first, add("slug")];
  const free = { ...STORAGE, task: "{folder_pattern: Tasks}" };
  const config = "validation_defaults: {invalid_field_value: warn}\n";
  const from = derived({ task: fields, history, storage: free, config });
  const storage = { ...STORAGE, task: '{folder_pattern: Tasks, note_name_pattern: "{code}"}' };
  const to = derived({ version: "0.2.0", task: fields, history: [...history, "  - version: 0.2.0", "    changes:", MOVED], storage, config });
  const root = await collection(from, { "Tasks/A.md": task("", "code: a1\nslug: mine\n"), "Tasks/B.md": task("", "code: b2\nslug: b-b2\n") });
  const result = plan(root, from, to);
  expect(problems(result)).toEqual([]);
  applyUpdate(root, result);
  expect([read(root, "Tasks/a1.md"), read(root, "Tasks/b2.md")]).toEqual([task("", "code: a1\nslug: mine\n"), task("", "code: b2\nslug: b2-b2\n")]);
  const tied = await collection(from, { "Tasks/A.md": task("", "code: a1\nslug: &s a-a1\nother: *s\n") });
  expect(problems(plan(tied, from, to))).toEqual(["ER-1 Tasks/A.md: Changing slug would also change another key of the frontmatter"]);
});

test("a field of an abstract type or of a property set that the type gets is derived too, and its answer can name the abstract type", async () => {
  const shared = (root: string, year: string) => {
    write(root, ".typedmark/schemas/dated.md", schema("dated", "", [year]).replace("storage: \n", "abstract: true\n").replace("0.1.0", "0.5.0"));
    return extended(root, '"typedmark:reuse": 0.1.0');
  };
  const EXTENDS = "extends: dated\n";
  const typed = (root: string, more: string) => {
    write(root, ".typedmark/schemas/task.md", read(root, ".typedmark/schemas/task.md").replace("frontmatter:\n", `${more}frontmatter:\n`));
    write(
      root,
      ".typedmark/property-sets/coded.md",
      '---\nspecification_version: 0.5.0\nproperty_set: coded\ndescription: C.\nfrontmatter:\n  mark: {type: text, computed: "${uppercase(code)}", nullable: true}\n---\n',
    );
    return root;
  };
  const history = [...first, "      - {op: add_note_type, note_type: dated}", "      - {op: add_field, note_type: dated, field: kind}"];
  const KIND = "kind: {type: text, nullable: true}";
  const from = typed(shared(derived({ history }), KIND), EXTENDS);
  const changes = [
    "  - version: 0.2.0",
    "    changes:",
    "      - {op: change_field, note_type: dated, field: kind}",
    "      - {op: add_field, note_type: dated, field: stamp}",
    "      - {op: change_note_type, note_type: task}",
  ];
  const to = typed(
    shared(
      derived({ version: "0.2.0", history: [...history, ...changes] }),
      'kind: {type: text, computed: "${title}?"}\n  stamp: {type: text, computed: "${title}!"}',
    ),
    `${EXTENDS}property_sets: [coded]\n`,
  );
  const root = await collection(from, { "Tasks/A.md": task("A", "code: a\n"), "Tasks/B.md": task("B", "kind: own\nstamp: own\n") });
  const asks = (field: string, value: string) =>
    `ME-15 Tasks/B.md: ${field} is derived from other fields now, as ${value}, and the note stores another value; use --drop task.${field} to replace it, or --drop dated.${field} for every type that inherits it`;
  expect(problems(plan(root, from, to)).filter((line) => line.startsWith("ME-15"))).toEqual([asks("kind", '"B?"'), asks("stamp", '"B!"')]);
  const drop = { drop: ["dated.stamp"] };
  write(root, "Tasks/B.md", task("B", "code: b\nkind: own\nstamp: own\n"));
  expect(problems(plan(root, from, to, { ...drop, values: { "task.kind": "x" } }))).toEqual([expect.stringContaining("--value task.kind: kind is derived")]);
  expect(problems(plan(root, from, to, { ...drop, values: { "dated.kind": "x" } }))).toEqual([expect.stringContaining("--value dated.kind: kind is derived")]);
  update(root, from, to, { drop: ["dated.kind", "dated.stamp"] });
  expect(read(root, "Tasks/A.md")).toBe(task("A", "kind: A?\nstamp: A!\nmark: A\ncode: a\n"));
  expect(read(root, "Tasks/B.md")).toBe(task("B", "code: b\nkind: B?\nstamp: B!\nmark: B\n"));
});

test("a person keeps a field that no operation explains, and nothing is derived for a type that the release leaves alone", async () => {
  const from = derived();
  const to = next([...TASK, CODE, SLUG], [add("slug")], { person: PERSON });
  const person = "---\nnote_type: person\ntitle: Ann\nslug: own\n---\n";
  const root = await collection(from, { "People/Ann.md": person });
  const result = plan(root, from, to);
  expect(problems(result)).toEqual([]);
  expect(result.files.filter(({ path }) => path.startsWith("People/"))).toEqual([]);
});
