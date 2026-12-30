import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { stringify } from "yaml";
import { readingOf } from "../src/folder";
import { applyRetype } from "../src/folder-writes";
import { planRetype, type RetypeOptions } from "../src/retype";

const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const any = { type: "any", nullable: true };
const extensions = { "typedmark:authoring": "0.1.0" };
const time = { type: "object", nullable: true, fields: { by: any, at: { type: "datetime", nullable: true, generated: "now_on_write" } } };
const runtime = { instant: () => "2027-01-02T10:00:00Z", uuid: () => "00000000-0000-4000-8000-000000000000" };

/** A note with these bytes, in a collection with two types that share some fields. */
function collection(text: string) {
  const root = mkdtempSync(join(tmpdir(), "typedmark-retype-text-"));
  roots.push(root);
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  const artifact = (path: string, data: object) => write(path, `---\n${stringify({ specification_version: "0.4.0", description: "D.", ...data })}---\n`);
  artifact("typedmark.md", { name: "retype-text", extensions });
  const storage = { folder_pattern: "N" };
  const headings = (...required_h2: string[]) => ({ required_h2, optional_h2: ["Notes", "More"], allow_other_h2: false });
  artifact(".typedmark/schemas/one.md", { storage, headings: headings("Steps"), frontmatter: { rank: any, a: any, b: any, c: any, n: any, seen: time } });
  artifact(".typedmark/schemas/two.md", {
    storage,
    mandatory_tags: ["kind/two"],
    headings: headings("Summary"),
    frontmatter: { a: any, b: any, c: any, level: any, seen: time },
  });
  artifact(".typedmark/schemas/free.md", { storage, frontmatter: { a: any, b: any, c: any, rank: any, level: any, n: { type: "integer", nullable: true } } });
  write("N/A.md", text);
  return root;
}
/** The note after the re-typing, with every byte. */
function retyped(text: string, to: string, options: RetypeOptions = {}, root = collection(text)) {
  const plan = planRetype(readingOf(root, schemaDirectory), "N/A.md", to, { runtime, ...options });
  expect(plan.unresolved).toEqual([]);
  applyRetype(root, plan);
  const written = readFileSync(join(root, "N/A.md")).toString();
  expect(written).toBe(plan.content!);
  return written;
}
const refused = (text: string, to: string, options: RetypeOptions = {}) => {
  const plan = planRetype(readingOf(collection(text), schemaDirectory), "N/A.md", to, options);
  expect([plan.content, plan.edit]).toEqual([undefined, undefined]);
  return plan.unresolved;
};
/** The ways in which a disk can have the same text. */
const FORMS = [(text: string) => text, (text: string) => text.replaceAll("\n", "\r\n"), (text: string) => `\uFEFF${text.replaceAll("\n", "\r\n")}`];

const HEAD = `---
# What it is
note_type: one   # the type
  # and more of it
c: &list ["x",   'y'] # in one line
`;
const TAIL = `b: *list
title: 'A'

# The words
tags:
  - work   # mine
a: "12"
---
Intro, without an empty line.

`;

test.each(FORMS)("a re-typing changes only the lines that it has to change (RT-3 to RT-8, ER-1 to ER-5)", (form) => {
  const text = form(`${HEAD}# How much\nrank: 2\n${TAIL}## Steps\n\n- one  \n- two\n\n## Notes\n\nKeep  this.  \n`);
  const block =
    "typedmark-preserved\n- from: one\n  fields:\n    rank: 2\n  sections:\n    - heading: Steps\n      markdown: |-\n        - one  \n        - two\n";
  expect(retyped(text, "two")).toBe(
    form(
      `${HEAD}${TAIL}## Notes\n\nKeep  this.  \n\n## Summary\n\n\`\`\`${block}\`\`\`\n`
        .replace("note_type: one", "note_type: two")
        .replace("  - work   # mine\n", "  - work # mine\n  - kind/two\n"),
    ),
  );
});

