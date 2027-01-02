import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { bytesOf, textOf } from "../src/bytes";
import { type CollectionFiles, MemoryFiles, withFiles } from "../src/collection-files";
import { diskFiles } from "../src/disk-files";
import { schemasIn } from "../src/folder";
import { ignoresCase } from "../src/names";
import { readModel } from "../src/validator";

const registry = schemasIn(resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema"));
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
type Texts = Record<string, string>;
const folder = (files: Texts) => {
  const root = mkdtempSync(join(tmpdir(), "typedmark-planned-"));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
};
const inMemory = (files: Texts, ignoresCase = false) =>
  new MemoryFiles(
    Object.entries(files).map(([path, text]) => [path, bytesOf(text)] as const),
    { ignoresCase },
  );
const LINE = "specification_version: 0.5.0\n";
const schema = (type: string, fields: string, more = "") =>
  `---\n${LINE}note_type: ${type}\ndescription: D.\n${more}storage: {folder_pattern: ${type}s, note_name_pattern: "{title}"}\nfrontmatter:\n  title: {type: text, not_blank: true}\n${fields}---\n`;
const note = (type: string, title: string, more = "") => `---\nnote_type: ${type}\ntitle: ${title}\n${more}---\nText.\n`;
const BEFORE: Texts = {
  "typedmark.md": `---\n${LINE}extensions: {"typedmark:reuse": 0.1.0}\nname: mine\ndescription: M.\n---\n`,
  ".typedmark/schemas/task.md": schema("task", "  due: {type: date, nullable: true}\n", "property_sets: [dated]\n"),
  ".typedmark/schemas/old.md": schema("old", ""),
  ".typedmark/property-sets/dated.md": `---\n${LINE}property_set: dated\ndescription: D.\nfrontmatter:\n  seen: {type: date, nullable: true}\n---\n`,
  "tasks/Call.md": note("task", "Call", "due: 2027-01-31\nseen: 2027-01-02\n"),
  "tasks/Write.md": note("task", "Write"),
  "olds/Gone.md": note("old", "Gone"),
};
/** A release of the types, with its notes: two artifacts that change, one that comes, one that goes, and the same for the notes. */
const CHANGED: Texts = {
  ".typedmark/schemas/task.md": schema("task", "  deadline: {type: date}\n", "property_sets: [dated]\n"),
  ".typedmark/schemas/idea.md": schema("idea", ""),
  ".typedmark/property-sets/dated.md": BEFORE[".typedmark/property-sets/dated.md"]!.replace("seen", "checked"),
  "tasks/Call.md": note("task", "Call", "deadline: 2027-01-31\nchecked: 2027-01-02\n"),
  "ideas/New.md": note("idea", "New"),
};
const REMOVED = [".typedmark/schemas/old.md", "olds/Gone.md"];
const AFTER: Texts = { ...Object.fromEntries(Object.entries(BEFORE).filter(([path]) => !REMOVED.includes(path))), ...CHANGED };

/** What a reader gets from files: each folder with its entries, and each text. */
const walked = (files: CollectionFiles, at = ""): Texts =>
  Object.assign(
    {},
    ...files.list(at).map(({ name, kind }) => {
      const path = at ? `${at}/${name}` : name;
      expect([files.exists(path), files.kind(path)]).toEqual([true, kind]);
      return kind === "folder" ? walked(files, path) : { [path]: textOf(files.read(path)) };
    }),
  );

describe.each([
  ["a folder", (files: Texts) => diskFiles(folder(files))],
  ["memory", (files: Texts) => inMemory(files)],
])("planned files over %s", (_, base) => {
  test("artifacts and notes that are not written give the model that they give after the write", () => {
    const planned = withFiles(base(BEFORE), inMemory(CHANGED), REMOVED);
    expect(walked(planned)).toEqual(AFTER);
    const [model, written] = [readModel(planned, registry), readModel(base(AFTER), registry)];
    expect(model).toEqual(written);
    expect(model.schemas.has("idea") && !model.schemas.has("old")).toBe(true);
    // The missing deadline is a finding of the new type.
    expect(model.report.results.map(({ path, field }) => [path, field])).toEqual([["tasks/Write.md", "deadline"]]);
  });

  test("a file that goes is not there, and its folder stays", () => {
    const planned = withFiles(base(BEFORE), new MemoryFiles(), REMOVED);
    expect([planned.exists("olds/Gone.md"), planned.kind("olds/Gone.md"), planned.list("olds")]).toEqual([false, undefined, []]);
    expect(() => planned.read("olds/Gone.md")).toThrow("ENOENT");
    expect(planned.kind("olds")).toBe("folder");
    // A new text at that place counts, as after a write.
    expect(textOf(withFiles(base(BEFORE), inMemory({ "olds/Gone.md": "new" }), REMOVED).read("olds/Gone.md"))).toBe("new");
  });
});

test("where the disk ignores case, a file that goes is not there under another name either", () => {
  const cases = [inMemory(BEFORE, true), ...[diskFiles(folder(BEFORE))].filter(ignoresCase)];
  for (const base of cases) {
    const planned = withFiles(base, new MemoryFiles(), REMOVED);
    for (const path of ["olds/GONE.md", "Olds/Gone.md"]) {
      expect(base.exists(path)).toBe(true);
      expect([planned.exists(path), planned.kind(path)]).toEqual([false, undefined]);
      expect(() => planned.read(path)).toThrow("ENOENT");
    }
    expect(planned.list("OLDS")).toEqual([]);
    expect(planned.exists("TASKS/call.md")).toBe(true);
  }
  // A new text counts under each name too.
  for (const base of cases) {
    const planned = withFiles(base, inMemory({ "tasks/Call.md": "new", "olds/Gone.md": "back" }, true), REMOVED);
    expect(["tasks/CALL.md", "Tasks/Call.md", "OLDS/gone.md"].map((path) => textOf(planned.read(path)))).toEqual(["new", "new", "back"]);
    // A file that only changes its case.
    expect(textOf(withFiles(base, inMemory({ "olds/gone.md": "small" }, true), REMOVED).read("olds/Gone.md"))).toBe("small");
  }
  // Elsewhere that is another file, and it stays.
  const both = withFiles(inMemory({ "a.md": "small", "A.md": "large" }), new MemoryFiles(), ["a.md"]);
  expect([both.exists("a.md"), textOf(both.read("A.md"))]).toEqual([false, "large"]);
});
