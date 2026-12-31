import { afterAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import { digest } from "../src/digest";
import { cleanUp, cliPath, folder, schemaDirectory, write } from "./mcp-fixture";
import { config, note, schema, view } from "./moves-fixture";

afterAll(cleanUp);

const A = "Tasks/A.md";
const LINK = { type: "link", format: "note_link", nullable: true };
function collection() {
  const root = folder();
  const files: Record<string, object> = {
    "typedmark.md": config(),
    ".typedmark/schemas/task.md": schema("Tasks", {
      status: { type: "text", default_value: "todo" },
      rank: { type: "number", nullable: true },
      parent: LINK,
      due: { type: "date", nullable: true },
      end: { type: "date", nullable: true },
    }),
    ".typedmark/views/board.md": view("board", ["task"], ["status", "rank"], {
      layout: "board",
      board: { column: "status", columns: [{ value: "todo" }, { value: "done" }], rank: "rank", writable: true },
    }),
    ".typedmark/views/tree.md": view("tree", ["task"], ["parent"], { layout: "tree", tree: { parent: "parent", writable: true } }),
    ".typedmark/views/calendar.md": view("calendar", ["task"], ["due"], {
      layout: "calendar",
      calendar: { dates: [{ column: "due" }], backlog: true, writable: true },
    }),
    ".typedmark/views/plan.md": view("plan", ["task"], ["due", "end"], {
      layout: "timeline",
      timeline: { start: "due", end: "end", backlog: true, writable: true },
    }),
    [A]: note("A"),
    "Tasks/B.md": note("B", { rank: 1 }),
  };
  for (const [path, data] of Object.entries(files)) write(root, path, `---\n${stringify(data)}---\n`);
  const run = async (...args: string[]) => {
    const child = Bun.spawn(["bun", cliPath, ...args, "--schemas", schemaDirectory], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { status: await child.exited, stderr: stderr.trim(), answer: stdout ? JSON.parse(stdout) : undefined };
  };
  const move = (id: string, ...args: string[]) => run("move", root, id, A, "--digest", digest(readFileSync(join(root, A))), ...args);
  return { root, run, move, read: () => readFileSync(join(root, A), "utf8") };
}
type Step = [view: string, args: string[], text: string | RegExp];
/** Each part has its own collection, so the parts run at the same time. */
async function writeEach(steps: Step[]) {
  const { move, read } = collection();
  for (const [id, args, text] of steps) {
    expect([args, await move(id, ...args, "--write")]).toMatchObject([args, { status: 0, answer: { unresolved: [], written: true } }]);
    expect(read()).toMatch(text);
  }
}

test("the command shows a move with the digest of a view, and writes nothing", async () => {
  const { root, run, move, read } = collection();
  const before = read();
  const [seen, shown, none, old] = await Promise.all([
    run("view", root, "board", "--format", "json"),
    move("board", "--column", "done"),
    move("board", "--column", "none", "--write"),
    run("move", root, "board", A, "--digest", "old", "--column", "done", "--write"),
  ]);
  const rows = seen.answer.lanes[0].columns.flatMap((column: any) => column.rows);
  expect(rows.find(({ path }: any) => path === A).digest).toBe(digest(readFileSync(join(root, A))));
  expect(shown).toMatchObject({ status: 0, answer: { unresolved: [], files: [A], findings: [], written: false } });
  expect(shown.answer.diff[0].parts.at(-1)).toMatchObject({ new: [expect.stringContaining("updated_at: "), "status: done", "rank: 1"] });
  expect(shown.answer).not.toHaveProperty("undo");
  expect(none).toMatchObject({ status: 1, answer: { unresolved: [{ rule: "CM-581" }], files: [], written: false } });
  expect(old).toMatchObject({ status: 1, answer: { unresolved: [{ rule: "CM-421" }], files: [], written: false } });
  expect(read()).toBe(before);
}, 60_000);

test("--write does each kind of move", async () => {
  await Promise.all([
    writeEach([
      ["board", ["--column", "done", "--first"], "status: done\n"],
      ["board", ["--column", "todo", "--after", "./Tasks/B.md"], "rank: 2\n"],
      ["board", ["--column", "todo", "--before", "Tasks/B.md"], "rank: 0\n"],
      ["board", ["--column", "todo", "--last"], "rank: 2\n"],
    ]),
    writeEach([
      ["tree", ["--under", "Tasks/B.md"], 'parent: "[[B]]"\n'],
      ["tree", ["--root", "--from", "Tasks/B.md"], /^(?![\s\S]*\nparent:)/u],
    ]),
    writeEach([
      ["calendar", ["--day", "2027-01-31", "--dimension", "due"], "due: 2027-01-31\n"],
      ["calendar", ["--backlog", "--dimension", "due"], /^(?![\s\S]*\ndue:)/u],
    ]),
    writeEach([
      ["plan", ["--start", "2027-01-31"], "due: 2027-01-31\n"],
      ["plan", ["--shift", "-31"], "due: 2026-12-31\n"],
      ["plan", ["--end", "2027-01-02"], "end: 2027-01-02\n"],
      ["plan", ["--backlog"], /^(?![\s\S]*\ndue:)/u],
    ]),
  ]);
}, 120_000);

// A has no rank, so it stands behind B already.
test("a move to the place where the row is writes nothing", async () => {
  const { move, read } = collection();
  const before = read();
  const answer = await move("board", "--column", "todo", "--after", "Tasks/B.md", "--write");
  expect(answer).toMatchObject({ status: 0, answer: { unresolved: [], files: [], diff: [], written: false } });
  expect(read()).toBe(before);
}, 60_000);

test("the command takes one move, with the options of that move", async () => {
  const { root, run } = collection();
  const wrong: Array<[string[], RegExp]> = [
    [[], /^Say where the row goes with one of --column, --under, --root,/u],
    [["--column", "done", "--root"], /^Say where the row goes with one of/u],
    [["--column", "done", "--from", A], /^--from does not go with --column$/u],
    [["--day", "2027-01-31"], /^--day needs --dimension/u],
    [["--shift", "abc"], /^--shift needs a whole number of days/u],
    [["--shift", "1.5"], /^--shift needs a whole number of days/u],
    [["--column", "done", "--first", "--after", A], /^Give --first or --after, and not both$/u],
    [["--column", "done", "--last", "--before", A], /^Give --last or --before, and not both$/u],
  ];
  const answers = await Promise.all(wrong.map(([args]) => run("move", root, "board", A, "--digest", "x", ...args)));
  for (const [index, [args, message]] of wrong.entries())
    expect([args, answers[index]]).toEqual([args, { status: 2, stderr: expect.stringMatching(message), answer: undefined }]);
}, 60_000);
