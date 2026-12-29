import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { stringify } from "yaml";
import { SchemaRegistry } from "../src/schema-registry";
import { validateCollection } from "../src/validator";

const roots: string[] = [];
const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
function write(root: string, path: string, data: unknown) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), `---\n${stringify(data)}---\n`);
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function run(storage: object, notes: Record<string, object>) {
  const root = mkdtempSync(join(tmpdir(), "typedmark-fixes-"));
  roots.push(root);
  write(root, "typedmark.md", { specification_version: "0.1.0", name: "fixes", description: "Fix advice." });
  write(root, ".typedmark/schemas/project.md", {
    specification_version: "0.1.0",
    description: "Projects.",
    storage,
    mandatory_tags: ["project"],
    frontmatter: { status: { type: "text", default_value: "active" }, owner: { type: "text" } },
  });
  for (const [path, stored] of Object.entries(notes)) write(root, path, { note_type: "project", ...stored });
  return validateCollection({ collectionRoot: root, schemaDirectory });
}

test("results carry fixes the schema and note determine (CR-110, CR-112)", () => {
  const report = run({ folder_pattern: "Projects", note_name_pattern: "{owner}" }, { "Inbox/Launch.md": { tags: [], status: null, owner: "Launch" } });
  const fixes = Object.fromEntries(report.results.filter((result) => result.fix).map((result) => [result.rule_id, result.fix]));
  expect(fixes).toEqual({
    "MN-128": { kind: "add_tag", tag: "project" },
    "MN-99": { kind: "unset_field", field: "status" },
    "NTS-146": { kind: "move_note", path: "Projects/Launch.md" },
  });
  expect(new SchemaRegistry(schemaDirectory).validate("validation-report.schema.json", report)).toEqual([]);
});

test("no fix is offered when a domain value is missing (CR-112)", () => {
  const report = run({ folder_pattern: "Projects" }, { "Projects/Launch.md": { tags: ["project"] } });
  expect(report.results).toMatchObject([{ rule_id: "MN-98", field: "owner" }]);
  expect(report.results.filter((result) => result.fix)).toEqual([]);
});

type Data = Record<string, unknown>;
/** The path that the fix of each note in a wrong place gives; undefined for a finding without one. */
function moves(storage: object, notes: Record<string, Data>) {
  const report = run(storage, Object.fromEntries(Object.entries(notes).map(([path, stored]) => [path, { tags: ["project"], owner: "me", ...stored }])));
  expect(new SchemaRegistry(schemaDirectory).validate("validation-report.schema.json", report)).toEqual([]);
  return Object.fromEntries(
    report.results.filter(({ code }) => code === "path").map(({ path, fix }) => [path, fix?.kind === "move_note" ? fix.path : undefined]),
  );
}

test("a note with a free name keeps its name part in the fix (NTS-183, NTS-191)", () => {
  expect(moves({ folder_pattern: "Projects" }, { "Inbox/Launch.md": {}, "Projects/deep/Two.md": {}, "Projects/Good.md": {} })).toEqual({
    "Inbox/Launch.md": "Projects/Launch.md",
    "Projects/deep/Two.md": "Projects/Two.md",
  });
  const affixes = { folder_pattern: "Projects", note_name_prefix: { pattern: "P " }, note_name_suffix: { pattern: " (Project)" } };
  expect(moves(affixes, { "Projects/A.md": {}, "Projects/P B.md": {}, "Inbox/C (Project).md": {}, "Projects/P D (Project).md": {} })).toEqual({
    "Projects/A.md": "Projects/P A (Project).md",
    "Projects/P B.md": "Projects/P B (Project).md",
    "Inbox/C (Project).md": "Projects/P C (Project).md",
  });
  // An optional affix stays present or absent.
  const optional = { folder_pattern: "Projects", note_name_suffix: { pattern: " (Project)", optional: true } };
  expect(moves(optional, { "Inbox/A.md": {}, "Inbox/B (Project).md": {} })).toEqual({
    "Inbox/A.md": "Projects/A.md",
    "Inbox/B (Project).md": "Projects/B (Project).md",
  });
});

