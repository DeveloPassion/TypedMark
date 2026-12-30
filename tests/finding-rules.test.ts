import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { readCollectionModel, validateCollection } from "../src/folder";
import { managedFieldFailures, validateFieldValue, type FieldDefinition } from "../src/field-values";
import type { ValidationReport } from "../src/types";
import { queryCollection } from "../src/query";
import { validateTemplateFields } from "../src/templates";
import { conformsBefore } from "../src/update";

// The golden vectors prove each rule once (decision 065). These tests cover the choices around them (decision 066).
const roots: string[] = [];
const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function write(files: Record<string, string>, root = "") {
  const directory = mkdtempSync(join(tmpdir(), "typedmark-findings-"));
  roots.push(directory);
  const all = { "typedmark.md": `---\nspecification_version: 0.1.0\nname: findings\ndescription: Findings.\n${root}---\n`, ...files };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), text);
  }
  return directory;
}
const validate = (files: Record<string, string>, mode: ValidationReport["mode"] = "instantiated_collection", root = "") =>
  validateCollection({ collectionRoot: write(files, root), schemaDirectory, mode });
const schema = (body: string, version = "0.1.0") => `---\nspecification_version: ${version}\ndescription: A type.\n${body}---\n`;
const reuse = "extensions:\n  typedmark:reuse: 0.1.0\n";

const visits: FieldDefinition = {
  type: "list",
  items: { type: "object", fields: { day: { type: "date" }, count: { type: "integer" }, label: { type: "text", nullable: true } } },
};

test("each declared child has at most one finding, also when several items break it", () => {
  const failures = managedFieldFailures([{ day: "2026-01-01" }, { day: "soon" }, { day: null, count: "x" }], visits, "UTC");
  expect(failures.map(({ rule, path }) => [rule, path.join(".")])).toEqual([
    ["MN-98", "count"],
    ["FDR-13", "day"],
  ]);
});

test("the first failure of a value names the child in its message", () => {
  expect(validateFieldValue([{ count: 1 }], visits, "UTC")).toEqual({ rule: "MN-98", message: "day has no conforming effective value" });
});

test.each([
  [["#a", "#a"], "FDR-24"],
  [["a", "A"], undefined],
  [["e\u0301", "\u00e9"], "FDR-26"],
  [["-a"], "FDR-23"],
  [["a//b"], "FDR-23"],
  ["a", "FDR-21"],
  [[null], "FDR-21"],
])("tags %j cite %s", (value, rule) => {
  expect(validateFieldValue(value, { type: "tags" }, "UTC")?.rule).toBe(rule);
});

test.each([
  ["2026-03-29T02:30", "FDR-283"],
  ["2026-03-29T03:00", undefined],
  ["2026-10-25T02:30", "FDR-283"],
  ["2026-10-25T02:30Z", undefined],
  ["2026-13-01T02:30", "FDR-15"],
  ["2026-03-29 02:30", "FDR-15"],
])("datetime %s cites %s", (value, rule) => {
  expect(validateFieldValue(value, { type: "datetime" }, "Europe/Brussels")?.rule).toBe(rule);
});

test("a severity of missing_declared_field reaches an absent child", () => {
  const report = validate(
    {
      ".typedmark/schemas/note.md": schema(
        "frontmatter:\n  place: {type: object, fields: {city: {type: text}, zip: {type: integer}}}\nstorage: {folder_pattern: Notes}\n",
      ),
      "Notes/A.md": "---\nnote_type: note\nplace: {zip: none}\n---\n",
    },
    undefined,
    "validation_defaults:\n  missing_declared_field: warn\n",
  );
  expect(report.results).toEqual([
    expect.objectContaining({ code: "invalid_field_value", severity: "error", rule_id: "FDR-9", field: "place.zip" }),
    expect.objectContaining({ code: "missing_declared_field", severity: "warn", rule_id: "MN-98", field: "place.city" }),
  ]);
});

test("a Core Profile collection needs a concrete schema; one that requires a contract can hold reusable parts only (FND-76)", () => {
  const empty = { ".typedmark/schemas/readme.txt": "No schema yet.\n" };
  expect(validate(empty).results).toEqual([expect.objectContaining({ rule_id: "FND-76", path: "typedmark.md" })]);
  expect(validate(empty, "system_definition").results.map((result) => result.rule_id)).not.toContain("FND-76");
  expect(validate({ ".typedmark/schemas/base.md": schema("abstract: true\n") }, undefined, reuse).valid).toBe(true);
});

test("a collection without a type can be queried, and can get its first type from a system", () => {
  const collectionRoot = write({ ".typedmark/schemas/readme.txt": "No schema yet.\n" });
  const query = { specification_version: "0.1.0", select: [{ kind: "path", as: "path" }] };
  expect(queryCollection({ collectionRoot, schemaDirectory, queryVersion: "0.1.0", query }).rows).toEqual([]);
  const unresolved: string[] = [];
  expect(conformsBefore(readCollectionModel({ collectionRoot, schemaDirectory }), (rule) => unresolved.push(rule))).toBe(true);
  expect(unresolved).toEqual([]);
});

const expansion = (relationship: string, direction: string, region: string) =>
  `<!-- typedmark:expansion {"id":"links","mode":"manual","state":"materialized","source":{"kind":"relationship","relationship":"${relationship}","direction":"${direction}"},"render":{"item":"\${value}"}} -->\n${region}\n<!-- /typedmark:expansion -->\n`;
