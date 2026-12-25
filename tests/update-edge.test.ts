import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { recoverFiles } from "../src/journal";
import { applyUpdate } from "../src/update";
import {
  ANN,
  CALL,
  CHANGES,
  collection,
  PERSON,
  plan,
  problems,
  read,
  schema,
  schemaDirectory,
  second,
  snapshot,
  STORAGE,
  system,
  TASK,
  write,
} from "./update-fixture";

const op = (text: string) => `      - {op: ${text}}`;
const task = (stored: string) => ({ "Tasks/Call.md": `---\nnote_type: task\ntitle: Call\n${stored}---\n` });

test("a removed value never becomes the value of a field that takes its name (ME-4, ME-5)", async () => {
  const from = system();
  const reused = system({
    version: "0.2.0",
    task: [TASK[0]!, TASK[1]!, "effort: {type: date, nullable: true}"],
    changes: [op("remove_field, note_type: task, field: effort"), op("rename_field, note_type: task, from: due, to: effort")],
  });
  const root = await collection(from, task("effort: 3\ndue: 2026-12-24\n"));
  expect(problems(plan(root, from, reused))[0]).toContain("0.2.0 removes effort, which holds a value; use --drop task.effort");
  const dropped = plan(root, from, reused, { drop: ["task.effort"] });
  expect(problems(dropped)).toEqual([]);
  expect(dropped.files.find((file) => file.path === "Tasks/Call.md")!.content.toString()).toBe(task("effort: 2026-12-24\n")["Tasks/Call.md"]);
});

test("operations of several releases compose (SCE-114)", async () => {
  const from = system();
  const { HISTORY: third } = await import("./update-fixture");
  const to = system({
    version: "0.3.0",
    task: [...TASK, "location: {type: text, default_value: desk}"],
    history: [
      ...third,
      "  - version: 0.2.0",
      "    changes:",
      op("add_field, note_type: task, field: place"),
      "  - version: 0.3.0",
      "    changes:",
      op("rename_field, note_type: task, from: place, to: location"),
    ],
  });
  const result = plan(await collection(from), from, to);
  expect(problems(result)).toEqual([]);
  expect(result.files.find((file) => file.path === "Tasks/Call.md")!.content.toString()).toContain("location: desk\n");
});

test("a change that no operation records stops the update (SCE-105, SCE-156)", async () => {
  const from = system();
  const root = await collection(from);
  const cases: Array<[Parameters<typeof system>[0], string]> = [
    [
      { storage: { person: '{folder_pattern: Contacts, note_name_pattern: "{title}"}' } },
      "no change_storage operation records the change to storage of person",
    ],
    [{ task: [...TASK.slice(0, 3), "effort: {type: integer, nullable: true, min: 1}"] }, "no operation records the change to task.effort"],
    [{ config: "validation_defaults: {path: warn}\n" }, "no change_collection operation"],
  ];
  for (const [release, message] of cases)
    expect(problems(plan(root, from, system({ version: "0.2.0", changes: [op("change_automation, automation: none")], ...release }))).join()).toContain(
      message,
    );
  const template = system({ version: "0.2.0", changes: [op("change_automation, automation: none")] });
  write(template, ".typedmark/templates/task.md", "---\nnote_type: task\ntitle: null\n---\n");
  expect(problems(plan(root, from, template)).join()).toContain("no change_template operation records the change to the template of task");
  const retype = system({
    version: "0.2.0",
    task: [...TASK.slice(0, 3), "effort: {type: number, nullable: true}"],
    changes: [op("retype_field, note_type: task, field: effort, from_type: date, to_type: number")],
  });
  expect(problems(plan(root, from, retype)).join()).toContain("starts from date, but the field is integer");
});

test("unsupported operations stop with a reason (SCE-120)", async () => {
  const from = system();
  const root = await collection(from);
  const changes = [
    op("rename_note_type, from: task, to: todo"),
    op("add_field, property_set: base, field: x"),
    op("add_field, note_type: task, field: effort.unit"),
  ];
  const text = problems(plan(root, from, system({ version: "0.2.0", changes }))).join("\n");
  for (const reason of ["rename_note_type is not supported", "0.2.0 add_field is not supported", "nested field effort.unit"]) expect(text).toContain(reason);
  write(root, "typedmark.md", read(root, "typedmark.md").replace(/(\n\s+)- name: tasks\n\s+version: 0\.1\.0/u, "$&$1- name: other$1  version: 1.0.0"));
  expect(problems(plan(root, from, second())).join()).toContain("also comes from other 1.0.0");
});

test("mandatory tags are appended, and a value that is not a list is never replaced (ME-20 to ME-23)", async () => {
  const config = "validation_defaults: {invalid_field_value: warn}\n";
  const from = system({ config });
  const to = system({ version: "0.2.0", config: `${config}mandatory_tags: [work]\n`, changes: [op("change_collection")] });
  const root = await collection(from, task("tags: [home]\n"));
  const result = plan(root, from, to);
  expect(problems(result)).toEqual([]);
  expect(result.files.find((file) => file.path === "Tasks/Call.md")!.content.toString()).toContain("tags:\n  - home\n  - work\n");
  write(root, "Tasks/Call.md", task("tags: vip\n")["Tasks/Call.md"]);
  expect(problems(plan(root, from, to)).join()).toContain("tags is not a list");
});

