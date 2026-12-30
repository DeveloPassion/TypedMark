import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { planEdit, type EditRequest } from "../src/edits";
import { readingOf } from "../src/folder";
import { applyEdit } from "../src/folder-writes";
import { planRetype } from "../src/retype";

// The format has no `[[Name.md]]` in its passes for a name (NL-18), and programs open the note. When the format allows it, this file tests the link itself.
const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const canvas = (text: string) => JSON.stringify({ nodes: [{ id: "1", type: "text", text }] });
function collection(notes: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "typedmark-md-"));
  roots.push(root);
  const type = (folder: string) =>
    `---\nspecification_version: 0.4.0\ndescription: D.\nstorage: {folder_pattern: ${folder}, note_name_pattern: "{title}"}\nfrontmatter: {up: {type: text, nullable: true}}\n---\n`;
  const files = {
    "typedmark.md": "---\nspecification_version: 0.4.0\nname: names\ndescription: D.\n---\n",
    ".typedmark/schemas/memo.md": type("Memos"),
    ".typedmark/schemas/top.md": type("Tops"),
    ...notes,
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const memo = (title: string, more = "") => `---\nnote_type: memo\ntitle: ${title}\n${more}---\n`;
const plan = (root: string, request: EditRequest) => {
  const done = planEdit(readingOf(root, schemaDirectory), request);
  expect(done.unresolved).toEqual([]);
  return done;
};

test("a plan names each file with a link such as [[Name.md]] that opens another file after the change (NL-18, ER-11)", () => {
  const free = "[[Hub.md]] and [[Hub.md#Part one]]\n";
  const root = collection({
    "Memos/Hub.md": memo("Hub"),
    "Memos/Sub/Hub.md": "Another one.\n",
    "Free.md": free,
    "Field.md": '---\nmore: ["[[Hub.md|x]]"]\n---\n',
    "Table.md": "| ![[ Hub.md\\|x]] | [[Hub]] |\n",
    "Memos/Sub/Beside.md": "[[Hub.md]]\n",
    "Path.md": "[[Memos/Hub.md]]\n",
    "Other.md": "`[[Hub.md]]` and [[Nobody.md]] and [[hub.md]]\n",
    "Name.canvas": canvas("[[Hub.md]]"),
    "Else.canvas": canvas("[[Nobody.md]]"),
  });
  const changed = plan(root, { path: "Memos/Hub.md", set: { title: "New" } });
  expect(changed.notRewritten).toEqual(["Field.md", "Free.md", "Name.canvas", "Table.md"]);
  applyEdit(root, changed);
  expect(readFileSync(join(root, "Free.md"), "utf8")).toBe(free);
  expect(readFileSync(join(root, "Path.md"), "utf8")).toBe("[[Memos/New.md]]\n");
  expect(readFileSync(join(root, "Table.md"), "utf8")).toBe("| ![[ Hub.md\\|x]] | [[New]] |\n");
  // A move without another name changes nothing for them.
  expect(plan(root, { path: "Memos/New.md", set: { up: "x" } }).notRewritten).toEqual([]);
});

test("a link such as [[Name.md]] can also open nothing, or a note that gets the name (NL-18)", () => {
  const notes = {
    "Memos/Hub.md": memo("Hub"),
    "Memos/B.md": memo("B"),
    "Deep/er/B.md": "",
    "Free.md": "[[B.md]]\n",
    "One.md": "[[Hub.md]]\n",
    "One.canvas": canvas("[[B.md]]"),
  };
  const root = collection(notes);
  expect(plan(root, { path: "Memos/Hub.md", set: { title: "New" } }).notRewritten).toEqual(["One.md"]);
  // Another note gets the name. For a name of two notes in equal depth, no program can say which one it opens.
  expect(plan(root, { path: "Memos/Hub.md", renameTo: "B.md" }).notRewritten).toEqual(["Free.md", "One.canvas", "One.md"]);
  // The new type moves the note, and its name stays.
  const retype = planRetype(readingOf(root, schemaDirectory), "Memos/Hub.md", "top");
  expect([retype.unresolved, retype.moves, retype.notRewritten]).toEqual([[], [{ from: "Memos/Hub.md", to: "Tops/Hub.md" }], []]);
});

test("a link such as [[Name.md]] does not open a note by its alias (NL-18)", () => {
  const root = collection({
    "Memos/One.md": memo("One", "aliases: [Hub, Alias]\n"),
    "Free.md": "[[Hub.md]] [[Alias.md]] [[One.md]]\n",
    "Other.md": "[[Hub.md]] [[Alias.md]]\n",
  });
  expect(plan(root, { path: "Memos/One.md", set: { title: "New", aliases: ["x"] } }).notRewritten).toEqual(["Free.md"]);
});

test("the name of a note such as Name.md.md is Name.md, and its links follow it (NL-18, ER-9)", () => {
  const root = collection({ "Memos/x.md": memo("x"), "Memos/x.md.md": "", "Free.md": "[[x.md]]\n" });
  expect(plan(root, { path: "Memos/x.md", set: { title: "y" } }).notRewritten).toEqual([]);
  const { files } = plan(root, { path: "Memos/x.md.md", renameTo: "Memos/z.md" });
  expect(files.find(({ path }) => path === "Free.md")?.content).toBe("[[Memos/z.md]]\n");
});
