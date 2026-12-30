import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { stringify } from "yaml";
import { planEdit, type EditRequest } from "../src/edits";
import { readCollectionModel, readingOf, validateCollection } from "../src/folder";
import { applyEdit, applyRepair, applyRetype } from "../src/folder-writes";
import { parseNoteLink, resolveNoteLink } from "../src/note-links";
import { readNote } from "../src/read";
import { planRepair } from "../src/repair";
import { planRetype } from "../src/retype";

const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const link = { type: "link", format: "note_link", nullable: true };
const TYPES: Record<string, object> = {
  hub: { storage: { folder_pattern: "Hubs", note_name_pattern: "{title}" }, frontmatter: { up: link } },
  memo: { storage: { folder_pattern: "Memos", note_name_pattern: "{title}" }, frontmatter: { up: link } },
  area: { storage: { folder_pattern: "Areas", note_folder: "required" }, frontmatter: { up: link } },
  child: { storage: { folder_pattern: "Under/{up:name}" }, frontmatter: { up: { ...link, nullable: false } } },
};
const note = (note_type: string, title: string, body = "") => `---\nnote_type: ${note_type}\ntitle: ${title}\n---\n${body}`;
function collection(notes: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "typedmark-tables-"));
  roots.push(root);
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const artifact = (path: string, data: object) => put(path, `---\n${stringify({ specification_version: "0.4.0", description: "D.", ...data })}---\n`);
  artifact("typedmark.md", { name: "tables" });
  for (const [name, data] of Object.entries(TYPES)) artifact(`.typedmark/schemas/${name}.md`, data);
  for (const [path, text] of Object.entries(notes)) put(path, text);
  return root;
}
const read = (root: string, path: string) => readFileSync(join(root, path), "utf8");
function tree(root: string, folder = ""): Record<string, string> {
  return Object.assign(
    {},
    ...readdirSync(join(root, folder)).map((name) => {
      const path = folder + name;
      return statSync(join(root, path)).isDirectory() ? tree(root, `${path}/`) : { [path]: read(root, path) };
    }),
  );
}
const findings = (root: string) => validateCollection({ collectionRoot: root, schemaDirectory }).results;
function edited(root: string, request: EditRequest) {
  const plan = planEdit(readingOf(root, schemaDirectory), request);
  expect(plan.unresolved).toEqual([]);
  applyEdit(root, plan);
  return plan;
}

/** Each way to write a link to `name` with a display text in a cell, also from the root and with a relative path. */
const table = (name: string) =>
  `
| Link | Embed |
| --- | --- |
| [[${name}\\|x]] | ![[Hubs/${name}\\|y]] |
| [[${name}#Part\\|x]] | ![[${name}#^b1\\|y \\| z]] |
| [[/Hubs/${name}.md\\|x]] | ![[../Hubs/${name}\\|100]] |
| [a\\|b](../Hubs/${name}.md) | [[${name}]] and [[${name}|x]] |
`;

test.each([
  ["[[Hub\\|x]]", { target: "Hub", displayText: "x", embed: false }],
  ["[[Hub#Part\\|x]]", { target: "Hub", anchor: "Part", displayText: "x", embed: false }],
  ["![[Memos/Hub#^b1\\|x]]", { target: "Memos/Hub", anchor: "^b1", displayText: "x", embed: true }],
  ["![[a.png\\|x\\|100]]", { target: "a.png", displayText: "x\\|100", embed: true }],
  // Only the sign before the first `|` goes. Each other one is a part of the text.
  ["[[Hub|a\\|b]]", { target: "Hub", displayText: "a\\|b", embed: false }],
  ["[[A\\B]]", { target: "A\\B", embed: false }],
])("an escaped pipe separates the display text (NL-10): %s", (raw, parts) => {
  expect(parseNoteLink(raw)).toEqual({ raw, form: "wikilink", ...parts });
});

