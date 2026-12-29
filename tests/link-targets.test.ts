import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { stringify } from "yaml";
import { applyEdit, applyRetype } from "../src/folder-writes";
import { readCollectionModel, validateCollection, readingOf } from "../src/folder";
import { planAddition } from "../src/add-system";
import { editFrontmatter, planEdit } from "../src/edits";
import { planRetype } from "../src/retype";
import { instantiateSystem } from "../src/system";
import { viewTree } from "../src/tree-views";

type Data = Record<string, any>;
const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const temporary = () => {
  const root = mkdtempSync(join(tmpdir(), "typedmark-targets-"));
  roots.push(root);
  return root;
};
function put(root: string, files: Record<string, Data>) {
  for (const [path, data] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), `---\n${stringify(data, { version: "1.2" })}---\n`);
  }
}
const type = (folder_pattern: string, extra: Data = {}): Data => ({
  specification_version: "0.1.0",
  description: "A type.",
  storage: { folder_pattern, note_name_pattern: "{title}" },
  ...extra,
});
/** A type whose notes are stored beside the note that `parent` reaches. */
const beside = (targets: string[], extra: Data = {}, folder = "{parent:folder}/{parent:name}") =>
  type(folder, { frontmatter: { parent: { type: "link", format: "note_link", targets, nullable: true, ...extra } } });
const TYPES = { project: type("", { storage: { folder_pattern: "Projects" } }), area: type("Areas"), note: type("Notes"), task: beside(["project"]) };
function collection(types: Record<string, Data>, notes: Record<string, Data>, config: Data = {}) {
  const root = temporary();
  put(root, { "typedmark.md": { specification_version: "0.1.0", name: "targets", description: "Targets.", ...config } });
  put(root, Object.fromEntries(Object.entries(types).map(([name, data]) => [`.typedmark/schemas/${name}.md`, data])));
  put(root, notes);
  return root;
}
const A = { "Projects/A.md": { note_type: "project", title: "A" } };
const T = { "Projects/A/T.md": { note_type: "task", title: "T", parent: "[[A]]" } };
const findings = (root: string) => validateCollection({ collectionRoot: root, schemaDirectory }).results.map(({ path, rule_id }) => [path, rule_id]);

test("notes stored beside a note follow it when it gets a new path (ER-13)", () => {
  const root = collection(TYPES, { ...A, ...T, "Notes/A.md": { note_type: "note", title: "A" } });
  const plan = planEdit(readingOf(root, schemaDirectory), { path: "Projects/A.md", renameTo: "Projects/Z.md" });
  expect(plan.moves).toEqual([
    { from: "Projects/A.md", to: "Projects/Z.md" },
    { from: "Projects/A/T.md", to: "Projects/Z/T.md" },
  ]);
  applyEdit(root, plan);
  expect(findings(root)).toEqual([]);
});

test("notes stored beside a note follow it when it gets a new type (RT-9, ER-13)", () => {
  const root = collection({ ...TYPES, task: beside(["project", "area"]) }, { ...A, ...T });
  applyRetype(root, planRetype(readingOf(root, schemaDirectory), "Projects/A.md", "area"));
  expect(findings(root)).toEqual([]);
});

test("a retype does not send a link to another note (ER-10, FDR-163)", () => {
  const root = collection({ ...TYPES, step: beside(["area"]) }, { ...A, ...T, "Areas/A.md": { note_type: "area", title: "A" } });
  expect(planRetype(readingOf(root, schemaDirectory), "Projects/A/T.md", "step").unresolved.map((issue) => issue.rule)).toEqual(["ER-10"]);
  // Another value is an answer to the question.
  const plan = planRetype(readingOf(root, schemaDirectory), "Projects/A/T.md", "step", { values: { parent: "[[Areas/A]]" } });
  expect(plan).toMatchObject({ unresolved: [], targetPath: "Areas/A/T.md" });
});

test("a default link resolves without the targets of its field, in storage as in relationships (FDR-163)", () => {
  const types = { ...TYPES, task: beside(["project"], { default_value: "[[A]]" }) };
  expect(findings(collection(types, { "Notes/A.md": { note_type: "note", title: "A" }, "Notes/A/T.md": { note_type: "task", title: "T" } }))).toEqual([]);
});

test("a starter note finds its parent by type and alias (NTS-184, FDR-163)", async () => {
  const system = (notes: Data[]) => collection(TYPES, {}, { extensions: { "typedmark:systems": "0.1.0" }, version: "1.0.0", scaffold: { notes } });
  const instantiate = async (notes: Data[]) => {
    const targetRoot = join(temporary(), "mine");
    await instantiateSystem({ sourceRoot: system(notes), targetRoot, collectionName: "mine", schemaDirectory });
    return findings(targetRoot);
  };
  const project = { path: "Projects/A.md", note_type: "project", values: { title: "A", aliases: ["x"] } };
  const note = { path: "Notes/A.md", note_type: "note", values: { title: "A" } };
  const task = (parent: string) => ({ path: "Projects/A/T.md", note_type: "task", values: { title: "T", parent } });
  expect(await instantiate([project, note, task("[[A]]")])).toEqual([]);
  expect(await instantiate([project, task("[[x]]")])).toEqual([]);
  await expect(instantiate([note, { ...task("[[A]]"), path: "Notes/A/T.md" }])).rejects.toThrow("NTS-186");
});

test("a tree view and an added system read a link among the types of its field (CM-584, ER-10, FDR-163)", async () => {
  const types = { ...TYPES, task: beside(["project"], {}, "Tasks") };
  const task = { "Tasks/T.md": { note_type: "task", title: "T", parent: "[[A]]" } };
  const root = collection(types, { ...A, ...task, "Notes/A.md": { note_type: "note", title: "A" } });
  const forest = viewTree(
    readCollectionModel({ collectionRoot: root, schemaDirectory }),
    { specification_version: "0.1.0", select: [{ kind: "field", field: "parent", as: "parent" }] },
    { paths: ["Tasks/T.md"], result: { rows: [{ parent: "[[A]]" }] } } as unknown as Parameters<typeof viewTree>[2],
    { parent: "parent", context: "ancestors" },
  );
  expect(forest.map((node) => node.path)).toEqual(["Projects/A.md"]);

  const systems = { extensions: { "typedmark:systems": "0.1.0" }, version: "1.0.0" };
  const mine = join(temporary(), "mine");
  await instantiateSystem({ sourceRoot: collection(types, {}, { ...systems, scaffold: {} }), targetRoot: mine, collectionName: "mine", schemaDirectory });
  put(mine, { ...A, ...task });
  const starter = { path: "P/A.md", note_type: "person", values: { title: "A" } };
  const systemRoot = collection({ person: type("P") }, {}, { ...systems, name: "people", scaffold: { notes: [starter] } });
  expect(planAddition({ collectionRoot: mine, systemRoot, schemaDirectory, options: { starters: true } }).unresolved).toEqual([]);
});

test("a key that starts with a no-break space is not indentation (ER-1)", () => {
  expect(editFrontmatter("---\na: 1\n\u00a0x: 1\n---\n", { a: 2 })).toBe("---\na: 2\n\u00a0x: 1\n---\n");
});
