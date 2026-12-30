import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { stringify } from "yaml";
import { applyEdit } from "../src/folder-writes";
import { viewInFolder } from "../src/folder-view";
import { validateCollection, readingOf } from "../src/folder";
import { planEdit } from "../src/edits";
import { type PresentedTreeNode } from "../src/present";
import {
  evaluatedVersion,
  followsLine02,
  followsLine04,
  followsLine05,
  isBestEffortVersion,
  isImplementedVersion,
  specificationLine,
} from "../src/specification-lines";
import { arrangeTree, type TreeNode } from "../src/tree-views";

const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
type Data = Record<string, unknown>;
function write(root: string, path: string, content: string | Data) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), typeof content === "string" ? content : `---\n${stringify(content)}---\n`);
}
function collection(files: Record<string, string | Data>) {
  const root = mkdtempSync(join(tmpdir(), "typedmark-lines-"));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) write(root, path, content);
  return root;
}
const configuration = (specification_version: string, extra: Data = {}) => ({ specification_version, name: "lines", description: "Lines.", ...extra });
const report = (root: string, mode?: "system_definition" | "both") => validateCollection({ collectionRoot: root, schemaDirectory, mode });
const link = (extra: Data = {}) => ({ type: "link", format: "note_link", nullable: true, ...extra });

test("a version is implemented, newer in its line, or of a line that this tool does not have (FND-8 to FND-12)", () => {
  expect(["0.1.0", "0.1.1", "0.1.2", "0.2.0", "0.3.0", "0.4.0", "0.5.0"].every(isImplementedVersion)).toBe(true);
  expect(["0.1.3", "0.1.9007199254740993", "0.2.1", "0.3.1"].every(isBestEffortVersion)).toBe(true);
  for (const version of ["0.0.9", "0.6.0", "0.10.0", "1.2.0", "0.1", "0.1.0\n", "0.2.00", null, ["0.1.0"]]) {
    expect(specificationLine(version)).toBeUndefined();
    expect(isImplementedVersion(version) || isBestEffortVersion(version)).toBe(false);
  }
  expect(["0.1.1", "0.1.3", "0.2.0", "0.2.9", "9.0.0", undefined].map((version) => evaluatedVersion(version))).toEqual([
    "0.1.1",
    "0.1.2",
    "0.2.0",
    "0.2.0",
    "0.5.0",
    "0.5.0",
  ]);
  // A line keeps the rules of the ones before it.
  const lines = ["0.1.2", "0.2.0", "0.3.0", "0.4.0", "0.5.0", "0.5.1", "0.6.0"];
  expect(lines.filter(followsLine02)).toEqual(["0.2.0", "0.3.0", "0.4.0", "0.5.0", "0.5.1"]);
  expect(lines.filter(followsLine04)).toEqual(["0.4.0", "0.5.0", "0.5.1"]);
  expect(lines.filter(followsLine05)).toEqual(["0.5.0", "0.5.1"]);
  // The edition of a suite stands for the highest version of its own line only.
  expect(["0.1.1", "0.1.3", "0.2.9", "9.0.0"].map((version) => evaluatedVersion(version, "0.1.0"))).toEqual(["0.1.1", "0.1.0", "0.2.0", "0.1.0"]);
});

test.each(["0.1.0", "0.1.2", "0.2.0"])("a collection of %s can hold artifacts of both lines (FND-7)", (version) => {
  const schema = (specification_version: string) => ({ specification_version, description: "Note.", storage: { folder_pattern: "" } });
  const root = collection({
    "typedmark.md": configuration(version),
    ".typedmark/schemas/old.md": schema("0.1.1"),
    ".typedmark/schemas/new.md": schema("0.2.0"),
  });
  expect(report(root)).toMatchObject({ specification_version: version, evaluation: "complete", valid: true });
  write(root, ".typedmark/schemas/new.md", schema("0.2.1"));
  expect(report(root)).toMatchObject({ specification_version: version, evaluation: "incomplete", results: [] });
});