test("a rename rewrites the links in a table, keeps their escaped pipes, and goes back to equal bytes (ER-7, ER-8)", () => {
  for (const form of [(text: string) => text, (text: string) => text.replaceAll("\n", "\r\n")]) {
    const memo = (name: string) =>
      form(
        `---\nnote_type: memo\ntitle: A\nup: "[[${name}\\\\|x]]" # why\nmore:\n- a # one\n# between\n-   '[[${name}\\|y]]' # two\n\n- "[[${name}]]"\n  # behind\nflow: [ a,"[[${name}]]", # three\n  ['[[${name}#Part]]']]\nmap: {to: '[[${name}]]',  in: [{l: ["[[${name}]]", 1.50]}]} # four\nplain: ${name}\n---\n${table(name)}`,
      );
    const root = collection({ "Hubs/Hub.md": note("hub", "Hub", "\n## Part\n"), "Memos/A.md": memo("Hub") });
    const before = tree(root);
    edited(root, { path: "Hubs/Hub.md", set: { title: "Hub new" } });
    expect(read(root, "Memos/A.md")).toBe(memo("Hub new").replace("plain: Hub new", "plain: Hub").replace("../Hubs/Hub new.md", "../Hubs/Hub%20new.md"));
    edited(root, { path: "Hubs/Hub new.md", set: { title: "Hub" } });
    expect(tree(root)).toEqual(before);
  }
});

test("a link in a table keeps its note when another note has or gets the name (ER-9, ER-10)", () => {
  const root = collection({ "Hubs/Hub.md": note("hub", "Hub"), "Memos/A.md": note("memo", "A", "\n| [[Hub\\|x]] | ![[Hub#Part\\|y]] |\n") });
  // Another note gets the name, so the links that hold a name become paths.
  const taken = collection({ ...tree(root), "Memos/B.md": note("memo", "B") });
  edited(taken, { path: "Memos/B.md", set: { title: "Hub" } });
  expect(read(taken, "Memos/A.md")).toEndWith("\n| [[Hubs/Hub\\|x]] | ![[Hubs/Hub#Part\\|y]] |\n");
  // The note gets the name of another one.
  const shared = collection({ ...tree(root), "Memos/B.md": note("memo", "B") });
  edited(shared, { path: "Hubs/Hub.md", set: { title: "B" } });
  expect(read(shared, "Memos/A.md")).toEndWith("\n| [[Hubs/B\\|x]] | ![[Hubs/B#Part\\|y]] |\n");
  expect([findings(taken), findings(shared)]).toEqual([[], []]);
});

test("a folder that moves with its note takes its links and images in a table along (ER-17)", () => {
  const cells = (folder: string) => `\n| ![[${folder}/a.png\\|100]] | [[${folder}/Sub/N\\|n]] | ![[a.png\\|50]] |\n`;
  const root = collection({
    "Areas/Work/Work.md": note("area", "Work", cells("Areas/Work")),
    "Areas/Work/a.png": "image",
    "Areas/Work/Sub/N.md": "[[../Work\\|up]]\n",
    "Memos/A.md": note("memo", "A", cells("Areas/Work")),
  });
  const before = tree(root);
  edited(root, { path: "Areas/Work/Work.md", renameTo: "Areas/Play/Play.md" });
  expect(read(root, "Memos/A.md")).toBe(note("memo", "A", cells("Areas/Play")));
  expect(read(root, "Areas/Play/Play.md")).toEndWith(cells("Areas/Play"));
  expect(read(root, "Areas/Play/Sub/N.md")).toBe("[[../Play\\|up]]\n");
  edited(root, { path: "Areas/Play/Play.md", renameTo: "Areas/Work/Work.md" });
  expect(tree(root)).toEqual(before);
});

