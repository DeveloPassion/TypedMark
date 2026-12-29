import { expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { planAddition } from "../src/add-system";
import { applyAdoption, planAdoption, type AdoptInput } from "../src/adopt";
import { applyUpdate, planUpdate, tree } from "../src/update";
import { validateCollection } from "../src/validator";
import { folder, release, system, type } from "./compose-fixture";

const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
const read = (root: string, path: string) => readFileSync(join(root, path), "utf8");
const write = (root: string, path: string, content: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
};
const NAMES = { collectionName: "mine", description: "My notes." };
const plan = (root: string, systemRoots: string[], options: Partial<AdoptInput> = {}) =>
  planAdoption({ folder: root, systemRoots, schemaDirectory, ...NAMES, ...options });
const results = (root: string) => validateCollection({ collectionRoot: root, schemaDirectory }).results;
const notes = (files: Record<string, string>) => {
  const root = folder();
  for (const [path, content] of Object.entries(files)) write(root, path, content);
  return root;
};
const MINE = { "Diary.md": "See [[Ideas]].\n", "Work/Ideas.md": "---\ncolor: red   # mine\n---\n\nText.\r\n", "Work/photo.png": "no picture" };

test("a folder of notes becomes a collection, and no note changes", async () => {
  const root = notes(MINE);
  const before = tree(root);
  const adoption = await plan(root, [system("task")]);
  expect(adoption.unresolved).toEqual([]);
  expect(adoption.sources).toEqual([{ name: "task", version: "1.0.0" }]);
  expect(adoption.notes).toEqual({ total: 2, typed: {}, untyped: 2, excluded: [] });
  // A preview writes nothing.
  expect([...tree(root).keys()].sort()).toEqual([...before.keys()].sort());
  applyAdoption(root, adoption);
  const after = tree(root);
  for (const [path, content] of before) expect(after.get(path)!.equals(content)).toBe(true);
  expect([...after.keys()].filter((path) => !before.has(path)).every((path) => path === "typedmark.md" || path.startsWith(".typedmark/"))).toBe(true);
  expect(read(root, "typedmark.md")).toContain("name: mine");
  expect(results(root).filter(({ severity }) => severity === "error")).toEqual([]);
  // It is a collection now, so a second time is for `add`.
  expect((await plan(root, [system("task")])).unresolved).toMatchObject([{ rule: "CM-1" }]);
  expect(planAddition({ collectionRoot: root, systemRoot: system("person"), schemaDirectory }).unresolved).toEqual([]);
});

test("what the notes do not meet yet is in the answer, and stops nothing", async () => {
  const root = notes({
    ...MINE,
    "Old/A.md": "---\nnote_type: task\nextra: 1\n---\n",
    "Old/B.md": "---\nnote_type: nothing\n---\n",
    "Old/C.md": "---\nbroken: [\n---\n",
  });
  const adoption = await plan(root, [system("task")]);
  expect(adoption.unresolved).toEqual([]);
  expect(adoption.notes).toMatchObject({ total: 5, typed: { task: 1 }, untyped: 4 });
  expect(adoption.findings.counts.error).toBeGreaterThanOrEqual(3);
  expect(adoption.findings.problems.flatMap(({ paths }) => paths)).toEqual(expect.arrayContaining(["Old/A.md", "Old/B.md", "Old/C.md"]));
  applyAdoption(root, adoption);
  expect(read(root, "Old/C.md")).toBe("---\nbroken: [\n---\n");
});

test("several systems come together, and an update of one of them works later", async () => {
  const [old, next] = [
    release("task"),
    release("task", { files: { ".typedmark/schemas/task.md": type("task", ["due: {type: date, nullable: true}"]) } }, [
      "{op: add_field, note_type: task, field: due}",
    ]),
  ];
  const root = notes(MINE);
  const adoption = await plan(root, [old, system("person")]);
  expect(adoption.sources.map(({ name }) => name)).toEqual(["task", "person"]);
  applyAdoption(root, adoption);
  expect(readdirSync(join(root, ".typedmark/schemas")).sort()).toEqual(["person.md", "task.md"]);
  // The collection is the one that its sources give, so the update sees no change of the user.
  const update = planUpdate({ collectionRoot: root, fromRoot: old, toRoot: next, sourceRoots: [system("person")], schemaDirectory });
  expect(update.unresolved).toEqual([]);
  expect(update.artifacts.filter(({ action }) => action === "conflict")).toEqual([]);
});

test("a system that cannot be combined stops the plan with its reason", async () => {
  const root = notes(MINE);
  expect((await plan(root, [system("task")], { collectionName: "task" })).unresolved).toMatchObject([{ rule: "CM-131" }]);
  const twice = system("task");
  expect((await plan(root, [twice, twice])).unresolved).toMatchObject([{ rule: "CM-130" }]);
  expect([...tree(root).keys()].sort()).toEqual(Object.keys(MINE).sort());
});

test("starter notes come only on request, and never in the place of a note", async () => {
  const starter = (path: string) => `{path: "${path}", note_type: task}`;
  const source = system("task", { scaffold: `{notes: [${starter("tasks/First.md")}, ${starter("tasks/Second.md")}]}` });
  const root = notes({ "tasks/First.md": "Mine.\n" });
  expect((await plan(root, [source])).starters.map(({ action }) => action)).toEqual(["left_out", "left_out"]);
  const adoption = await plan(root, [source], { starters: true });
  expect(adoption.unresolved).toEqual([]);
  expect(adoption.starters).toEqual([
    { path: "tasks/First.md", action: "taken" },
    { path: "tasks/Second.md", action: "create" },
  ]);
  applyAdoption(root, adoption);
  expect(read(root, "tasks/First.md")).toBe("Mine.\n");
  expect(read(root, "tasks/Second.md")).toContain("note_type: task");
  // A link of a note keeps its target.
  const linked = notes({ "Work/Second.md": "Mine.\n", "Diary.md": "[[Second]]\n" });
  expect((await plan(linked, [source], { starters: true })).unresolved).toMatchObject([{ rule: "ER-10" }]);
  expect((await plan(linked, [source])).unresolved).toEqual([]);
});

test("a metadata directory without its typedmark.md is not taken over", async () => {
  const root = notes({ ...MINE, ".typedmark/schemas/old.md": "---\n---\n" });
  expect((await plan(root, [system("task")])).unresolved).toMatchObject([{ rule: "SCE-43" }]);
  const empty = notes(MINE);
  mkdirSync(join(empty, ".typedmark"));
  expect((await plan(empty, [system("task")])).unresolved).toEqual([]);
});

test("a change after the plan stops the write, and nothing is written", async () => {
  const root = notes(MINE);
  const adoption = await plan(root, [system("task")]);
  writeFileSync(join(root, "New.md"), "New.\n");
  expect(() => applyAdoption(root, adoption)).toThrow("New.md");
  expect([...tree(root).keys()].sort()).toEqual([...Object.keys(MINE), "New.md"].sort());
});

test("a folder inside a collection gets a warning", async () => {
  const outer = notes(MINE);
  applyAdoption(outer, await plan(outer, [system("task")]));
  const adoption = await plan(join(outer, "Work"), [system("person")]);
  expect(adoption.unresolved).toEqual([]);
  expect(adoption.warnings).toHaveLength(1);
  expect(adoption.warnings[0]).toStartWith("CM-546");
});

test("a collection below the folder gets a warning, because its notes are not in the new one", async () => {
  const root = notes({ ...MINE, "Other/typedmark.md": "---\n---\n", "Other/a.md": "a\n" });
  const adoption = await plan(root, [system("task")]);
  expect(adoption.notes.total).toBe(2);
  expect(adoption.warnings).toEqual([expect.stringContaining("Other/typedmark.md")]);
});

test("notes that a system excludes are named", async () => {
  const root = notes({ ...MINE, "drafts/One.md": "One.\n" });
  const adoption = await plan(root, [system("task", { config: "exclude_paths: [drafts/**]\n" })]);
  expect(adoption.notes).toMatchObject({ total: 2, excluded: ["drafts/One.md"] });
});

test("the released action management system goes into a folder with notes", async () => {
  const source = resolve(import.meta.dir, "../../TypedMarkSystemsMarketplace/systems/action-management");
  const root = notes({ ...MINE, "Tasks/Call Ana.md": "Soon.\n" });
  const adoption = await plan(root, [source]);
  expect(adoption.unresolved).toEqual([]);
  applyAdoption(root, adoption);
  expect(results(root).filter(({ severity }) => severity === "error")).toEqual([]);
  expect(read(root, "Tasks/Call Ana.md")).toBe("Soon.\n");
});

test("the CLI shows the plan, writes with --write, and names the command where another one stops", async () => {
  const [root, source] = [notes(MINE), system("task")];
  const cli = async (...options: string[]) => {
    const process = Bun.spawn(["bun", resolve(import.meta.dir, "../src/cli.ts"), ...options, "--schemas", schemaDirectory], { stdout: "pipe", stderr: "pipe" });
    const [out, error] = await Promise.all([new Response(process.stdout).text(), new Response(process.stderr).text(), process.exited]);
    return { code: process.exitCode, answer: out ? JSON.parse(out) : undefined, error };
  };
  const options = ["adopt", root, "--system", source, "--name", "mine", "--description", "My notes."];
  const [added, made, first] = await Promise.all([cli("add", root, "--system", source), cli("instantiate", source, root, "--name", "mine"), cli(...options)]);
  for (const { code, error } of [added, made]) {
    expect(code).not.toBe(0);
    expect(error).toContain("command adopt makes a folder of notes a collection");
  }
  expect(first).toMatchObject({
    code: 0,
    answer: { written: false, unresolved: [], files: expect.arrayContaining(["typedmark.md", ".typedmark/schemas/task.md"]) },
  });
  expect([...tree(root).keys()].sort()).toEqual(Object.keys(MINE).sort());
  expect(await cli(...options, "--write")).toMatchObject({ code: 0, answer: { written: true } });
  expect(await cli(...options, "--write")).toMatchObject({ code: 1, answer: { written: false, unresolved: [{ rule: "CM-1" }] } });
});
