import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse, stringify } from "yaml";
import { applyRetype } from "../src/folder-writes";
import { validateCollection, readingOf } from "../src/folder";
import { planRetype, type RetypeOptions } from "../src/retype";

type Data = Record<string, any>;
const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const type = (folder_pattern: string, frontmatter: Data = {}, extra: Data = {}): Data => ({
  specification_version: "0.1.0",
  description: "A type.",
  storage: { folder_pattern, note_name_pattern: "{title}" },
  frontmatter,
  ...extra,
});
const link = (targets: string[], extra: Data = {}) => ({ type: "link", format: "note_link", targets, nullable: true, ...extra });
const TYPES = { project: type("Projects"), area: type("Areas"), note: type("Notes"), task: type("Tasks", { parent: link(["project", "area"]) }) };
const note = (note_type: string, title: string, values: Data = {}) => ({ note_type, title, ...values });
function collection(types: Record<string, Data>, notes: Record<string, Data>, config: Data = {}) {
  const root = mkdtempSync(join(tmpdir(), "typedmark-others-"));
  roots.push(root);
  const files = {
    "typedmark.md": { specification_version: "0.1.0", name: "others", description: "Others.", ...config },
    ...Object.fromEntries(Object.entries(types).map(([name, data]) => [`.typedmark/schemas/${name}.md`, data])),
    ...notes,
  };
  for (const [path, data] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), `---\n${stringify(data, { version: "1.2" })}---\n`);
  }
  return root;
}
const plan = (root: string, path: string, to: string, options?: RetypeOptions) => planRetype(readingOf(root, schemaDirectory), path, to, options);
const values = (root: string, path: string) => parse(readFileSync(join(root, path), "utf8").split("---\n")[1]!) as Data;
const findings = (root: string) => validateCollection({ collectionRoot: root, schemaDirectory }).results.map(({ path, rule_id }) => [path, rule_id]);

test("a name that the new type makes ambiguous becomes a path in the other notes (ER-10)", () => {
  const notes = { "Projects/A.md": note("project", "A"), "Notes/A.md": note("note", "A"), "Tasks/T.md": note("task", "T", { parent: "[[A]]" }) };
  const root = collection(TYPES, notes);
  const change = plan(root, "Notes/A.md", "area");
  expect(change).toMatchObject({ unresolved: [], affected: [], rewrites: [{ path: "Tasks/T.md", links: 1 }] });
  applyRetype(root, change);
  expect(values(root, "Tasks/T.md").parent).toBe("[[Projects/A]]");
  expect(findings(root)).toEqual([]);
});

test("the other notes keep their links when the re-typed note stays at its path (ER-10)", () => {
  // The name of a note comes before an alias, so the link would go to the new area without a finding.
  const types = { ...TYPES, area: type("Notes") };
  const notes = {
    "Projects/B.md": note("project", "B", { aliases: ["A"] }),
    "Notes/A.md": note("note", "A"),
    "Tasks/T.md": note("task", "T", { parent: "[[A]]" }),
  };
  const root = collection(types, notes);
  const change = plan(root, "Notes/A.md", "area");
  expect(change).toMatchObject({ unresolved: [], moves: [], targetPath: "Notes/A.md" });
  applyRetype(root, change);
  expect(values(root, "Notes/A.md").note_type).toBe("area");
  expect(values(root, "Tasks/T.md").parent).toBe("[[B]]");
});

test("notes stored beside another note stay there when a name becomes ambiguous (ER-10, ER-13)", () => {
  const types = { ...TYPES, task: type("{parent:folder}/{parent:name}", { parent: link(["project", "area"]) }) };
  const notes = { "Projects/A.md": note("project", "A"), "Notes/A.md": note("note", "A"), "Projects/A/T.md": note("task", "T", { parent: "[[A]]" }) };
  const root = collection(types, notes);
  applyRetype(root, plan(root, "Notes/A.md", "area"));
  expect(values(root, "Projects/A/T.md").parent).toBe("[[Projects/A]]");
  expect(findings(root)).toEqual([]);
});

const NARROW = { ...TYPES, task: type("Tasks", { parent: link(["project"]) }) };
const TASKS = {
  "Projects/A.md": note("project", "A"),
  "Tasks/T.md": note("task", "T", { parent: "[[Projects/A]]" }),
  // The field reads a name among its own types, so this link would reach nothing, and the task would still conform.
  "Tasks/U.md": note("task", "U", { parent: "[[A]]" }),
  "Tasks/V.md": note("task", "V"),
};

