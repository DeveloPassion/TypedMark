import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { planCreate } from "../src/create";
import { planEdit, type EditRequest } from "../src/edits";
import { readingOf } from "../src/folder";
import { applyCreate, applyEdit } from "../src/folder-writes";
import { readNote } from "../src/read";
import { modelOf } from "../src/reading";
import { planRetype } from "../src/retype";

// Before line 0.5, the format has no `[[Name.md]]` in its passes for a name (NL-18), and programs open the note.
const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const canvas = (text: string) => JSON.stringify({ nodes: [{ id: "1", type: "text", text }] });
function collection(notes: Record<string, string>, version = "0.4.0", own = version) {
  const root = mkdtempSync(join(tmpdir(), "typedmark-md-"));
  roots.push(root);
  const type = (folder: string) =>
    `---\nspecification_version: ${own}\ndescription: D.\nstorage: {folder_pattern: ${folder}, note_name_pattern: "{title}"}\nfrontmatter: {up: {type: text, nullable: true}}\n---\n`;
  const files = {
    "typedmark.md": `---\nspecification_version: ${version}\nname: names\ndescription: D.\n---\n`,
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
  expect(files.find(({ path }) => path === "Free.md")?.content).toBe("[[z]]\n");
});

test("from line 0.5, [[Name.md]] is a link to the note, and a rename takes it along (NL-18, ER-8)", () => {
  const texts = {
    "Free.md": "[[Hub.md]] ![[ Hub.md#Part one|x ]] [[Other.md]] [[Memos/Hub.md]]\n",
    "Memos/Field.md": memo("Field", 'up: "[[Hub.md|the hub]]"\n'),
  };
  const root = collection(
    { "Memos/Hub.md": memo("Hub"), "Memos/One.md": memo("One", "aliases: [Other.md]\n"), "Name.canvas": canvas("[[Hub.md]]"), ...texts },
    "0.5.0",
  );
  const changed = plan(root, { path: "Memos/Hub.md", set: { title: "New" } });
  expect(changed.rewrites).toEqual([
    { path: "Free.md", links: 3 },
    { path: "Memos/Field.md", links: 1 },
  ]);
  // No plan writes a canvas, so its link is still named.
  expect(changed.notRewritten).toEqual(["Name.canvas"]);
  applyEdit(root, changed);
  expect(readFileSync(join(root, "Free.md"), "utf8")).toBe("[[New.md]] ![[ New.md#Part one|x ]] [[Other.md]] [[Memos/New.md]]\n");
  expect(readFileSync(join(root, "Memos/Field.md"), "utf8")).toContain('up: "[[New.md|the hub]]"');
  // An alias that ends in .md is no file name, so the link by it gets a name without the extension.
  const { files } = plan(root, { path: "Memos/One.md", set: { aliases: ["x"] } });
  expect(files.find(({ path }) => path === "Free.md")?.content).toStartWith("[[New.md]] ![[ New.md#Part one|x ]] [[One]] ");
});

test("the type of a note says how its links are read, and a note without a type follows the collection (FND-96)", () => {
  const notes = { "Memos/Hub.md": memo("Hub"), "Memos/In.md": `${memo("In")}[[Hub.md]]\n`, "Free.md": "[[Hub.md]]\n" };
  const rewritten = (version: string, own: string) => {
    const { rewrites, notRewritten } = plan(collection(notes, version, own), { path: "Memos/Hub.md", set: { title: "New" } });
    return [rewrites.map(({ path }) => path), notRewritten];
  };
  expect(rewritten("0.5.0", "0.4.0")).toEqual([["Free.md"], ["Memos/In.md"]]);
  expect(rewritten("0.5.0", "0.5.0")).toEqual([["Free.md", "Memos/In.md"], []]);
});

test("a note is found by its file name, after its name and before an alias (NL-18)", () => {
  const root = collection(
    { "Memos/Hub.md": memo("Hub"), "Memos/One.md": memo("One", "aliases: [Hub.md, Deep.md]\n"), "Memos/Deep.md.md": memo("Deep.md") },
    "0.5.0",
  );
  const model = modelOf(readingOf(root, schemaDirectory));
  expect(readNote(model, "Hub.md").path).toBe("Memos/Hub.md");
  expect(readNote(model, "Deep.md").path).toBe("Memos/Deep.md.md");
});