function board(version: string) {
  const text = { type: "text", nullable: true };
  const task = {
    specification_version: "0.1.0",
    description: "Task.",
    storage: { folder_pattern: "" },
    frontmatter: {
      status: { ...text, default_value: "open" },
      area: { ...text, default_value: "home" },
      meta: { type: "object", nullable: true, fields: { stage: { ...text, default_value: "draft" } } },
      size: { ...text, default_value: "enormous" },
      rank: { type: "number", nullable: true, default_value: 9 },
    },
  };
  const mapped = (field: string, extra: Data = {}) => ({
    kind: "mapped_field",
    definition: { type: "text", nullable: true, ...extra },
    sources: [{ note_types: ["task"], field, conversion: extra.max_length ? "conditional" : undefined }].map(({ conversion, ...source }) =>
      conversion ? { ...source, conversion } : source,
    ),
  });
  const view = (column: string, columns: string[], lane?: string) => ({
    specification_version: version,
    view: `by-${column}`,
    description: "Board.",
    query: {
      specification_version: version,
      note_types: ["task"],
      select: [
        { kind: "path", as: "path" },
        ...["status", "area", "rank"].map((field) => ({ kind: "field", field, as: field })),
        { kind: "field", field: "meta.stage", as: "stage" },
        { ...mapped("status"), as: "mapped" },
        { ...mapped("size", { allowed_values: ["small", "large"] }), as: "size" },
      ],
    },
    presentation: {
      layout: "board",
      fields: [{ column: "path" }, { column: "status" }, { column: "rank" }],
      board: { column, rank: "rank", columns: columns.map((value) => ({ value })), ...(lane ? { lanes: { column: lane } } : {}) },
    },
  });
  return collection({
    "typedmark.md": configuration("0.2.0", { extensions: { "typedmark:queries": "0.1.0", "typedmark:views": "0.1.0" } }),
    ".typedmark/schemas/task.md": task,
    ".typedmark/views/by-status.md": view("status", ["open", "done"], "area"),
    ".typedmark/views/by-stage.md": view("stage", ["draft"]),
    ".typedmark/views/by-mapped.md": view("mapped", ["open"]),
    ".typedmark/views/by-size.md": view("size", ["small"]),
    "Default.md": { note_type: "task", meta: {} },
    "Null.md": { note_type: "task", status: null, meta: { stage: null }, rank: 1 },
    "Stored.md": { note_type: "task", status: "open", area: "work", meta: { stage: "draft" }, size: "small", rank: 2 },
  });
}
/** Lane / column: notes, without the empty columns. */
const cards = (root: string, view: string) =>
  viewInFolder(root, schemaDirectory, view).lanes!.flatMap((lane) =>
    lane.columns.flatMap((column) =>
      column.rows.length ? [`${lane.label}/${column.label}: ${column.rows.map(({ path }) => path.slice(0, -3)).join(" ")}`] : [],
    ),
  );

test("a board of line 0.2 places a row by its effective value (CM-623 to CM-625)", () => {
  const root = board("0.2.0");
  expect(report(root).results).toEqual([]);
  expect(cards(root, "by-status")).toEqual(["home/open: Default", "home/Other: Null", "work/open: Stored"]);
  // The rank and the presented fields keep the projected value.
  expect(cards(root, "by-mapped")).toEqual(["/open: Stored Default", "/Other: Null"]);
  const [lane] = viewInFolder(root, schemaDirectory, "by-status").lanes!;
  expect(lane!.columns[0]!.rows).toEqual([{ path: "Default.md", values: { path: "Default.md", status: null, rank: null } }]);
  expect(cards(root, "by-stage")).toEqual(["/draft: Stored Default", "/Other: Null"]);
  // The default is no value of the mapped definition, so the row has none.
  expect(cards(root, "by-size")).toEqual(["/small: Stored", "/Other: Null Default"]);
});

test("a board of line 0.1 keeps the projected value, also in a collection of line 0.2 (FND-6)", () => {
  const root = board("0.1.0");
  expect(cards(root, "by-status")).toEqual(["work/open: Stored", "None/Other: Null Default"]);
  expect(cards(root, "by-stage")).toEqual(["/draft: Stored", "/Other: Null Default"]);
});

const outline = (nodes: ReadonlyArray<TreeNode | PresentedTreeNode>): string =>
  nodes.map((node) => `${node.path}${node.children.length ? `(${outline(node.children)})` : ""}`).join(" ");

