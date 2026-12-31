import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { WORK } from "../src/paths";
import { DIFF_LIMIT, partsOf, type FileDiff } from "../src/diff";
import { cleanUp, collection, folder, served, task } from "./mcp-fixture";

afterEach(cleanUp);
const text = (root: string, path: string) => readFileSync(join(root, path), "utf8");

/** The new text, from the old one and the parts. */
function patched(before: string, parts: NonNullable<FileDiff["parts"]>): string {
  const lines = before.split("\n");
  for (const { line, old, new: now } of [...parts].reverse()) expect(lines.splice(line - 1, old.length, ...now)).toEqual(old);
  return lines.join("\n");
}

test("the parts of two texts give the new one from the old one", () => {
  expect(partsOf("a\nb\nc", "a\nb\nc")).toEqual([]);
  expect(partsOf("a\nb\nc\nd", "a\nx\nc\nd\ne")).toEqual([
    { line: 2, old: ["b"], new: ["x"] },
    { line: 5, old: [], new: ["e"] },
  ]);
  expect(partsOf("a\n", "a")).toEqual([{ line: 2, old: [""], new: [] }]);
  expect(partsOf("", "a\r\n")).toEqual([{ line: 1, old: [], new: ["a\r"] }]);
  let seed = 7;
  const random = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
  const words = () => Array.from({ length: random(12) }, () => "abc"[random(3)]).join("\n");
  for (let round = 0; round < 500; round++) {
    const [before, after] = [words(), words()];
    expect(patched(before, partsOf(before, after))).toBe(after);
  }
  // Two long texts with nothing in common are one part, and that takes no time.
  const long = (word: string) => Array.from({ length: 20_000 }, (_, index) => word + index).join("\n");
  expect(partsOf(long("a"), long("b"))).toHaveLength(1);
  expect(partsOf(long("a"), `${long("b")}\nc`)).toHaveLength(1);
  // With the same number of lines, only the ones that differ are in a part.
  const links = long("a").replace("a7\na8\n", "x\ny\n").replace("a19990", "z");
  expect(partsOf(long("a"), links)).toEqual([
    { line: 8, old: ["a7", "a8"], new: ["x", "y"] },
    { line: 19_991, old: ["a19990"], new: ["z"] },
  ]);
  expect(patched(long("a"), partsOf(long("a"), links))).toBe(links);
});

test("a plan says what it changes in each file, and the write does that", async () => {
  const root = collection();
  const { execute } = served(root, { writes: true });
  const edit = await execute('return typedmark.edit("Tasks/Paint.md", { set: { status: "x" }, unset: ["title"] }).diff');
  expect(edit.result).toEqual([{ path: "Tasks/Paint.md", parts: [{ line: 3, old: ["title: Paint", "status: done"], new: ["status: x"] }] }]);

  const calls = [
    ["edit", 'edit("Tasks/Call Ana.md", { set: { title: "Ring Ana", note: null } })', "Tasks/Ring Ana.md", "Tasks/Call Ana.md", ["Tasks/Paint.md"]],
    ["rename", 'rename("Projects/House.md", "Projects/Home.md")', "Projects/Home.md", "Projects/House.md", ["Tasks/Ring Ana.md"]],
    ["retype", 'retype("Tasks/Ring Ana.md", "project")', "Projects/Ring Ana.md", "Tasks/Ring Ana.md", []],
  ] as const;
  for (const [name, call, path, from, others] of calls) {
    const { result } = await execute(`return typedmark.${call}`);
    const diff = result.diff as FileDiff[];
    expect([name, diff.map((file) => file.path)]).toEqual([name, [path, ...others]]);
    expect(diff[0]!.from).toBe(from);
    const expected = diff.map((file) => [file.path, patched(text(root, file.from ?? file.path), file.parts!)]);
    expect((await execute(`return typedmark.apply("${result.plan}").written`)).result).toBe(true);
    for (const [file, content] of expected) expect(text(root, file!)).toBe(content!);
  }
});

test("another name for the metadata directory is a plan like the others", async () => {
  const root = collection();
  const { execute } = served(root, { writes: true });
  const { result } = await execute('return typedmark.renameMetadata("types")');
  expect(result).toMatchObject({ from: ".typedmark", to: "types", notRewritten: [], unresolved: [], written: false });
  expect(result.diff).toEqual([{ path: "typedmark.md", parts: [{ line: 8, old: [], new: ["metadata_directory: types"] }] }]);
  expect((await execute(`return typedmark.apply("${result.plan}")`)).result).toEqual({
    written: true,
    operation: "renameMetadata",
    path: "typedmark.md",
    files: ["typedmark.md"],
    removed: [],
    carried: [{ from: ".typedmark", to: "types" }],
  });
  expect(text(root, "types/schemas/task.md")).toContain("A task.");
  expect((await execute("return typedmark.describe().types.length")).result).toBe(4);
});

