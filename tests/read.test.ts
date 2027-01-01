import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { stringify } from "yaml";
import { validateCollection, validatedModel, readingOf } from "../src/folder";
import { planCreate } from "../src/create";
import { planEdit } from "../src/edits";
import { reasonOf } from "../src/errors";
import { WORK } from "../src/journal";
import { describeCollection, noteFindings, readNote, summarizeFindings } from "../src/read";
import { planRetype } from "../src/retype";
import { instantiateSystem } from "../src/system";

const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
const systems = resolve(import.meta.dir, "../../TypedMarkSystemsMarketplace/systems");
const cliPath = resolve(import.meta.dir, "../src/cli.ts");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Data = Record<string, unknown>;
function folder() {
  const root = mkdtempSync(join(tmpdir(), "typedmark-read-"));
  roots.push(root);
  return root;
}
const markdown = (data: Data, body = "") => `---\n${stringify(data, { version: "1.2" })}---\n${body}`;
function write(root: string, path: string, content: string | Data) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), typeof content === "string" ? content : markdown(content));
}
const version = { specification_version: "0.4.0" };
const views = { extensions: { "typedmark:queries": "0.1.0", "typedmark:views": "0.1.0" } };
const text = { type: "text", nullable: true };

/** Projects and tasks, each in its folder, beside the files of a test. */
function collection(files: Record<string, string | Data>, config: Data = {}) {
  const root = folder();
  write(root, "typedmark.md", { ...version, name: "reading", description: "Reading.", ...config });
  const types: Record<string, Data> = {
    project: { storage: { folder_pattern: "Projects", note_name_pattern: "{title}" }, frontmatter: {} },
    task: {
      label: "Task",
      storage: { folder_pattern: "Tasks", note_name_pattern: "{title}" },
      frontmatter: {
        title: { type: "text" },
        status: { type: "text", default_value: "open" },
        note: text,
        size: { type: "integer", nullable: true },
        project: { type: "link", format: "note_link", targets: ["project"], nullable: true },
        others: { type: "list", items: { type: "link", format: "note_link" }, default_value: [] },
        source: { type: "object", nullable: true, fields: { page: { type: "link", format: "note_link", nullable: true } } },
      },
    },
  };
  for (const [type, schema] of Object.entries(types)) write(root, `.typedmark/schemas/${type}.md`, { ...version, description: `A ${type}.`, ...schema });
  for (const [path, content] of Object.entries(files)) write(root, path, content);
  return root;
}
const at = (collectionRoot: string) => ({ collectionRoot, schemaDirectory });
const read = (root: string, note: string) => readNote(validatedModel(at(root)), note);
const task = (data: Data = {}, body = "") => markdown({ note_type: "task", title: "A", ...data }, body);
function reason(run: () => unknown) {
  try {
    run();
  } catch (error) {
    return reasonOf(error);
  }
  throw new Error("Nothing was thrown");
}
function cli(...args: string[]) {
  const { exitCode, stdout, stderr } = Bun.spawnSync(["bun", cliPath, ...args]);
  return { exitCode, stdout: stdout.toString(), stderr: stderr.toString() };
}

