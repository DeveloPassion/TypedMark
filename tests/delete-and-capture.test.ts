import { afterEach, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { planCapture } from "../src/capture";
import { changeOf } from "../src/change";
import { planDeletion } from "../src/deletion";
import { digest } from "../src/digest";
import type { EditPlan } from "../src/edits";
import { readingOf, validateCollection } from "../src/folder";
import { applyEdit } from "../src/folder-writes";
import { interruption, recoverFiles, WORK } from "../src/journal";
import type { Reading } from "../src/reading";
import { VaultWriter } from "../src/vault-write";
import { config, type Files, LINE, Moving, NOW, schema, WRITTEN } from "./moves-fixture";
import { again, DEVICE, DISKS, recovered, sorted, Vault, withoutWaits } from "./vault-fixture";

/*
 * Both operations on real folders and in a vault: the write that stops at each step, and the commands.
 */

withoutWaits();
const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
const runtime = { instant: () => NOW, uuid: () => "" };
const kinds = (...types: string[]) => ({ allowed_note_types: Object.fromEntries(types.map((type) => [type, {}])) });
const link = { type: "link", format: "note_link" };
const source = {
  kind: "query",
  column: "path",
  query: { specification_version: LINE, note_types: ["task"], select: [{ kind: "path", as: "path" }], order_by: [{ column: "path" }] },
};
const list = (...paths: string[]) =>
  `<!-- typedmark:expansion ${JSON.stringify({ id: "all", mode: "auto", state: "materialized", source, render: { item: "- [[${value}]]" } })} -->\n${paths.map((path) => `- [[${path}]]\n`).join("")}<!-- /typedmark:expansion -->\n`;
const front = (type: string, title: string, more = "") => `---\nnote_type: ${type}\ntitle: ${title}\nupdated_at: 2026-01-01T00:00:00+00:00\n${more}---\n`;
const A = "Tasks/A/A.md";
/** Each task has a folder, and each project names its tasks. */
const FILES: Files = {
  "typedmark.md": config(),
  ".typedmark/schemas/task.md": {
    ...schema(
      "Tasks",
      { project: { ...link, targets: ["project"], nullable: true, relationship_kind: "belongs_to", inverse: "tasks" } },
      { headings: { optional_h2: ["Log"], capture_h2: "Log" } },
    ),
    storage: { folder_pattern: "Tasks", note_name_pattern: "{title}", note_folder: "required" },
    relationships: { belongs_to: kinds("project"), related_to: kinds(), depends_on: kinds() },
  },
  ".typedmark/schemas/project.md": schema(
    "Projects",
    { tasks: { type: "list", items: { ...link, targets: ["task"] }, default_value: [], relationship_kind: "contains", inverse: "project" } },
    { relationships: { belongs_to: kinds(), related_to: kinds(), contains: kinds("task") } },
  ),
  "Projects/P.md": `${front("project", "P", 'tasks: ["[[A]]", "[[B]]"]\n')}See [[A]].\n\n${list(A, "Tasks/B/B.md")}`,
  [A]: `${front("task", "A", 'project: "[[P]]"\n')}## Log\n\n- one\n`,
  "Tasks/B/B.md": `${front("task", "B", 'project: "[[P]]"\n')}`,
  "Tasks/B/photo.png": "a photo",
};
const texts = Object.fromEntries(new Moving(FILES).files);
const PLANS: Record<string, (reading: Reading) => EditPlan> = {
  deletion: (reading) => {
    const { accept } = planDeletion(reading, { path: A, runtime }).left!;
    return planDeletion(reading, { path: A, accept, runtime });
  },
  capture: (reading) => planCapture(reading, { path: A, text: "- two", runtime }),
};
function folder(): string {
  const root = fs.mkdtempSync(join(tmpdir(), "typedmark-delete-"));
  roots.push(root);
  for (const [path, text] of Object.entries(texts)) {
    fs.mkdirSync(dirname(join(root, path)), { recursive: true });
    fs.writeFileSync(join(root, path), text);
  }
  return root;
}
const filesIn = (root: string) =>
  sorted(
    Object.fromEntries(
      fs
        .readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name))
        .map((path) => [path.slice(root.length + 1).replaceAll("\\", "/"), fs.readFileSync(path, "utf8")] as const)
        .filter(([path]) => !path.startsWith(WORK)),
    ),
  );