test("the extra root of a cycle is a row on the cycle in line 0.2 (CM-589)", () => {
  // The example of the specification: Alpha is below Gamma, and Beta and Gamma are the parent of each other.
  const rows = [
    { path: "Alpha", parents: ["Gamma"] },
    { path: "Beta", parents: ["Gamma"] },
    { path: "Gamma", parents: ["Beta"] },
  ];
  expect(outline(arrangeTree(rows, { version: "0.2.0" }))).toBe("Beta(Gamma(Alpha))");
  expect(outline(arrangeTree(rows, { version: "0.1.0" }))).toBe("Alpha Beta(Gamma(Alpha))");
  // Two cycles, one below the other: only the upper one gives a root.
  const chained = [
    { path: "c", parents: ["d", "b"] },
    { path: "d", parents: ["c"] },
    { path: "root", parents: [] },
    { path: "b", parents: ["a"] },
    { path: "a", parents: ["b"] },
  ];
  expect(outline(arrangeTree(chained, { version: "0.2.0" }))).toBe("root b(c(d) a)");
  // A cycle of context rows has a context row as its root, and the one with the earlier descendant comes first.
  const above: Record<string, string[]> = { x: ["y"], y: ["x"] };
  const context = { context: "ancestors" as const, contextParents: (path: string) => above[path] };
  const below = [
    { path: "one", parents: ["y"] },
    { path: "two", parents: ["x"] },
  ];
  expect(outline(arrangeTree(below, { ...context, version: "0.2.0" }))).toBe("x(y(one) two)");
  expect(outline(arrangeTree(below, { ...context, version: "0.1.0" }))).toBe("one two");
});

test("a context row keeps the place of a descendant that a cut hides (CM-588, CM-592)", () => {
  // `late` is above `first` only through the cycle of `p` and `q`, which the path below `p` cuts.
  const above: Record<string, string[]> = { p: ["q"], q: ["p"], other: [] };
  const rows = [
    { path: "first", parents: ["q"] },
    { path: "second", parents: ["other"] },
    { path: "third", parents: ["p"] },
  ];
  const tree = arrangeTree(rows, { context: "ancestors", contextParents: (path) => above[path], version: "0.2.0" });
  expect(outline(tree)).toBe("other(second) p(q(first) third)");
});

test("a cycle and a chain of thousands of rows are arranged quickly (CM-589)", () => {
  const size = 20_000;
  const chain = (last: string[]) => Array.from({ length: size }, (_, index) => ({ path: `n${index}`, parents: index ? [`n${index - 1}`] : last }));
  const depth = (nodes: TreeNode[]) => {
    let count = 0;
    for (let level = nodes; level.length; level = level.flatMap(({ children }) => children)) count++;
    return count;
  };
  const start = performance.now();
  expect(depth(arrangeTree(chain([`n${size - 1}`]), { version: "0.2.0" }))).toBe(size);
  expect(depth(arrangeTree(chain([]), { version: "0.1.0" }))).toBe(size);
  const pairs = Array.from({ length: size }, (_, index) => ({ path: `n${index}`, parents: [`n${index ^ 1}`] }));
  expect(arrangeTree(pairs, { version: "0.2.0" })).toHaveLength(size / 2);
  expect(performance.now() - start).toBeLessThan(5000);
});

/** Notes that name their owner in `parent` and their parts in `children`. */
function parts(line: Record<"typedmark" | "task" | "legacy", string>, notes: Record<string, Data>, inverse = false, extra: Data = {}) {
  const allowed = { allowed_note_types: { task: {}, legacy: {} } };
  const schema = (type: string, specification_version: string) => ({
    specification_version,
    description: type,
    storage: { folder_pattern: "" },
    frontmatter: {
      parent: link({ relationship_kind: "belongs_to", ...(inverse ? { inverse: "children" } : {}) }),
      children: {
        type: "list",
        items: link({ nullable: undefined }),
        nullable: true,
        relationship_kind: "contains",
        ...(inverse ? { inverse: "parent" } : {}),
      },
    },
    relationships: { belongs_to: allowed, related_to: { allowed_note_types: {} }, contains: allowed },
  });
  return collection({
    "typedmark.md": configuration(line.typedmark, extra),
    ".typedmark/schemas/task.md": schema("task", line.task),
    ".typedmark/schemas/legacy.md": schema("legacy", line.legacy),
    ...Object.fromEntries(Object.entries(notes).map(([name, data]) => [`${name}.md`, { note_type: "task", ...data }])),
  });
}
const cycles = (root: string) =>
  report(root)
    .results.filter(({ rule_id }) => rule_id === "RHT-304")
    .map(({ path, relationship, severity }) => `${path} ${relationship} ${severity}`);