test("describe gives the types, the views, and the state of the notes", () => {
  const root = collection(
    {
      "Tasks/A.md": task(),
      "Tasks/Old.md": task({ title: "Old", archived: true }),
      "Tasks/Gone.md": task({ title: "Gone", deleted: true }),
      "Loose.md": "No type.\n",
      "Broken.md": "---\na: [\n---\n",
      ".typedmark/views/open.md": {
        ...version,
        view: "open",
        label: "Open tasks",
        description: "What is left.",
        query: { ...version, note_types: ["task"], select: [{ kind: "field", field: "title", as: "title" }] },
        presentation: { layout: "table", fields: [{ column: "title" }] },
      },
      ".typedmark/views/wrong.md": { ...version, view: "wrong", description: "No query." },
    },
    { label: "My reading", ...views },
  );
  const described = describeCollection(validatedModel(at(root)));
  expect(described).toMatchObject({
    name: "reading",
    label: "My reading",
    description: "Reading.",
    specification_version: "0.4.0",
    extensions: views.extensions,
    notes: 5,
    without_type: 1,
    unreadable: 1,
  });
  expect(described.types).toEqual([
    { type: "project", label: "project", description: "A project.", storage: { folder_pattern: "Projects", note_name_pattern: "{title}" }, notes: 0 },
    {
      type: "task",
      label: "Task",
      description: "A task.",
      storage: { folder_pattern: "Tasks", note_name_pattern: "{title}" },
      notes: 3,
      archived: 1,
      deleted: 1,
    },
  ]);
  expect(described.views[0]).toEqual({ view: "open", label: "Open tasks", description: "What is left.", layout: "table", types: ["task"] });
  expect(described.views[1]).toMatchObject({ view: "wrong", problem: expect.any(String) });
  const { counts } = summarizeFindings(validateCollection(at(root)));
  expect(described.findings).toEqual({ evaluation: "complete", valid: false, ...counts });
});

test("describe names a type that cannot be used, and refuses a configuration that cannot be used", () => {
  const root = collection({ ".typedmark/schemas/bad.md": { ...version, description: "Bad.", frontmatter: { a: { type: "nothing" } } } });
  expect(describeCollection(validatedModel(at(root))).types.find(({ type }) => type === "bad")?.problem).toBeString();
  write(root, "typedmark.md", "---\nname: [\n---\n");
  expect(reason(() => describeCollection(validatedModel(at(root))))?.message).toStartWith("typedmark.md cannot be used: ");
  expect(reason(() => readNote(validatedModel(at(root)), "A"))?.message).toStartWith("typedmark.md cannot be used: ");
});

test("a note is named by its path with any slash, or by its id, name, or alias", () => {
  const nfd = "Cafe\u0301";
  const root = collection({
    "Tasks/A.md": task({ id: "t-1", aliases: ["First"] }),
    [`Tasks/${nfd}.md`]: task({ title: "Caf\u00e9" }),
    "Projects/v1.2.md": markdown({ note_type: "project" }),
  });
  for (const given of ["Tasks/A.md", "Tasks/A", "Tasks\\A.md", "/Tasks/A", "A", "A.md", "t-1", "First"]) expect(read(root, given).path).toBe("Tasks/A.md");
  for (const given of [`Tasks/${nfd}`, "Tasks/Caf\u00e9.md", nfd, "Caf\u00e9"]) expect(read(root, given).path).toBe("Tasks/Caf\u00e9.md");
  expect(read(root, "v1.2").path).toBe("Projects/v1.2.md");
});

test("a name of several notes is an error with their paths, and a path still reaches one", () => {
  const root = collection({ "Tasks/A.md": task(), "Projects/A.md": markdown({ note_type: "project" }), "A picture.png": "x" });
  const error = reason(() => read(root, "A"));
  expect(error).toMatchObject({ rule_id: "NL-19", paths: ["Projects/A.md", "Tasks/A.md"] });
  expect(error?.message).toContain("Projects/A.md, Tasks/A.md");
  expect(read(root, "Projects/A").type).toBe("project");
  expect(reason(() => read(root, "Nope"))?.message).toContain('"Nope"');
  expect(reason(() => read(root, "constructor"))?.message).toContain('"constructor"');
  expect(reason(() => read(root, "A picture.png"))?.message).toContain("no note");
});

test("read gives the stored values, and the effective ones that the file does not show", () => {
  const root = collection({ "Tasks/A.md": task({ note: null }, "Text.\n"), "Projects/Big.md": markdown({ note_type: "project" }) });
  const { stored, effective, title, body, type, findings } = read(root, "A");
  expect({ title, body, type, findings }).toEqual({ title: "A", body: "Text.\n", type: "task", findings: [] });
  expect(stored).toEqual({ note_type: "task", title: "A", note: null });
  expect(effective).toMatchObject({ status: "open", others: [], archived: false });
  for (const field of ["title", "note", "size", "project"]) expect(effective).not.toHaveProperty(field);
  const project = read(root, "Big");
  expect(project.title).toBe("Big");
  expect(project.effective.title).toBe("Big");
});