test.each(FORMS)("a note that gets its first type, and one that keeps its type, keep their lines too", (form) => {
  const own = `${HEAD}${TAIL}## Notes\n\nKeep  this.  \n`;
  const done = `${own.replace("  - work   # mine\n", "  - work # mine\n  - kind/two\n")}\n## Summary\n`;
  const second = (text: string) => text.replace("note_type: one", "note_type: two");
  expect(retyped(form(second(own)), "two")).toBe(form(second(done)));
  const none = (text: string) => text.replace("note_type: one   # the type\n  # and more of it\n", "");
  expect(retyped(form(none(own)), "two")).toBe(form(none(done).replace('a: "12"\n', 'a: "12"\nnote_type: two\n')));
  expect(retyped(form("Only text.\n"), "free")).toBe(form("---\nnote_type: free\n---\nOnly text.\n"));
});

test("the body stays as it is when nothing in it has to change", () => {
  for (const body of ["", "\n", "\n\n\nText", "Text \n\n\n", "\n## Any\n\n```typedmark-preserved\n- from: gone\n  fields: {x: 1} # mine\n```\n\n\nLast"]) {
    const text = `---\nnote_type: one\na: 1\n---\n${body}`;
    expect(retyped(text, "free")).toBe(text.replace("one", "free"));
  }
  expect(retyped("---\nnote_type: one\n---", "free")).toBe("---\nnote_type: free\n---");
});

test("a preservation block with nothing new keeps its text below new sections", () => {
  const block = "```typedmark-preserved\n- from: gone\n  fields: {x: 1} # mine\n```\n";
  const text = `---\nnote_type: one\ntags: [kind/two]\n---\nText\n\n${block}`;
  expect(retyped(text, "two")).toBe(`---\nnote_type: two\ntags: [kind/two]\n---\nText\n\n## Summary\n\n${block}`);
});

test("new text begins on a line of its own when the note ends without a line end", () => {
  const start = "---\r\nnote_type: one\r\ntags: [kind/two]\r\n---";
  const second = start.replace("one", "two");
  expect(retyped(start, "two")).toBe(`${second}\r\n## Summary\r\n`);
  expect(retyped(`${start}\r\nLast`, "two")).toBe(`${second}\r\nLast\r\n\r\n## Summary\r\n`);
});

test("sections and lines at the end of the body leave no empty lines behind", () => {
  const start = "---\nnote_type: one\ntags: [kind/two]\n---\n";
  const there = retyped(`${start}\n## Summary\n\nS\n\n\n## Steps\n\n- x`, "two");
  expect(there).toBe(
    `${start.replace("one", "two")}\n## Summary\n\nS\n\n\`\`\`typedmark-preserved\n- from: one\n  sections:\n    - heading: Steps\n      markdown: "- x"\n\`\`\`\n`,
  );
  expect(retyped(there, "free")).toBe(there.replace("note_type: two", "note_type: free"));
  const back = retyped(there, "one");
  expect(back).toStartWith(`${start}\n## Steps\n\n- x\n\n\`\`\`typedmark-preserved\n- from: two\n`);
});

test("a field that uses an anchor of a field that goes gets the value (RT-3, ER-1)", () => {
  const text = "---\nnote_type: one\nrank: &r {n: 1}\na: &a [*r, 2] # list\nb: *a\nc: x # stays\n---\n";
  const content = retyped(text, "two", { values: { tags: ["kind/two"] } });
  expect(content).toStartWith("---\nnote_type: two\ntags:\n  - kind/two\na: # list\n  - n: 1\n  - 2\nb:\n  - n: 1\n  - 2\nc: x # stays\n---\n");
  // Another value for the field with the anchor is the same case.
  expect(retyped("---\nnote_type: one\na: &a x\nb: *a\n---\n", "free", { values: { a: "y" } })).toBe("---\nnote_type: free\na: &a y\nb: x\n---\n");
});

