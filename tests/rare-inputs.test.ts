import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { stringify } from "yaml";
import { applyEdit } from "../src/folder-writes";
import { validateCollection, readingOf } from "../src/folder";
import { parseBodyRegions } from "../src/body-regions";
import { sameData } from "../src/canonical";
import { planCreate } from "../src/create";
import { equalValues, holdsItself, INSIDE_ITSELF, withoutCycles } from "../src/cycles";
import { planEdit } from "../src/edits";
import { reasonOf } from "../src/errors";
import { parseValue } from "../src/exact-integers";
import { MAX_BLOCKS, MAX_COLLECTIONS, deepJson, deepYaml, refuseDeepBody } from "../src/nesting";
import { inspectBodyLinks } from "../src/note-links";
import { planRetype } from "../src/retype";
import { planUpgrade } from "../src/upgrade";
import { readJson } from "../src/utf8";

const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
const cliPath = resolve(import.meta.dir, "../src/cli.ts");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const version = { specification_version: "0.4.0" };
const any = { type: "any", nullable: true };
const query = { note_types: ["one"], select: ["title", "o", "a"].map((field) => ({ kind: "field", field, as: field })) };

/** Notes of two types in one folder. The first type has fields for any value. */
function collection(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "typedmark-rare-"));
  roots.push(root);
  const write = (path: string, content: string | Record<string, unknown>) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof content === "string" ? content : `---\n${stringify(content)}---\n`);
  };
  const extensions = { "typedmark:queries": "0.1.0", "typedmark:views": "0.1.0", "typedmark:expansion": "0.1.0", "typedmark:expressions": "0.1.0" };
  write("typedmark.md", { ...version, name: "rare", description: "Rare.", extensions });
  const storage = { folder_pattern: "N", note_name_pattern: "{title}" };
  const fields = { title: { type: "text" }, t: { type: "text", nullable: true }, o: any, a: any };
  write(".typedmark/schemas/one.md", { ...version, description: "One.", storage, frontmatter: fields });
  write(".typedmark/schemas/two.md", { ...version, description: "Two.", storage, frontmatter: { title: { type: "text" } } });
  const presentation = { layout: "table", fields: ["title", "o", "a"].map((column) => ({ column })) };
  write(".typedmark/views/v.md", { ...version, view: "v", description: "V.", label: "V", query: { ...version, ...query }, presentation });
  write("N/B.md", note("B"));
  for (const [path, content] of Object.entries(files)) write(path, content);
  return root;
}
const note = (title: string, frontmatter = "", body = "") => `---\nnote_type: one\ntitle: ${title}\n${frontmatter}---\n${body}`;
const content = (root: string, path: string) => readFileSync(join(root, path), "utf8");
const messages = (plan: { unresolved: Array<{ message: string }> }) => plan.unresolved.map(({ message }) => message);
function cli(...args: string[]) {
  const { exitCode, stdout, stderr } = Bun.spawnSync(["bun", cliPath, ...args, "--schemas", schemaDirectory]);
  return { exitCode, stdout: stdout.toString(), stderr: stderr.toString() };
}
function reason(run: () => unknown) {
  try {
    run();
  } catch (error) {
    return reasonOf(error)!;
  }
  throw new Error("Nothing was thrown");
}
function milliseconds(run: () => unknown) {
  const start = performance.now();
  run();
  return performance.now() - start;
}

const selfHolding = () => {
  const value: Record<string, unknown> = { n: 1 };
  value.self = value;
  return value;
};

test("a value that holds itself is found, shown and compared", () => {
  const shared = { b: 1 };
  expect([holdsItself(selfHolding()), holdsItself([[selfHolding()]]), holdsItself({ a: shared, c: [shared, shared] }), holdsItself(null)]).toEqual([
    true,
    true,
    false,
    false,
  ]);
  expect(withoutCycles({ a: selfHolding(), c: [shared, shared] })).toEqual({ a: { n: 1, self: INSIDE_ITSELF }, c: [shared, shared] });
  const list: unknown[] = [1n];
  list.push(list);
  const same: unknown[] = [1];
  same.push(same);
  expect([sameData(selfHolding(), selfHolding()), sameData(list, same)]).toEqual([true, true]);
  expect(sameData(selfHolding(), { ...selfHolding(), n: 2 })).toBe(false);
  expect(isDeepStrictEqual(selfHolding(), { n: 1, self: null })).toBe(false);
});

const LOOP = "o: &r {self: *r,   n: 1} # kept\n";