test("a cycle of belongs_to and contains links is an error of each note of line 0.2 on it (RHT-304, FND-96)", () => {
  const notes = {
    A: { parent: "[[B]]" },
    B: { note_type: "legacy", parent: "[[C]]" },
    C: { parent: "[[A]]" },
    Whole: { children: ["[[Part]]"] },
    Part: { children: ["[[Whole]]"], parent: "[[Whole]]" },
    Below: { parent: "[[A]]" },
  };
  const all = ["A.md", "C.md", "Part.md", "Whole.md"].map((path) => `${path} belongs_to error`);
  // The version of the note type decides, not that of typedmark.md.
  expect(cycles(parts({ typedmark: "0.1.0", task: "0.2.0", legacy: "0.1.0" }, notes))).toEqual(all);
  expect(cycles(parts({ typedmark: "0.2.0", task: "0.1.0", legacy: "0.2.0" }, notes))).toEqual(["B.md belongs_to error"]);
  expect(cycles(parts({ typedmark: "0.2.0", task: "0.1.0", legacy: "0.1.0" }, notes))).toEqual([]);
});

test("a link from or to a deleted note is no part of a cycle (RHT-305)", () => {
  const notes = {
    Gone: { deleted: true, parent: "[[Kept]]", children: ["[[Kept]]"] },
    Kept: { parent: "[[Gone]]" },
  };
  expect(cycles(parts({ typedmark: "0.2.0", task: "0.2.0", legacy: "0.2.0" }, notes))).toEqual([]);
});

test("an edit whose other side would close a cycle is refused in line 0.2 (RHT-304, ER-26)", () => {
  const notes = { Top: { children: ["[[Middle]]"] }, Middle: { parent: "[[Top]]", children: ["[[Low]]"] }, Low: { parent: "[[Middle]]" } };
  const plan = (task: string) =>
    planEdit(readingOf(parts({ typedmark: task, task, legacy: task }, notes, true), schemaDirectory), { path: "Top.md", set: { parent: "[[Low]]" } });
  expect(plan("0.2.0")).toMatchObject({ unresolved: [{ rule: "RHT-304", message: expect.stringContaining("Low.md") }], files: [] });
  expect(plan("0.1.0").unresolved).toEqual([]);
});

const forms = (name: string) => [name.normalize("NFC"), name.normalize("NFD")];
/** macOS treats both forms as one name. */
const keepsForms = (() => {
  const root = mkdtempSync(join(tmpdir(), "typedmark-forms-"));
  for (const name of forms("é")) writeFileSync(join(root, name), "");
  const count = readdirSync(root).length;
  rmSync(root, { recursive: true, force: true });
  return count === 2;
})();

test.skipIf(!keepsForms)("a path that several files have is one error of a collection of line 0.2 (CM-622)", () => {
  const schema = { specification_version: "0.1.0", description: "Note.", storage: { folder_pattern: "{title}", note_name_pattern: "{title}" } };
  const files = (version: string, extra: Data = {}) => {
    const root = collection({ "typedmark.md": configuration(version, extra), ".typedmark/schemas/note.md": schema });
    const paths = ["Café.md", "Bäckerei/plan.png", ".typedmark/assets/ö.svg", "Außen/é.txt", "Nested/ü.md"];
    for (const path of paths) for (const name of forms(path)) write(root, name, "Text.\n");
    // Files of another name in a folder of two forms have different paths.
    write(root, `${"Küche".normalize("NFC")}/a.md`, "A.\n");
    write(root, `${"Küche".normalize("NFD")}/b.md`, "B.\n");
    write(root, "Nested/typedmark.md", configuration("0.2.0"));
    return root;
  };
  const shared = (root: string, mode?: "system_definition") => report(root, mode).results.filter(({ rule_id }) => rule_id === "CM-622");
  const root = files("0.2.0", { exclude_paths: ["Außen/**"] });
  expect(shared(root).map(({ message: _, ...result }) => result)).toEqual(
    [".typedmark/assets/ö.svg", "Bäckerei/plan.png", "Café.md"].map((path) => ({
      code: "path",
      severity: "error",
      path: path.normalize("NFC"),
      rule_id: "CM-622",
    })),
  );
  // A system definition has published artifacts only (CR-14), and the version of a note type does not matter.
  expect(shared(root, "system_definition").map(({ path }) => path)).toEqual([".typedmark/assets/ö.svg".normalize("NFC")]);
  const old = files("0.1.0");
  expect(shared(old)).toEqual([]);
  const notice = (collectionRoot: string) =>
    Bun.spawnSync(["bun", resolve(import.meta.dir, "../src/cli.ts"), "validate", collectionRoot, "--schemas", schemaDirectory]).stderr.toString();
  expect(notice(old)).toContain("Notice: Café.md".normalize("NFC"));
  expect(notice(root)).toBe("");
});