test("fields change their names in place, also when they change places (RT-2)", () => {
  const text = "---\nnote_type: one\n# first\na: &a [1,  2] # one\nb: *a # two\nrank: 0x10\n---\n";
  const map = { a: "b", b: "a", rank: "level" };
  expect(retyped(text, "free", { map })).toBe("---\nnote_type: free\n# first\nb: &a [1,  2] # one\na: *a # two\nlevel: 0x10\n---\n");
  // The name of a field that goes can be the new name of another one, and a given value takes the lines of the old one.
  expect(retyped("---\nnote_type: one\nb: null # none\na: x # one\nc: 3 # three\n---\n", "free", { map: { a: "b" }, values: { c: 4 } })).toBe(
    "---\nnote_type: free\nb: x # one\nc: 4 # three\n---\n```typedmark-preserved\n- from: one\n  fields:\n    b: null\n```\n",
  );
});

test("the preservation block has the fields in the order of the note (RT-15)", () => {
  const text = "---\nnote_type: one\nrank: 1\na: 2\nseen: null\n---\n";
  expect(retyped(text, "free", { map: { a: "nowhere" } })).toEndWith("  fields:\n    a: 2\n    seen: null\n```\n");
  expect(retyped(text, "two", { map: { a: "nowhere" }, values: { tags: ["kind/two"] } })).toEndWith("  fields:\n    rank: 1\n    a: 2\n```\n");
});

test("two values for one field stop the plan, because one of them would be lost (RT-2)", () => {
  const text = "---\nnote_type: one\na: 1\nb: 2\n---\n";
  expect(refused(text, "free", { map: { b: "a" } })).toEqual([{ rule: "RT-2", message: "b and a cannot both become a" }]);
  expect(refused(text, "free", { map: { a: "c", b: "c" } })).toEqual([{ rule: "RT-2", message: "a and b cannot both become c" }]);
});

test("a value that does not fit the field goes to the preservation block, also when another field has the name (RT-2, RT-4)", () => {
  const text = "---\nnote_type: one\na: 5\nn: text\n---\n";
  const written = retyped(text, "free", { map: { a: "n" } });
  expect(written).toStartWith("---\nnote_type: free\nn: 5\n---\n");
  expect(written).toEndWith("  fields:\n    n: text\n```\n");
});

test("a time inside an object changes without the rest of the object (MN-303)", () => {
  const text = "---\nnote_type: one\nseen: {by: 0.12345678901234567891,   at: 2026-01-01T00:00:00Z} # last\n---\n";
  expect(retyped(text, "two", { values: { tags: ["kind/two"] } })).toContain("\nseen: {by: 0.12345678901234567891,   at: 2027-01-02T10:00:00+00:00} # last\n");
});

test("a value that cannot be written again stays when its lines stay (RT-3)", () => {
  const values = "a: 0.12345678901234567891\nb: &r {self: *r}\n";
  expect(retyped(`---\nnote_type: one\n${values}---\n`, "free")).toBe(`---\nnote_type: free\n${values}---\n`);
  const moved = (value: string) => refused(`---\nnote_type: one\nrank: ${value}\nb: *r\n---\n`, "two").map(({ rule, message }) => `${rule} ${message}`);
  expect(moved("&r 0.12345678901234567891")).toEqual(["RT-3 N/A.md: rank must be written again, and the number 0.12345678901234567891 would lose digits"]);
  expect(moved("&r {self: *r}")).toEqual(["RT-3 N/A.md: rank must be written again, and this tool cannot do that, because its value holds itself"]);
});

test("a frontmatter that cannot change in place stops the plan (ER-1)", () => {
  expect(refused("---\n{note_type: one, a: 1}\n---\n", "free")).toEqual([{ rule: "ER-1", message: "N/A.md: The frontmatter is not a block mapping" }]);
  expect(refused("---\nnote_type: one\n0x10: x\n---\n", "free")).toEqual([
    { rule: "ER-1", message: "N/A.md: The frontmatter has a form that this tool cannot change in place" },
  ]);
});
