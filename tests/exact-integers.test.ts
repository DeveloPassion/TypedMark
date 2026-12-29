import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { applyCreate, applyEdit, applyRetype } from "../src/folder-writes";
import { viewInFolder } from "../src/folder-view";
import { validateCollection, validatedModel, schemasIn, readingOf } from "../src/folder";
import { planCreate } from "../src/create";
import { editFrontmatter, planEdit } from "../src/edits";
import { answerJson, columnsAsText } from "../src/exact-integers";
import { exactJson, integerOf, parseJson, type Integer } from "../src/exact-reading";
import { expansionValues } from "../src/expansion-sources";
import { compareNumbers } from "../src/field-values";
import { parseMarkdown } from "../src/frontmatter";
import { renderPresentation, viewAnswer } from "../src/present";
import { queryCollection } from "../src/query";
import { evaluateQuery, parseQuery } from "../src/query-engine";
import { runQueryCases } from "../src/query-vectors";
import { planRetype } from "../src/retype";
import { rollUp } from "../src/tree-views";

const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
const registry = schemasIn(schemaDirectory);
const cli = resolve(import.meta.dir, "../src/cli.ts");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
type Data = Record<string, unknown>;
const big = "9007199254740993";
const kinds = "relationships: {belongs_to: {allowed_note_types: {}}, related_to: {allowed_note_types: {}}}";
const contracts = ["queries", "views", "expansion", "expressions", "authoring"].map((name) => `"typedmark:${name}": 0.1.0`).join(", ");

/** A collection with schemas as text, because a number of this file is already rounded. */
function collection(types: Record<string, { frontmatter: string; storage?: string }>, files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "typedmark-integers-"));
  roots.push(root);
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  write("typedmark.md", `---\nspecification_version: 0.4.0\nname: exact\ndescription: D.\nextensions: {${contracts}}\n---\n`);
  for (const [type, { frontmatter, storage = "{folder_pattern: N}" }] of Object.entries(types))
    write(
      `.typedmark/schemas/${type}.md`,
      `---\nspecification_version: 0.4.0\ndescription: D.\nstorage: ${storage}\n${kinds}\nfrontmatter: ${frontmatter}\n---\n`,
    );
  for (const [path, text] of Object.entries(files)) write(path, text);
  return root;
}
const query = (root: string, more: Data) =>
  queryCollection({
    collectionRoot: root,
    schemaDirectory,
    queryVersion: "0.1.0",
    query: { specification_version: "0.4.0", select: [{ kind: "path", as: "path" }], ...more },
  });
const where = (operator: string, value: unknown, field = "size") => ({ where: { kind: "field", field, operator, value } });
const pathsOf = ({ rows }: { rows: Data[] }) => rows.map(({ path }) => path);
const problems = (root: string) => validateCollection({ collectionRoot: root, schemaDirectory }).results.map(({ path, rule_id }) => `${path} ${rule_id}`);
const text = (root: string, path: string) => readFileSync(join(root, path), "utf8");

test("frontmatter and JSON give a bigint only for an integer above 2^53", () => {
  const { data } = parseMarkdown(
    `---\na: 9007199254740991\nb: 9007199254740992\nc: -${big}\nd: 0x20000000000001\ne: 0o400000000000000001\nf: ${big}.0\ng: "${big}"\n${big}: +${big}\n---\n`,
  );
  expect(data).toEqual({
    a: Number.MAX_SAFE_INTEGER,
    b: 9007199254740992n,
    c: -BigInt(big),
    d: BigInt(big),
    e: BigInt(big),
    f: BigInt(big),
    g: big,
    [big]: BigInt(big),
  });
  const json = `{"s": [${big}, "${big}", "n1", "s", "\\"${big}", 1.5e3, 0.5, -${big}], "": {"__proto__": ${big}, "": 1}, "2": null}`;
  const read = parseJson(json) as Record<string, unknown>;
  expect(read.s).toEqual([BigInt(big), big, "n1", "s", `"${big}`, 1500, 0.5, -BigInt(big)]);
  expect(Object.entries(read[""] as object)).toEqual([
    ["__proto__", BigInt(big)],
    ["", 1],
  ]);
  expect(parseJson(exactJson(read))).toEqual(read);
  expect(() => parseJson(`{"a": ${big}`)).toThrow(SyntaxError);
});