test("the fix has the folder of the note (NTS-198, NTS-199)", () => {
  const required = { folder_pattern: "Projects", note_folder: "required" };
  expect(moves(required, { "Projects/A.md": {}, "Inbox/B/B.md": {}, "Projects/C/C.md": {} })).toEqual({
    "Projects/A.md": "Projects/A/A.md",
    "Inbox/B/B.md": "Projects/B/B.md",
  });
  const optional = { folder_pattern: "Projects", note_folder: "optional" };
  expect(moves(optional, { "Inbox/A.md": {}, "Inbox/B/B.md": {} })).toEqual({ "Inbox/A.md": "Projects/A.md", "Inbox/B/B.md": "Projects/B/B.md" });
});

test("no move is offered to a place that the note cannot have (CR-112)", () => {
  // The name breaks the pattern of the free name, or the folder has no value.
  expect(moves({ folder_pattern: "Projects", note_name_regex: "[A-Z][a-z]+" }, { "Inbox/lower.md": {}, "Inbox/Upper.md": {} })).toEqual({
    "Inbox/lower.md": undefined,
    "Inbox/Upper.md": "Projects/Upper.md",
  });
  expect(moves({ folder_pattern: "Projects/{description}" }, { "Inbox/A.md": {} })).toEqual({ "Inbox/A.md": undefined });
});

const EXTENSIONS = { "typedmark:authoring": "0.1.0", "typedmark:expressions": "0.1.0" };
test("a name from the title has a move, unless each move changes the title (NTS-192)", () => {
  const named = { folder_pattern: "Projects", note_name_pattern: "X {title}" };
  expect(moves(named, { "Inbox/T.md": { title: "T" }, "Projects/X U.md": { title: "V" } })).toEqual({
    "Inbox/T.md": "Projects/X T.md",
    "Projects/X U.md": "Projects/X V.md",
  });
  // Without a stored title, the new name would give another title, and so another name.
  expect(moves(named, { "Inbox/T.md": {} })).toEqual({ "Inbox/T.md": undefined });
});

/** The fix of each finding of one note, by field. */
function fieldFixes(frontmatter: Data, stored: Data, more: Data = {}, path = "N/A.md") {
  const root = mkdtempSync(join(tmpdir(), "typedmark-fixes-"));
  roots.push(root);
  write(root, "typedmark.md", { specification_version: "0.4.0", name: "fixes", description: "Fix advice.", extensions: EXTENSIONS });
  write(root, ".typedmark/schemas/note.md", { specification_version: "0.4.0", description: "Notes.", storage: { folder_pattern: "N" }, frontmatter, ...more });
  write(root, path, { note_type: "note", ...stored });
  const report = validateCollection({ collectionRoot: root, schemaDirectory });
  expect(new SchemaRegistry(schemaDirectory).validate("validation-report.schema.json", report)).toEqual([]);
  return report.results.map(({ rule_id, field, fix }): unknown[] => [rule_id, field, fix]);
}

test("a constant value has a fix, unless a writer must not replace the stored one (FDR-213, FDR-98)", () => {
  const kind = { type: "text", const_value: "book" };
  const fix = { kind: "set_field", field: "kind", value: "book" };
  expect(fieldFixes({ kind }, { kind: "film" })).toEqual([["FDR-213", "kind", fix]]);
  expect(fieldFixes({ kind: { ...kind, nullable: false } }, {})).toEqual([["MN-98", "kind", fix]]);
  expect(fieldFixes({ kind: { ...kind, nullable: false } }, { kind: null })).toEqual([["MN-99", "kind", fix]]);
  expect(fieldFixes({ kind: { ...kind, immutable: true } }, { kind: "film" })).toEqual([["FDR-213", "kind", undefined]]);
  // The report is JSON, which has no number for a large integer.
  expect(fieldFixes({ size: { type: "integer", const_value: 5 } }, { size: 6 })).toEqual([["FDR-213", "size", { kind: "set_field", field: "size", value: 5 }]]);
  expect(fieldFixes({ size: { type: "integer", const_value: 9007199254740993n } }, { size: 6 })).toEqual([["FDR-213", "size", undefined]]);
  // The default of a nested field makes another value of the constant, so that fix would never settle.
  const box = (const_value: Data) => ({ box: { type: "object", fields: { a: { type: "integer" }, b: { type: "integer", default_value: 5 } }, const_value } });
  const whole = { a: 1, b: 5 };
  expect(fieldFixes(box(whole), { box: { a: 2 } })).toEqual([["FDR-213", "box", { kind: "set_field", field: "box", value: whole }]]);
  expect(fieldFixes(box({ a: 1 }), { box: { a: 2 } })).toEqual([["FDR-213", "box", undefined]]);
  const nested = { box: { type: "object", fields: { kind } } };
  expect(fieldFixes(nested, { box: { kind: "film" } })).toEqual([["FDR-213", "box.kind", undefined]]);
});

