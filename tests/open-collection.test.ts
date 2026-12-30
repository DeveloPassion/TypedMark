import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { inspect } from "node:util";
import { ignoresCase } from "../src/names";
import { applyEdit } from "../src/folder-writes";
import { viewInFolder } from "../src/folder-view";
import { stableFiles } from "../src/snapshot";
import { diskFiles } from "../src/disk-files";
import { readCollectionModel, validatedModel, schemasIn, readingOf } from "../src/folder";
import { findingsOfEdit } from "../src/added-findings";
import { MemoryFiles } from "../src/collection-files";
import type { CollectionModel } from "../src/collection-model";
import { planCreate } from "../src/create";
import { planEdit } from "../src/edits";
import { reasonOf } from "../src/errors";
import { OpenCollection } from "../src/open-collection";
import { readNote } from "../src/read";
import { planRetype } from "../src/retype";
import { suggestTypes } from "../src/suggest-types";

const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
const registry = schemasIn(schemaDirectory);
const roots: string[] = [];
afterAll(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

const LINK = "type: link, format: note_link, nullable: true";
const kinds = (own: string) =>
  ["belongs_to", "contains", "depends_on", "related_to"]
    .map((kind) => `  ${kind}: {allowed_note_types: {${own.startsWith(kind) ? own.slice(kind.length + 1) : ""}}}\n`)
    .join("");
const type = (name: string, folder: string, fields: string, relationships = "", more = "") =>
  `---\nspecification_version: 0.4.0\nnote_type: ${name}\ndescription: D.\nstorage: {folder_pattern: "${folder}", note_name_pattern: "{title}"}\n${more}frontmatter:\n${fields}relationships:\n${kinds(relationships)}---\n`;
const PROJECT = type(
  "project",
  "Projects",
  `  code: {type: text, unique: collection, nullable: true}\n  tasks: {type: list, nullable: true, items: {type: link, format: note_link, targets: [task]}, inverse: parent, relationship_kind: contains}\n`,
  "contains task: {}",
);
const TASK = (values = "todo, done") =>
  type(
    "task",
    "Tasks",
    `  status: {type: text, default_value: todo, allowed_values: [${values}]}\n  parent: {${LINK}, targets: [project], inverse: tasks, relationship_kind: belongs_to}\n  size: {type: number, nullable: true}\n`,
    "belongs_to project: {}",
    "headings: {required_h2: [Log]}\n",
  );
const CONFIG = (more = "") =>
  `---\nspecification_version: 0.4.0\nname: open\ndescription: O.\nextensions: {"typedmark:queries": 0.1.0, "typedmark:views": 0.1.0, "typedmark:expressions": 0.1.0, "typedmark:expansion": 0.1.0}\n${more}---\n`;
const VIEW = `---\nspecification_version: 0.4.0\nview: all\ndescription: V.\nquery:\n  specification_version: 0.4.0\n  note_types: [task]\n  select:\n    - {kind: field, field: title, as: title}\n    - {kind: field, field: status, as: status}\npresentation:\n  layout: table\n  fields:\n    - {column: title, label: T}\n---\n`;
const EXPANSION = `<!-- typedmark:expansion {"id":"p","mode":"auto","state":"materialized","source":{"kind":"note_field","note":"[[Projects/P]]","field":"title"},"render":{"item":"\${value}"}} -->\nP\n<!-- /typedmark:expansion -->\n`;
const START: Record<string, string> = {
  "typedmark.md": CONFIG(),
  ".typedmark/schemas/project.md": PROJECT,
  ".typedmark/schemas/task.md": TASK(),
  ".typedmark/views/all.md": VIEW,
  "Projects/P.md": `---\nnote_type: project\ntitle: P\ntasks: ["[[Tasks/A]]"]\n---\nSee [[A]].\n`,
  "Tasks/A.md": `---\nnote_type: task\ntitle: A\nparent: "[[Projects/P]]"\nsize: 9007199254740993\n---\n\n## Log\n\n- [ ] do [[B]]\n`,
  "Tasks/B.md": `---\nnote_type: task\ntitle: B\n---\n\n## Log\n\n${EXPANSION}`,
  "Loose.md": "No frontmatter, [[Tasks/A|a link]] and ![[pic.png]].\n",
  "pic.png": "p",
};

function write(root: string, path: string, content: string | undefined) {
  if (content === undefined) return rmSync(join(root, path), { recursive: true, force: true });
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}
function collection(files = START): string {
  const root = mkdtempSync(join(tmpdir(), "typedmark-open-"));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) write(root, path, content);
  return root;
}
const opened = (files = START) =>
  new OpenCollection(registry, new MemoryFiles(Object.entries(files).map(([path, text]) => [path, Buffer.from(text)] as const)));