test("a change beside a value that holds itself keeps its text", () => {
  for (const frontmatter of [LOOP, "a: &r\n  - *r\n  - x\n", "zz: &r {self: *r}\n"]) {
    const root = collection({ "N/A.md": note("A", `${frontmatter}t: old\n`, "[[B]]\n") });
    const plan = planEdit(readingOf(root, schemaDirectory), { path: "N/A.md", set: { t: "new" } });
    expect(messages(plan)).toEqual([]);
    applyEdit(root, plan);
    expect(content(root, "N/A.md")).toBe(note("A", `${frontmatter}t: new\n`, "[[B]]\n"));
    // The body of the note follows a rename of another note, and the frontmatter stays.
    const rename = planEdit(readingOf(root, schemaDirectory), { path: "N/B.md", renameTo: "N/C.md" });
    expect(messages(rename)).toEqual([]);
    applyEdit(root, rename);
    expect(content(root, "N/A.md")).toBe(note("A", `${frontmatter}t: new\n`, "[[C]]\n"));
  }
});

test("a value that holds itself can be replaced and removed", () => {
  for (const request of [{ set: { o: 1 } }, { set: { o: undefined } }]) {
    const root = collection({ "N/A.md": note("A", LOOP) });
    const plan = planEdit(readingOf(root, schemaDirectory), { path: "N/A.md", ...request });
    expect(messages(plan)).toEqual([]);
    applyEdit(root, plan);
    expect(content(root, "N/A.md")).not.toContain("self");
  }
});

test("a set and an ordered map that hold themselves keep their text too", () => {
  for (const frontmatter of ["o: &r !!set {? a, ? *r}\n", "o: &r !!omap [a: *r]\n", "o: {b: &r !!set {? *r}}\n"]) {
    const root = collection({ "N/A.md": note("A", `${frontmatter}t: old\n`) });
    const plan = planEdit(readingOf(root, schemaDirectory), { path: "N/A.md", set: { t: "new" } });
    expect(messages(plan)).toEqual([]);
    applyEdit(root, plan);
    expect(content(root, "N/A.md")).toBe(note("A", `${frontmatter}t: new\n`));
  }
  const set = (...parts: unknown[]) => {
    const value = new Set<unknown>(parts);
    return value.add(value);
  };
  expect([equalValues(set("a"), set("a")), equalValues(set("a"), set("b")), equalValues(new Set(), new Map()), equalValues(new Set(), [])]).toEqual([
    true,
    false,
    false,
    false,
  ]);
});

test("a link in a value that holds itself cannot be written again, and the plan says it", () => {
  const root = collection({ "N/A.md": note("A", 'a: &r [*r, "[[B]]"]\n') });
  const plan = planEdit(readingOf(root, schemaDirectory), { path: "N/B.md", renameTo: "N/C.md" });
  expect(plan.unresolved).toEqual([{ rule: "ER-10", message: expect.stringMatching(/^N\/A\.md: a link in a must change, .* holds itself$/u) }]);
});

test("a retype writes the frontmatter again, so it refuses such a value in that note only", () => {
  const root = collection({ "N/A.md": note("A", LOOP) });
  expect(planRetype(readingOf(root, schemaDirectory), "N/A.md", "two").unresolved).toEqual([
    { rule: "RT-3", message: "The frontmatter must be written again, and this tool cannot write o, because its value holds itself" },
  ]);
  expect(messages(planRetype(readingOf(root, schemaDirectory), "N/B.md", "two"))).toEqual([]);
});

test("a given value that holds itself is refused, and so is a template with one", () => {
  expect(reason(() => parseValue("&r {self: *r}")).message).toBe("the value holds itself, and this tool cannot write that");
  const root = collection({ "N/A.md": note("A", LOOP) });
  const refused = ["o: the value holds itself, and this tool cannot write that"];
  expect(messages(planEdit(readingOf(root, schemaDirectory), { path: "N/B.md", set: { o: selfHolding() } }))).toEqual(refused);
  expect(messages(planCreate(readingOf(root, schemaDirectory), { noteType: "one", values: { title: "C", o: selfHolding() } }))).toEqual(refused);
  expect(messages(planCreate(readingOf(root, schemaDirectory), { noteType: "one", values: { title: "C" } }))).toEqual([]);
  mkdirSync(join(root, ".typedmark/templates"));
  writeFileSync(join(root, ".typedmark/templates/one.md"), `---\ntitle: ""\n${LOOP}---\n`);
  expect(messages(planCreate(readingOf(root, schemaDirectory), { noteType: "one", values: { title: "C" } }))[0]).toContain("gives o a value that holds itself");
});