test("the document keeps its limit on aliases", () => {
  const bomb = ["a: &a [1, 1, 1, 1, 1, 1, 1, 1, 1, 1]"];
  for (const [index, name] of [..."bcdefg"].entries()) bomb.push(`${name}: &${name} [${Array(10).fill(`*${"abcdef"[index]}`).join(", ")}]`);
  expect(() => parseMarkdown(`---\n${bomb.join("\n")}\nz: ${big}\n---\n`)).toThrow("alias");
});

test("two large integers stay different in a list that must be unique", () => {
  const schema = (values: string) =>
    registry.validate(
      "note-type.schema.json",
      parseMarkdown(
        `---\nspecification_version: 0.4.0\ndescription: D.\nstorage: {folder_pattern: N}\n${kinds}\nfrontmatter: {n: {type: integer, allowed_values: [${values}]}}\n---\n`,
      ).data,
    ).length;
  expect(schema(`9007199254740992, ${big}`)).toBe(0);
  expect(schema(`9007199254740990, 9007199254740992, ${big}, 9007199254740994`)).toBe(0);
  expect(schema(`${"9".repeat(400)}, ${"8".repeat(400)}`)).toBe(0);
  expect(schema(`${big}, ${big}`)).toBeGreaterThan(0);
});

test("query and view compare and show each digit, and name the columns that JSON has as text (#114)", () => {
  const note = (size: string) => `---\nnote_type: task\nsize: ${size}\n---\n`;
  const view = (id: string, layout: string, presentation: string, more = "") =>
    `---\nspecification_version: 0.4.0\nview: ${id}\ndescription: D.\nquery:\n  specification_version: 0.4.0\n  note_types: [task]\n  select: [{kind: path, as: path}, {kind: field, field: size, as: size}, {kind: field, field: done, as: done}]\n${more}presentation:\n  layout: ${layout}\n${presentation}---\n`;
  const root = collection(
    { task: { frontmatter: "{size: {type: integer, nullable: true}, done: {type: checkbox, default_value: false}}" } },
    {
      "N/A.md": note(big),
      "N/B.md": note("9007199254740992"),
      "N/C.md": note("3"),
      ".typedmark/views/list.md": view("list", "table", "  fields: [{column: size}]\n", "  order_by: [{column: size, direction: desc}]\n"),
      ".typedmark/views/lanes.md": view(
        "lanes",
        "board",
        "  fields: [{column: path}]\n  board:\n    column: done\n    columns: [{value: false}]\n    lanes: {column: size}\n",
      ),
      "q.json": `{"specification_version": "0.4.0", "select": [{"kind": "path", "as": "path"}, {"kind": "field", "field": "size", "as": "size"}], "where": {"kind": "field", "field": "size", "operator": "equals", "value": ${big}}}`,
    },
  );
  expect(validateCollection({ collectionRoot: root, schemaDirectory }).results).toEqual([]);
  expect(pathsOf(query(root, where("equals", 9007199254740992n)))).toEqual(["N/B.md"]);
  expect(pathsOf(query(root, where("greater_than", 9007199254740992n)))).toEqual(["N/A.md"]);
  const list = viewInFolder(root, schemaDirectory, "list");
  expect(list.rows!.map(({ values }) => values.size)).toEqual([BigInt(big), 9007199254740992n, 3]);
  expect(renderPresentation(list)).toContain(big);
  expect(viewAnswer(list).numbers_as_text).toEqual(["size"]);
  const lanes = viewAnswer(viewInFolder(root, schemaDirectory, "lanes"));
  expect(lanes.lanes!.map(({ value, columns }) => [value, columns[0]!.rows.length])).toEqual([
    [3, 1],
    [9007199254740992n, 1],
    [BigInt(big), 1],
  ]);
  expect(lanes.numbers_as_text).toEqual(["size"]);
  const run = (...args: string[]) => {
    const { stdout, exitCode, stderr } = Bun.spawnSync(["bun", cli, ...args, "--schemas", schemaDirectory]);
    expect([exitCode, stderr.toString()]).toEqual([0, ""]);
    return JSON.parse(stdout.toString());
  };
  expect(run("query", root, "--query-version", "0.1.0", "--query", join(root, "q.json"))).toMatchObject({
    rows: [{ path: "N/A.md", size: big }],
    numbers_as_text: ["size"],
  });
  expect(run("view", root, "list", "--format", "json")).toMatchObject({ numbers_as_text: ["size"] });
}, 120_000);

