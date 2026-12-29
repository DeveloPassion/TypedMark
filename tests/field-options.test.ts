import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stringify } from "yaml";
import { readingOf } from "../src/folder";
import { planEdit } from "../src/edits";
import { InputError } from "../src/errors";
import { parseUntyped, parseValue } from "../src/exact-integers";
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

test("edit and retype write each digit of a given integer (#101)", () => {
  const n = 9007199254740993n;
  const edited = planEdit(readingOf(root, schemaDirectory), { path: "N/A.md", set: { n } });
  expect([edited.unresolved, edited.files[0]!.content]).toEqual([[], `---\nnote_type: one\nn: ${n}\n---\n`]);
  const retyped = planRetype(readingOf(root, schemaDirectory), "N/A.md", "two", { values: { n } });
  expect([retyped.unresolved, retyped.content]).toEqual([[], expect.stringContaining(`n: ${n}\n`)]);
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

test("a field without a known type takes only a text that YAML reads as the same one", () => {
  for (const text of ["Plan", " Plan ", "it's", '"Plan # 2"', '"5"', "", "null", "~", "\u00a0x"])
    expect(parseUntyped(text)).toBe(parseValue(text, { type: "text" }) as string);
  for (const text of ["Plan # 2", "# 1", "Call: Ana", "007", "5", "true", "[a]", "[[Link]]", '"a" # b', "a\nb"]) expect(parseUntyped(text)).toBeUndefined();
  for (const text of ['"open', "*star*", "[draft] Plan"]) expect(() => parseUntyped(text)).toThrow(InputError);
});

test("a no-break space is a character of the text, and the spaces and tabs around it are not", () => {
  for (const text of ["\u00a0x\u00a0", "\u00a0", "\u2028x", '"a"\u00a0']) expect(parseValue(` \t${text}\t `, { type: "text" })).toBe(text);
});

const broken: Array<[string, string, string]> = [
  ["an unknown key", "description: T.", "description: T.\ncolour: 1"],
  ["a newer line", "specification_version: 0.4.0", "specification_version: 0.9.0"],
  ["another field with a wrong type", "type: integer", "type: colour"],
];
test.each(broken)("edit does not guess what a text means when the type of the note has %s", (_, from, to) => {
  const schema = join(root, ".typedmark/schemas/one.md");
  writeFileSync(schema, readFileSync(schema, "utf8").replace(from, to));
  const before = readFileSync(join(root, "N/A.md"), "utf8");
  for (const text of ["Plan # 2", "# 1", "Call: Ana", "007"]) {
    const { code, out } = run("edit", "N/A.md", "--set", `t=${text}`, "--write");
    const { written, unresolved } = JSON.parse(out);
    expect({ text, code, written, count: unresolved.length }).toEqual({ text, code: 1, written: false, count: 1 });
    expect(unresolved[0].message).toContain("the type one cannot be used: ");
    expect(unresolved[0].message).toContain(`t=${JSON.stringify(text)}`);
  }
  expect(readFileSync(join(root, "N/A.md"), "utf8")).toBe(before);
  expect(run("edit", "N/A.md", "--set", 't="Plan # 2"', "--write").code).toBe(0);
  expect(readFileSync(join(root, "N/A.md"), "utf8")).toContain('t: "Plan # 2"\n');
});

test("each command refuses an unclear text for a field that the type does not declare", () => {
  for (const call of calls.slice(1)) {
    const { code, out } = run(...call, "--set", "x=Plan # 2");
    expect([call[0], code]).toEqual([call[0]!, 1]);
    expect(JSON.parse(out).unresolved[0].message).toContain("does not declare it");
  }
  expect(run("create", "one", "--name", "B", "--set", "x=Plan # 2").code).toBe(1);
});

test("a new type in the same edit gives the types of the fields", () => {
  const schema = join(root, ".typedmark/schemas/two.md");
  writeFileSync(schema, readFileSync(schema, "utf8").replace("  t:\n", "  only_new:\n"));
  const { code, out } = run("edit", "N/A.md", "--set", "only_new=Plan # 2", "--set", "note_type=two", "--write");
  expect([code, JSON.parse(out).written]).toEqual([0, true]);
  expect(readFileSync(join(root, "N/A.md"), "utf8")).toContain('only_new: "Plan # 2"\n');
  // The old type has `t` and the new one does not.
  writeFileSync(join(root, "N/A.md"), "---\nnote_type: one\n---\n");
  const old = run("edit", "N/A.md", "--set", "t=Plan # 2", "--set", "note_type=two");
  expect(JSON.parse(old.out).unresolved[0].message).toContain("the type two does not declare it");
  expect(JSON.parse(run("retype", "N/A.md", "--to", "two", "--set", "t=Plan # 2").out).unresolved[0].message).toContain("the type two does not declare it");
  expect(JSON.parse(run("edit", "N/A.md", "--set", "x=Plan # 2", "--set", "note_type=nope").out).unresolved[0].message).toContain("no type nope");
});

test("a value with an alias that has no anchor is a wrong call, for each field that takes YAML", () => {
  for (const type of ["integer", "list", "any"] as const) for (const text of ["*a", "[a, *b*]"]) expect(() => parseValue(text, { type })).toThrow(InputError);
  expect(parseValue("[&a x, *a]", { type: "list" })).toEqual(["x", "x"]);
  for (const value of ["n=*a", "zz=*star*"]) {
    const { code, out, error } = run("edit", "N/A.md", "--set", value);
    expect([value, code, out, error.trim().split("\n").length]).toEqual([value, 2, "", 1]);
    expect(error).toContain("Unresolved alias");
  }
});

test("create says first that a field is not declared, because quotes do not help there", () => {
  for (const text of ["# 1", '"# 1"', "*star*", "[draft] Plan"]) {
    const { code, out } = run("create", "one", "--name", "B", "--set", `zz=${text}`);
    const [first] = JSON.parse(out).unresolved;
    expect([text, code, first]).toEqual([text, 1, { rule: "MN-111", message: "one does not declare a field zz" }]);
  }
});

test("a value is read once, by the type that the note gets", () => {
  const change = (type: string, from: string, to: string) => {
    const schema = join(root, `.typedmark/schemas/${type}.md`);
    writeFileSync(schema, readFileSync(schema, "utf8").replace(from, to));
  };
  // `n` is an integer in the old type, and a text in the new one.
  change("two", "  n:\n    type: integer", "  n:\n    type: text");
  for (const text of ["[draft] Plan", "*star*"]) {
    const { code } = run("edit", "N/A.md", "--set", `n=${text}`, "--set", "note_type=two", "--write");
    expect([text, code]).toEqual([text, 0]);
    expect(readFileSync(join(root, "N/A.md"), "utf8")).toContain(`n: "${text}"\n`);
    writeFileSync(join(root, "N/A.md"), "---\nnote_type: one\n---\n");
  }
  // Another field can give the type too.
  change("two", "frontmatter:\n", "frontmatter:\n  kind:\n    type: text\n");
  change("one", "frontmatter:\n", "frontmatter:\n  kind:\n    type: text\n");
  writeFileSync(
    join(root, "typedmark.md"),
    "---\nspecification_version: 0.4.0\nname: options\ndescription: O.\nnote_type_mappings: [{ kind: fixed, note_type: two, when: { frontmatter: { kind: { equals: two } } } }, { kind: folder, folder: N/, note_type: one }]\n---\n",
  );
  writeFileSync(join(root, "N/A.md"), "---\nkind: one\n---\n");
  expect(run("edit", "N/A.md", "--set", "n=[draft] Plan", "--set", "kind=two").code).toBe(0);
});