test("a re-typing takes the links in tables along, and goes back to equal links (RT-9, RT-12)", () => {
  const cells = (folder: string) => `\n| [[${folder}/Hub\\|x]] | [[Hub\\|y]] |\n`;
  const root = collection({ "Hubs/Hub.md": note("hub", "Hub", cells("Hubs")), "Memos/A.md": note("memo", "A", cells("Hubs")) });
  const before = tree(root);
  const retype = (path: string, to: string) => {
    const plan = planRetype(readingOf(root, schemaDirectory), path, to);
    expect(plan.unresolved).toEqual([]);
    applyRetype(root, plan);
  };
  retype("Hubs/Hub.md", "memo");
  for (const path of ["Memos/Hub.md", "Memos/A.md"]) expect(read(root, path)).toEndWith(cells("Memos"));
  retype("Memos/Hub.md", "hub");
  expect(tree(root)).toEqual(before);
});

test("a repair that moves notes takes the links in tables along, and reads one in a field (ER-7, MN-137)", () => {
  const root = collection({
    "Wrong/Hub.md": note("hub", "Hub"),
    "Memos/A.md": note("memo", "A", "\n| [[Wrong/Hub\\|x]] | [[Hub\\|y]] |\n"),
    "Wrong/Child.md": "---\nnote_type: child\ntitle: Child\nup: '[[Hub\\|x]]'\n---\n",
  });
  const repair = planRepair(readingOf(root, schemaDirectory));
  expect(repair.edit.unresolved).toEqual([]);
  applyRepair(root, repair);
  expect(read(root, "Memos/A.md")).toEndWith("\n| [[Hubs/Hub\\|x]] | [[Hub\\|y]] |\n");
  expect(read(root, "Under/Hub/Child.md")).toContain("up: '[[Hub\\|x]]'\n");
  expect(findings(root)).toEqual([]);
});

test("the links of a note and the canvases that keep an old name know the escaped pipe", () => {
  const canvas = (text: string) => JSON.stringify({ nodes: [{ id: "1", type: "text", text }] });
  const root = collection({
    "Hubs/Hub.md": note("hub", "Hub"),
    "Memos/A.md": note("memo", "A", "\n| [[Hub\\|x]] |\n"),
    "Name.canvas": canvas("| [[Hub\\|x]] |"),
    "Path.canvas": canvas("| ![[Hubs/Hub#Part\\|x]] |"),
    "Other.canvas": canvas("| [[Other\\|x]] |"),
  });
  const model = readCollectionModel({ collectionRoot: root, schemaDirectory });
  expect(resolveNoteLink(parseNoteLink("[[Hub\\|x]]")!, "Memos/A.md", model)).toEqual({ kind: "note", path: "Hubs/Hub.md" });
  expect(readNote(model, "Memos/A.md").links_out).toEqual([expect.objectContaining({ path: "Hubs/Hub.md", label: "x" })]);
  expect(edited(root, { path: "Hubs/Hub.md", set: { title: "Hub new" } }).notRewritten).toEqual(["Name.canvas", "Path.canvas"]);
});

test("spaces around the target do not count, and a rename leaves them in the text (ER-8)", () => {
  expect(parseNoteLink("[[  Hub \\|x]]")).toEqual({ raw: "[[  Hub \\|x]]", form: "wikilink", target: "Hub", displayText: "x", embed: false });
  expect(parseNoteLink("[[Hub#Part | x]]")).toMatchObject({ target: "Hub", anchor: "Part", displayText: " x" });
  // Without a name, the link would be one to its own note.
  expect(parseNoteLink("[[ |x]]")).toMatchObject({ target: " " });
  const memo = (name: string) =>
    note("memo", "A", `\n[[${name} |x]] [[ ${name} ]] ![[  ${name}#Part | y ]] [[ Hubs/${name}]] [[ ../Hubs/${name} ]]\n\n| [[ ${name} \\|x]] |\n| --- |\n`);
  const root = collection({ "Hubs/Hub.md": note("hub", "Hub", "\n## Part\n"), "Memos/A.md": memo("Hub") });
  const before = tree(root);
  edited(root, { path: "Hubs/Hub.md", set: { title: "Hub new" } });
  expect(read(root, "Memos/A.md")).toBe(memo("Hub new"));
  edited(root, { path: "Hubs/Hub new.md", set: { title: "Hub" } });
  expect(tree(root)).toEqual(before);
});