test("an integer above 2^53 keeps its digits as text", () => {
  const digits = "9007199254740993";
  const root = collection({ "Tasks/A.md": `---\nnote_type: task\ntitle: A\nsize: ${digits}\n---\n` });
  expect(read(root, "A").stored.size).toBe(digits);
  expect(read(root, "A").effective).not.toHaveProperty("size");
  expect(JSON.parse(cli("read", root, "A", "--schemas", schemaDirectory).stdout).stored.size).toBe(digits);
});

test("links go out of fields, lists, objects, and the body, with what they reach or why they do not", () => {
  const body = "See [[Big|the plan]], ![[pic.png]], [there](../Projects/Big.md#Goal), [[#Here]], [[Nobody]], [[A]].\n\n`[[Code]]`\n";
  const root = collection({
    "Projects/Big.md": markdown({ note_type: "project" }),
    "Tasks/B.md": task({ title: "B" }),
    "pic.png": "x",
    "Tasks/A.md": task({ project: "[[B]]", others: ["[[Big#Goal]]", "[[B]]"], source: { page: "[[Projects/Big]]" } }, body),
  });
  const links = read(root, "Tasks/A").links_out;
  expect(links.slice(0, 4)).toEqual([
    { raw: "[[B]]", field: "project", problem: "No note of type project has this name" },
    { raw: "[[Big#Goal]]", field: "others", path: "Projects/Big.md" },
    { raw: "[[B]]", field: "others", path: "Tasks/B.md" },
    { raw: "[[Projects/Big]]", field: "source.page", path: "Projects/Big.md" },
  ]);
  expect(links.slice(4)).toEqual([
    { raw: "[[Big|the plan]]", label: "the plan", path: "Projects/Big.md" },
    { raw: "![[pic.png]]", embed: true, path: "pic.png", asset: true },
    { raw: "[there](../Projects/Big.md#Goal)", label: "there", path: "Projects/Big.md" },
    { raw: "[[#Here]]", problem: "It names a place in its own note, and no note" },
    { raw: "[[Nobody]]", problem: "Nothing has this name" },
    { raw: "[[A]]", path: "Tasks/A.md" },
  ]);
});

test("links come in once for each field and once for the body, also from the note itself", () => {
  const root = collection({
    "Projects/Big.md": markdown({ note_type: "project" }, "Myself: [[Big]].\n"),
    "Tasks/A.md": task({ project: "[[Big]]" }, "[[Big]] and [[Big]] again.\n"),
    "Loose.md": "[[Big]]\n",
  });
  const { links_in } = read(root, "Big");
  expect(links_in).toHaveLength(4);
  expect(links_in).toEqual(
    expect.arrayContaining([{ path: "Projects/Big.md" }, { path: "Tasks/A.md", field: "project" }, { path: "Tasks/A.md" }, { path: "Loose.md" }]),
  );
});

test("a note without a type, and one whose frontmatter cannot be read, can be read too", () => {
  const root = collection({ "Loose.md": "Just [[A]].\n", "Tasks/A.md": task(), "Broken.md": "---\na: [\n---\nText.\n" });
  expect(read(root, "Loose")).toMatchObject({
    type: null,
    title: "Loose",
    stored: {},
    effective: {},
    body: "Just [[A]].\n",
    links_out: [{ path: "Tasks/A.md" }],
  });
  expect(read(root, "Loose").problem).toBeUndefined();
  const broken = read(root, "Broken");
  expect(broken).toMatchObject({ type: null, stored: {}, problem: expect.stringContaining("The frontmatter cannot be read") });
  expect(broken.findings.length).toBeGreaterThan(0);
});

test("CRLF, a BOM, and the state of a note stay as the file has them", () => {
  const root = collection({ "Tasks/A.md": `\ufeff${task({ archived: true, deleted: true }, "One.\nTwo.\n").replaceAll("\n", "\r\n")}` });
  expect(read(root, "A")).toMatchObject({ type: "task", archived: true, deleted: true, body: "One.\r\nTwo.\r\n" });
});