test.each(["0.1.0", "0.2.0"])("an edit keeps both sides of an inverse field in step in line %s (ER-19 to ER-27)", (line) => {
  const lines = { typedmark: line, task: line, legacy: line };
  const setup = (notes: Record<string, Data>, extra: Data = {}) => parts(lines, notes, true, extra);
  const planned = (root: string, path: string, set: Data) => planEdit(readingOf(root, schemaDirectory), { path, set });
  const run = (root: string, path: string, set: Data) => {
    const plan = planned(root, path, set);
    expect(plan.unresolved).toEqual([]);
    applyEdit(root, plan);
    return (name: string) => readFileSync(join(root, `${name}.md`), "utf8");
  };
  // ER-19: every link back leaves, in each spelling. ER-25: the emptied list stays, also when it was one bare link.
  let read = run(setup({ P: { children: ["[[A]]", "[[/A|again]]"] }, A: { parent: "[[P]]" } }), "A.md", { parent: null });
  expect(read("P")).toContain("children: []\n");
  read = run(setup({ P: { children: "[[A]]" }, A: { parent: "[[P]]" } }), "A.md", { parent: null });
  expect(read("P")).toContain("children: []\n");
  read = run(setup({ P: { children: ["[[A]]"] }, A: { parent: "[[P]]" } }), "P.md", { children: [] });
  expect(read("A")).toContain("parent: null\n");
  // ER-20 and ER-21: the new link goes to the end of the list, and replaces the one link of the other side.
  read = run(setup({ P: { children: ["[[A]]"] }, Q: { children: ["[[B]]"] }, A: { parent: "[[P]]" }, B: { parent: "[[Q]]" } }), "Q.md", {
    children: ["[[B]]", "[[A]]"],
  });
  expect(read("A")).toContain('parent: "[[Q]]"\n');
  expect(read("P")).toContain("children: []\n");
  // ER-27 and ER-22: another spelling of a link that stays has no effect, also on a side that is missing.
  const spelled = setup({ P: {}, A: { parent: "[[P]]" } });
  expect(planned(spelled, "A.md", { parent: "[[/P|The plan]]" }).inverse).toEqual([]);
  // ER-23: deleted notes neither gain nor lose a link.
  const deleted = setup({ P: { deleted: true, children: ["[[A]]"] }, Q: { deleted: true }, A: { parent: "[[P]]" } });
  expect(planned(deleted, "A.md", { parent: "[[Q]]" }).inverse).toEqual([]);
  // ER-24: a restored note takes no place of another link, also when the same edit assigns the field.
  const restored = setup({ P: { deleted: true, children: ["[[A]]"] }, Q: { children: ["[[A]]"] }, A: { parent: "[[Q]]" }, B: {} });
  read = run(restored, "P.md", { deleted: undefined, children: ["[[A]]", "[[B]]"] });
  expect(read("A")).toContain('parent: "[[Q]]"\n');
  expect(read("B")).toContain('parent: "[[P]]"\n');
  // ER-26: an error of another note stops the edit, also one that only a condition finds. A warning does not.
  const cycle = { Top: { children: ["[[Low]]"] }, Low: { parent: "[[Top]]", children: [] } };
  if (line === "0.2.0") {
    const warned = setup(cycle, { validation_defaults: { invalid_relationship_instance: "warn" } });
    expect(planned(warned, "Top.md", { parent: "[[Low]]" }).unresolved).toEqual([]);
  }
  const required = setup({ P: { children: ["[[A]]"] }, A: { parent: "[[P]]", title: "A" } }, { extensions: { "typedmark:reuse": "0.1.0" } });
  const schema = readFileSync(join(required, ".typedmark/schemas/task.md"), "utf8");
  write(required, ".typedmark/schemas/task.md", schema.replace(/---\n$/u, "conditions:\n  - when: {title: {equals: A}}\n    then: {require: [parent]}\n---\n"));
  expect(report(required).results).toEqual([]);
  const refused = planned(required, "P.md", { children: [] });
  expect(refused.unresolved).toMatchObject([{ message: expect.stringContaining("A.md") }]);
  expect(refused.files).toEqual([]);
  expect(existsSync(join(required, ".typedmark-update"))).toBe(false);
});
