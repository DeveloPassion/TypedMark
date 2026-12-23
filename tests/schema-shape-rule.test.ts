import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { validateCollection } from "../src/validator";

const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
const roots: string[] = [];

function findings(schema: string) {
  const root = mkdtempSync(join(tmpdir(), "typedmark-schema-shape-"));
  roots.push(root);
  mkdirSync(join(root, ".typedmark/schemas"), { recursive: true });
  writeFileSync(join(root, "typedmark.md"), "---\nspecification_version: 0.1.0\nname: shape\ndescription: Shape rules.\n---\n");
  writeFileSync(
    join(root, ".typedmark/schemas/meeting.md"),
    `---\nspecification_version: 0.1.0\ndescription: A meeting.\nstorage: {folder_pattern: Meetings}\n${schema}\n---\n`,
  );
  return validateCollection({ collectionRoot: root, schemaDirectory }).results.filter((result) => result.code === "invalid_note_type_schema");
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("a relationship block of the wrong shape cites the schema file contract", () => {
  const results = findings("note_type: meeting\nrelationships: {belongs_to: {allowed_note_types: []}, related_to: {allowed_note_types: {}}}");
  expect(results).toHaveLength(1);
  expect(results[0]).toMatchObject({ rule_id: "NTS-23", message: expect.stringContaining("/relationships/belongs_to/allowed_note_types") });
});

test("a note type that differs from its file name cites the name rule", () => {
  const results = findings("note_type: gathering");
  expect(results).toHaveLength(1);
  expect(results[0]).toMatchObject({ rule_id: "NTS-4" });
});