test("names of a prototype and values that JSON does not have are plain data", () => {
  const frontmatter = "note_type: task\ntitle: A\n__proto__: { x: 1 }\nconstructor: c\nendless: .inf\nring: &r [*r]\npicks: !!set { a, b }\n";
  const root = collection({ "Tasks/A.md": `---\n${frontmatter}---\n` });
  const { stored } = JSON.parse(cli("read", root, "A", "--schemas", schemaDirectory).stdout);
  expect(Object.keys(stored)).toContain("__proto__");
  expect(stored).toMatchObject({ constructor: "c", endless: "Infinity", ring: ["(this value holds itself)"], picks: ["a", "b"] });
});

test("the findings of one note stand beside the state of the complete collection", () => {
  const root = collection({ "Tasks/A.md": task(), "Tasks/B.md": task({ title: "B", size: "big" }) });
  const model = validatedModel(at(root));
  const good = noteFindings(model, "A");
  expect(good).toMatchObject({ path: "Tasks/A.md", type: "task", findings: [], collection: { evaluation: "complete", valid: false } });
  const wrong = noteFindings(model, "B");
  expect(wrong.findings).toEqual(model.report.results.filter(({ path }) => path === "Tasks/B.md"));
  expect(readNote(model, "B").findings).toEqual(wrong.findings);
});

test("a summary groups the findings, errors and frequent ones first, with a few paths", () => {
  const finding = (severity: "error" | "warn", code: string, path: string) => ({ severity, code, rule_id: "MN-1", path, message: `${code} in ${path}` });
  const many = ["a", "b", "c", "d", "d"].map((path) => finding("error", "many", path));
  const summary = summarizeFindings({ results: [finding("warn", "small", "z"), finding("error", "one", "x"), ...many] as never });
  expect(summary.counts).toEqual({ error: 6, warn: 1, info: 0 });
  expect(summary.problems.map(({ code }) => code)).toEqual(["many", "one", "small"]);
  expect(summary.problems[0]).toMatchObject({ count: 5, files: 4, paths: ["a", "b", "c"], example: "many in a" });
});

test("validate takes --note and --summary, and says the same as before without them", () => {
  const root = collection({ "Tasks/A.md": task(), "Tasks/B.md": task({ title: "B", size: "big" }) });
  const validate = (...more: string[]) => cli("validate", root, "--schemas", schemaDirectory, ...more);
  const complete = validate();
  expect(complete.exitCode).toBe(1);
  expect(complete.stdout).toBe(`${JSON.stringify(validateCollection(at(root)), null, 2)}\n`);
  expect(validate("--note", "A").exitCode).toBe(0);
  const wrong = validate("--note", "Tasks\\B.md");
  expect(wrong.exitCode).toBe(1);
  expect(JSON.parse(wrong.stdout)).not.toHaveProperty("valid");
  const summary = validate("--summary");
  expect(summary.exitCode).toBe(1);
  expect(JSON.parse(summary.stdout)).toMatchObject({ collection: { valid: false }, problems: [{ paths: ["Tasks/B.md"] }] });
  expect(validate("--note", "A", "--summary").exitCode).toBe(2);
});

test("a note whose type cannot be used does not pass", () => {
  const root = collection({
    ".typedmark/schemas/bad.md": { ...version, description: "Bad.", frontmatter: { a: { type: "nothing" } } },
    "N.md": markdown({ note_type: "bad" }),
  });
  const result = cli("validate", root, "--note", "N", "--schemas", schemaDirectory);
  expect(JSON.parse(result.stdout).problem).toContain("bad");
  expect(result.exitCode).toBe(1);
});