/** Everything in a model, with the order of its parts. A value from YAML can hold itself, and an error has another call stack each time. */
function all(value: unknown): string {
  const known = new Map<unknown, unknown>();
  const plain = (part: unknown): unknown => {
    if (part === null || typeof part !== "object" || ArrayBuffer.isView(part)) return part;
    if (known.has(part)) return known.get(part);
    const list = Array.isArray(part) || part instanceof Set || part instanceof Map;
    const copy: any = list ? [] : {};
    known.set(part, copy);
    if (part instanceof Error) Object.assign(copy, { error: part.message });
    if (list) for (const child of part) copy.push(plain(child));
    else for (const [key, child] of Object.entries(part)) if (key !== "stack") copy[key] = plain(child);
    return copy;
  };
  return inspect(plain(value), { depth: Infinity, maxArrayLength: null, maxStringLength: null, breakLength: Infinity });
}
/** Nobody may change what a model shares with the next one. */
function freeze<T>(value: T, seen = new Set<unknown>()): T {
  if (value === null || typeof value !== "object" || seen.has(value) || ArrayBuffer.isView(value)) return value;
  seen.add(value);
  for (const child of value instanceof Map || value instanceof Set ? [...value].flat() : Object.values(value)) freeze(child, seen);
  return Object.freeze(value);
}
const parts = ({ documents, notes, report, schemas }: CollectionModel) => [documents, notes, report, schemas];

test("a model of files in memory is the one of the folder", () => {
  const root = collection();
  const model = opened().model();
  expect(model.report.results).toEqual([]);
  expect(model.expansions).toHaveLength(1);
  expect(all(model)).toBe(all(validatedModel({ collectionRoot: root, schemaDirectory })));
});

test("a change of one note parses only that note, and an unchanged collection keeps its model", () => {
  const open = opened();
  const before = open.model();
  open.set("Tasks/A.md", Buffer.from(START["Tasks/A.md"]!));
  expect(open.model()).toBe(before);
  open.set("Tasks/A.md", Buffer.from(START["Tasks/A.md"]!.replace("title: A", "title: Other")));
  const after = open.model();
  const stored = (model: CollectionModel, path: string) => model.documents.find((note) => note.path === path)!.stored;
  expect(stored(after, "Tasks/B.md")).toBe(stored(before, "Tasks/B.md"));
  expect(stored(after, "Tasks/A.md")).toMatchObject({ title: "Other" });
  expect(after.report.results.map(({ path, rule_id }) => [path, rule_id])).toContainEqual(["Tasks/A.md", "NTS-146"]);
});

test("the bytes of a caller are copied", () => {
  const open = opened();
  const bytes = Buffer.from(START["Tasks/B.md"]!.replace("title: B", "title: C"));
  open.set("Tasks/B.md", bytes);
  bytes.fill(0);
  expect(open.model().documents.find(({ path }) => path === "Tasks/B.md")!.stored).toMatchObject({ title: "C" });
});

test("a folder is read again only when it changed, and its answer is never old", () => {
  const root = collection();
  const open = new OpenCollection(registry);
  const before = open.load(stableFiles(root)).model();
  expect(open.load(stableFiles(root)).model()).toBe(before);
  // The same length, so neither the size nor a coarse time shows the change.
  write(root, "Tasks/B.md", START["Tasks/B.md"]!.replace("title: B", "title: X"));
  expect(
    open
      .load(stableFiles(root))
      .model()
      .report.results.map(({ path }) => path),
  ).toContain("Tasks/B.md");
  write(root, "Tasks/B.md", START["Tasks/B.md"]!);
  expect(() => open.set("Tasks/New.md", Buffer.from("x"))).toThrow("comes from a folder");
  expect(open.load(stableFiles(root)).model().documents).toHaveLength(before.documents.length);
});

