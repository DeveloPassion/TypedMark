import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { bundleEngine, runEngine } from "../scripts/check-engine";
import { cutsIn, frontmatterCuts, UnsafeCut, withCuts, type YamlChange } from "../src/yaml-cuts";

const SCHEMA = `# A type
specification_version: "0.5.0" # the line
note_type: 'task'
storage: {folder_pattern: Tasks, note_name_pattern: "{title}"}
frontmatter:
  # When it ends
  due : {type: date, nullable: true}
  "parent":
    type: link
    targets:
      - project   # the one above
      - area
`;
const change = (text: string, ...changes: YamlChange[]) =>
  withCuts(
    text,
    cutsIn(text, () => changes),
  );

describe("cuts in a YAML text", () => {
  test("keys and values change together, and every other byte stays", () => {
    const text = change(
      SCHEMA,
      { path: ["frontmatter", "parent", "targets", 0], value: "goal" },
      { path: ["specification_version"], value: "0.6.0" },
      { path: ["note_type"], value: "to-do" },
      { path: ["frontmatter", "due"], key: "deadline" },
      { path: ["frontmatter", "due", "type"], value: "datetime" },
      { path: ["frontmatter", "parent"], key: "above" },
      { path: ["storage", "folder_pattern"], value: "To do" },
    );
    expect(text).toBe(`# A type
specification_version: "0.6.0" # the line
note_type: 'to-do'
storage: {folder_pattern: To do, note_name_pattern: "{title}"}
frontmatter:
  # When it ends
  deadline : {type: datetime, nullable: true}
  "above":
    type: link
    targets:
      - goal   # the one above
      - area
`);
  });

  test("the cuts are in their order in the text, and two keys can change places", () => {
    const text = "a: {x: 1}\nb: 2\n";
    const cuts = cutsIn(text, () => [
      { path: ["b"], key: "a" },
      { path: ["a"], key: "b" },
      { path: ["a", "x"], key: "long" },
    ]);
    expect(cuts).toEqual([
      { start: 0, end: 1, text: "b" },
      { start: 4, end: 5, text: "long" },
      { start: 10, end: 11, text: "a" },
    ]);
    expect(withCuts(text, cuts)).toBe("b: {long: 1}\na: 2\n");
    expect(cutsIn(text, () => [])).toEqual([]);
  });

  test("the changes can depend on the data", () => {
    const data: unknown[] = [];
    cutsIn("n: 3\n", (given) => (data.push(given), []));
    expect(data).toEqual([{ n: 3n }]);
  });

  test("a value with two names changes at its anchor, when both change", () => {
    const text = "a: &v old\nb: *v\n";
    expect(change(text, { path: ["a"], value: "new" }, { path: ["b"], value: "new" })).toBe("a: &v new\nb: *v\n");
    // The same object, so the change shows under both names.
    expect(change("a: &o {k: old}\nb: *o\n", { path: ["a", "k"], value: "new" })).toBe("a: &o {k: new}\nb: *o\n");
  });

  test.each<[name: string, text: string, change: YamlChange, reason: string]>([
    ["an alias elsewhere", "a: &v old\nb: *v\n", { path: ["a"], value: "new" }, "a cannot change without another value"],
    ["an alias itself", "a: &v old\nb: *v\n", { path: ["b"], value: "new" }, "b cannot change without another value"],
    ["an alias in a set", "a: &v old\nb: !!set {*v : }\n", { path: ["a"], value: "new" }, "a cannot change without another value"],
    ["an alias in an ordered map", "a: &v old\nb: !!omap [{k: *v}]\n", { path: ["a"], value: "new" }, "a cannot change without another value"],
    ["a value that would be a number", "a: old\n", { path: ["a"], value: "5" }, "a cannot change without another value"],
    ["a value that would start a comment", "a: old\n", { path: ["a"], value: "new # one" }, "a cannot change without another value"],
    ["a name that would start a comment", "a: old\n", { path: ["a"], key: "b # c" }, "a cannot change without another value"],
    ["a name that is there", "a: 1\nb: 2\n", { path: ["a"], key: "b" }, "Map keys must be unique"],
    ["an escape", 'a: "o\\u006cd"\n', { path: ["a"], value: "new" }, "a is written in a form that this tool does not change"],
    ["an escaped key", '"\\u0061": old\n', { path: ["a"], key: "b" }, "a is written in a form that this tool does not change"],
    ["a block", "a: |\n  old\n", { path: ["a"], value: "new" }, "a is written in a form that this tool does not change"],
    ["a whole list", "a: [old]\n", { path: ["a"], value: "new" }, "a cannot change without another value"],
    ["a path that is not there", "a: {b: 1}\n", { path: ["a", "c"], value: "new" }, "a.c is not there"],
    ["a text that is no YAML", "a: [\n", { path: ["a"], value: "new" }, "Flow sequence"],
    ["a text with too many levels", `a: old\nb: ${"[".repeat(101)}${"]".repeat(101)}\n`, { path: ["a"], value: "new" }, "100"],
  ])("%s is refused", (_, text, one, reason) => {
    expect(() => change(text, one)).toThrow(UnsafeCut);
    expect(() => change(text, one)).toThrow(reason);
  });
});

describe("cuts in the frontmatter of a file", () => {
  const body = "\nBody: note_type: 'task'\n";
  const changes: YamlChange[] = [
    { path: ["note_type"], value: "to-do" },
    { path: ["frontmatter", "parent", "targets", 1], value: "field" },
    { path: ["frontmatter", "due"], key: "deadline" },
  ];
  const wanted = SCHEMA.replace("'task'", "'to-do'").replace("- area", "- field").replace("due :", "deadline :");
  const file = (yaml: string) => `---\n${yaml}---\n${body}`;
  test.each([
    ["LF", "\n", ""],
    ["CRLF", "\r\n", ""],
    ["CRLF after a byte order mark", "\r\n", "\uFEFF"],
    ["LF after a byte order mark", "\n", "\uFEFF"],
  ])("%s stays", (_, eol, bom) => {
    const written = (yaml: string) => bom + file(yaml).replaceAll("\n", eol);
    const text = written(SCHEMA);
    expect(
      withCuts(
        text,
        frontmatterCuts(text, () => changes),
      ),
    ).toBe(written(wanted));
  });

  test("lines that end in two ways stay so", () => {
    const text = file(SCHEMA).replace("# the line\n", "# the line\r\n").replace("type: link\n", "type: link\r\n");
    const expected = file(wanted).replace("# the line\n", "# the line\r\n").replace("type: link\n", "type: link\r\n");
    expect(
      withCuts(
        text,
        frontmatterCuts(text, () => changes),
      ),
    ).toBe(expected);
  });

  test.each(["", "\uFEFF"])("the first line changes at its own place (%j before the file)", (bom) => {
    const text = `${bom}---\r\nnote_type: task\r\n---\r\n`;
    const cuts = frontmatterCuts(text, () => [{ path: ["note_type"], value: "idea" }]);
    expect(withCuts(text, cuts)).toBe(`${bom}---\r\nnote_type: idea\r\n---\r\n`);
  });

  test("a file without frontmatter has no cuts", () => expect(frontmatterCuts("note_type: task\n", () => changes)).toEqual([]));
});

test("the cuts need no Node", async () => {
  const bundled = runEngine(await bundleEngine(resolve(import.meta.dir, "../src/yaml-cuts.ts"))) as unknown as typeof import("../src/yaml-cuts");
  expect(
    bundled.withCuts(
      "a: x\n",
      bundled.cutsIn("a: x\n", () => [{ path: ["a"], value: "y" }]),
    ),
  ).toBe("a: y\n");
});