test("a deletion and a capture change only what they say, and a folder that gets empty goes (ER-35, ER-37)", () => {
  const root = folder();
  expect(validateCollection({ collectionRoot: root, schemaDirectory }).results).toEqual([]);
  const plan = PLANS.capture!(readingOf(root, schemaDirectory));
  applyEdit(root, plan);
  const captured = { ...texts, [A]: texts[A]!.replace("- one\n", "- one\n- two\n").replace("2026-01-01T00:00:00+00:00", WRITTEN) };
  expect(filesIn(root)).toEqual(sorted(captured));
  applyEdit(root, PLANS.deletion!(readingOf(root, schemaDirectory)));
  const { [A]: _, ...others } = captured;
  const project = `${front("project", "P", 'tasks:\n  - "[[B]]"\n').replace("2026-01-01T00:00:00+00:00", WRITTEN)}See [[A]].\n\n${list("Tasks/B/B.md")}`;
  expect(filesIn(root)).toEqual(sorted({ ...others, "Projects/P.md": project }));
  expect([fs.existsSync(join(root, "Tasks/A")), fs.existsSync(join(root, "Tasks"))]).toEqual([false, true]);
  expect(validateCollection({ collectionRoot: root, schemaDirectory }).results).toEqual([]);
  // The folder with another file stays, and that file is on the list.
  const own = "Tasks/B/B.md";
  const first = planDeletion(readingOf(root, schemaDirectory), { path: own, runtime });
  expect(first.leftBehind).toEqual(["Tasks/B/photo.png"]);
  applyEdit(root, planDeletion(readingOf(root, schemaDirectory), { path: own, accept: first.left!.accept, runtime }));
  expect([fs.existsSync(join(root, own)), fs.readdirSync(join(root, "Tasks/B"))]).toEqual([false, ["photo.png"]]);
});

