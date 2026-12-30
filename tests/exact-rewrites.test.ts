import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { stringify } from "yaml";
import { applyCreate, applyEdit, applyRetype } from "../src/folder-writes";
import { readingOf } from "../src/folder";
import { planCreate } from "../src/create";
import { planEdit, type EditRequest } from "../src/edits";
import { planRetype, type RetypeOptions } from "../src/retype";

const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
type Data = Record<string, unknown>;
const big = "9007199254740993";
const huge = "123456789012345678901234567890";
const runtime = { instant: () => "2027-01-02T10:00:00Z", uuid: () => "00000000-0000-4000-8000-000000000000" };
const allowed = (...types: string[]) => ({ allowed_note_types: Object.fromEntries(types.map((type) => [type, {}])) });
const none = { belongs_to: allowed(), related_to: allowed() };
const any = { type: "any", nullable: true };
const peers = {
  type: "list",
  default_value: [],
  items: { type: "link", format: "note_link", targets: ["one", "two"] },
  relationship_kind: "related_to",
  inverse: "peers",
};
const time = { type: "object", nullable: true, fields: { id: { type: "integer" }, at: { type: "datetime", nullable: true, generated: "now_on_write" } } };

/** Types that hold any value, a list of peers with its other side, and a time in an object. */
function collection(notes: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "typedmark-exact-"));
  roots.push(root);
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const extensions = { "typedmark:expansion": "0.1.0", "typedmark:expressions": "0.1.0", "typedmark:authoring": "0.1.0" };
  const artifact = (path: string, data: Data) => write(path, `---\n${stringify({ specification_version: "0.4.0", description: "D.", ...data })}---\n`);
  artifact("typedmark.md", { name: "exact", extensions });
  const relationships = { ...none, related_to: allowed("one", "two") };
  const frontmatter = {
    v: any,
    f: { type: "number", nullable: true },
    i: { type: "integer", nullable: true },
    s: { type: "text", nullable: true },
    peers,
    o: time,
  };
  artifact(".typedmark/schemas/one.md", { storage: { folder_pattern: "N" }, relationships, frontmatter });
  artifact(".typedmark/schemas/two.md", {
    storage: { folder_pattern: "N" },
    relationships,
    frontmatter: { ...frontmatter, v: { type: "text", nullable: true }, w: any },
  });
  artifact(".typedmark/schemas/plain.md", { storage: { folder_pattern: "M" }, relationships: none });
  for (const [path, text] of Object.entries(notes)) write(path, text);
  return root;
}
const read = (root: string, path: string) => readFileSync(join(root, path), "utf8");
const edit = (root: string, request: EditRequest) => {
  const plan = planEdit(readingOf(root, schemaDirectory), { runtime, ...request });
  expect(plan.unresolved).toEqual([]);
  applyEdit(root, plan);
  return plan;
};
const retype = (root: string, path: string, to: string, options: RetypeOptions = {}) =>
  planRetype(readingOf(root, schemaDirectory), path, to, { runtime, ...options });
const name = (path: string, values: Data = {}) => ({ noteType: "one", name: path, values, runtime });

const holders: Array<[string, (link: string) => string]> = [
  ["a list of objects", (link) => `v:\n  - ref: "${link}"\n    id: ${big}\n`],
  ["an object", (link) => `v:\n  ref: "${link}"\n  id: ${big}\n  more: [ 0x20000000000001, ${huge}, 5 ]\n`],
];
test.each(holders)("a new link in %s keeps the integers beside it, for each writer (ER-1)", (_, value) => {
  const notes = { "M/X.md": "---\nnote_type: plain\n---\n", "N/A.md": `---\nnote_type: one\n${value("[[X]]")}---\n` };
  const renamed = collection(notes);
  edit(renamed, { path: "M/X.md", renameTo: "M/Y.md" });
  expect(read(renamed, "N/A.md").replaceAll("0x20000000000001", big)).toBe(`---\nnote_type: one\n${value("[[Y]]").replace("0x20000000000001", big)}---\n`);
  const created = collection(notes);
  applyCreate(created, planCreate(readingOf(created, schemaDirectory), name("X")));
  expect(read(created, "N/A.md")).toContain('"[[M/X]]"');
  for (const digits of [big, ...(value("").includes(huge) ? [huge] : [])]) expect(read(created, "N/A.md")).toContain(digits);
});

test("a flow value, a list that gets a back-link, and an object that gets a time keep their integers (ER-1)", () => {
  const flow = collection({ "M/X.md": "---\nnote_type: plain\n---\n", "N/A.md": `---\nnote_type: one\nv: {ref: "[[X]]", id: ${big}}\n---\n` });
  edit(flow, { path: "M/X.md", renameTo: "M/Y.md" });
  expect(read(flow, "N/A.md")).toContain(`\nv: {ref: "[[Y]]", id: ${big}}\n`);

  const linked = collection({
    "N/A.md": "---\nnote_type: one\n---\n",
    "N/B.md": `---\nnote_type: one\npeers:\n  - ${big}\n  - "[[C]]"\n---\n`,
    "N/C.md": '---\nnote_type: one\npeers: ["[[B]]"]\n---\n',
  });
  const added = edit(linked, { path: "N/A.md", set: { peers: ["[[B]]"] } });
  expect(added.inverse).toHaveLength(1);
  expect(read(linked, "N/B.md")).toContain(`peers:\n  - ${big}\n  - "[[C]]"\n  - "[[A]]"\n`);
  edit(linked, { path: "N/C.md", set: { peers: [] } });
  expect(read(linked, "N/B.md")).toContain(`peers:\n  - ${big}\n  - "[[A]]"\n`);

  const timed = collection({ "N/A.md": `---\nnote_type: one\no: &o {id: ${big}, at: null}\n---\n` });
  edit(timed, { path: "N/A.md", set: { s: "x" } });
  expect(read(timed, "N/A.md")).toContain(big);
});