/** Every command with its smallest arguments; the first one is the collection. */
const commands: Record<string, (root: string, schemas: string) => string[]> = {
  query: (root, schemas) => ["query", root, "--query", "q.json", "--query-version", "0.1.0", "--schemas", schemas],
  validate: (root, schemas) => ["validate", root, "--schemas", schemas],
  "validate --note": (root, schemas) => ["validate", root, "--note", "A", "--schemas", schemas],
  describe: (root, schemas) => ["describe", root, "--schemas", schemas],
  read: (root, schemas) => ["read", root, "A", "--schemas", schemas],
  "run-vector": (root, schemas) => ["run-vector", root, "--schemas", schemas],
  instantiate: (root, schemas) => ["instantiate", root, `${root}-new`, "--name", "n", "--schemas", schemas],
  "migration-readiness": (root, schemas) => ["migration-readiness", root, "--from", "1.0.0", "--schemas", schemas],
  update: (root, schemas) => ["update", root, "--from", root, "--to", root, "--schemas", schemas],
  add: (root, schemas) => ["add", root, "--system", root, "--schemas", schemas],
  upgrade: (root, schemas) => ["upgrade", root, "--schemas", schemas],
  "effective-schema": (root, schemas) => ["effective-schema", root, "task", "--schemas", schemas],
  "suggest-types": (root, schemas) => ["suggest-types", root, "--schemas", schemas],
  view: (root, schemas) => ["view", root, "v", "--schemas", schemas],
  translations: (root, schemas) => ["translations", root, "--language", "fr", "--schemas", schemas],
  retype: (root, schemas) => ["retype", root, "A.md", "--to", "task", "--schemas", schemas],
  create: (root, schemas) => ["create", root, "task", "--schemas", schemas],
  edit: (root, schemas) => ["edit", root, "A.md", "--set", "a=1", "--schemas", schemas],
  rename: (root, schemas) => ["rename", root, "A.md", "B.md", "--schemas", schemas],
};
test.each(Object.keys(commands))("%s gives the reason of a wrong folder on one line", (name) => {
  const empty = folder();
  const good = collection({});
  const arguments_ = commands[name]!;
  const cases = [arguments_(join(empty, "nope"), schemaDirectory), arguments_(good, join(empty, "nope")), arguments_(good, good)];
  // A report on an empty folder has its own finding about typedmark.md, and a vector has no typedmark.md.
  if (name !== "validate" && name !== "run-vector") cases.push(arguments_(empty, schemaDirectory));
  for (const [index, args] of cases.entries()) {
    const { exitCode, stdout, stderr } = cli(...args);
    expect({ name, index, exitCode, stdout }).toEqual({ name, index, exitCode: 1, stdout: "" });
    expect(stderr).toEndWith("}\n");
    expect(JSON.parse(stderr)).toEqual(index === 3 ? { rule_id: "CM-1", message: expect.any(String) } : { message: expect.any(String) });
  }
});

test("a value that holds itself can be read, beside a default and a long integer", () => {
  const root = collection({ "Tasks/A.md": "---\nnote_type: task\ntitle: A\nsource: &r { self: *r, big: 9007199254740993 }\n---\n" });
  const schema = join(root, ".typedmark/schemas/task.md");
  writeFileSync(schema, readFileSync(schema, "utf8").replace("      page:\n", "      size:\n        type: integer\n        default_value: 1\n      page:\n"));
  const { stored, effective } = read(root, "A");
  expect(stored.source).toEqual({ self: "(this value holds itself)", big: "9007199254740993" });
  expect(effective.source).toMatchObject({ size: 1, big: "9007199254740993" });
  JSON.stringify(effective);
});

test("each number that this tool reads with other digits is the text of the file", () => {
  const numbers = {
    long: "3.14159265358979323846",
    tail: "0.10000000000000000555",
    whole: "1.0000000000000000001",
    huge: "1e400",
    tiny: "1e-400",
    hex: "0x20000000000001",
  };
  const plain = { half: "1.50", count: "42", large: "1e21" };
  const lines = Object.entries({ ...numbers, ...plain }).map(([field, number]) => `${field}: ${number}\n`);
  const root = collection({ "Tasks/A.md": `---\nnote_type: task\ntitle: A\n${lines.join("")}list: [1e400, 2]\n---\n` });
  const { stored, effective } = read(root, "A");
  expect(stored).toMatchObject({ ...numbers, hex: "9007199254740993", half: 1.5, count: 42, large: 1e21, list: ["1e400", 2] });
  for (const field of Object.keys({ ...numbers, ...plain })) expect(effective).not.toHaveProperty(field);
});

