import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { canonicalArtifact, readArtifact } from "../src/canonical";
import { parseMarkdown } from "../src/frontmatter";

const canonical = (yaml: string, body = "", kind?: "schema") => {
  const { data, body: text } = readArtifact(Buffer.from(`---\n${yaml}\n---\n${body}`));
  return canonicalArtifact(data, text, kind);
};
const block = (yaml: string) => canonical(yaml).slice(4, -4);

test("mappings are sorted, except the order of fields at every level (SCE-79 to SCE-82)", () => {
  const field = "{type: object, fields: {z: {type: list, items: {type: object, fields: {y: {type: text}, b: {type: text}}}}, a: {type: text}}}";
  const result = canonical(`note_type: x\nfrontmatter: {second: ${field}, first: {type: text, label: F}}\ndescription: X`, "", "schema");
  expect(result).toBe(
    [
      "---",
      "description: X",
      "frontmatter:",
      "  second:",
      "    fields:",
      "      z:",
      "        items:",
      "          fields:",
      "            y:",
      "              type: text",
      "            b:",
      "              type: text",
      "          type: object",
      "        type: list",
      "      a:",
      "        type: text",
      "    type: object",
      "  first:",
      "    label: F",
      "    type: text",
      "note_type: x",
      "---",
      "",
    ].join("\n"),
  );
  expect(block("\u{1f600}: 1\n\uffee: 2")).toBe("\uffee: 2\n\u{1f600}: 1\n");
});

test("scalars have one spelling (SCE-83 to SCE-88)", () => {
  expect(block("a: [~, True, +007, 0x1F, 12345678901234567890123, 1.50, 1e3, -0.0, 1.0E-7]")).toBe(
    "a:\n  - null\n  - true\n  - 7\n  - 31\n  - 12345678901234567890123\n  - 1.5\n  - 1000\n  - 0\n  - 1e-7\n",
  );
  expect(block("a: [1e21, 1e-7]")).toBe("a:\n  - 1e21\n  - 1e-7\n");
  expect(() => block("a: 1e400")).toThrow("lose precision");
  expect(() => block("a: 3.14159265358979323846")).toThrow("lose precision");
  expect(block('"... x": 1')).toBe('"... x": 1\n');
  const strings = [
    "",
    "true",
    "1.0",
    "~",
    "2026-12-23",
    "a: b",
    "a:b",
    "a #b",
    "a#b",
    "- a",
    " a",
    "a ",
    "tab\tx",
    "é",
    "x\u0085y",
    "C:",
    "@x",
    "a\nb",
    "\\d+",
    '"q"',
  ];
  const written = block(`a: ${JSON.stringify(strings)}`);
  expect(written.split("\n").slice(1, -1)).toEqual(
    [
      '""',
      '"true"',
      '"1.0"',
      '"~"',
      "2026-12-23",
      '"a: b"',
      "a:b",
      '"a #b"',
      "a#b",
      '"- a"',
      '" a"',
      '"a "',
      '"tab\\tx"',
      "é",
      '"x\\u0085y"',
      '"C:"',
      '"@x"',
      '"a\\nb"',
      "\\d+",
      '"\\"q\\""',
    ].map((text) => `  - ${text}`),
  );
  expect(parseMarkdown(`---\n${written}---\n`).data.a).toEqual(strings);
});

test("only text that plain style would change gets quotes (SCE-88)", () => {
  const plain = ["...x", "\u00a0x", "x\u00a0", "x\u00a0# y", "a:\u00a0b", "a\\b", 'say "hello"'];
  const quoted = ["...", "... x", "a: b", "a #b", "a:", " x", "x "];
  const written = canonicalArtifact({ a: [...plain, ...quoted] }, "");
  expect(written.split("\n").slice(2, -2)).toEqual([...plain.map((text) => `  - ${text}`), ...quoted.map((text) => `  - ${JSON.stringify(text)}`)]);
  expect(parseMarkdown(written).data.a).toEqual([...plain, ...quoted]);
});

test("large numbers, noncharacters, and unpaired surrogates have one outcome (SCE-86, SCE-169, SCE-179)", () => {
  const values = [1e16, 1e20, 2 ** 60, 1e21, 1e-7, 0.5, -0, "\ufffe", "\uffff"];
  const written = ["10000000000000000", "100000000000000000000", "1152921504606847000", "1e21", "1e-7", "0.5", "0", '"\\ufffe"', '"\\uffff"'];
  expect(canonicalArtifact({ a: values }, "").split("\n").slice(2, -2)).toEqual(written.map((text) => `  - ${text}`));
  expect(() => canonicalArtifact({ a: "\ud800" }, "")).toThrow("unpaired surrogate");
});

test("nested sequences, empty collections, and aliases stay plain blocks (SCE-77, SCE-78)", () => {
  expect(block("a: &x [{b: 1, a: []}, [1, {}]]\nc: *x")).toBe(["a", "c"].map((key) => `${key}:\n  - a: []\n    b: 1\n  - - 1\n    - {}\n`).join(""));
  expect(() => block("a: !!set {x}")).toThrow("explicit tag");
  expect(() => block("a: &x [*x]")).toThrow();
});

test("bodies lose only trailing whitespace (SCE-138 to SCE-140)", () => {
  expect(canonical("a: 1", "\r\n# T  \r\rx\t\n\n\n")).toBe("---\na: 1\n---\n\n# T\n\nx\n");
  expect(canonicalArtifact(undefined, "\n\n")).toBe("\n");
});

test("every artifact of the specification fixtures keeps its data, and a second pass changes nothing (SCE-72)", () => {
  const fixtures = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/fixtures/golden");
  let count = 0;
  for (const path of readdirSync(fixtures, { recursive: true, encoding: "utf8" })) {
    const [, kind] = /[\\/]\.typedmark[\\/](schemas|property-sets|views|datasets|automations|templates)[\\/].*\.md$/u.exec(path) ?? [];
    if (!kind) continue;
    const source = readFileSync(join(fixtures, path));
    let artifact: ReturnType<typeof readArtifact>;
    try {
      artifact = readArtifact(source);
    } catch {
      continue; // Invalid on purpose.
    }
    const shape = kind === "schemas" || kind === "property-sets" ? "schema" : undefined;
    const once = canonicalArtifact(artifact.data, artifact.body, shape);
    expect(parseMarkdown(once).data).toEqual(parseMarkdown(source).data);
    const again = readArtifact(Buffer.from(once));
    expect(canonicalArtifact(again.data, again.body, shape)).toBe(once);
    count++;
  }
  expect(count).toBeGreaterThan(100);
});