const linked = (topicVersion: string, page: string, topicBody = "") => ({
  ".typedmark/schemas/page.md": schema(
    "frontmatter:\n  parent: {type: link, format: note_link, nullable: true, relationship_kind: belongs_to, targets: [page]}\n" +
      "relationships:\n  belongs_to: {allowed_note_types: {page: {}}}\n  related_to: {allowed_note_types: {topic: {}}}\nstorage: {folder_pattern: Pages}\n",
  ),
  ".typedmark/schemas/topic.md": schema("storage: {folder_pattern: Topics}\n", topicVersion),
  "Topics/Paint.md": `---\nnote_type: topic\n---\n${topicBody}`,
  "Pages/Home.md": "---\nnote_type: page\n---\n",
  "Pages/Colors.md": page,
});
const expansions = "extensions:\n  typedmark:expressions: 0.1.0\n  typedmark:expansion: 0.1.0\n";

test("a link to an uninterpreted type stops only the relationship kind that it could have", () => {
  const page = (kind: string, region: string) => `---\nnote_type: page\nparent: "[[Home]]"\n---\n[[Paint]]\n\n${expansion(kind, "outbound", region)}`;
  const parent = validate(linked("9.0.0", page("belongs_to", "stale")), undefined, expansions);
  expect(parent.results.map((result) => result.rule_id)).toContain("RHT-164");
  expect(parent.evaluated_extensions).toHaveProperty("typedmark:expansion");
  const related = validate(linked("9.0.0", page("related_to", "stale")), undefined, expansions);
  expect(related.results.map((result) => result.rule_id)).not.toContain("RHT-164");
  expect(related.evaluated_extensions).not.toHaveProperty("typedmark:expansion");
});

test("an inbound source is unknown while a note of an uninterpreted type might link to it", () => {
  const page = `---\nnote_type: page\n---\n${expansion("related_to", "inbound", "stale")}`;
  expect(validate(linked("9.0.0", page), undefined, expansions).evaluated_extensions).not.toHaveProperty("typedmark:expansion");
  expect(validate(linked("0.1.0", page), undefined, expansions).results).toEqual([expect.objectContaining({ rule_id: "RHT-164" })]);
});

test("a link to a type that the note does not declare, or that the source leaves out, does not stop a relationship source (RHT-27)", () => {
  const broken = {
    ...linked("0.1.0", ""),
    ".typedmark/schemas/topic.md": schema("frontmatter:\n  rank: {type: integer, nullable: true, min: 5, max: 1}\nstorage: {folder_pattern: Topics}\n"),
  };
  const page = `---\nnote_type: page\n---\n[[Paint]]\n\n${expansion("related_to", "outbound", "stale")}`;
  const rules = (files: Record<string, string>) => validate(files, undefined, expansions).results.map((result) => result.rule_id);
  expect(rules({ ...broken, "Pages/Colors.md": page })).toContain("RHT-163");
  const undeclared = broken[".typedmark/schemas/page.md"].replace("{topic: {}}", "{}");
  expect(rules({ ...broken, "Pages/Colors.md": page, ".typedmark/schemas/page.md": undeclared })).toContain("RHT-164");
  expect(rules({ ...broken, "Pages/Colors.md": page.replace('"direction"', '"target_note_types":["page"],"direction"') })).toContain("RHT-164");
});

test.each(["offset: 3", "specification_version_note: x"])("a newer query with an unknown key (%s) is not interpreted (CR-102)", (key) => {
  const report = validate(
    {
      ".typedmark/schemas/note.md": schema("storage: {folder_pattern: Notes}\n"),
      ".typedmark/datasets/all.md": `---\nspecification_version: 0.1.0\ndataset: all\ndescription: All.\nrow_identity: path\nquery:\n  specification_version: 0.6.0\n  ${key}\n  select: [{kind: path, as: path}]\n---\n`,
    },
    undefined,
    "extensions:\n  typedmark:queries: 0.1.0\n  typedmark:views: 0.1.0\n",
  );
  expect(report).toMatchObject({ evaluation: "incomplete", valid: false });
});

test("a template field has no list positions", () => {
  const list = { frontmatter: { l: { type: "list" as const, items: { type: "object" as const, fields: { a: { type: "text" as const } } } } } };
  expect(validateTemplateFields({ l: [{ a: "x" }, { z: 1 }] }, list, {}, "note").map((failure) => failure.field)).toEqual(["l.z"]);
});

test("the assets directory is another folder than the metadata directory (CM-32)", () => {
  const rules = (more: string, directory = ".typedmark") =>
    validate({
      "typedmark.md": `---\nspecification_version: 0.4.0\nname: mine\ndescription: D.\n${more}---\n`,
      [`${directory}/schemas/task.md`]: "---\nspecification_version: 0.4.0\nnote_type: task\ndescription: D.\nstorage: {folder_pattern: Tasks}\n---\n",
    }).results.map(({ rule_id }) => rule_id);
  expect(rules("assets_directory: .typedmark\n")).toEqual(["CM-32"]);
  expect(rules("metadata_directory: caf\u00e9\nassets_directory: cafe\u0301\n", "caf\u00e9")).toEqual(["CM-32"]);
  expect(rules("assets_directory: .typedmark/files\n")).toEqual([]);
  expect(rules("metadata_directory: types\nassets_directory: .typedmark\n", "types")).toEqual([]);
});