test("a default that holds itself needs a value", () => {
  const why = "holds itself, and this tool cannot write that, so it needs a value";
  const loop = "{type: any, nullable: true, default_value: &r {self: *r}}";
  for (const [definition, given, message] of [
    [loop, {}, `The default of o ${why}`],
    [`{type: object, nullable: true, fields: {p: ${loop}}}`, { o: {} }, `A default inside o ${why}`],
  ] as const) {
    const root = collection({});
    const schema = join(root, ".typedmark/schemas/one.md");
    writeFileSync(schema, readFileSync(schema, "utf8").replace(/^  o: &a1\n(?: {4}.*\n)+ {2}a: \*a1$/mu, `  o: ${definition}`));
    const create = (values: Record<string, unknown>) => planCreate(readingOf(root, schemaDirectory), { noteType: "one", values: { title: "C", ...values } });
    expect(create(given).unresolved).toEqual([{ rule: "ER-28", message }]);
    expect(messages(create({ o: null }))).toEqual([]);
  }
});

test("query and view show a value that holds itself", () => {
  const root = collection({ "N/A.md": note("A", LOOP) });
  const descriptor = join(root, "q.json");
  writeFileSync(descriptor, JSON.stringify({ specification_version: "0.1.0", ...query }));
  const o = { self: INSIDE_ITSELF, n: 1 };
  const answer = cli("query", root, "--query", descriptor, "--query-version", "0.1.0");
  expect([answer.exitCode, answer.stderr]).toEqual([0, ""]);
  expect(JSON.parse(answer.stdout).rows).toContainEqual({ title: "A", o, a: null });
  expect(cli("view", root, "v").stdout).toContain(JSON.stringify(o));
  expect(JSON.parse(cli("view", root, "v", "--format", "json").stdout).rows[0].values).toMatchObject({ o });
});

const quotes = (levels: number) => `${"> ".repeat(levels)}[[B]]\n`;
const MARKER = '\n<!-- typedmark:expansion {"id":"x","specification_version":"0.3.0"} -->\n<!-- /typedmark:expansion -->\n';

test("a body can have so many quotes and lists inside each other, and no more", () => {
  const forms: Record<string, (levels: number) => string> = {
    quotes,
    "quotes without a space": (levels) => `${">".repeat(levels)} a\n`,
    "lists on one line": (levels) => `${"- ".repeat(levels)}a\n`,
    "numbered lists": (levels) => `${"1. ".repeat(levels)}a\n`,
    both: (levels) => `${"> - ".repeat(levels / 2)}a\n`,
    "lists on more lines": (levels) => Array.from({ length: levels }, (_, level) => `${"  ".repeat(level)}- a\n`).join(""),
    // A tab goes over two levels here, so a line has few signs.
    tabs: (levels) => Array.from({ length: levels }, (_, level) => `${"\t".repeat(level / 2)}${level % 2 ? "  " : ""}- a\n`).join(""),
  };
  for (const [name, form] of Object.entries(forms)) {
    const passes = (levels: number) => {
      try {
        refuseDeepBody("A.md", form(levels));
        return true;
      } catch (error) {
        expect(reasonOf(error)).toEqual({
          message: `A.md cannot be read: its body has more than ${MAX_BLOCKS} quotes and list items inside each other`,
          paths: ["A.md"],
        });
        return false;
      }
    };
    expect([name, passes(MAX_BLOCKS), passes(MAX_BLOCKS + 2), passes(15_000 / (name.includes("lines") || name === "tabs" ? 20 : 1))]).toEqual([
      name,
      true,
      false,
      false,
    ]);
  }
  // Code and a rule have the same signs, and no levels.
  for (const flat of [`\`\`\`\n${quotes(15_000)}\`\`\`\n`, `<div>\n${quotes(15_000)}\n`, `${"-".repeat(15_000)}\n`, `${" ".repeat(15_000)}a\n`])
    expect(() => refuseDeepBody("A.md", flat)).not.toThrow();
});