test("a derived value has a fix with the value that it must have (FDR-234, FDR-298)", () => {
  const fields = {
    first: { type: "text", nullable: true },
    full: { type: "text", computed: "Dr ${first}" },
    day: { type: "date", nullable: true },
    year: { type: "integer", from_date: { field: "day", part: "YYYY" }, nullable: true },
  };
  expect(fieldFixes(fields, { first: "Ana", full: "Ana", day: "2026-02-03", year: 2025 })).toEqual([
    ["FDR-234", "full", { kind: "set_field", field: "full", value: "Dr Ana" }],
    ["FDR-298", "year", { kind: "set_field", field: "year", value: 2026 }],
  ]);
  // Without its source, the computed field has no value, and the year has null.
  expect(fieldFixes(fields, { first: null, full: "Ana", day: null, year: 2025 })).toEqual([
    ["FDR-232", "full", undefined],
    ["FDR-298", "year", { kind: "set_field", field: "year", value: null }],
  ]);
  expect(fieldFixes({ ...fields, full: { ...fields.full, nullable: false } }, { first: "Ana" })).toEqual([
    ["MN-98", "full", { kind: "set_field", field: "full", value: "Dr Ana" }],
  ]);
});

test("a stored null goes when the note is right without it (MN-99)", () => {
  expect(fieldFixes({}, { id: null })).toEqual([["MN-99", "id", { kind: "unset_field", field: "id" }]]);
  expect(fieldFixes({ size: { type: "integer", nullable: false } }, { size: null })).toEqual([["MN-99", "size", undefined]]);
});

test("a constant for tags has a fix only with each mandatory tag in it (MN-128)", () => {
  const constant = (const_value: string[]) =>
    fieldFixes({ tags: { type: "tags", const_value } }, { tags: ["x"] }, { mandatory_tags: ["m"] }).find(([rule]) => rule === "FDR-213");
  expect(constant(["m", "a"])).toEqual(["FDR-213", "tags", { kind: "set_field", field: "tags", value: ["m", "a"] }]);
  expect(constant(["a"])).toEqual(["FDR-213", "tags", undefined]);
});

test("no move is offered while another fix of the note changes its place", () => {
  const day = { type: "date", nullable: true };
  const year = { type: "integer", from_date: { field: "day", part: "YYYY" }, nullable: true };
  const type = { storage: { folder_pattern: "N/{year}" }, frontmatter: { day, year, size: { type: "integer", nullable: false, default_value: 1 } } };
  const move = (stored: Data, path = "N/2025/A.md") =>
    fieldFixes(type.frontmatter, stored, { storage: type.storage }, path).filter(([rule]) => rule !== "MN-99");
  // The folder is right, and the year is not.
  expect(move({ day: "2025-01-02", year: 2020 })).toEqual([
    ["FDR-298", "year", { kind: "set_field", field: "year", value: 2025 }],
    ["NTS-146", undefined, undefined],
  ]);
  // A fix that the place does not read leaves the move.
  expect(move({ day: "2025-01-02", year: 2025, size: null }, "In/A.md")).toEqual([["NTS-146", undefined, { kind: "move_note", path: "N/2025/A.md" }]]);
  // A date that cannot be read gives the year no other value.
  expect(move({ day: "soon", year: 2025, size: null }, "In/A.md")).toContainEqual(["NTS-146", undefined, { kind: "move_note", path: "N/2025/A.md" }]);
});

test("a note that is stored through itself has a move only when it settles there (CR-112)", () => {
  const parent = { type: "link", format: "note_link", targets: ["note"], nullable: true };
  const relationships = { belongs_to: { allowed_note_types: {} }, related_to: { allowed_note_types: {} } };
  const move = (folder_pattern: string) => fieldFixes({ parent }, { parent: "[[S]]" }, { storage: { folder_pattern }, relationships }, "In/S.md");
  expect(move("X/{parent:name}")).toEqual([["NTS-146", undefined, { kind: "move_note", path: "X/S/S.md" }]]);
  expect(move("{parent:folder}/Sub")).toEqual([["NTS-146", undefined, undefined]]);
});
