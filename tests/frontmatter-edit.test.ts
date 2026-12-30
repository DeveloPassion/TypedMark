import { expect, test } from "bun:test";
import { editFrontmatter, renameFrontmatterKey } from "../src/edits";

const page = (...lines: string[]) => `---\n${lines.join("\n")}\n---\nBody\n`;

test.each(["dc:creator: Bob", "C#: expert", "-x: expert", "?y: 1", '"a: b": 1', "? long\n: value", "&k anchored: 1"])(
  "a key such as %p is not part of the entry above it (ER-1)",
  (line) => {
    const text = page("tags:", "  - a", line, "last: 1");
    expect(editFrontmatter(text, { tags: ["b"] })).toBe(page("tags:", "  - b", line, "last: 1"));
    expect(editFrontmatter(text, { tags: undefined })).toBe(page(line, "last: 1"));
  },
);

test("a renamed key can have any legal name (ME-5)", () => {
  expect(renameFrontmatterKey(page("dc:creator: Bob # who"), "dc:creator", "creator")).toBe(page("creator: Bob # who"));
});

test("a list or mapping that grows keeps its comments and style (ER-1, ER-2)", () => {
  const list = page("tags:", "  # why", "  - a # because", "title: x");
  expect(editFrontmatter(list, { tags: ["a", "b"] })).toBe(page("tags:", "  # why", "  - a # because", "  - b", "title: x"));
  const mapping = page("defaults:", "  # strict", "  one: warn # note", "  two: 'off'");
  expect(editFrontmatter(mapping, { defaults: { one: "error", two: "off", three: "warn" } })).toBe(
    page("defaults:", "  # strict", "  one: error # note", "  two: 'off'", "  three: warn"),
  );
});

test("a single value changes without the rest of its line, and without the comments below it (ER-2)", () => {
  const text = page("type:   card  # t", "  # below", "a:", "b: # none", "\"c d\": 'x' #y", "e: long", "  text # end", "f: {x: 1,  y: [a]} # map", "  # below");
  const changes = { type: "note", a: 1, b: null, "c d": "a: b", e: "[x", f: { x: 2, y: ["a"] } };
  expect(editFrontmatter(text, changes)).toBe(
    page("type:   note  # t", "  # below", "a: 1", "b: # none", '"c d": "a: b" #y', 'e: "[x" # end', "f: {x: 2,  y: [a]} # map", "  # below"),
  );
  expect(editFrontmatter(page("n: !!int 5", "s: |", "  text", "t: |", "  text", "u: &u 1 # one"), { n: "x", s: "new", t: "a\nb", u: 2 })).toBe(
    page("n: x", "s: new", "t: |-", "  a", "  b", "u: &u 2 # one"),
  );
  expect(editFrontmatter(page("s: x", "  # below", "m:", "    n: x # deep"), { s: "a\nb", m: { n: "a\nb" } })).toContain("s: |-\n  a\n  b\nm:\n");
  expect(editFrontmatter(page("b: # none", "  # below"), { b: "x" })).toBe(page("b: x # none", "  # below"));
});

test("a followed list changes only the text of an item, in each style (ER-1, ER-7)", () => {
  const follow = (key: string, lines: string[], value: unknown) => editFrontmatter(page(...lines), { [key]: value }, [], new Set([key]));
  const block = ["l:", "# above", "- 'a' # one", "    # between", "", '-   "b"', "-", "- c d", "  # behind", "x: 1"];
  expect(follow("l", block, ["it's", 'b"', null, "e"])).toBe(
    page("l:", "# above", "- 'it''s' # one", "    # between", "", '-   "b\\""', "-", "- e", "  # behind", "x: 1"),
  );
  expect(follow("l", ["l: [a,  'b', # why", "  c ]   # end", "x: 1"], ["a, b", "z", "c"])).toBe(page("l: [\"a, b\",  'z', # why", "  c ]   # end", "x: 1"));
  expect(follow("m", ["m:", "    n: # deep", "      - {o: [a,b], p: 0x10} # flow", "      # behind"], { n: [{ o: ["a", "z"], p: 16 }] })).toBe(
    page("m:", "    n: # deep", "      - {o: [a,z], p: 0x10} # flow", "      # behind"),
  );
  // An item that a person gives can be another one, so the comment of the old one goes.
  expect(editFrontmatter(page("l:", "  - a # one", "  - b # two"), { l: ["z", "b"] })).toBe(page("l:", "  - z", "  - b # two"));
  // An alias of a changed item, or another number of items: the list is written again.
  expect(follow("l", ["l: [&a x, *a]"], ["y", "x"])).toContain("l:\n  - y\n");
  expect(follow("l", ["l: [a, b]"], ["a"])).toBe(page("l:", "  - a"));
  expect(() => editFrontmatter(page("l: [&a x]", "k: *a"), { l: ["y"] }, [], new Set(["l"]))).toThrow("ER-1");
});

test("blank lines that belong to a value stay with it (ER-1)", () => {
  expect(editFrontmatter(page("summary: |+", "  text", ""), { tags: ["a"] })).toBe(page("summary: |+", "  text", "", "tags:", "  - a"));
  expect(editFrontmatter(page("summary: |", "  text", "", "last: 1"), { tags: ["a"] }, ["summary", "tags"])).toBe(
    page("summary: |", "  text", "tags:", "  - a", "", "last: 1"),
  );
});

test("an edit that would change another key is refused (ER-1)", () => {
  expect(() => editFrontmatter(page("tags: &t [a]", "keywords: *t"), { tags: ["a", "b"] })).toThrow("ER-1");
  expect(() => editFrontmatter(page("{tags: [a]}"), { tags: ["b"] })).toThrow("ER-1");
  expect(() => editFrontmatter("---\n  tags: [a]\n---\n", { tags: ["b"] })).toThrow("ER-1");
});

test("a list that loses, gains, or moves items keeps the comments of the items that stay (ER-1, ER-2)", () => {
  const block = '---\ntags:\n  - a\n  # why\n  - "b" # since 2024\n  - c\nx: 1\n---\n';
  expect(editFrontmatter(block, { tags: ["z", "b"] })).toBe('---\ntags:\n  - z\n  # why\n  - "b" # since 2024\nx: 1\n---\n');
  expect(editFrontmatter("---\ntags: [a, b] # mine\nx: 1\n---\n", { tags: ["b", "c"] })).toContain("# mine\nx: 1\n");
});

test("each line keeps its own line end when a frontmatter mixes them (ER-1)", () => {
  const mixed = "---\r\na: 1\nb: 2\r\nlist:\n  - x\r\n  - y\nlast: 1\r\n---\nBody\r\n";
  expect(editFrontmatter(mixed, { b: 3 })).toBe(mixed.replace("b: 2", "b: 3"));
  expect(editFrontmatter(mixed, { a: undefined })).toBe(mixed.replace("a: 1\n", ""));
  // A new line gets the end of the line above it, and the first one that of the opening line.
  expect(editFrontmatter(mixed, { list: ["x", "z", "y"] })).toBe(mixed.replace("  - x\r\n", "  - x\r\n  - z\r\n"));
  expect(editFrontmatter(mixed, { list: ["y"], c: 1 }, ["a", "c"])).toBe(mixed.replace("a: 1\n", "a: 1\nc: 1\n").replace("  - x\r\n", ""));
  expect(renameFrontmatterKey(mixed, "a", "z")).toBe(mixed.replace("a: 1", "z: 1"));
  expect(editFrontmatter("---\n# only\r\n---\r\n", { a: 1 })).toBe("---\na: 1\n# only\r\n---\r\n");
});
