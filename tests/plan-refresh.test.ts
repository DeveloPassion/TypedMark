import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { findingsOfEdit } from "../src/added-findings";
import { changeOf } from "../src/change";
import { diffOf } from "../src/diff";
import { planEdit } from "../src/edits";
import { digest } from "../src/digest";
import { readingOf, validateCollection } from "../src/folder";
import { applyEdit } from "../src/folder-writes";
import { planItemStatus } from "../src/item-status";
import { planMove } from "../src/moves";
import { planRefresh, type RefreshRequest } from "../src/plan-refresh";
import { planRepair } from "../src/repair";
import { VaultWriter } from "../src/vault-write";
import { DEVICE, Vault } from "./vault-fixture";

const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const contracts =
  '{"typedmark:items": 0.1.0, "typedmark:queries": 0.1.0, "typedmark:views": 0.1.0, "typedmark:expansion": 0.1.0, "typedmark:expressions": 0.1.0}';
const OPEN = {
  kind: "query",
  query: {
    specification_version: "0.5.0",
    note_types: ["note"],
    rows: "items",
    where: { kind: "item", property: "checked", operator: "equals", value: false },
    select: [{ kind: "item", property: "text", as: "text" }],
    order_by: [{ column: "text" }],
  },
  column: "text",
};
const field = (name: string, note?: string) => (note ? { kind: "note_field", note, field: name } : { kind: "self_field", field: name });
/** An expansion with a text between its markers. */
function region(source: object, text: string, { end = "\n", ...extra }: Record<string, unknown> & { end?: string } = {}) {
  const descriptor = { id: "own", mode: "auto", state: "materialized", source, render: { item: "${value}" }, ...extra };
  return `<!-- typedmark:expansion ${JSON.stringify(descriptor)} -->${end}${text ? `${text.replaceAll("\n", end)}${end}` : ""}<!-- /typedmark:expansion -->${end}`;
}
function collection(files: Record<string, string | Uint8Array>) {
  const root = mkdtempSync(join(tmpdir(), "typedmark-plan-refresh-"));
  roots.push(root);
  const all = {
    "typedmark.md": `---\nspecification_version: 0.5.0\nname: refresh\ndescription: Refresh.\nextensions: ${contracts}\n---\n`,
    ".typedmark/schemas/note.md":
      "---\nspecification_version: 0.5.0\ndescription: A note.\nstorage: {folder_pattern: Notes}\nfrontmatter: {summary: {type: text, nullable: true}, updated_at: {type: datetime, nullable: true}}\n---\n",
    ...files,
  };
  for (const [path, content] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}
const note = (body: string, more = "") => `---\nnote_type: note\nupdated_at: 2020-01-01T00:00:00Z\n${more}---\n${body}`;
const read = (root: string, path: string) => readFileSync(join(root, path), "utf8");
const plan = (root: string, request?: RefreshRequest) => planRefresh(readingOf(root, schemaDirectory), request);
const drifts = (root: string) =>
  validateCollection({ collectionRoot: root, schemaDirectory }).results.flatMap(({ code, path, expansion }) =>
    code === "expansion_drift" ? [`${path} ${expansion}`] : [],
  );
const paths = (planned: ReturnType<typeof plan>) => planned.files.map(({ path }) => path);

test("a list of open items that a person made outdated comes back, and a change of an item takes it along again (RHT-156, ER-44)", () => {
  const list = region(OPEN, "Call Ana");
  const [items, lists] = ["Notes/Items.md", "Notes/List.md"];
  const root = collection({ [items]: note("- [ ] Call Ana\n- [ ] Call Ben\n"), [lists]: note(`Before.\n\n${list}\nAfter.  \n`) });
  expect(drifts(root)).toEqual([`${lists} own`]);
  // The repair of everything leaves it, because the text between the markers would be lost.
  const repair = planRepair(readingOf(root, schemaDirectory), { rules: ["RHT-164"] });
  expect([repair.repairs, repair.edit.files]).toEqual([[], []]);

  const text = read(root, lists);
  const reading = readingOf(root, schemaDirectory);
  const planned = planRefresh(reading, { path: "List", expansion: "own" });
  expect(planned).toMatchObject({ refreshed: [{ path: lists, expansions: ["own"] }], notEvaluated: [], unresolved: [], completed: [] });
  expect(findingsOfEdit(reading, "", planned)).toEqual([]);
  applyEdit(root, planned);
  // Every other line, and the time, stay (MN-303).
  expect(read(root, lists)).toBe(text.replace("-->\nCall Ana\n", "-->\nCall Ana\nCall Ben\n"));
  expect(drifts(root)).toEqual([]);
  expect(plan(root)).toMatchObject({ files: [], refreshed: [], notEvaluated: [], unresolved: [] });

  const ticked = planItemStatus(readingOf(root, schemaDirectory), { path: items, digest: digest(readFileSync(join(root, items))), line: 5, checked: true });
  expect(ticked.refreshed).toEqual([{ path: lists, expansions: ["own"] }]);
});

test("the difference shows the text of a person that the refresh removes (RHT-160)", () => {
  const root = collection({ "Notes/A.md": note(region(field("summary"), "New\nMy own line"), "summary: New\n") });
  const reading = readingOf(root, schemaDirectory);
  const [change] = diffOf(reading, planRefresh(reading), "Notes/A.md");
  expect(change!.path).toBe("Notes/A.md");
  expect(JSON.stringify(change)).toContain("My own line");
});

test("a request names one expansion, a note, or the collection, and manual ones are in it (RHT-156)", () => {
  const two = (value: string) =>
    note(region(field("summary"), "Old", { id: "one" }) + region(field("summary"), "Old", { id: "two", mode: "manual" }), `summary: ${value}\n`);
  const root = collection({ "Notes/A.md": two("A"), "Notes/B.md": two("B") });
  expect(plan(root, { path: "Notes/A.md", expansion: "two" }).refreshed).toEqual([{ path: "Notes/A.md", expansions: ["two"] }]);
  expect(plan(root, { path: "Notes/A" }).refreshed).toEqual([{ path: "Notes/A.md", expansions: ["one", "two"] }]);
  const all = plan(root);
  expect(all.refreshed.map(({ path }) => path)).toEqual(["Notes/A.md", "Notes/B.md"]);
  applyEdit(root, all);
  expect(drifts(root)).toEqual([]);
  expect(() => plan(root, { expansion: "one" })).toThrow("which note");
  expect(() => plan(root, { path: "Nobody" })).toThrow("no note");
  expect(() => plan(root, { path: "Notes/A.md", expansion: "three" })).toThrow('no expansion "three"');
});

test("an expansion that gets its text once stays, also when it is named (RHT-158)", () => {
  const body = region(field("summary"), "Mine", { id: "one", mode: "once" }) + region(field("summary"), "Mine", { id: "two", mode: "once_and_eject" });
  const root = collection({ "Notes/A.md": note(body, "summary: New\n") });
  expect(plan(root)).toMatchObject({ files: [], refreshed: [], unresolved: [] });
  expect(plan(root, { path: "Notes/A.md" })).toMatchObject({ files: [], refreshed: [], unresolved: [] });
  for (const [expansion, mode] of [
    ["one", "once"],
    ["two", "once_and_eject"],
  ])
    expect(plan(root, { path: "Notes/A.md", expansion }).unresolved).toEqual([{ rule: "RHT-158", message: expect.stringContaining(`the mode ${mode}`) }]);
});

test("a list that reads another list is current too, and so is an auto one that the refresh makes stale (ER-47)", () => {
  // The items in the region of A are items of A, which B shows, and C shows those of B.
  const items = (path: string) => ({ ...OPEN, query: { ...OPEN.query, where: { kind: "path", operator: "equals", value: path } } });
  const checklist = { render: { item: "- [ ] ${value}" } };
  const files = {
    "Notes/A.md": note(region(field("summary"), "- [ ] Old", checklist), "summary: New\n"),
    "Notes/B.md": note(region(items("Notes/A.md"), "- [ ] Old", checklist)),
    "Notes/C.md": note(region(items("Notes/B.md"), "- [ ] Old", checklist)),
    "Notes/D.md": note(region(items("Notes/B.md"), "- [ ] Old", { ...checklist, mode: "manual" })),
  };
  const root = collection(files);
  expect(drifts(root)).toEqual(["Notes/A.md own"]);
  const one = plan(root, { path: "Notes/A.md" });
  expect(one.refreshed.map(({ path }) => path)).toEqual(["Notes/A.md", "Notes/B.md", "Notes/C.md"]);
  // The manual one that nobody asked for is out of date now, and the caller hears it.
  expect(findingsOfEdit(readingOf(root, schemaDirectory), "", one)?.map(({ path, rule }) => [path, rule])).toEqual([["Notes/D.md", "RHT-164"]]);
  applyEdit(root, plan(root));
  expect(drifts(root)).toEqual([]);
  expect(read(root, "Notes/D.md")).toContain("- [ ] New");
});

test("a chain that is longer than the limit goes on with the next refresh, and is not called a loop", () => {
  const items = (path: string) => ({ ...OPEN, query: { ...OPEN.query, where: { kind: "path", operator: "equals", value: path } } });
  const files = Object.fromEntries(
    Array.from({ length: 45 }, (_, index) => {
      const shown = region(index ? items(`Notes/L${index - 1}.md`) : field("summary"), `- [ ] Old ${index}`, { render: { item: "- [ ] ${value}" } });
      return [`Notes/L${index}.md`, note(shown, "summary: New\n")];
    }),
  );
  const root = collection(files);
  const first = plan(root);
  expect(first.notEvaluated.length).toBeGreaterThan(0);
  expect(first.refreshed.length + first.notEvaluated.length).toBe(45);
  for (const { reason } of first.notEvaluated) expect(reason).toEndWith("In a chain, the next refresh goes on");
  applyEdit(root, first);
  const second = plan(root);
  expect([second.refreshed.length, second.notEvaluated]).toEqual([first.notEvaluated.length, []]);
  applyEdit(root, second);
  expect(drifts(root)).toEqual([]);
});

test("one that was out of date before stays when nobody asks for it (ER-47)", () => {
  const root = collection({
    "Notes/A.md": note(region(field("summary"), "Old"), "summary: New\n"),
    "Notes/B.md": note(region(field("summary", "[[A]]"), "Mine")),
  });
  expect(paths(plan(root, { path: "Notes/A.md" }))).toEqual(["Notes/A.md"]);
  expect(paths(plan(root))).toEqual(["Notes/A.md", "Notes/B.md"]);
});

test("one without a text that can be written is named with its reason, and the others are done (RHT-163, RHT-109)", () => {
  const files = {
    "Notes/A.md": note(region(field("summary"), "Old", { end: "\r\n" }), "summary: New\n"),
    "Notes/Broken.md": note(region(field("summary"), "Old"), 'summary: "<!-- /typedmark:expansion -->"\n'),
    "Notes/Gone.md": note(region(field("summary", "[[Nobody]]"), "Old", { id: "gone" })),
    "Notes/Pending.md": note(region(field("summary"), "", { state: "pending" })),
    "Notes/Self.md": note(
      region({ ...OPEN, query: { ...OPEN.query, where: { kind: "path", operator: "equals", value: "Notes/Self.md" } } }, "", {
        render: { item: "- [ ] ${value}+" },
      }) + "- [ ] One\n",
    ),
  };
  const root = collection(files);
  const planned = plan(root);
  expect(planned.unresolved).toEqual([]);
  expect(planned.refreshed).toEqual([{ path: "Notes/A.md", expansions: ["own"] }]);
  const reasons = Object.fromEntries(planned.notEvaluated.map(({ path, expansion, reason }) => [`${path} ${expansion}`, reason]));
  expect(reasons).toEqual({
    "Notes/Broken.md own": expect.stringContaining("markers"),
    "Notes/Gone.md gone": expect.any(String),
    "Notes/Pending.md own": expect.stringContaining("pending"),
    "Notes/Self.md own": expect.stringContaining("It can read its own text"),
  });
  expect(plan(root, { path: "Notes/Gone.md", expansion: "gone" }).notEvaluated).toHaveLength(1);
  applyEdit(root, planned);
  expect(read(root, "Notes/A.md")).toContain("-->\r\nNew\r\n<!--");
});

test("a note that is not UTF-8 keeps its bytes (ER-14)", () => {
  const bytes = Buffer.concat([Buffer.from(note(region(field("summary"), "Old"), "summary: New\n")), Buffer.from([0xff, 0x0a])]);
  const root = collection({ "Notes/A.md": bytes, "Notes/B.md": note(region(field("summary"), "Old"), "summary: New\n") });
  const planned = plan(root);
  expect(paths(planned)).toEqual(["Notes/B.md"]);
  // The finding of the note itself says why.
  const { results } = validateCollection({ collectionRoot: root, schemaDirectory });
  expect(results.find(({ path }) => path === "Notes/A.md")).toMatchObject({ rule_id: "FND-28" });
  for (const expansion of [undefined, "own"])
    expect(plan(root, { path: "Notes/A.md", expansion }).unresolved).toEqual([{ rule: "ER-14", message: expect.stringContaining("cannot be read") }]);
});

test("the plan stops when the collection changed, or when another write is not at its end (ER-14)", () => {
  const root = collection({ "Notes/A.md": note(region(field("summary"), "Old"), "summary: New\n") });
  const planned = plan(root);
  writeFileSync(join(root, "Notes/B.md"), note(""));
  expect(() => applyEdit(root, planned)).toThrow("changed after the plan");
  expect(planRefresh({ ...readingOf(root, schemaDirectory), interrupted: "A write was interrupted" })).toMatchObject({
    files: [],
    unresolved: [{ rule: "ER-14", message: "A write was interrupted" }],
  });
});

test("a move in a view refreshes what an edit with the same value refreshes, and leaves the same (ER-47, CM-577)", () => {
  const loop = { ...OPEN, query: { ...OPEN.query, where: { kind: "item", property: "text", operator: "regex", value: ".*x.*" } } };
  const board = `---
specification_version: 0.5.0
view: board
description: Notes by summary.
query: {specification_version: 0.5.0, note_types: [note], select: [{kind: path, as: path}, {kind: field, field: summary, as: summary}]}
presentation: {layout: board, fields: [{column: path}], board: {column: summary, columns: [{value: One}, {value: xTwo}], writable: true}}
---
`;
  const root = collection({
    ".typedmark/views/board.md": board,
    "Notes/A.md": note(region(field("summary"), "One"), "summary: One\n"),
    "Notes/B.md": note(
      region(field("summary", "[[A]]"), "One") +
        region(field("summary", "[[A]]"), "Mine", { id: "old" }) +
        region(field("summary", "[[A]]"), "One", { id: "hand", mode: "manual" }),
    ),
    // Its text has one more item with each round, from the moment that A has an x in its item.
    "Notes/C.md": note(
      region(field("summary", "[[A]]"), "- [ ] One", { id: "item", render: { item: "- [ ] ${value}" } }) +
        region(loop, "", { id: "loop", render: { item: "- [ ] ${value}+" } }),
    ),
  });
  expect(drifts(root)).toEqual(["Notes/B.md old"]);
  const reading = readingOf(root, schemaDirectory);
  const runtime = { instant: () => "2027-01-02T03:04:05Z", uuid: () => "" };
  const move = planMove(reading, {
    view: "board",
    path: "Notes/A.md",
    digest: digest(readFileSync(join(root, "Notes/A.md"))),
    move: { to: "column", value: "xTwo" },
    runtime,
  });
  const { undo, ...rest } = move;
  expect(rest).toEqual(planEdit(reading, { path: "Notes/A.md", set: { summary: "xTwo" }, runtime }));
  expect(move.unresolved).toEqual([]);
  expect(move.refreshed).toEqual([
    { path: "Notes/A.md", expansions: ["own"] },
    { path: "Notes/B.md", expansions: ["own"] },
    { path: "Notes/C.md", expansions: ["item"] },
  ]);
  expect(move.notEvaluated).toEqual([{ path: "Notes/C.md", expansion: "loop", reason: expect.stringContaining("It can read its own text") }]);
  applyEdit(root, move);
  expect(drifts(root)).toEqual(["Notes/B.md hand", "Notes/B.md old", "Notes/C.md loop"]);
  // The undo of a move is an edit, so the expansions go back with it.
  applyEdit(root, planEdit(readingOf(root, schemaDirectory), { ...undo!, runtime }));
  expect(drifts(root)).toEqual(["Notes/B.md old"]);
});

test("a vault gets the refresh as one write", async () => {
  const text = note(region(field("summary"), "Mine"), "summary: New\n");
  const root = collection({ "Notes/A.md": text });
  const reading = readingOf(root, schemaDirectory);
  const planned = planRefresh(reading, { path: "A" });
  const files = Object.fromEntries(["typedmark.md", ".typedmark/schemas/note.md", "Notes/A.md"].map((path) => [path, read(root, path)]));
  const vault = new Vault(files);
  expect(await new VaultWriter(vault, DEVICE).write(changeOf(reading, planned), planned.state)).toMatchObject({ kind: "written" });
  expect(vault.get("Notes/A.md")).toBe(text.replace("Mine", "New"));
});

test("the command shows each text that goes away, however long all of them are", () => {
  const own = (index: number) => `Mine ${index} ${"word ".repeat(2_000)}`.trim();
  const files = Array.from({ length: 6 }, (_, index) => [`Notes/N${index}.md`, note(region(field("summary"), own(index)), "summary: New\n")] as const);
  const root = collection(Object.fromEntries(files));
  const { stdout } = spawnSync(process.execPath, [resolve(import.meta.dir, "../src/cli.ts"), "refresh", root, "--schemas", schemaDirectory]);
  const { diff } = JSON.parse(stdout.toString()) as { diff: Array<{ parts?: Array<{ old: string[] }> }> };
  expect(diff.map(({ parts }) => parts?.flatMap(({ old }) => old))).toEqual(files.map((_, index) => [own(index)]));
});

test("the command shows the difference, and writes only with --write", () => {
  const root = collection({ "Notes/A.md": note(region(field("summary"), "Mine"), "summary: New\n") });
  const text = read(root, "Notes/A.md");
  const run = (...args: string[]) => {
    const { stdout, stderr, status } = spawnSync(process.execPath, [
      resolve(import.meta.dir, "../src/cli.ts"),
      "refresh",
      root,
      "--schemas",
      schemaDirectory,
      ...args,
    ]);
    return { status, stderr: stderr.toString(), answer: stdout.length ? JSON.parse(stdout.toString()) : undefined };
  };
  const shown = run("--note", "A", "--expansion", "own");
  expect(shown).toMatchObject({ status: 0, answer: { files: ["Notes/A.md"], findings: [], written: false } });
  expect(JSON.stringify(shown.answer.diff)).toContain("Mine");
  expect(read(root, "Notes/A.md")).toBe(text);
  expect(run("--expansion", "own")).toMatchObject({ status: 1, stderr: expect.stringContaining("which note") });
  // With its error text, so that a failure says why.
  expect(run("--write")).toMatchObject({ status: 0, stderr: "", answer: { refreshed: [{ path: "Notes/A.md", expansions: ["own"] }], written: true } });
  expect(read(root, "Notes/A.md")).toBe(text.replace("Mine", "New"));
  expect(run("--write")).toMatchObject({ status: 0, stderr: "", answer: { files: [], refreshed: [], written: false } });
});