test("a check of one note does not pass when the check of the collection is incomplete", () => {
  const validate = (root: string, ...more: string[]) => cli("validate", root, "--note", "A", "--schemas", schemaDirectory, ...more);
  const newer = collection({ "Tasks/A.md": task() }, { specification_version: "0.4.7" });
  const unknown = collection({ "Tasks/A.md": task() }, { extensions: { "a:b": "1.0.0" } });
  const viewed = collection({ "Tasks/A.md": task() }, views);
  for (const [result, part] of [
    [validate(newer), "0.4.7"],
    [validate(unknown), "a:b"],
    [validate(viewed, "--scope", "core"), "typedmark:views"],
  ] as const) {
    expect(result.exitCode).toBe(1);
    const { problem, findings } = JSON.parse(result.stdout);
    expect(findings).toEqual([]);
    expect(problem).toContain(part);
    expect(problem).toContain("cannot tell");
  }
  expect(validate(viewed).exitCode).toBe(0);
  expect(read(unknown, "A").problem).toContain("a:b");
});

test("a note whose note_type is no name of a type has a problem, also when the finding is off", () => {
  const root = collection(
    { "A.md": markdown({ note_type: 5 }), "B.md": markdown({ note_type: "zz" }), "C.md": markdown({ x: 1 }) },
    { validation_defaults: { invalid_note_type_mapping: "off" } },
  );
  const model = validatedModel(at(root));
  expect(model.report.valid).toBe(true);
  expect(noteFindings(model, "A").problem).toBe("The collection has no type 5 that a note can have");
  expect(noteFindings(model, "B").problem).toBe('The collection has no type "zz" that a note can have');
  expect(noteFindings(model, "C").problem).toBeUndefined();
  expect(cli("validate", root, "--note", "A", "--schemas", schemaDirectory).exitCode).toBe(1);
});

test("the answer names the fields that give a number as text", () => {
  const frontmatter =
    'title: A\nsize: 9007199254740993\nnote: "9007199254740993"\nhalf: 1.5\nends: [.inf, 2, -.inf]\nnot: .nan\nin: { deep: [{ x: 1e400 }], y: "1e400" }\n';
  const root = collection({ "Tasks/A.md": `---\nnote_type: task\n${frontmatter}---\n`, "Tasks/B.md": task({ title: "B" }) });
  const { stored, numbers_as_text } = read(root, "A");
  expect(stored).toMatchObject({ size: "9007199254740993", note: "9007199254740993", ends: ["Infinity", 2, "-Infinity"], not: "NaN" });
  expect(numbers_as_text).toEqual(["size", "ends", "not", "in.deep.x"]);
  expect(read(root, "B")).not.toHaveProperty("numbers_as_text");
});

test("a path that starts with two dashes goes after a separate --, or starts with ./", () => {
  const root = collection({ "--x.md": "x", "Tasks/A.md": task() });
  const schemas = ["--schemas", schemaDirectory];
  const call = (command: string, ...args: string[]) => cli(command, root, ...schemas, ...args);
  expect(call("rename", "--x.md", "x.md")).toMatchObject({ exitCode: 2, stderr: expect.stringContaining("Write a path that starts with -- as ./--x.md") });
  for (const places of [
    ["--", "--x.md", "--y.md"],
    ["./--x.md", "./--y.md"],
  ]) {
    const { exitCode, stdout } = call("rename", ...places);
    expect([exitCode, JSON.parse(stdout).moves]).toEqual([0, [{ from: "--x.md", to: "--y.md" }]]);
  }
  expect(call("rename", "x.md", "--write").exitCode).toBe(2);
  expect(JSON.parse(call("read", "--", "--x").stdout).path).toBe("--x.md");
  expect(JSON.parse(call("read", "./--x").stdout).path).toBe("--x.md");
  expect(JSON.parse(call("validate", "--note", "./--x.md").stdout).path).toBe("--x.md");
  expect(JSON.parse(call("edit", "--set", "a=b", "--", "--x.md").stdout).unresolved[0].message).toContain("--x.md");
  expect(JSON.parse(call("retype", "--to", "task", "--", "--x.md").stdout).path).toBe("--x.md");
  for (const option of ["--write", "--only-note", "--set"]) expect(call("edit", option).exitCode).toBe(2);
});