test("a retype stops and names each other note that would stop conforming (#60)", () => {
  const root = collection(NARROW, TASKS);
  const refused = plan(root, "Projects/A.md", "area");
  expect(refused.affected.map(({ path, rule, field }) => [path, rule, field])).toEqual([
    ["Tasks/T.md", "FDR-160", "parent"],
    ["Tasks/U.md", "ER-10", "parent"],
  ]);
  expect(refused.unresolved.map(({ rule, message }) => [rule, message.split(" ")[0]])).toEqual([
    ["FDR-160", "Tasks/T.md,"],
    ["ER-10", "Tasks/U.md,"],
  ]);
  expect(refused.content).toBeUndefined();
  expect(() => applyRetype(root, refused)).toThrow("unresolved");
});

test("each note must be accepted by its path", () => {
  const root = collection(NARROW, TASKS);
  expect(plan(root, "Projects/A.md", "area", { accept: ["Tasks/T.md"] }).unresolved.map(({ message }) => message.split(" ")[0])).toEqual(["Tasks/U.md,"]);
  const accepted = plan(root, "Projects/A.md", "area", { accept: ["Tasks/T.md", "Tasks/U.md"] });
  expect(accepted).toMatchObject({ unresolved: [], affected: [{ path: "Tasks/T.md" }, { path: "Tasks/U.md" }] });
  applyRetype(root, accepted);
  expect(findings(root)).toEqual([["Tasks/T.md", "FDR-160"]]);
});

test("the re-typed note itself cannot be accepted (RT-11)", () => {
  const root = collection({ ...TYPES, area: type("Areas", { owner: { type: "text", nullable: false } }) }, { "Projects/A.md": note("project", "A") });
  const refused = plan(root, "Projects/A.md", "area", { accept: ["Projects/A.md", "Areas/A.md"] });
  expect(refused.unresolved.length).toBeGreaterThan(0);
});

test("a note that did not conform before does not stop a retype, but a second error on it does", () => {
  const types = { ...NARROW, task: type("Tasks", { parent: link(["project"]), rank: { type: "integer", nullable: true } }) };
  const broken = (parent: string) => collection(types, { "Projects/A.md": note("project", "A"), "Tasks/T.md": note("task", "T", { rank: "high", parent }) });
  expect(plan(broken("[[Nobody]]"), "Projects/A.md", "area")).toMatchObject({ unresolved: [], affected: [] });
  expect(plan(broken("[[A]]"), "Projects/A.md", "area").affected.map(({ rule }) => rule)).toEqual(["ER-10"]);
});

const BESIDE = { ...TYPES, task: type("{parent:folder}/{parent:name}", { parent: link(["project"]) }) };
const besides = (parent: string) => collection(BESIDE, { "Projects/A.md": note("project", "A"), "Projects/A/T.md": note("task", "T", { parent }) });

test("a note that moves along is named by the path that it has now", () => {
  const refused = plan(besides("[[Projects/A]]"), "Projects/A.md", "area");
  expect(refused.moves).toContainEqual({ from: "Projects/A/T.md", to: "Areas/A/T.md" });
  expect(refused.affected).toMatchObject([{ path: "Projects/A/T.md", rule: "FDR-160" }]);
});

test("a note that loses its link stays in place, so a retype back repairs it", () => {
  const root = besides("[[A]]");
  const accepted = plan(root, "Projects/A.md", "area", { accept: ["Projects/A/T.md"] });
  expect(accepted).toMatchObject({ unresolved: [], moves: [{ from: "Projects/A.md", to: "Areas/A.md" }] });
  applyRetype(root, accepted);
  applyRetype(root, plan(root, "Areas/A.md", "project"));
  expect(values(root, "Projects/A/T.md").parent).toBe("[[A]]");
  expect(findings(root)).toEqual([]);
});

