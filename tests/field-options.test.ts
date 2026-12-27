import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stringify } from "yaml";
import { planEdit } from "../src/edits";
import { parseValue } from "../src/exact-integers";
import { planRetype } from "../src/retype";

const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "typedmark-options-"));
  const write = (path: string, data: object) => writeFileSync(join(root, path), `---\n${stringify(data)}---\n`);
  for (const folder of [".typedmark/schemas", "N"]) mkdirSync(join(root, folder), { recursive: true });
  const version = { specification_version: "0.4.0" };
  write("typedmark.md", { ...version, name: "options", description: "Options." });
  const relationships = { belongs_to: { allowed_note_types: {} }, related_to: { allowed_note_types: {} } };
  const frontmatter = { n: { type: "integer", nullable: true }, t: { type: "text", nullable: true } };
  for (const type of ["one", "two"])
    write(`.typedmark/schemas/${type}.md`, { ...version, description: "T.", storage: { folder_pattern: "N" }, relationships, frontmatter });
  write("N/A.md", { note_type: "one", n: 1 });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const run = (...args: string[]) => {
  const done = Bun.spawnSync(["bun", resolve(import.meta.dir, "../src/cli.ts"), args[0]!, root, ...args.slice(1), "--schemas", schemaDirectory]);
  return { code: done.exitCode, out: done.stdout.toString(), error: done.stderr.toString() };
};
const calls: Array<[string, ...string[]]> = [
  ["create", "one", "--name", "B"],
  ["edit", "N/A.md"],
  ["retype", "N/A.md", "--to", "two"],
];

test("a value keeps each digit of an integer, and a number that would lose some is refused", () => {
  expect(parseValue("9007199254740993")).toBe(9007199254740993n);
  expect(parseValue("[-0x20000000000001, 5, 1.50, .inf]")).toEqual(["-0x20000000000001", 5, 1.5, Infinity]);
  expect(parseValue("1152921504606846976")).toBe(1152921504606846976n);
  expect(() => parseValue("3.14159265358979323846")).toThrow("lose precision");
  expect(() => parseValue("1e400")).toThrow("lose precision");
  expect(parseValue("")).toBeNull();
});

test("a field for text or a link takes the characters as they are (#107)", () => {
  const same = ["2027", "007", "1.50", "9007199254740993", "3.14159265358979323846", "true", ".inf", "2027-01-01", "Yes: no", "Call Ana: part two"];
  const signs = [
    "# 1",
    "Plan # 2",
    "null # x",
    "[draft] Plan",
    "[[Link]]",
    "[[A|B]] and",
    "{a}",
    "- a",
    "? a",
    "*star",
    "&more stuff",
    "!important thing",
    "@at",
    "`x`",
  ];
  const quotes = ['"Plan" is good', '"Plan" # 2', '"open', "it's", "|", "> quoted", "--- x", "a\nb: c", "a\n# b", "nullable", "\\d"];
  for (const type of ["text", "link"] as const) for (const text of [...same, ...signs, ...quotes]) expect(parseValue(text, { type })).toBe(text);
  const kept = { "": null, "  ": null, "~": null, null: null, NULL: null, '"null"': "null", "'it''s'": "it's", '" x "': " x ", ' "a\\tb" ': "a\tb" };
  for (const [text, value] of Object.entries({ ...kept, " Plan ": "Plan", "|\n  a\n  b\n": "a\nb\n", ">-\n  a\n  b": "a b" }))
    expect([text, parseValue(text, { type: "text" })]).toEqual([text, value]);
  // Every other type has the rules of YAML.
  expect(parseValue("[a]", { type: "list", items: { type: "text" } })).toEqual(["a"]);
  expect(parseValue("2027", { type: "any" })).toBe(2027);
  expect(() => parseValue("[a] b", { type: "date" })).toThrow();
});