test("a decimal that this tool cannot write again stops the plan (ER-1)", () => {
  const root = collection({
    "M/X.md": "---\nnote_type: plain\n---\n",
    "N/A.md": '---\nnote_type: one\nv:\n  ref: "[[X]]"\n  part: 0.12345678901234567891\n---\n',
  });
  const plan = planEdit(readingOf(root, schemaDirectory), { path: "M/X.md", renameTo: "M/Y.md", runtime });
  expect(plan.unresolved).toEqual([{ rule: "ER-1", message: "N/A.md: v must be written again, and the number 0.12345678901234567891 would lose digits" }]);
  expect(retype(root, "N/A.md", "two").unresolved).toEqual([
    { rule: "RT-3", message: "N/A.md: v must be written again, and the number 0.12345678901234567891 would lose digits" },
  ]);
});

test("a given link that must change is shown with each digit beside it (ER-10)", () => {
  const root = collection({ "M/X.md": "---\nnote_type: plain\n---\n" });
  const { unresolved } = planCreate(readingOf(root, schemaDirectory), name("X", { v: { ref: "[[X]]", id: BigInt(big) } }));
  expect(unresolved.map(({ message }) => message)).toEqual([
    `N/X.md: a link in v would not reach the same note any more. Give {"ref":"[[M/X]]","id":${big}} instead`,
  ]);
});

test("a re-typing carries, preserves, and restores each digit (RT-3, RT-4, RT-19)", () => {
  const note = `---\nnote_type: one\nv:\n  id: ${big}\n  more: [${huge}]\nf: ${huge}\n---\n`;
  const root = collection({ "N/A.md": note });
  const forth = retype(root, "N/A.md", "two");
  expect([forth.unresolved, forth.carried, forth.preservedFields]).toEqual([[], ["f"], ["v"]]);
  applyRetype(root, forth);
  expect(read(root, "N/A.md")).toContain(`f: ${huge}\n`);
  expect(read(root, "N/A.md")).toContain(`      id: ${big}\n      more:\n        - ${huge}\n`);
  const back = retype(root, "N/A.md", "one");
  expect([back.unresolved, back.restoredFields]).toEqual([[], ["v"]]);
  applyRetype(root, back);
  expect(read(root, "N/A.md")).toBe(`---\nnote_type: one\nv:\n  id: ${big}\n  more:\n    - ${huge}\nf: ${huge}\n---\n`);
  // A given value stays what it is, also beside an integer that it replaces.
  const mapped = collection({ "N/A.md": note });
  const given = retype(mapped, "N/A.md", "two", { map: { v: "w" }, values: { f: 5 } });
  expect(given.content).toContain(`w:\n  id: ${big}\n`);
  expect(given.content).toContain("f: 5\n");
});

const region = (source: Data, text = "") => {
  const descriptor = { id: "x", mode: "auto", state: "materialized", source, render: { item: "${value}" } };
  return `<!-- typedmark:expansion ${JSON.stringify(descriptor)} -->\n${text}<!-- /typedmark:expansion -->\n`;
};
test.each([big, huge, "1000000000000000000001"])("an expansion shows each digit of %s", (integer) => {
  const root = collection({
    "N/D.md": `---\nnote_type: one\n---\n${region({ kind: "note_field", note: "[[A]]", field: "i" })}`,
    "N/E.md": `---\nnote_type: one\ns: old\n---\n${region({ kind: "note_field", note: "[[P]]", field: "i" })}`,
    "N/Q.md": `---\nnote_type: one\ni: ${integer}\n---\n`,
  });
  const plan = planCreate(readingOf(root, schemaDirectory), name("A", { i: BigInt(integer) }));
  expect(plan.unresolved).toEqual([]);
  applyCreate(root, plan);
  expect(read(root, "N/D.md")).toContain(`-->\n${integer}\n<!--`);
  const renamed = edit(root, { path: "N/Q.md", renameTo: "N/P.md" });
  expect(renamed.notEvaluated).toEqual([]);
  expect(read(root, "N/E.md")).toContain(`-->\n${integer}\n<!--`);
});
test("an expansion of a field for numbers shows the binary64 value (RHT-117)", () => {
  const shown = region({ kind: "self_field", field: "f" }, "1e21\n");
  const root = collection({ "N/A.md": `---\nnote_type: one\nf: 1000000000000000000001\ns: x\n---\n${shown}` });
  const { unresolved, notEvaluated, files } = edit(root, { path: "N/A.md", set: { s: "y" } });
  expect([unresolved, notEvaluated, files.length]).toEqual([[], [], 1]);
  expect(read(root, "N/A.md")).toBe(`---\nnote_type: one\nf: 1000000000000000000001\ns: y\n---\n${shown}`);
});