function randomOf(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  return <T>(list: readonly T[]) => list[Math.floor(next() * list.length)]!;
}
const titles = ["A", "B", "P", "Q", "Café"];
function change(pick: ReturnType<typeof randomOf>): [string, string | undefined] {
  const [title, other] = [pick(titles), pick(titles)];
  const link = pick([`[[Projects/${other}]]`, `[[${other}]]`, `[[Tasks/${other}]]`, "[[alias]]", "[[gone]]"]);
  return pick<() => [string, string | undefined]>([
    () => [
      `Tasks/${title}.md`,
      `---\nnote_type: ${pick(["task", "task", "task", "project", "nothing"])}\ntitle: ${pick([title, title, "No"])}\nstatus: ${pick(["todo", "done", "bad"])}\nparent: "${link}"\n${pick(["", "id: one\n", "aliases: [alias]\n", "deleted: true\n", "size: 9007199254740993\n", "extra: 1\n"])}---\n${pick(["", "## Log\n", `## Log\n${EXPANSION}`, `## Log\n- [ ] ${link}\n`])}`,
    ],
    () => [
      `Projects/${title}.md`,
      `---\nnote_type: project\ntitle: ${title}\ncode: ${pick(["x", "y", "null"])}\ntasks: ["${pick([`[[Tasks/${other}]]`, link])}"]\n---\n${link}\n`,
    ],
    () => [`${pick(["Tasks", "Projects"])}/${title}.md`, undefined],
    () => [
      `Tasks/${title}.md`,
      pick([
        "---\ntitle: [\n---\n",
        "plain\r\ntext",
        "---\n---\n",
        "\ufeff---\nnote_type: task\ntitle: A\n---\r\n## Log\r\n",
        "---\nnote_type: task\nself: &a [*a]\n---\n",
      ]),
    ],
    () => ["Tasks", undefined],
    () => [
      "typedmark.md",
      CONFIG(
        pick([
          "",
          'exclude_paths: ["Tasks/B*"]\n',
          "validation_defaults: {inverse_mismatch: error}\n",
          "mandatory_tags: [m]\n",
          "unknown: 1\n",
          "timezone: Europe/Brussels\n",
        ]),
      ),
    ],
    () => [".typedmark/schemas/task.md", pick([TASK(), TASK(), TASK("todo"), TASK().replace("[Log]", "[Other]"), "broken", undefined])],
    () => [".typedmark/views/all.md", pick([VIEW, VIEW.replace("field: status", "field: nothing"), undefined])],
    () => [pick(["pic.png", "Tasks/pic.png"]), pick(["p", "q", undefined])],
    () => ["Nested/typedmark.md", pick(["x", undefined])],
    () => ["Nested/Note.md", pick(["[[A]]", undefined])],
  ])();
}
test.each([1, 2, 3, 4])("after random changes, what is kept never shows (seed %i)", (seed) => {
  const pick = randomOf(seed);
  const root = collection();
  const [open, loaded] = [opened(), new OpenCollection(registry)];
  const at = { collectionRoot: root, schemaDirectory };
  let findings = 0;
  for (let step = 0; step < 60; step++) {
    const [path, content] = change(pick);
    write(root, path, content);
    if (content === undefined) open.delete(path);
    else open.set(path, Buffer.from(content));
    const fresh = validatedModel(at, { registry });
    const wanted = all(fresh);
    freeze(parts(open.model()));
    freeze(parts(loaded.load(stableFiles(root)).model()));
    expect(all(open.model()), `step ${step}: ${path}`).toBe(wanted);
    expect(all(loaded.load(stableFiles(root)).model())).toBe(wanted);
    expect(all(readCollectionModel(at, loaded.reuse))).toBe(all(readCollectionModel(at, { registry })));
    findings += fresh.report.results.length;
  }
  expect(findings).toBeGreaterThan(100);
});

test("each planner gives the same plan with what a server keeps, and changes nothing in it", () => {
  const root = collection();
  const open = new OpenCollection(registry);
  const asked: Array<(reuse?: OpenCollection["reuse"]) => unknown> = [
    (reuse) => planEdit(readingOf(root, schemaDirectory, reuse), { path: "Projects/P.md", renameTo: "Projects/Z.md" }),
    (reuse) => {
      const plan = planEdit(readingOf(root, schemaDirectory, reuse), { path: "Tasks/B.md", set: { parent: "[[P]]", status: "bad" } });
      return [plan, findingsOfEdit(readingOf(root, schemaDirectory, reuse), "Tasks/B.md", plan, ["status"])];
    },
    (reuse) => planRetype(readingOf(root, schemaDirectory, reuse), "Tasks/B.md", "project"),
    (reuse) => viewInFolder(root, schemaDirectory, "all", undefined, () => {}, reuse),
    (reuse) => suggestTypes(readingOf(root, schemaDirectory, reuse)),
  ];
  for (let round = 0; round < 2; round++)
    for (const ask of asked) {
      freeze(parts(open.load(stableFiles(root)).model()));
      freeze(parts(readCollectionModel({ collectionRoot: root, schemaDirectory }, open.reuse)));
      expect(all(ask(open.reuse))).toBe(all(ask()));
    }
  const created = planCreate(readingOf(root, schemaDirectory, open.reuse), { noteType: "task", values: { title: "New" } });
  expect(created.unresolved).toEqual([]);
  expect(readNote(open.load(stableFiles(root)).model(), "Tasks/A.md").effective).toMatchObject({ status: "todo" });
});