test("generated values are created, and a new title default keeps the note's name (ME-3)", async () => {
  const from = system({ person: PERSON.slice(1), history: undefined, storage: { person: "{folder_pattern: People}" } });
  const release = {
    version: "0.2.0",
    person: ["title: {type: text, default_value: Untitled}", PERSON[1]!, "code: {type: text, generated: uuid}"],
    storage: { person: "{folder_pattern: People}" },
  };
  const { HISTORY } = await import("./update-fixture");
  const base = HISTORY.filter((line) => !line.includes("person, field: title"));
  write(from, ".typedmark/history.md", `---\nspecification_version: 0.1.0\nhistory:\n${base.join("\n")}\n---\n`);
  const to = system({
    ...release,
    history: [...base, "  - version: 0.2.0", "    changes:", op("add_field, note_type: person, field: title"), op("add_field, note_type: person, field: code")],
  });
  const root = await collection(from, { "People/Ann.md": "---\nnote_type: person\n---\n" });
  const result = plan(root, from, to);
  expect(problems(result)).toEqual([]);
  expect(result.moves).toEqual([]);
  expect(result.files.find((file) => file.path === "People/Ann.md")!.content.toString()).toMatch(/title: Ann\ncode: [0-9a-f-]{36}\n/u);
});

test("taking the release's schema drops local fields only on request, and null needs a value (ME-15, MN-99)", async () => {
  const from = system();
  const to = second({
    task: [
      ...TASK.slice(0, 2),
      "due_date: {type: date, nullable: true}",
      "effort: {type: integer, default_value: 1}",
      "place: {type: text, default_value: desk}",
    ],
    changes: [...CHANGES, op("change_field, note_type: task, field: effort")],
  });
  const root = await collection(from, task("effort: null\nmood: calm\n"));
  const path = ".typedmark/schemas/task.md";
  write(root, path, schema("task", STORAGE.task, [...TASK, "mood: {type: text, nullable: true}"]));
  const text = problems(plan(root, from, to, { take: [path] })).join("\n");
  expect(text).toContain("use --drop task.mood");
  expect(text).toContain("use --value task.effort=<yaml>");
  const settled = plan(root, from, to, { take: [path], drop: ["task.mood"], values: { "task.effort": 2 } });
  expect(problems(settled)).toEqual([]);
  expect(settled.files.find((file) => file.path === "Tasks/Call.md")!.content.toString()).toBe(task("effort: 2\nplace: desk\n")["Tasks/Call.md"]);
  expect(problems(plan(root, from, to, { take: [path], drop: ["task.nope"] })).join()).toContain("task.nope names no field");
});

test("files that swap places or change case are never lost (ME-9)", async () => {
  const from = system();
  write(from, "License", "Old terms.\n");
  const swapped = system({
    version: "0.2.0",
    storage: { person: STORAGE.task, task: STORAGE.person },
    changes: [op("change_storage, note_type: person"), op("change_storage, note_type: task")],
  });
  write(swapped, "LICENSE", "New terms.\n");
  const root = await collection(from, { "People/Ann.md": ANN, "Tasks/Ann.md": "---\nnote_type: task\ntitle: Ann\n---\n" });
  const result = plan(root, from, swapped);
  expect(problems(result)).toEqual([]);
  // A failed write brings the old names back, and a read-only file does not block the update.
  chmodSync(join(root, "Tasks/Ann.md"), 0o444);
  const before = snapshot(root);
  const late = ["late.md", "late.md/x.md"].map((path) => ({ path, content: Buffer.from("late") }));
  expect(() => applyUpdate(root, { ...result, files: [...result.files, ...late] })).toThrow();
  expect(snapshot(root)).toEqual(before);
  applyUpdate(root, result);
  expect(read(root, "Tasks/Ann.md")).toBe(ANN);
  expect(read(root, "People/Ann.md")).toContain("note_type: task");
  expect(readdirSync(root).filter((name) => /license/iu.test(name))).toHaveLength(1);
  expect(read(root, "LICENSE")).toBe("New terms.\n");
});

test("a case-only folder change and a dropped exclusion stop the update", async () => {
  const from = system({ config: 'exclude_paths: ["Archive/**"]\n' });
  const root = await collection(from);
  const cased = system({
    version: "0.2.0",
    config: 'exclude_paths: ["Archive/**"]\n',
    storage: { person: '{folder_pattern: people, note_name_pattern: "{title}"}' },
    changes: [op("change_storage, note_type: person")],
  });
  expect(problems(plan(root, from, cased)).join()).toContain("a path that only changes case is not supported");
  const merged = system({
    version: "0.2.0",
    config: 'exclude_paths: ["Archive/**"]\n',
    storage: { person: STORAGE.task },
    changes: [op("change_storage, note_type: person")],
  });
  write(root, "Tasks/ann.md", "---\nnote_type: task\ntitle: ann\n---\n");
  expect(problems(plan(root, from, merged)).join()).toContain("would differ only in case");
  rmSync(join(root, "Tasks/ann.md"));
  const wider = system({ version: "0.2.0", config: "exclude_paths: []\n", changes: [op("change_collection")] });
  expect(problems(plan(root, from, wider)).join()).toContain("stops excluding Archive/**");
});