test("a conformance case compares each digit of a query result", () => {
  const select = '"select": [{"kind": "field", "field": "size", "as": "size"}]';
  const root = collection({ task: { frontmatter: "{size: {type: integer}}" } }, { "N/A.md": `---\nnote_type: task\nsize: ${big}\n---\n` });
  const query = { select: [{ kind: "field", field: "size", as: "size" }] };
  const { provenance: _, ...result } = queryCollection({
    collectionRoot: root,
    schemaDirectory,
    queryVersion: "0.1.0",
    query: { specification_version: "0.4.0", ...query },
  });
  const cases = (size: string) =>
    `[{"name": "one", "rules": ["QRY-3"], "query_version": "0.1.0", "query": {"specification_version": "0.4.0", ${select}}, "expected_result": ${exactJson(result).replace(big, size)}}]`;
  const run = (size: string) => {
    const vector = mkdtempSync(join(tmpdir(), "typedmark-case-"));
    roots.push(vector);
    writeFileSync(join(vector, "query-cases.json"), cases(size));
    return runQueryCases(vector, root, schemaDirectory, { "typedmark:queries": "0.1.0" }, registry).map(({ status }) => status);
  };
  expect([run(big), run("9007199254740992")]).toEqual([["passed"], ["failed"]]);
});

test("an answer without a large integer has no numbers_as_text", () => {
  expect(columnsAsText([{ a: 1, b: big, c: 9007199254740992n }])).toEqual([]);
  expect(
    columnsAsText([
      { a: null, b: [1] },
      { a: { x: [BigInt(big)] }, b: BigInt(big) },
    ]),
  ).toEqual(["a", "b"]);
  expect(answerJson({ c: 9007199254740992n, d: BigInt(big) })).toBe(`{"c":9007199254740992,"d":"${big}"}`);
});

test("a rollup is exact for integers, and a mean is a number", () => {
  const values: Record<string, Integer> = { a: BigInt(big), b: 2, c: -BigInt(big) - 4n, d: 0.5, e: 1e23, f: 99999999999999995000000n };
  const roll = (aggregate: string, paths: string[], more: Data = {}) =>
    rollUp(
      [{ path: "top", context: false, children: paths.map((path) => ({ path, context: false, children: [] })) }] as never,
      [{ column: "n", aggregate, ...more }] as never,
      (path, column) => (column === "n" ? (values[path] ?? null) : null),
      () => false,
    )[0]!.values.n!.value;
  expect(roll("sum", ["a", "b"])).toBe(9007199254740995n);
  expect(roll("sum", ["a", "b", "c"])).toBe(-2);
  expect([roll("min", ["a", "b", "c", "d"]), roll("max", ["a", "b", "c", "d"])]).toEqual([values.c!, values.a!]);
  expect([roll("min", ["e", "f"]), roll("max", ["e", "f"]), roll("max", ["f", "e"])]).toEqual([values.f!, 1e23, 1e23]);
  expect(roll("sum", ["b", "d"])).toBe(2.5);
  expect(typeof roll("weighted_mean", ["a", "b"], { weight: "w" })).toBe("number");
});