test("links inside objects and lists of objects follow too (ER-7, ER-10)", () => {
  const ref = { type: "object", fields: { to: link(["project", "area"]) } };
  const types = { ...TYPES, task: type("Tasks", { ref: { ...ref, nullable: true }, refs: { type: "list", items: ref, nullable: true } }) };
  const task = note("task", "T", { ref: { to: "[[A]]" }, refs: [{ to: "[[Notes/A]]" }] });
  const root = collection(types, { "Projects/B.md": note("project", "B", { aliases: ["A"] }), "Notes/A.md": note("note", "A"), "Tasks/T.md": task });
  const change = plan(root, "Notes/A.md", "area");
  expect(change).toMatchObject({ unresolved: [], rewrites: [{ path: "Tasks/T.md", links: 2 }] });
  applyRetype(root, change);
  expect(values(root, "Tasks/T.md")).toMatchObject({ ref: { to: "[[B]]" }, refs: [{ to: "[[Areas/A]]" }] });
  const lost = plan(root, "Projects/B.md", "note");
  expect(lost.affected).toMatchObject([{ path: "Tasks/T.md", field: "ref", rule: "ER-10" }]);
});

test("a link that was invalid or reached nothing before is no news, and stays as it is (ER-11, FDR-162)", () => {
  const invalid = collection(NARROW, { "Notes/A.md": note("note", "A"), "Tasks/T.md": note("task", "T", { parent: "[[Notes/A]]" }) });
  expect(plan(invalid, "Notes/A.md", "area")).toMatchObject({ unresolved: [], affected: [] });

  const types = { ...TYPES, note: type("Notes/Deep"), task: type("Tasks", { parent: link(["area"]) }) };
  const notes = { "Projects/A.md": note("project", "A"), "Notes/Deep/A.md": note("note", "A"), "Tasks/T.md": note("task", "T", { parent: "[[A]]" }) };
  const root = collection(types, notes);
  const change = plan(root, "Notes/Deep/A.md", "area");
  expect(change).toMatchObject({ unresolved: [], affected: [], rewrites: [] });
  applyRetype(root, change);
  expect(findings(root)).toEqual([]);
});

test("a lower severity does not hide a lost link, and a path is judged by validation only", () => {
  const parents = { type: "list", items: { type: "link", format: "note_link", targets: ["project"] }, nullable: true };
  const types = { ...TYPES, task: type("Tasks", { parents }) };
  const task = (...links: string[]) => ({ "Projects/A.md": note("project", "A"), "Tasks/T.md": note("task", "T", { parents: links }) });
  const lowered = (severity: string, ...links: string[]) =>
    plan(collection(types, task(...links), { validation_defaults: { invalid_field_value: severity } }), "Projects/A.md", "area");
  expect(lowered("warn", "[[Projects/A]]", "[[A]]").affected.map(({ rule, stops }) => [rule, stops])).toEqual([
    ["FDR-160", false],
    ["ER-10", true],
  ]);
  expect(lowered("off", "[[Projects/A]]")).toMatchObject({ unresolved: [], affected: [] });
});

test("a duplicate that validation now reports on the other note is not new", () => {
  const code = { code: { type: "text", nullable: true, unique: "collection" } };
  const types = { project: type("Projects", code), area: type("Areas", code), note: type("Notes", code) };
  const root = collection(types, { "Projects/A.md": note("project", "A", { code: "x" }), "Notes/B.md": note("note", "B", { code: "x" }) });
  expect(plan(root, "Projects/A.md", "area")).toMatchObject({ unresolved: [], affected: [] });
});

test("a link that becomes one-sided is a warning: it is listed and does not stop (RHT-299)", () => {
  const allowed = (...types: string[]) => ({ allowed_note_types: Object.fromEntries(types.map((name) => [name, {}])) });
  const related = (...types: string[]) => ({ relationships: { belongs_to: allowed(), related_to: allowed(...types) } });
  const pair = (inverse: string) => ({ relationship_kind: "related_to", inverse });
  const actions = { type: "list", items: { type: "link", format: "note_link", targets: ["action"] }, default_value: [], ...pair("meeting") };
  const types = {
    meeting: type("Meetings", { actions }, related("action")),
    action: type("Actions", { meeting: link(["meeting"], pair("actions")) }, related("meeting")),
    reminder: type("Actions", { meeting: link(["meeting"]) }),
  };
  const root = collection(types, { "Meetings/M.md": note("meeting", "M"), "Actions/X.md": note("reminder", "X", { meeting: "[[M]]" }) });
  expect(findings(root)).toEqual([]);
  const change = plan(root, "Actions/X.md", "action");
  expect(change).toMatchObject({ unresolved: [], affected: [{ path: "Meetings/M.md", severity: "warn", stops: false, rule: "RHT-299", field: "actions" }] });
});