test("a path gets the extension .md only when it does not reach the note without it (ER-8, NL-17)", () => {
  const free = "[[Memos/Agents|a]] [[./Memos/Agents#P]] [[/Memos/Agents]] [b](Memos/Agents) [c](/Memos/Agents#P) [[Memos/Agents.md]] [[Agents]]\n";
  const near = `${memo("Near")}[[./Agents]] [d](Agents)\n`;
  for (const version of ["0.1.0", "0.4.0", "0.5.0"]) {
    const renamed = (title: string, more: Record<string, string> = {}) => {
      const root = collection({ "Memos/Agents.md": memo("Agents"), "Free.md": free, "Memos/Near.md": near, ...more }, version);
      applyEdit(root, plan(root, { path: "Memos/Agents.md", set: { title } }));
      return ["Free.md", "Memos/Near.md"].map((path) => readFileSync(join(root, path), "utf8"));
    };
    const expected = (path: string, name: string) => [
      `[[Memos/${path}|a]] [[./Memos/${path}#P]] [[/Memos/${path}]] [b](Memos/${path}) [c](/Memos/${path}#P) [[Memos/${name}.md]] [[${name}]]\n`,
      `${memo("Near")}[[./${path}]] [d](${path})\n`,
    ];
    expect(renamed("AGENTS.md")).toEqual(expected("AGENTS.md.md", "AGENTS.md"));
    // The path without the extension reaches another note, and in the next case a file with that name.
    expect(renamed("Hub.md", { "Memos/Hub.md": "" })).toEqual(expected("Hub.md.md", "Hub.md"));
    expect(renamed("x.png", { "Memos/x.png": "" })).toEqual(expected("x.png.md", "x.png"));
    expect(renamed("x.png")).toEqual(expected("x.png", "x.png"));
  }
});

test("a link by a name that ends in .md becomes a path when another note gets that name (ER-9, ER-10)", () => {
  for (const version of ["0.1.0", "0.4.0", "0.5.0"]) {
    const root = collection(
      { "Memos/AGENTS.md.md": memo("AGENTS.md"), "Tops/Other.md": "---\nnote_type: top\ntitle: Other\n---\n", "Free.md": "[[AGENTS.md]]\n" },
      version,
    );
    const edited = plan(root, { path: "Tops/Other.md", set: { title: "AGENTS.md" } });
    expect(edited.files.find(({ path }) => path === "Free.md")?.content).toBe("[[Memos/AGENTS.md.md]]\n");
    const created = planCreate(readingOf(root, schemaDirectory), { noteType: "top", values: { title: "AGENTS.md" } });
    expect(created.unresolved).toEqual([]);
    applyCreate(root, created);
    expect(readFileSync(join(root, "Free.md"), "utf8")).toBe("[[Memos/AGENTS.md.md]]\n");
  }
});

test("a plan names a note with a link of an expansion that stays and opens another file (RHT-97, ER-49)", () => {
  const start = (id: string, render = "${value}", source = '{"kind":"note_field","note":"[[Hub]]","field":"title"}') =>
    `<!-- typedmark:expansion {"id":"${id}","mode":"manual","state":"materialized","source":${source},"render":{"item":"${render}"}} -->`;
  const end = "<!-- /typedmark:expansion -->";
  const self = '{"kind":"self_field","field":"title"}';
  for (const version of ["0.4.0", "0.5.0"]) {
    const stays = {
      "List.md": `- ${start("a")}\n  Hub\n  ${end}\n`,
      "Task.md": `- [ ] ${start("a")}\n`,
      "Table.md": `| a | b |\n| - | - |\n| x | ${start("a").replace("[[Hub]]", "[[Hub\\|y]]")} |\n`,
      "Quote.md": `> ${start("a")}\n> Hub\n> ${end}\n`,
      "Text.md": `${start("a", "[[Hub]] ${value}", self)}\nx\n${end}\n`,
      "Hyphens.md": `${start("a").replace("[[Hub]]", "[[Hub|a -- b]]")}\nHub\n${end}\n`,
    };
    const root = collection(
      {
        "Memos/Hub.md": memo("Hub"),
        ...stays,
        // The first follows, the second is an example, and the others do not have the link.
        "Marker.md": `${start("a")}\nHub\n${end}\n`,
        "Code.md": `\`\`\`\n${start("a")}\n\`\`\`\n\n    ${start("b")}\n\n| a |\n| - |\n| \`${start("c")}\` |\n\nAs \`${start("d")}\` here.\n`,
        "Else.md": `> ${start("a").replace("Hub", "Nobody")}\n\n${start("b", "${value}", self)}\nx\n${end}\n`,
      },
      version,
    );
    const changed = plan(root, { path: "Memos/Hub.md", set: { title: "New" } });
    expect(changed.notRewritten).toEqual(Object.keys(stays).sort());
    applyEdit(root, changed);
    for (const [path, text] of Object.entries(stays)) expect(readFileSync(join(root, path), "utf8")).toBe(text);
    expect(readFileSync(join(root, "Marker.md"), "utf8")).toContain('"note":"[[New]]"');
    expect(plan(root, { path: "Memos/New.md", set: { up: "x" } }).notRewritten).toEqual([]);
  }
});