/** Integers that a number cannot tell apart from their neighbors, and small ones. */
const generator = (seed: number) => {
  let state = seed;
  const next = (count: number) => (state = (state * 48271) % 2147483647) % count;
  const bases = [2n ** 53n, -(2n ** 53n), 2n ** 60n, 10n ** 21n, 10n ** 30n, 5n];
  return { next, integer: () => bases[next(bases.length)]! + BigInt(next(5) - 2) };
};
const order = (left: bigint, right: bigint) => (left < right ? -1 : left > right ? 1 : 0);

describe.each([1, 2, 3, 4])("random integers, seed %i", (seed) => {
  test("the order of numbers is the one of BigInt", () => {
    const { integer } = generator(seed);
    for (let round = 0; round < 500; round++) {
      const [left, right] = [integer(), integer()];
      expect(Math.sign(compareNumbers(integerOf(left), integerOf(right)))).toBe(order(left, right));
    }
  });

  test("filters, order, groups, limits, uniqueness, defaults, paths, and expansions agree with BigInt", () => {
    const { integer, next } = generator(seed);
    const sizes = Array.from({ length: 12 }, integer);
    const [low, high] = [integer(), integer()].sort(order) as [bigint, bigint];
    const allowed = [...new Set([integer(), integer(), integer(), sizes[0]!])];
    const [fallback, fixed] = [integer(), sizes[1]!];
    const place = (type: string, index: number) => (type === "placed" ? `P/${sizes[index]}.md` : `${type}/${String.fromCharCode(97 + index)}.md`);
    const shown = `<!-- typedmark:expansion ${JSON.stringify({ id: "x", mode: "auto", state: "materialized", source: { kind: "self_field", field: "size" }, render: { item: "${value}" } })} -->`;
    const fields = {
      plain: `size: {type: integer}, other: {type: integer, default_value: ${fallback}}`,
      bounded: `size: {type: integer, min: ${low}, max: ${high}}`,
      listed: `size: {type: integer, allowed_values: [${allowed.join(", ")}]}`,
      fixed: `size: {type: number, const_value: ${fixed}}`,
      single: "size: {type: integer, unique: true}",
      placed: "size: {type: integer}",
    };
    const types = Object.entries(fields).map(([type, declared]) => {
      const storage = type === "placed" ? '{folder_pattern: P, note_name_pattern: "{size}"}' : `{folder_pattern: ${type}}`;
      return [type, { frontmatter: `{${declared}}`, storage }];
    });
    const files = Object.keys(fields).flatMap((type) =>
      sizes.map((size, index) => [
        place(type, index),
        `---\nnote_type: ${type}\nsize: ${size}\n---\n${type === "plain" ? `${shown}\n${size}\n<!-- /typedmark:expansion -->\n` : ""}`,
      ]),
    );
    const root = collection(Object.fromEntries(types), Object.fromEntries(files));
    const model = validatedModel({ collectionRoot: root, schemaDirectory }, { registry });
    const failing = (type: string, bad: (size: bigint, index: number) => boolean) =>
      sizes.flatMap((size, index) => (bad(size, index) ? [place(type, index)] : []));
    const wrong = {
      bounded: failing("bounded", (size) => size < low || size > high),
      listed: failing("listed", (size) => !allowed.includes(size)),
      fixed: failing("fixed", (size) => size !== fixed),
      single: failing("single", (size, index) => sizes.indexOf(size) < index),
    };
    expect(model.report.results.map((result) => result.path).sort()).toEqual(Object.values(wrong).flat().sort());

    const operand = next(2) ? sizes[next(12)]! : integer();
    const tests: Record<string, (size: bigint) => boolean> = {
      equals: (size) => size === operand,
      less_than: (size) => size < operand,
      less_than_or_equal: (size) => size <= operand,
      greater_than: (size) => size > operand,
      greater_than_or_equal: (size) => size >= operand,
    };
    const ask = (more: Data) =>
      evaluateQuery(model, parseQuery({ specification_version: "0.4.0", note_types: ["plain"], select: [{ kind: "path", as: "path" }], ...more }, registry));
    for (const [operator, matches] of Object.entries(tests))
      expect([operator, pathsOf(ask(where(operator, integerOf(operand))))]).toEqual([operator, failing("plain", matches)]);
    expect(pathsOf(ask(where("equals", integerOf(fallback), "other")))).toHaveLength(12);
    expect(pathsOf(ask(where("equals", integerOf(fallback + 1n), "other")))).toHaveLength(0);
    const sorted = ask({ select: [{ kind: "field", field: "size", as: "size" }], order_by: [{ column: "size" }], group_by: ["size"] });
    const expected = [...sizes].sort(order).map(integerOf);
    expect(sorted.rows.map(({ size }) => size)).toEqual(expected);
    expect(sorted.groups!.map(({ key }) => key[0])).toEqual([...new Set(expected)]);
  });

  test("create, edit, and retype keep each digit, and a change of the last one is a change", () => {
    const { integer } = generator(seed);
    const storage = '{folder_pattern: P, note_name_pattern: "{size} {title}"}';
    const fields = "{title: {type: text}, size: {type: integer}, deep: {type: any, nullable: true}}";
    const root = collection({ one: { frontmatter: fields, storage }, two: { frontmatter: fields }, three: { frontmatter: "{title: {type: text}}" } }, {});
    for (let round = 0; round < 2; round++) {
      const [size, inner] = [integer(), integer()];
      const created = planCreate(readingOf(root, schemaDirectory, { registry }), {
        noteType: "one",
        values: { title: `T${round}`, size: integerOf(size), deep: { x: [integerOf(inner)] } },
      });
      expect([created.unresolved, created.path]).toEqual([[], `P/${size} T${round}.md`]);
      applyCreate(root, created);
      const edited = planEdit(readingOf(root, schemaDirectory, { registry }), { path: created.path!, set: { size: integerOf(size + 1n) } });
      expect([edited.unresolved, edited.moves.map(({ to }) => to)]).toEqual([[], [`P/${size + 1n} T${round}.md`]]);
      applyEdit(root, edited);
      let path = `P/${size + 1n} T${round}.md`;
      for (const type of ["two", "three", "two"]) {
        const retyped = planRetype(readingOf(root, schemaDirectory, { registry }), path, type);
        expect([type, retyped.unresolved]).toEqual([type, []]);
        applyRetype(root, retyped);
        path = retyped.edit!.moves[0]?.to ?? path;
      }
      const { data } = parseMarkdown(text(root, path));
      expect(data).toMatchObject({ size: integerOf(size + 1n), deep: { x: [integerOf(inner)] } });
    }
    expect(problems(root)).toEqual([]);
  });
});

