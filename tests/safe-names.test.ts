import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { validateCollection, readingOf } from "../src/folder";
import { storageAccepts } from "../src/automation-rules";
import { planEdit } from "../src/edits";
import { computedFailures } from "../src/expressions";
import type { FieldDefinition } from "../src/field-values";
import { checkStoragePath, resolveStoragePath, safeName, validateStorageDefinition } from "../src/storage";

const fields: Record<string, FieldDefinition> = {
  title: { type: "text" },
  series: { type: "text" },
  day: { type: "date" },
  topic: { type: "link", format: "note_link" },
};
const storage = { folder_pattern: "Topics", note_name_pattern: "{title:safe}" };

test.each([
  ["A/B testing", "A-B testing"],
  ["Dune: Part Two", "Dune - Part Two"],
  ["10:30", "10-30"],
  ["What is next?", "What is next"],
  ["  a  b  ", "a b"],
  ["...", ""],
  ["???", ""],
  ["Tab\there", "Tab here"],
  ["a:\nb", "a - b"],
  ["con", "_con"],
  ["Aux.md", "_Aux.md"],
  ["COM¹", "_COM¹"],
  ["com10", "com10"],
  ["Con", "_Con"],
  ["The ` key", "The key"],
  ["e*\u0301", "\u00e9"],
  ["a:: b", "a- - b"],
  ["nul .x", "_nul .x"],
  ["Conrad", "Conrad"],
  ["e\u0301", "\u00e9"],
])("the safe name of %j is %j", (text, name) => expect(safeName(text)).toBe(name));