test("the first of two notes with one id has the finding too, and the report stays the same", () => {
  const root = collection({ "Tasks/A.md": task({ id: "x" }), "Tasks/B.md": task({ title: "B", id: "x" }), "Tasks/C.md": task({ title: "C", id: "x" }) });
  const model = validatedModel(at(root));
  expect(model.report.results.map(({ path }) => path)).toEqual(["Tasks/B.md", "Tasks/C.md"]);
  const messages = (note: string) => noteFindings(model, note).findings.map(({ path, rule_id, severity, message }) => ({ path, rule_id, severity, message }));
  const finding = (path: string, other: string) => ({ path, rule_id: "MN-48", severity: "error" as const, message: `id duplicates ${other}` });
  expect(messages("Tasks/A")).toEqual([finding("Tasks/A.md", "Tasks/B.md"), finding("Tasks/A.md", "Tasks/C.md")]);
  expect(messages("Tasks/B")).toEqual([finding("Tasks/B.md", "Tasks/A.md")]);
  expect(readNote(model, "Tasks/A").findings).toEqual(noteFindings(model, "Tasks/A").findings);
  expect(cli("validate", root, "--note", "Tasks/A", "--schemas", schemaDirectory).exitCode).toBe(1);
});

test("each command that needs the configuration gives the same reason when it cannot be used", () => {
  const root = collection({ "Tasks/A.md": task(), "Loose.md": "x" }, { nme: "typo" });
  const reasons = [["describe"], ["read", "A"], ["effective-schema", "task"], ["suggest-types"], ["translations", "--language", "fr"]].map(
    ([command, ...args]) => {
      const { exitCode, stdout, stderr } = cli(command!, root, ...args, "--schemas", schemaDirectory);
      expect({ command, exitCode, stdout }).toEqual({ command, exitCode: 1, stdout: "" });
      return stderr;
    },
  );
  expect(new Set(reasons).size).toBe(1);
  const { message } = JSON.parse(reasons[0]!);
  expect(message).toBe("typedmark.md cannot be used: Unrecognized structural key in typedmark.md");
  // A command that writes keeps its plan.
  const plans = [
    ["edit", "Tasks/A.md", "--set", "status=done"],
    ["rename", "Tasks/A.md", "Tasks/B.md"],
    ["retype", "Tasks/A.md", "--to", "project"],
    ["create", "task", "--set", "title=New"],
  ];
  for (const [command, ...args] of plans) {
    const { exitCode, stdout, stderr } = cli(command!, root, ...args, "--write", "--schemas", schemaDirectory);
    const { unresolved, written } = JSON.parse(stdout);
    expect({ command, exitCode, stderr, written, messages: unresolved.map((issue: Data) => issue.message) }).toEqual({
      command,
      exitCode: 1,
      stderr: "",
      written: false,
      messages: [message],
    });
  }
});

test("a plan names a typedmark.md that is no YAML, and mappings that cannot be read, with their rule", () => {
  const root = collection({ "Tasks/A.md": task() });
  const plans = () => [
    planEdit(readingOf(root, schemaDirectory), { path: "Tasks/A.md", set: { status: "done" } }).unresolved,
    planRetype(readingOf(root, schemaDirectory), "Tasks/A.md", "project").unresolved,
    planCreate(readingOf(root, schemaDirectory), { noteType: "task", values: { title: "New" } }).unresolved,
  ];
  write(root, "typedmark.md", "---\nname: [\n---\n");
  expect(plans()).toEqual(["CM-537", "CM-537", "ER-34"].map((rule) => [{ rule, message: expect.stringMatching(/^typedmark\.md cannot be used: /u) }]));
  const mapping = { kind: "fixed", note_type: "nope", when: { path: { under: "Tasks/" } } };
  write(root, "typedmark.md", { ...version, name: "reading", description: "Reading.", note_type_mappings: [mapping] });
  for (const unresolved of plans()) expect(unresolved).toEqual([{ rule: expect.any(String), message: expect.stringContaining("nope") }]);
});