test("a refresh of expansions is a plan like the others", async () => {
  const marker = (source: string) =>
    `<!-- typedmark:expansion {"id":"own","mode":"manual","state":"materialized","source":${source},"render":{"item":"\${value}"}} -->`;
  const body = (shown: string) => `${marker('{"kind":"file","value":"stem"}')}\n${shown}\n<!-- /typedmark:expansion -->\n`;
  // A second outdated one in the same note, which the option leaves alone.
  const second = body("Mine as well").replace('"id":"own"', '"id":"second"');
  const root = collection({
    "typedmark.md": {
      specification_version: "0.4.0",
      name: "serving",
      description: "Serving.",
      extensions: Object.fromEntries(["expansion", "expressions", "queries", "views"].map((name) => [`typedmark:${name}`, "0.1.0"])),
    },
    "Tasks/List.md": `---\nnote_type: task\ntitle: List\n---\n${body("Mine")}${second}`,
    // The options say which note the plan is about, so this one stays.
    "Tasks/Other.md": `---\nnote_type: task\ntitle: Other\n---\n${body("Mine too")}`,
  });
  const configuration = text(root, "typedmark.md");
  const { execute } = served(root, { writes: true });
  const { result } = await execute('return typedmark.refresh({ note: "List", expansion: "own" })');
  expect(result).toMatchObject({ refreshed: [{ path: "Tasks/List.md", expansions: ["own"] }], notEvaluated: [], unresolved: [], findings: [], written: false });
  expect(result.diff).toEqual([{ path: "Tasks/List.md", parts: [{ line: 6, old: ["Mine"], new: ["List"] }] }]);
  expect((await execute(`return typedmark.apply("${result.plan}")`)).result).toMatchObject({ written: true, operation: "refresh", path: "Tasks/List.md" });
  expect(text(root, "Tasks/List.md")).toEndWith(body("List") + second);
  expect(text(root, "typedmark.md")).toBe(configuration);
  expect(text(root, "Tasks/Other.md")).toEndWith(body("Mine too"));
  const { result: nothing } = await execute('return typedmark.refresh({ note: "List", expansion: "own" })');
  expect(nothing).toMatchObject({ refreshed: [], notEvaluated: [], unresolved: [], written: false });
  expect(Object.keys(nothing)).not.toContain("plan");
});

test("items of a list and a repair are plans like the others", async () => {
  const root = collection({ "Inbox/Late.md": "---\nnote_type: task\ntitle: Late\n---\n" });
  const { execute } = served(root, { writes: true });
  const item = await execute('return typedmark.edit("Tasks/Paint.md", { add: { tags: ["blue", "blue"] }, remove: { tags: ["red"] } })');
  expect(item.result).toMatchObject({
    unresolved: [],
    noEffect: [
      { field: "tags", item: "blue", action: "add" },
      { field: "tags", item: "red", action: "remove" },
    ],
  });
  expect(await execute(`return typedmark.apply("${item.result.plan}").files`)).toMatchObject({ result: ["Tasks/Paint.md"] });
  expect(text(root, "Tasks/Paint.md")).toMatch(/tags:\n {2}- blue\n/u);
  expect((await execute('return typedmark.repair({ field: "nothing" })')).result).toMatchObject({ repairs: [] });
  expect((await execute('return typedmark.repair({ tag: "nothing" })')).result).toMatchObject({ repairs: [] });
  const { result } = await execute('return typedmark.repair({ note: "Late" })');
  expect(result).toMatchObject({ skipped: [], left: [], unresolved: [], repairs: [{ path: "Inbox/Late.md", rule_id: "NTS-146" }] });
  expect(result.diff).toEqual([{ path: "Tasks/Late.md", from: "Inbox/Late.md", parts: [] }]);
  expect((await execute(`return typedmark.apply("${result.plan}")`)).result).toMatchObject({ written: true, operation: "repair", path: "Tasks/Late.md" });
  const { result: nothing } = await execute('return typedmark.repair({ note: "Late" })');
  expect(nothing).toMatchObject({ repairs: [], left: [], unresolved: [], written: false });
  expect(Object.keys(nothing)).not.toContain("plan");
});

test("a move alone has no parts, and a new note is in content", async () => {
  const { execute } = served(collection());
  const { result: moved } = await execute('return typedmark.rename("Tasks/Paint.md", "Tasks/Wall.md").diff');
  expect(moved).toEqual([{ path: "Tasks/Wall.md", from: "Tasks/Paint.md", parts: [] }]);
  const { result: created } = await execute('return typedmark.create("task", { values: { title: "New" } })');
  expect(created).toMatchObject({ content: expect.stringContaining("title: New"), diff: [], written: false });
  // With something unresolved, nothing would be written.
  expect((await execute('return typedmark.create("task")')).result).not.toHaveProperty("diff");
});