test("each command names the note whose body is too deep, on one line", () => {
  const message = `N/A.md cannot be read: its body has more than ${MAX_BLOCKS} quotes and list items inside each other`;
  const expected = { message, paths: ["N/A.md"] };
  // The body of a note whose frontmatter cannot be read has links too.
  for (const text of [note("A", "", quotes(15_000) + MARKER), `---\na: [\n---\n${quotes(15_000)}${MARKER}`]) {
    const root = collection({ "N/A.md": text });
    expect(reason(() => validateCollection({ collectionRoot: root, schemaDirectory }))).toEqual(expected);
    expect(reason(() => planEdit(readingOf(root, schemaDirectory), { path: "N/B.md", renameTo: "N/C.md" }))).toEqual(expected);
    expect(reason(() => planUpgrade(root, schemaDirectory))).toEqual(expected);
    const { exitCode, stdout, stderr } = cli("read", root, "B");
    expect([exitCode, stdout, stderr]).toEqual([1, "", `${JSON.stringify(expected)}\n`]);
  }
});

test("a line of many quote signs as a decoration stops no command", () => {
  const line = `${">".repeat(300)}\n`;
  const root = collection({ "N/A.md": note("A", "t: old\n", `[[B]]\n\n${line}\n${line}[[B]]\n${MARKER}`) });
  const { exitCode, stdout, stderr } = cli("validate", root);
  // The descriptor of the marker is not complete, and that is the only finding.
  const { evaluation, results } = JSON.parse(stdout);
  expect([exitCode, stderr, evaluation]).toEqual([1, "", "complete"]);
  expect(results).toMatchObject([{ path: "N/A.md", code: "invalid_expansion" }]);
  applyEdit(root, planEdit(readingOf(root, schemaDirectory), { path: "N/A.md", set: { t: "new" } }));
  applyEdit(root, planEdit(readingOf(root, schemaDirectory), { path: "N/B.md", renameTo: "N/C.md" }));
  expect(content(root, "N/A.md")).toBe(note("A", "t: new\n", `[[C]]\n\n${line}\n${line}[[C]]\n${MARKER}`));
});

test("a body that only the parser of the markers reads as deep is refused too", () => {
  const texts = [`[a]: b\n${"2. ".repeat(12_000)}a\n`, `<!X\n${"> ".repeat(12_000)}a\n`];
  for (const text of texts) {
    expect(reason(() => refuseDeepBody("A.md", text + MARKER))).toMatchObject({ paths: ["A.md"] });
    expect(reason(() => refuseDeepBody("A.md", text.replaceAll("\n", "\r\n") + MARKER))).toMatchObject({ paths: ["A.md"] });
    // Without a marker, only the other parser reads the body.
    expect(() => refuseDeepBody("A.md", text)).not.toThrow();
  }
  const expected = (path: string) => ({ message: expect.stringContaining(`${path} cannot be read: its body has more than`), paths: [path] });
  const root = collection({ "N/A.md": note("A", "", texts[0] + MARKER) });
  expect(reason(() => planEdit(readingOf(root, schemaDirectory), { path: "N/B.md", renameTo: "N/C.md" }))).toEqual(expected("N/A.md"));
  const template = ".typedmark/templates/one.md";
  const templated = collection({ [template]: `---\ntitle: ""\n---\n${texts[1]}${MARKER}` });
  expect(reason(() => validateCollection({ collectionRoot: templated, schemaDirectory }))).toEqual(expected(template));
  expect(reason(() => planCreate(readingOf(templated, schemaDirectory), { noteType: "one", values: { title: "C" } }))).toEqual(expected(template));
});

test("a body with as many levels as are allowed is read in full", () => {
  const root = collection({ "N/A.md": note("A", "", quotes(MAX_BLOCKS)) });
  const plan = planEdit(readingOf(root, schemaDirectory), { path: "N/B.md", renameTo: "N/C.md" });
  applyEdit(root, plan);
  expect(content(root, "N/A.md")).toBe(note("A", "", quotes(MAX_BLOCKS).replace("B", "C")));
});

const flow = (levels: number) => "[".repeat(levels) + "]".repeat(levels);

