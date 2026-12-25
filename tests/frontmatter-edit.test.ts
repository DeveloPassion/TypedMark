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