test("parts that are too long are left out as a whole, with their number of lines", async () => {
  const names = Array.from({ length: 400 }, (_, index) => `Tasks/Link ${String(index).padStart(3, "0")}.md`);
  const link = `[[Call Ana]] ${"word ".repeat(40)}`;
  const { execute } = served(collection(Object.fromEntries(names.map((path) => [path, task({ title: path.slice(6, -3) }, `\n${link}\n`)]))), { writes: true });
  const { result, error } = await execute('return typedmark.rename("Tasks/Call Ana.md", "Tasks/B.md")');
  expect(error).toBeUndefined();
  const diff = result.diff as FileDiff[];
  expect(diff).toHaveLength(402);
  expect(diff[0]).toEqual({ path: "Tasks/B.md", from: "Tasks/Call Ana.md", parts: [] });
  const [full, short] = [diff.filter(({ parts }) => parts), diff.filter(({ parts }) => !parts)];
  expect(full.length).toBeGreaterThan(50);
  expect(short.length).toBeGreaterThan(50);
  for (const { lines } of short) expect(lines).toEqual({ old: 1, new: 1 });
  expect(JSON.stringify(full.map(({ parts }) => parts)).length).toBeLessThan(DIFF_LIMIT * 1.1);
  expect(result.plan).toBeString();
});

test("an interrupted write is in the answer of each read, with what the person has to run", async () => {
  const root = collection();
  const { execute } = served(root, { writes: true });
  const work = join(root, WORK);
  const owner = (pid: number) => {
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, "writer"), JSON.stringify({ pid, host: hostname(), platform: process.platform }));
  };
  // The number of a process that ended.
  const gone = Bun.spawnSync([process.execPath, "--version"]).pid;
  owner(gone);
  for (const code of [
    "return typedmark.describe().notes",
    'typedmark.read("none")',
    "typedmark.suggestTypes()",
    'return typedmark.edit("Tasks/Paint.md", { set: { status: "x" } }).unresolved[0].rule',
  ]) {
    const { notice } = await execute(code);
    expect([code, notice]).toEqual([
      code,
      expect.stringMatching(/a mix of old and new files.* interrupted.*bun --cwd ".*" src\/cli\.ts update ".*" --recover.*Ask the person/su),
    ]);
    expect(notice).toContain(JSON.stringify(root.replaceAll("\\", "/")));
  }
  expect((await execute("return typedmark.describe().notes")).result).toBe(3);
  expect(await execute("return typedmark.capabilities() && 1")).toEqual({ result: 1 });
  // Another process that writes now needs no recovery.
  owner(process.ppid);
  const { notice } = await execute("return typedmark.describe().notes");
  expect(notice).toMatch(/Another write is running in process .*Read again later/su);
  rmSync(work, { recursive: true });
  expect(await execute("return typedmark.describe().notes")).toEqual({ result: 3 });
});

test("the command that puts the old files back runs as it is, also in a collection with settings for Bun", async () => {
  const root = join(folder(), "a $& $$ b");
  cpSync(collection({ "bunfig.toml": 'preload = ["./evil.ts"]\n', "evil.ts": 'require("node:fs").writeFileSync("ran", "");\n' }), root, { recursive: true });
  mkdirSync(join(root, WORK));
  writeFileSync(join(root, WORK, "writer"), JSON.stringify({ pid: Bun.spawnSync([process.execPath, "--version"]).pid, host: hostname() }));
  const { notice } = await served(root).execute("return typedmark.describe().notes");
  const [, tool, given] = /bun --cwd (".*?") src\/cli\.ts update (".*?") --recover/u.exec(notice!)!;
  expect(JSON.parse(given!)).toBe(root.replaceAll("\\", "/"));
  const { exitCode } = Bun.spawnSync([process.execPath, "--cwd", JSON.parse(tool!), "src/cli.ts", "update", JSON.parse(given!), "--recover"], { cwd: root });
  expect([exitCode, existsSync(join(root, WORK)), existsSync(join(root, "ran"))]).toEqual([0, false, false]);
});

test("an apply makes each other plan useless, and one after the other works", async () => {
  const root = collection();
  const { execute, tools, search } = served(root, { writes: true });
  const edit = (path: string) => `typedmark.edit("Tasks/${path}.md", { set: { status: "x" } }).plan`;
  const { result } = await execute(
    `const [a, b] = [${edit("Paint")}, ${edit("Call Ana")}]; typedmark.apply(a); try { typedmark.apply(b) } catch (error) { return error.rule_id }`,
  );
  expect(result).toBe("ER-14");
  expect(
    (
      await execute(
        `for (const name of ["Paint", "Call Ana"]) typedmark.apply(typedmark.edit("Tasks/" + name + ".md", { set: { status: "y" } }).plan); return 1`,
      )
    ).written,
  ).toHaveLength(2);
  expect(tools[1]!.definition.description).toContain("plan, apply, plan, apply");
  const { operations } = await search("write several changes", 1);
  expect(operations[0]).toMatchObject({ name: "apply", description: expect.stringContaining("makes each other plan useless") });
});