test("a plan with kept work still stops at each change of the collection since (ER-14)", () => {
  for (const [path, content] of [
    ["Tasks/A.md", "changed"],
    ["Tasks/New.md", "x"],
    ["new.png", "x"],
    [".typedmark/schemas/task.md", TASK("todo")],
    ["Loose.md", undefined],
  ] as const) {
    const root = collection();
    const open = new OpenCollection(registry);
    open.load(stableFiles(root)).model();
    const plan = planEdit(readingOf(root, schemaDirectory, open.reuse), { path: "Tasks/B.md", set: { status: "done" } });
    expect(plan.unresolved).toEqual([]);
    write(root, path, content);
    expect(() => applyEdit(root, plan)).toThrow("The collection changed after the plan");
  }
});

test("files in memory answer as a disk does", () => {
  const root = collection({ "typedmark.md": "x", "a/b/c.md": "c", "a/B.md": "b", "a/a.md": "a" });
  const [disk, memory] = [diskFiles(root), new MemoryFiles([["typedmark.md"], ["a/b/c.md", Buffer.from("c")], ["a/B.md"], ["a/a.md"]] as const)];
  for (const path of ["", "a", "a/b", "a/b/c.md", "no", "a/no/x", "typedmark.md/x"]) {
    expect(memory.exists(path), path).toBe(disk.exists(path));
    expect(memory.kind(path), path).toBe(disk.kind(path));
    const names = (files: typeof disk) => {
      try {
        return files.list(path).map(({ name, kind }) => [name, kind]);
      } catch (error) {
        // Below a file, Windows says that nothing is there, and Linux that the file is no folder.
        return reasonOf(error) && "refused";
      }
    };
    expect(names(memory), path).toEqual(names(disk));
  }
  expect(memory.delete("a/b/c.md")).toBe(true);
  expect([memory.exists("a/b"), memory.delete("a/b"), memory.exists("a/a.md")]).toEqual([false, false, true]);
  for (const path of ["../x.md", "a//x.md", "", "a"]) expect(() => memory.set(path)).toThrow();
});

test("a disk that ignores case finds a folder of the format in another case, also in memory", () => {
  const files = [
    ["typedmark.md", Buffer.from(START["typedmark.md"]!)],
    [".typedmark/Schemas/project.md", Buffer.from(PROJECT)],
  ] as const;
  const types = (ignoresCase: boolean) => [...new OpenCollection(registry, new MemoryFiles(files, { ignoresCase })).model().schemas.keys()];
  expect(types(true)).toEqual(["project"]);
  expect(types(false)).toEqual([]);
  // These two names have one lowercase form, and Windows keeps both files.
  const memory = new MemoryFiles(
    [
      ["A/n.md", Buffer.alloc(0)],
      ["A/ẞ.md", Buffer.from("1")],
      ["A/ß.md", Buffer.from("2")],
    ],
    { ignoresCase: true },
  );
  expect(memory.list("a").map(({ name }) => name)).toEqual(["n.md", "ß.md", "ẞ.md"]);
  expect(["a/N.MD", "A/ẞ.md", "A/ß.md", "A/SS.md"].map((path) => memory.exists(path) && Buffer.from(memory.read(path)).toString())).toEqual([
    "",
    "1",
    "2",
    false,
  ]);
  // Upper case of `ſ` is `S` in JavaScript, and not on a disk.
  expect(
    types(true).length +
      [
        ...new OpenCollection(registry, new MemoryFiles([files[0], [".typedmark/ſchemas/project.md", files[1][1]]], { ignoresCase: true }))
          .model()
          .schemas.keys(),
      ].length,
  ).toBe(1);
  expect([memory.delete("A/N.md"), memory.delete("A/n.md"), memory.exists("a/n.md")]).toEqual([false, true, false]);
});

test("a file in place of a folder is a reason in the input, also in memory", () => {
  const { [".typedmark/schemas/project.md"]: _, [".typedmark/schemas/task.md"]: __, ...rest } = START;
  const files = { ...rest, ".typedmark/schemas": "x" };
  for (const read of [() => opened(files).model(), () => validatedModel({ collectionRoot: collection(files), schemaDirectory })]) {
    let caught: unknown;
    try {
      read();
    } catch (error) {
      caught = error;
    }
    expect(reasonOf(caught)?.message).toContain("ENOTDIR");
  }
});

test("a disk that lists the configuration in another case gives the same collection", () => {
  const wanted = validatedModel({ collectionRoot: collection(), schemaDirectory });
  for (const name of ["TYPEDMARK.MD", "typedmark.MD"]) {
    const { "typedmark.md": config, ...rest } = START;
    const root = collection({ [name]: config!, ...rest });
    if (!existsSync(join(root, "typedmark.md"))) return; // The disk does not ignore case.
    expect(ignoresCase(diskFiles(root))).toBe(true);
    expect(all(validatedModel({ collectionRoot: root, schemaDirectory }))).toBe(all(wanted));
  }
});