test("a safe name is a name on every system, and its own safe name", () => {
  const signs = [...'aB1 `.:/\\|?*"<>#^[]_-', "\t", "\n", "\u0085", "\u0301", "\u0338", "é", "con", "NUL", "com1", "lpt³", ": ", "😀"];
  let state = 7;
  const next = (size: number) => (state = (state * 48271) % 2147483647) % size;
  for (let round = 0; round < 20000; round++) {
    const text = Array.from({ length: 1 + next(8) }, () => signs[next(signs.length)]).join("");
    const name = safeName(text);
    expect(safeName(name)).toBe(name);
    expect(name).not.toMatch(/[<>:"/\\|?*#^[\]\p{Cc}]|^[ .]|[ .]$|^(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/iu);
  }
});

test("the safe format reads a text field, from line 0.4", () => {
  const rule = (pattern: string, safe = true) =>
    validateStorageDefinition({ folder_pattern: "", note_name_pattern: pattern }, fields, safe).map((failure) => failure.rule);
  expect(rule("{title:safe}")).toEqual([]);
  expect(rule("{day:safe}")).toEqual(["NTS-127"]);
  expect(rule("{topic:safe}")).toEqual(["NTS-127"]);
  expect(rule("{title:safe}", false)).toEqual(["NTS-127"]);
});

test("a path takes the safe name, and nothing left gives no path", () => {
  expect(resolveStoragePath(storage, { title: "Dune: Part Two" }, fields, "UTC")).toEqual({ path: "Topics/Dune - Part Two.md" });
  expect(resolveStoragePath(storage, { title: "???" }, fields, "UTC")).toMatchObject({ failure: { rule: "NTS-201" } });
  expect(
    resolveStoragePath(
      { folder_pattern: "{series:safe}", note_folder: "required", note_name_pattern: "{title:safe}" },
      { title: "a/b", series: "x/y" },
      fields,
      "UTC",
    ),
  ).toEqual({
    path: "x-y/a-b/a-b.md",
  });
  // Without the format, the same title still gives no path.
  expect(resolveStoragePath({ ...storage, note_name_pattern: "{title}" }, { title: "a/b" }, fields, "UTC")).toMatchObject({ failure: { rule: "NTS-133" } });
  expect(checkStoragePath(storage, "Topics/Dune Part Two.md", { title: "Dune: Part Two" }, fields, "UTC")).toEqual({ path: "Topics/Dune - Part Two.md" });
});

test("a fixed path of an automation can be a safe name", () => {
  expect(storageAccepts("Topics/A-B testing.md", storage)).toBe(true);
  expect(storageAccepts("Other/A-B testing.md", storage)).toBe(false);
});

const root = mkdtempSync(join(tmpdir(), "typedmark-safe-names-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("an edit of the title files the note under its new safe name, and its links follow", () => {
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  write("typedmark.md", "---\nspecification_version: 0.4.0\nname: safe\ndescription: Safe names.\n---\n");
  write(
    ".typedmark/schemas/topic.md",
    '---\nspecification_version: 0.4.0\ndescription: Topic.\nstorage: {folder_pattern: Topics, note_name_pattern: "{title:safe}"}\n---\n',
  );
  write("Topics/Dune.md", "---\nnote_type: topic\ntitle: Dune\n---\n");
  write("Topics/Arrakis.md", "---\nnote_type: topic\n---\nSee [[Dune]].\n");
  const plan = planEdit(readingOf(root, resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema")), {
    path: "Topics/Dune.md",
    set: { title: "Dune: Part Two?" },
  });
  expect(plan.unresolved).toEqual([]);
  expect(plan.moves).toMatchObject([{ from: "Topics/Dune.md", to: "Topics/Dune - Part Two.md" }]);
  expect(plan.files.map(({ content }) => content).join()).toContain("[[Dune - Part Two]]");
  const nothing = planEdit(readingOf(root, resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema")), {
    path: "Topics/Dune.md",
    set: { title: "???" },
  });
  // The note stays, and the validator reports NTS-201, as it reports NTS-133 for {title}.
  expect(nothing.moves).toEqual([]);
});

test("an edit does not use the format in a type of an older line, also when it inherits it", () => {
  const old = mkdtempSync(join(root, "old-"));
  const schemas = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(old, path)), { recursive: true });
    writeFileSync(join(old, path), content);
  };
  const storage = 'storage: {folder_pattern: Topics, note_name_pattern: "{title:safe}"}\n';
  write("typedmark.md", "---\nspecification_version: 0.4.0\nname: old\ndescription: Lines.\nextensions: {typedmark:reuse: 0.1.0}\n---\n");
  write(".typedmark/schemas/older.md", `---\nspecification_version: 0.3.0\ndescription: Older.\n${storage}---\n`);
  write(".typedmark/schemas/newer.md", `---\nspecification_version: 0.4.0\ndescription: Newer.\n${storage}---\n`);
  write(".typedmark/schemas/base.md", `---\nspecification_version: 0.4.0\nabstract: true\ndescription: Base.\n${storage}---\n`);
  write(".typedmark/schemas/child.md", "---\nspecification_version: 0.3.0\ndescription: Child.\nextends: base\n---\n");
  for (const type of ["older", "newer", "child"]) write(`Topics/${type}.md`, `---\nnote_type: ${type}\ntitle: ${type}\n---\n`);
  const moves = (type: string) => planEdit(readingOf(old, schemas), { path: `Topics/${type}.md`, set: { title: "a/b" } }).moves.map(({ to }) => to);
  expect(moves("newer")).toEqual(["Topics/a-b.md"]);
  expect(moves("older")).toEqual([]);
  expect(moves("child")).toEqual([]);
  const report = validateCollection({ collectionRoot: old, schemaDirectory: schemas });
  expect(report.results.filter(({ rule_id }) => rule_id === "NTS-127").map(({ path }) => path)).toEqual([
    ".typedmark/schemas/child.md",
    ".typedmark/schemas/older.md",
  ]);
});

test("a date part has no result of its own when its source is not valid (FDR-299)", () => {
  const dated = { day: { type: "date" }, week: { type: "text", from_date: { field: "day", part: "WW" } } };
  const rules = (day: string) => computedFailures(dated, { day, week: "52" }, { day, week: "52" }, "UTC").map(({ rule }) => rule);
  expect(rules("2026-13-45")).toEqual([]);
  expect(rules("2026-01-08")).toEqual(["FDR-298"]);
});