/** Each call that changes the disk fails from the one with this number on, as when the process stops. */
function stopped(at: number, action: () => void): { calls: number; failed: boolean } {
  let calls = 0;
  const names = ["writeFileSync", "renameSync", "mkdirSync", "unlinkSync", "rmdirSync", "chmodSync"] as const;
  const spies = names.map((name) => {
    const real = fs[name] as (...args: unknown[]) => unknown;
    return spyOn(fs, name).mockImplementation(((...args: unknown[]) => {
      if (calls++ >= at) throw new Error("no write");
      return real(...args);
    }) as never);
  });
  try {
    action();
    return { calls, failed: false };
  } catch {
    return { calls, failed: true };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

test.each(Object.keys(PLANS))("a %s in a folder can stop at each write, and the recovery brings every file back (ER-14)", (name) => {
  const whole = folder();
  const { calls } = stopped(Number.POSITIVE_INFINITY, () => applyEdit(whole, PLANS[name]!(readingOf(whole, schemaDirectory))));
  const [before, after] = [sorted(texts), filesIn(whole)];
  const seen = { old: 0, new: 0, recovered: 0 };
  for (let at = 0; at < calls; at++) {
    const root = folder();
    const plan = PLANS[name]!(readingOf(root, schemaDirectory));
    stopped(at, () => applyEdit(root, plan));
    if (interruption(root)) {
      expect(planDeletion(readingOf(root, schemaDirectory), { path: A }).unresolved.map(({ rule }) => rule)).toEqual(["ER-14"]);
      expect(recoverFiles(root)).toMatchObject({ kept: [], missing: [], lost: [] });
      seen.recovered++;
    }
    const files = filesIn(root);
    const isNew = files[A] !== before[A];
    expect({ at, files }).toEqual({ at, files: isNew ? after : before });
    seen[isNew ? "new" : "old"]++;
  }
  expect([calls > 8, seen.old > 5, seen.recovered > 3]).toEqual([true, true, true]);
});

test.each(Object.keys(PLANS).flatMap((name) => Object.keys(DISKS).map((disk) => [name, disk] as const)))(
  "a %s in a vault on %s can stop at each call, and all is old or all is new (ER-14)",
  async (name, disk) => {
    const moving = new Moving(FILES);
    const plan = PLANS[name]!(moving.reading());
    const change = changeOf(moving.reading(), plan);
    const start = new Vault(texts, DISKS[disk as keyof typeof DISKS]);
    const whole = start.copy();
    expect(await new VaultWriter(whole, DEVICE).write(change, plan.state)).toEqual({ kind: "written" });
    moving.apply(plan);
    const [before, after] = [sorted(texts), sorted(Object.fromEntries(moving.files))];
    expect(whole.files()).toEqual(after);
    // A vault has no call that removes a folder of a person, so an empty one stays, as after a move.
    expect(whole.folders()).toContain("Tasks/A");
    const seen = { old: 0, new: 0 };
    for (let at = 0; at < whole.calls; at++) {
      const vault = start.copy();
      vault.stop = { at };
      await new VaultWriter(vault, DEVICE).write(change, plan.state);
      const left = again(vault);
      const recovery = await recovered(left);
      const files = left.files();
      const isNew = files[A] !== before[A];
      expect({ at, recovery: recovery && { ...recovery, half: [] }, files }).toEqual({
        at,
        recovery: recovery && { half: [], edited: [], taken: [], missing: [], lost: [] },
        files: isNew ? after : before,
      });
      seen[isNew ? "new" : "old"]++;
    }
    expect([seen.old > 20, seen.new > 2]).toEqual([true, true]);
  },
);

test("a vault writer takes the note away with the call of the host, and refuses a note that changed (ER-14)", async () => {
  const moving = new Moving(FILES);
  const plan = PLANS.deletion!(moving.reading());
  const change = changeOf(moving.reading(), plan);
  const vault = new Vault(texts);
  const calls: string[] = [];
  vault.before = (_, name, path) => void (name === "remove" && calls.push(path));
  expect(await new VaultWriter(vault, DEVICE).write(change, plan.state)).toEqual({ kind: "written" });
  expect(calls.filter((path) => path.endsWith(".gone"))).toHaveLength(1);
  const other = new Vault({ ...texts, [A]: `${texts[A]}more\n` });
  expect(await new VaultWriter(other, DEVICE).write(change, plan.state)).toMatchObject({ kind: "refused", reason: { rule_id: "ER-14" } });
  expect(other.get(A)).toEndWith("more\n");
});

test("a note that changes between the plan and the write stays (ER-14)", () => {
  for (const name of Object.keys(PLANS)) {
    const root = folder();
    const plan = PLANS[name]!(readingOf(root, schemaDirectory));
    fs.appendFileSync(join(root, A), "more\n");
    expect(() => applyEdit(root, plan)).toThrow(/changed after the plan/u);
    expect(filesIn(root)).toEqual(sorted({ ...texts, [A]: `${texts[A]}more\n` }));
  }
});

const run = (root: string, command: string, ...args: string[]) => {
  const { stdout, stderr, status } = spawnSync(
    process.execPath,
    [resolve(import.meta.dir, "../src/cli.ts"), command, root, ...args, "--schemas", schemaDirectory],
    { encoding: "utf8" },
  );
  return { status, stderr: stderr.trim(), answer: stdout ? JSON.parse(stdout) : undefined };
};

test("delete shows the list, and removes the note when the caller gives its name back (ER-38)", () => {
  const root = folder();
  const seen = digest(fs.readFileSync(join(root, A)));
  const links = [{ path: "Projects/P.md", link: "[[A]]", line: 7, after: null }];
  const first = run(root, "delete", A, "--digest", seen);
  expect(first).toMatchObject({
    status: 1,
    answer: { left: { links, nowReach: [] }, leftBehind: [], unresolved: [{ rule: "ER-38" }], files: [], removed: [], written: false },
  });
  expect(run(root, "delete", A, "--write")).toMatchObject({ status: 1, answer: { written: false } });
  const { accept } = first.answer.left;
  expect(run(root, "delete", A, "--accept", accept)).toMatchObject({
    status: 0,
    answer: { unresolved: [], removed: [A], files: ["Projects/P.md"], findings: [], written: false },
  });
  expect(filesIn(root)).toEqual(sorted(texts));
  fs.appendFileSync(join(root, "Projects/P.md"), "[[A]]\n");
  expect(run(root, "delete", A, "--accept", accept, "--write")).toMatchObject({ status: 1, answer: { unresolved: [{ rule: "ER-38" }], written: false } });
  const next = run(root, "delete", A).answer.left.accept;
  expect(run(root, "delete", A, "--accept", next, "--write")).toMatchObject({ status: 0, answer: { unresolved: [], removed: [A], written: true } });
  expect(fs.existsSync(join(root, A))).toBe(false);
  expect(run(root, "delete", A)).toMatchObject({ status: 1, answer: { unresolved: [{ rule: "ER-14" }] } });
}, 60_000);

test("capture takes a text or a file, and shows the plan before it writes (RHT-303)", () => {
  const root = folder();
  const diff = [{ path: A, parts: [{ line: 4 }, { line: 10, old: [], new: ["- two"] }] }];
  expect(run(root, "capture", A, "--text", "- two")).toMatchObject({ status: 0, answer: { unresolved: [], files: [A], diff, findings: [], written: false } });
  expect(filesIn(root)).toEqual(sorted(texts));
  // A folder of its own, because other runs of this test use the same temporary folder.
  const beside = fs.mkdtempSync(join(tmpdir(), "typedmark-text-"));
  roots.push(beside);
  const file = join(beside, "text.txt");
  fs.writeFileSync(file, "\ufeff- two\r\n- three\r\n");
  expect(run(root, "capture", A, "--file", file, "--write")).toMatchObject({ status: 0, answer: { written: true } });
  fs.rmSync(file);
  expect(fs.readFileSync(join(root, A), "utf8")).toEndWith("## Log\n\n- one\n- two\n- three\n");
  expect(run(root, "capture", A, "--text", "x", "--heading", "New")).toMatchObject({
    status: 1,
    answer: { unresolved: [{ rule: "ER-42" }], files: [], diff: [] },
  });
  expect(run(root, "capture", A, "--text", "x", "--heading", "New", "--add-heading", "--write")).toMatchObject({ status: 0, answer: { written: true } });
  expect(fs.readFileSync(join(root, A), "utf8")).toEndWith("- three\n\n## New\n\nx\n");
  for (const [args, message] of [
    [[], "Give --text with the text, or --file with a file that has it"],
    [["--text", "x", "--file", file], "Give --text or --file, and not both"],
    [["--text", "x", "--add-heading"], "--add-heading needs --heading with the text of the new heading"],
  ] as const)
    expect(run(root, "capture", A, ...args)).toMatchObject({ status: 2, stderr: message });
  expect(run(root, "capture", A, "--file", join(root, "none.md"))).toMatchObject({ status: 1, stderr: expect.stringMatching(/^[^\n]*none\.md[^\n]*$/u) });
}, 60_000);