test("a changed view stops the update when notes hold generated content (ME-30)", async () => {
  const extensions = (root: string, ...names: string[]) =>
    write(
      root,
      "typedmark.md",
      read(root, "typedmark.md").replace(
        /extensions:.*\n(?: {2}.*\n)*/u,
        `extensions: {${["systems", "queries", "views", ...names].map((name) => `"typedmark:${name}": 0.1.0`).join(", ")}}\n`,
      ),
    );
  const view = (root: string, direction: string) => {
    extensions(root);
    write(
      root,
      ".typedmark/views/all.md",
      `---\nspecification_version: 0.1.0\nview: all\ndescription: All.\nquery:\n  specification_version: 0.1.0\n  note_types: [task]\n  select: [{kind: field, field: title, as: title}]\n  order_by: [{column: title, direction: ${direction}}]\npresentation: {layout: table, fields: [{column: title}]}\n---\n`,
    );
    return root;
  };
  const { HISTORY } = await import("./update-fixture");
  const base = [...HISTORY, op("add_view, view: all")];
  const from = view(system({ history: base }), "asc");
  const to = view(system({ version: "0.2.0", history: [...base, "  - version: 0.2.0", "    changes:", op("change_view, view: all")] }), "desc");
  const root = await collection(from);
  expect(problems(plan(root, from, to))).toEqual([]);
  extensions(root, "expansion", "expressions");
  const descriptor = { id: "due", mode: "manual", state: "materialized", source: { kind: "self_field", field: "title" }, render: { item: "${value}" } };
  write(root, "Tasks/Call.md", `${CALL}\n<!-- typedmark:expansion ${JSON.stringify(descriptor)} -->\nCall\n<!-- /typedmark:expansion -->\n`);
  expect(problems(plan(root, from, to))).toEqual([expect.stringContaining("ME-30")]);
});

test("an interrupted update blocks the next one until it is recovered, and later edits are kept", async () => {
  const from = system(),
    to = second();
  const root = await collection(from);
  const before = snapshot(root);
  const result = plan(root, from, to);
  // The state a killed process leaves: one file placed, the rest still in the work folder.
  const work = join(root, ".typedmark-update");
  const interrupt = () => {
    mkdirSync(work, { recursive: true });
    const { createHash } = require("node:crypto") as typeof import("node:crypto");
    const hash = (content: Buffer) => createHash("sha256").update(content).digest("hex");
    writeFileSync(
      join(work, "journal.json"),
      JSON.stringify({ entries: result.files.map(({ path, content, before: old }) => ({ path, before: old, after: hash(content) })), folders: [] }),
    );
    result.files.forEach(({ path }, index) => writeFileSync(join(work, `${index}.old`), before[path]!));
    writeFileSync(join(root, "Tasks/Call.md"), result.files.find((file) => file.path === "Tasks/Call.md")!.content);
  };
  interrupt();
  expect(problems(plan(root, from, to)).join()).toContain("--recover");
  write(root, "Tasks/Call.md", `${CALL}Edited later.\n`);
  expect(() => recoverFiles(root)).toThrow("Tasks/Call.md");
  expect(read(root, "Tasks/Call.md")).toContain("Edited later.");
  interrupt();
  // A copy that is gone is named, and the other files stay as they are.
  const placed = read(root, "Tasks/Call.md");
  rmSync(join(work, `${result.files.findIndex((file) => file.path === "Tasks/Call.md")}.old`));
  expect(recoverFiles(root)).toEqual({ kept: [], missing: [], lost: ["Tasks/Call.md"] });
  expect(read(root, "Tasks/Call.md")).toBe(placed);
  interrupt();
  recoverFiles(root);
  expect(snapshot(root)).toEqual(before);
  expect(existsSync(work)).toBe(false);
  rmSync(work, { recursive: true, force: true });
});

test("the command plans by default, writes with --write, and exits non-zero while something is unresolved", async () => {
  const from = system(),
    to = second();
  const root = await collection(from);
  const run = (...extra: string[]) => {
    const result = Bun.spawnSync([
      process.execPath,
      resolve(import.meta.dir, "../src/cli.ts"),
      "update",
      root,
      "--from",
      from,
      "--to",
      to,
      "--schemas",
      schemaDirectory,
      ...extra,
    ]);
    return { code: result.exitCode, output: JSON.parse(result.stdout.toString()) };
  };
  const before = snapshot(root);
  expect(run()).toMatchObject({ code: 0, output: { from: "0.1.0", to: "0.2.0", written: false } });
  expect(run("--write", "--keep", ".typedmark\\schemas\\task.md")).toMatchObject({ code: 1, output: { written: false } });
  expect(snapshot(root)).toEqual(before);
  expect(run("--write")).toMatchObject({ code: 0, output: { written: true } });
  expect(read(root, "Tasks/Call.md")).toContain("due_date:");
});