test("edit and retype refuse an integer that they would round (ER-14)", () => {
  const n = 9007199254740993n;
  for (const { unresolved } of [
    planEdit(root, schemaDirectory, { path: "N/A.md", set: { n } }),
    planRetype(root, schemaDirectory, "N/A.md", "two", { values: { n } }),
  ])
    expect(unresolved).toEqual([{ rule: "ER-14", message: `n: ${n} is above 2^53, and this tool would round it. Write it in the file` }]);
});

test.each(calls)("%s: an option without its value, bad YAML, and a field given twice exit 2", (...call) => {
  for (const wrong of [
    ["--set"],
    ["--set", "--write"],
    ["--set", "n=[1"],
    ["--set", "n=1e400"],
    ["--set", "n=1", "--set", "n=2"],
    ...(call[0] === "create" ? [["--name"], ["--name", "--write"]] : []),
    ...(call[0] === "edit" ? [["--unset"], ["--unset", "--write"]] : []),
    ...(call[0] === "retype" ? [["--map"], ["--map", "s"], ["--map", "n=t", "--map", "n=x"], ["--accept", "--write"]] : []),
  ]) {
    const { code, error, out } = run(...call, ...wrong);
    expect([wrong, code, out]).toEqual([wrong, 2, ""]);
    expect(error.trim().split("\n")).toHaveLength(1);
  }
  expect(readFileSync(join(root, "N/A.md"), "utf8")).toBe("---\nnote_type: one\nn: 1\n---\n");
});

test("rename needs the value of each option too", () => {
  expect(run("rename", "N/A.md", "N/C.md", "--schemas", "--write").code).toBe(2);
});

test("each option that takes a value needs one, in every command", () => {
  const systems = ["--from", "a", "--to", "b"];
  for (const call of [
    ["update", ...systems, "--value", "x=7", "--value"],
    ["update", ...systems, "--keep", "--write"],
    ["update", "--from", "--to", "b"],
    ["add", "--system", "a", "--take"],
    ["query", "--query", "--query-version", "0.4.0"],
    ["validate", "--mode"],
    ["view", "board", "--format"],
  ]) {
    const { code, error, out } = run(...call);
    expect([call, code, out]).toEqual([call, 2, ""]);
    expect(error).toEndWith(" needs a value\n");
  }
});

test.each(calls)("%s: a value can start with a dash", (...call) => {
  const { code, out } = run(...call, "--set", "n=-5", "--set", "t=--write", "--write");
  expect([code, JSON.parse(out).written]).toEqual([0, true]);
  const text = readFileSync(join(root, call[0] === "create" ? "N/B.md" : "N/A.md"), "utf8");
  expect(text).toContain("n: -5\n");
  expect(text).toContain("t: --write\n");
});

test.each(calls)("%s: a text needs no quotes, by the type of the field in the note that is written (#107)", (...call) => {
  const text = call[0] === "create" ? "N/B.md" : "N/A.md";
  const written = (value: string) => {
    const { code, out } = run(...call, "--set", `t=${value}`, "--write");
    expect([value, code, JSON.parse(out).written]).toEqual([value, 0, true]);
    return readFileSync(join(root, text), "utf8");
  };
  expect(written("[draft] Plan: 1 # 2")).toContain('t: "[draft] Plan: 1 # 2"\n');
  // Without the note or the type, the plan has the reason, also when the text is no YAML.
  const [command, , ...rest] = call;
  const { code, out, error } = run(command, command === "create" ? "nope" : "N/Nope.md", ...rest, "--set", "t=[draft] Plan");
  expect([code, error]).toEqual([1, ""]);
  expect(JSON.parse(out).unresolved[0].message).toContain(command === "create" ? "no note type nope" : "N/Nope.md is not a ");
});

test("retype reads the values by the target type (#107)", () => {
  const schema = join(root, ".typedmark/schemas/two.md");
  writeFileSync(schema, readFileSync(schema, "utf8").replace("  n:\n    type: integer", "  n:\n    type: text"));
  const { code, out } = run("retype", "N/A.md", "--to", "two", "--set", "n=007", "--write");
  expect([code, JSON.parse(out).written]).toEqual([0, true]);
  expect(readFileSync(join(root, "N/A.md"), "utf8")).toContain('n: "007"\n');
});