test("frontmatter can have so many mappings and lists inside each other, and no more", () => {
  const forms: Record<string, (levels: number) => string> = {
    flow: (levels) => `a: ${flow(levels - 1)}\n`,
    "flow mappings": (levels) => `a: ${"{a: ".repeat(levels - 1)}1${"}".repeat(levels - 1)}\n`,
    "lists on one line": (levels) => `a:\n  ${"- ".repeat(levels - 1)}1\n`,
    mappings: (levels) => Array.from({ length: levels }, (_, level) => `${" ".repeat(level)}a:\n`).join(""),
    // A list in a mapping can stand in the column of its key.
    "mappings and lists": (levels) =>
      Array.from({ length: levels / 2 }, (_, level) => `${"  ".repeat(level)}a:\n${"  ".repeat(level)}- ${level === levels / 2 - 1 ? 1 : "b: 1"}\n`).join(""),
    keys: (levels) => `${"? ".repeat(levels)}a\n`,
  };
  const why = `more than ${MAX_COLLECTIONS} mappings and lists are inside each other`;
  for (const [name, form] of Object.entries(forms))
    expect([name, deepYaml(form(MAX_COLLECTIONS)), deepYaml(form(MAX_COLLECTIONS + 2)), deepYaml(form(name.startsWith("mappings") ? 300 : 3_000))]).toEqual([
      name,
      undefined,
      why,
      why,
    ]);
  const [allowed, deep] = [collection({ "N/A.md": note("A", `a: ${flow(99)}\n`) }), collection({ "N/A.md": note("A", `a: ${flow(15_000)}\n`, "[[B]]\n") })];
  expect(validateCollection({ collectionRoot: allowed, schemaDirectory }).results).toEqual([]);
  expect(validateCollection({ collectionRoot: deep, schemaDirectory }).results).toMatchObject([{ path: "N/A.md", rule_id: "MN-118", message: why }]);
  // Another note can change, and the link in the body of this one follows.
  const plan = planEdit(readingOf(deep, schemaDirectory), { path: "N/B.md", renameTo: "N/C.md" });
  expect([messages(plan), plan.rewrites.map(({ path }) => path)]).toEqual([[], ["N/A.md"]]);
});

test("a given value and a JSON text have the same limit", () => {
  expect(parseValue(flow(99))).toBeArray();
  // The note puts the value into one more mapping.
  expect(reason(() => parseValue(flow(100))).message).toBe(`more than ${MAX_COLLECTIONS} mappings and lists are inside each other`);
  const why = `more than ${MAX_COLLECTIONS} objects and lists are inside each other`;
  expect([deepJson(JSON.parse(flow(100))), deepJson(JSON.parse(flow(101)))]).toEqual([undefined, why]);
  const root = collection({ "N/A.md": note("A", "", `<!-- typedmark:expansion {"id":"x","source":${flow(5_000)}} -->\n<!-- /typedmark:expansion -->\n`) });
  expect(validateCollection({ collectionRoot: root, schemaDirectory }).results).toMatchObject([
    { path: "N/A.md", rule_id: "RHT-95", message: expect.stringContaining(why) },
  ]);
  writeFileSync(join(root, "q.json"), flow(5_000));
  expect(reason(() => readJson(join(root, "q.json"))).message).toEndWith(`q.json cannot be read: ${why}`);
});

test("the markers of a body are found in its blocks only", () => {
  const used = (body: string) => parseBodyRegions(body, "expansion").starts.length;
  expect([used(MARKER), used(`\`\`\`\n${MARKER}\`\`\`\n`), used(MARKER.replaceAll("\n<", "\n    <")), used("typedmark:template-region\n")]).toEqual([
    1, 0, 0, 0,
  ]);
  expect(used(`> \`\`\`\n> <!-- typedmark:expansion {"id":"x"} -->\n> \`\`\`\n${MARKER}`)).toBe(1);
});

test("the worst texts take a short time", () => {
  // Each took five seconds or more, or ended the stack. The limit leaves room for a slow machine.
  const limit = 4_000;
  const slow: Record<string, () => unknown> = {
    "list items on one line": () => reason(() => refuseDeepBody("A.md", `${"- ".repeat(10_000)}a`)),
    "emphasis beside a marker": () => parseBodyRegions(`${"*a_".repeat(10_000)}\n${MARKER}`, "expansion"),
    brackets: () => inspectBodyLinks("[".repeat(40_000)),
    wikilinks: () => inspectBodyLinks("[[a ".repeat(40_000)),
    "complex keys": () => deepYaml(`${"? ".repeat(20_000)}a\n`),
  };
  for (const [name, run] of Object.entries(slow)) expect([name, milliseconds(run) < limit]).toEqual([name, true]);
});

test("a wikilink is found behind brackets that have no end", () => {
  const sources = (body: string) => inspectBodyLinks(body).links.map(({ raw }) => raw);
  expect(sources("[[a [[B]] [[[C]] [[ [[D]]\n[[e\nf]] [[G]] [[ ![[")).toEqual(["[[a [[B]]", "[[[C]]", "[[ [[D]]", "[[G]]"]);
  expect(sources("[x [[[[ y](Z.md) [[A]]")).toEqual(["[ y](Z.md)", "[[A]]"]);
});