test.each(["effective-schema", "view", "read", "create", "edit", "rename", "retype", "instantiate"])("%s without its argument is a wrong call", (command) => {
  const more = command === "instantiate" ? ["--name", "x"] : command === "retype" ? ["--to", "task"] : [];
  const root = collection({});
  const { exitCode, stdout } = cli(command, root, "--schemas", schemaDirectory, ...more);
  expect([exitCode, stdout]).toEqual([2, ""]);
  if (command === "rename") expect(cli(command, root, "A.md", "--schemas", schemaDirectory).exitCode).toBe(2);
  expect(cli(command, "--schemas", schemaDirectory).exitCode).toBe(2);
});

test("an unknown note, type, or view, and a file that is not there, are reasons on one line", () => {
  const root = collection({ "Tasks/A.md": task(), "bad.json": "{" });
  const query = (file: string) => ["query", root, "--query", file, "--query-version", "0.1.0"];
  const cases = [
    ["read", root, "Nope"],
    ["validate", root, "--note", "Nope"],
    ["effective-schema", root, "nope"],
    ["view", root, "nope"],
    query(join(root, "nope.json")),
    query(join(root, "bad.json")),
  ];
  for (const args of cases) {
    const { exitCode, stdout, stderr } = cli(...args, "--schemas", schemaDirectory);
    expect({ args, exitCode, stdout }).toEqual({ args, exitCode: 1, stdout: "" });
    expect(JSON.parse(stderr).message).toBeString();
  }
  for (const args of [
    ["read", root],
    ["describe", root, "--language", "x y"],
    ["validate", root, "--mode", "nope"],
  ])
    expect(cli(...args, "--schemas", schemaDirectory).exitCode).toBe(2);
});

test("a collection without its configuration after an interrupted write says how to recover", () => {
  const root = collection({ "Tasks/A.md": task() });
  mkdirSync(join(root, WORK));
  rmSync(join(root, "typedmark.md"));
  const { exitCode, stderr } = cli("describe", root, "--schemas", schemaDirectory);
  expect(exitCode).toBe(1);
  expect(JSON.parse(stderr)).toEqual({ message: expect.stringContaining("--recover") });
});

test.each(["action-management", "meeting-management"])("%s can be described, in French too, and each of its notes read", async (system) => {
  const root = join(folder(), "mine");
  await instantiateSystem({ sourceRoot: join(systems, system), targetRoot: root, collectionName: "mine", schemaDirectory });
  const model = validatedModel(at(root));
  const described = describeCollection(model);
  expect(described).toMatchObject({ name: "mine", without_type: 0, findings: { valid: true, error: 0 } });
  expect(described.sources?.map(({ name }) => name)).toEqual([`@developassion/${system}`]);
  expect(described.views.every(({ types, problem }) => types!.length > 0 && problem === undefined)).toBe(true);
  const french = describeCollection(model, { language: "fr-BE" });
  expect(french.types.map(({ type }) => type)).toEqual(described.types.map(({ type }) => type));
  expect(french.types.map(({ label }) => label)).not.toEqual(described.types.map(({ label }) => label));
  let linked = 0;
  for (const { path } of model.documents) {
    const note = readNote(model, path);
    expect(note.links_out.filter(({ problem }) => problem)).toEqual([]);
    for (const { path: target } of note.links_out) expect(readNote(model, target!).links_in.map((link) => link.path)).toContain(path);
    linked += note.links_out.length;
  }
  expect(linked).toBeGreaterThan(0);
});