describe("an integer beside a decimal", () => {
  test("both are equal when their digits are, and a decimal has the digits of its text (FDR-241)", () => {
    const large = 10n ** 23n;
    expect([compareNumbers(1e23, large), compareNumbers(large, 1e23), compareNumbers(1e23, large + 1n), compareNumbers(large - 1n, 1e23)]).toEqual([
      0, 0, -1, -1,
    ]);
    expect(compareNumbers(1.2345678901234568e20, 123456789012345680000n)).toBe(0);
    expect([compareNumbers(Number.POSITIVE_INFINITY, large), compareNumbers(Number.NaN, large)]).toEqual([1, Number.NaN]);
    const read = (value: string) => parseMarkdown(`---\nn: ${value}\n---\n`).data.n;
    expect([read(`${big}.0`), read("900719925474099.3e1"), read("1e23"), read("1.50"), read("1e400"), read("-9007199254740993.00")]).toEqual([
      BigInt(big),
      BigInt(big),
      1e23,
      1.5,
      Number.POSITIVE_INFINITY,
      -BigInt(big),
    ]);
    expect(parseJson(`[${big}.0, 1e23, "${big}.0"]`)).toEqual([BigInt(big), 1e23, `${big}.0`]);
  });

  test("a limit, a list of values, and a unique field take both forms", () => {
    const zeros = "0".repeat(23);
    const fields = (more: string) => `{n: {type: number, unique: true, ${more}}}`;
    for (const more of ["const_value: 1e23", "allowed_values: [1.5, 1e23]", "max: 1e23", "min: 1e23"]) {
      const root = collection({ item: { frontmatter: fields(more) } }, { "N/A.md": `---\nnote_type: item\nn: 1${zeros}\n---\n` });
      expect(problems(root)).toEqual([]);
    }
    const root = collection(
      { item: { frontmatter: fields("nullable: true") } },
      { "N/A.md": `---\nnote_type: item\nn: 1${zeros}\n---\n`, "N/B.md": "---\nnote_type: item\nn: 1e23\n---\n" },
    );
    expect(problems(root)).toEqual(["N/B.md FDR-83"]);
    expect(pathsOf(query(root, where("equals", 1e23, "n")))).toEqual(["N/A.md", "N/B.md"]);
  });

  test("a schema can list a large integer beside a near decimal, but not beside the same one", () => {
    const errors = (values: unknown[]) => registry.validate("defs.schema.json#/$defs/field_definition", { type: "number", allowed_values: values });
    const n = BigInt(big);
    expect(errors([n, 9007199254740992])).toEqual([]);
    expect(errors([9007199254740992, n])).toEqual([]);
    expect(errors([10n ** 23n, 1e23])).not.toEqual([]);
    const started = performance.now();
    const shape = registry.validate(
      "defs.schema.json#/$defs/extension_requirements",
      Array.from({ length: 50_000 }, (_, index) => n + BigInt(index)),
    );
    expect(shape).not.toEqual([]);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  test("a sequence goes on after each form, with the digits that the file has", () => {
    for (const [stored, next] of [
      [`${big}.0`, "9007199254740994"],
      ["1e23", `1${"0".repeat(22)}1`],
    ]) {
      const root = collection(
        { item: { frontmatter: "{n: {type: integer, generated: {sequence: {}}, unique: true}}" } },
        { "N/A.md": `---\nnote_type: item\nn: ${stored}\n---\n` },
      );
      const plan = planCreate(readingOf(root, schemaDirectory), { noteType: "item", name: "B" });
      expect(plan.unresolved).toEqual([]);
      applyCreate(root, plan);
      expect(text(root, "N/B.md")).toContain(`n: ${next}\n`);
      expect(problems(root)).toEqual([]);
    }
  });

  test("an immutable field accepts the same number in another form, and no other one", () => {
    const root = collection({ item: { frontmatter: "{n: {type: number, immutable: true}}" } }, { "N/A.md": "---\nnote_type: item\nn: 1e21\n---\n" });
    const rules = (n: unknown) => planEdit(readingOf(root, schemaDirectory), { path: "N/A.md", set: { n } }).unresolved.map(({ rule }) => rule);
    expect(rules(10n ** 21n)).toEqual([]);
    expect(rules(10n ** 21n + 1n)).toEqual(["FDR-98"]);
  });
});

test("an expansion of an integer field has the digits of the text, and a number without a binary64 value has none", () => {
  const values = (value: unknown, type: "integer" | "number") => expansionValues(value, { type });
  expect(values(1e23, "integer")).toEqual([`1${"0".repeat(23)}`]);
  expect(values(1e23, "number")).toEqual(["1e23"]);
  expect(values(10n ** 400n, "integer")).toEqual([`1${"0".repeat(400)}`]);
  expect(() => values(10n ** 400n, "number")).toThrow("too large for a binary64 value");
});

test("the text of a JSON string stays the same, also with a million escapes", () => {
  const long = `${'\\"\n'.repeat(1_000_000)}${big}`;
  const read = parseJson(JSON.stringify({ a: long, b: 1 }).replace(/1\}$/u, `${big}}`)) as Data;
  expect(read.a === long).toBe(true);
  expect(read.b).toBe(BigInt(big));
});

test("a board names a column whose own value is text in JSON, and effective-schema has numbers", () => {
  const root = collection(
    { item: { frontmatter: `{size: {type: integer, min: ${big}, nullable: true}}` } },
    {
      "N/A.md": `---\nnote_type: item\nsize: ${big}\n---\n`,
      ".typedmark/views/board.md": `---\nspecification_version: 0.4.0\nview: board\ndescription: D.\nquery:\n  specification_version: 0.4.0\n  select: [{kind: path, as: path}, {kind: field, field: size, as: size}]\npresentation:\n  layout: board\n  fields: [{column: path}]\n  board: {column: size, columns: [{value: ${big}}]}\n---\n`,
    },
  );
  const answer = JSON.parse(answerJson(viewAnswer(viewInFolder(root, schemaDirectory, "board"))));
  expect(JSON.stringify(answer.lanes)).toContain(`"value":"${big}"`);
  expect(answer.numbers_as_text).toEqual(["size"]);
  const shown = Bun.spawnSync(["bun", cli, "effective-schema", root, "item", "--schemas", schemaDirectory]);
  expect(shown.stdout.toString()).toContain(`"min": ${big}`);
});

test("the largest integers stay different in a list, and are checked in a short time", () => {
  const huge = 10n ** 300n;
  const errors = (values: unknown[]) => registry.validate("defs.schema.json#/$defs/field_definition", { type: "number", allowed_values: values });
  expect(errors([huge, huge + 1n, huge + 2n, -huge, 10n ** 400n, 1e300 * 2, Number.MAX_VALUE])).toEqual([]);
  expect(errors([huge, 1e300])).not.toEqual([]);
  expect(errors([huge, huge + 1n, huge])).not.toEqual([]);
});

test("the order compares a decimal and an integer by their digits", () => {
  const near = 99999999999999995000000n;
  const root = collection(
    { item: { frontmatter: "{size: {type: number, unique: true}}" } },
    {
      "N/A.md": "---\nnote_type: item\nsize: 1e23\n---\n",
      "N/B.md": `---\nnote_type: item\nsize: ${near}\n---\n`,
    },
  );
  expect(
    pathsOf(
      query(root, {
        select: [
          { kind: "path", as: "path" },
          { kind: "field", field: "size", as: "size" },
        ],
        order_by: [{ column: "size" }],
      }),
    ),
  ).toEqual(["N/B.md", "N/A.md"]);
});

test("exact JSON changes no text, and a long decimal is read in a short time", () => {
  const value = { a: "\u0000123", b: "#5", c: '"##7"', d: BigInt(big) };
  expect(exactJson(value)).toBe(`{"a":"\\u0000123","b":"#5","c":"\\"##7\\"","d":${big}}`);
  const started = performance.now();
  expect(JSON.parse(exactJson(["#".repeat(300_000), 2n]))).toEqual(["#".repeat(300_000), 2]);
  expect(parseMarkdown(`---\nn: 1.${"0".repeat(200_000)}1e300\n---\n`).data.n).toBe(1e300);
  expect(performance.now() - started).toBeLessThan(2000);
});

test.each([
  ["an explicit tag goes with the old value", "\n  a: !!str 5 # why\n  b: 1", { a: 7, b: 1 }, "\n  a: 7 # why\n  b: 1\n"],
  ["an alias keeps its value, not the new one of its anchor", "\n  a: &x 5\n  b: *x", { a: 7, b: 5 }, "\n  a: 7\n  b: 5\n"],
  ["an alias of a tagged value too", "\n  a: &x !!str 5\n  b: *x", { a: 7, b: "5" }, '\n  a: 7\n  b: "5"\n'],
  ["an alias can lose its anchor", "\n  a: &x 5\n  b: *x", { b: 5 }, "\n  b: 5\n"],
  ["a new null field keeps the comments", "\n  a: 1 # why", { a: 1, n: null }, "\n  a: 1 # why\n  n: null\n"],
  ["a key that YAML reads as a number changes in its place", "\n  2026: 5 # why\n  true: 1", { 2026: 7 }, "\n  2026: 7 # why\n"],
  ["an item with a point keeps its comment", `\n  - ${big}.0 # why`, [BigInt(big), 1], `\n  - ${big} # why\n  - 1\n`],
])("an edit in place: %s", (_, before, value, after) => {
  expect(editFrontmatter(`---\no:${before}\nz: 1\n---\n`, { o: value })).toBe(`---\no:${after}z: 1\n---\n`);
});
