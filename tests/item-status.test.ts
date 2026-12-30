import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { digest } from "../src/digest";
import { planEdit } from "../src/edits";
import { readingOf, validateCollection } from "../src/folder";
import { viewInFolder } from "../src/folder-view";
import { applyEdit } from "../src/folder-writes";
import { CHANGED_ITEM, type ItemStatusRequest, planItemStatus } from "../src/item-status";
import { changeOf } from "../src/change";
import { VaultWriter } from "../src/vault-write";
import { DEVICE, Vault } from "./vault-fixture";

const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const NOW = "2027-01-02T03:04:05Z";
const contracts =
  '{"typedmark:items": 0.1.0, "typedmark:queries": 0.1.0, "typedmark:views": 0.1.0, "typedmark:expansion": 0.1.0, "typedmark:expressions": 0.1.0}';
const query = `
  specification_version: 0.5.0
  note_types: [day]
  rows: items
  select: [{kind: item, property: checked, as: done}, {kind: item, property: status, as: status}, {kind: item, property: text, as: text}]
  order_by: [{column: text}]`;
const view = (id: string, presentation: string) =>
  `---\nspecification_version: 0.5.0\nview: ${id}\ndescription: Items.\nquery:${query}\npresentation: ${presentation}\n---\n`;
const FIELDS = "[{column: done, writable: true}, {column: status, writable: true}, {column: text, writable: false}]";
function write(root: string, path: string, text: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}
function collection(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "typedmark-item-"));
  roots.push(root);
  const all = {
    "typedmark.md": `---\nspecification_version: 0.5.0\nname: days\ndescription: Days.\nextensions: ${contracts}\n---\n`,
    ".typedmark/schemas/day.md": "---\nspecification_version: 0.5.0\ndescription: A day.\nstorage: {folder_pattern: Days}\n---\n",
    ".typedmark/views/items.md": view("items", `{layout: table, fields: ${FIELDS}}`),
    ".typedmark/views/cards.md": view("cards", "{layout: cards, fields: [{column: text}]}"),
    ...files,
  };
  for (const [path, text] of Object.entries(all)) write(root, path, text);
  return root;
}
const read = (root: string, path: string) => readFileSync(join(root, path), "utf8");
const DAY = "Days/One.md";
const day = (body: string) => `---\nnote_type: day\nupdated_at: 2026-01-01T00:00:00Z\n---\n${body}`;
const planned = (root: string, request: Partial<ItemStatusRequest>) => {
  const path = request.path ?? DAY;
  return planItemStatus(readingOf(root, schemaDirectory), {
    path,
    digest: request.digest ?? digest(readFileSync(join(root, path))),
    line: 5,
    ...("status" in request ? {} : { checked: true }),
    runtime: { instant: () => NOW, uuid: () => "" },
    ...request,
  });
};

test("an item changes at each place that a list has, and nothing else in the body does (ITM-20)", () => {
  for (const [body, line, after] of [
    ["> 1. [ ] a [ ] b  \n", 5, "> 1. [x] a [ ] b  \n"],
    ["Text [ ]\r\n\r\n  *\t[ ]\r\n  + [ ] two\r\n", 7, "Text [ ]\r\n\r\n  *\t[x]\r\n  + [ ] two\r\n"],
    ["- a\n  1) [ ] two\n- [ ] three\n", 6, "- a\n  1) [x] two\n- [ ] three\n"],
    ["- [\u{1f7e1}] one\n", 5, "- [\u{1f7e1}] one\n"],
  ] as const) {
    const root = collection({ [DAY]: day(body) });
    const plan = planned(root, { line });
    expect(plan.unresolved).toEqual([]);
    if (body === after) {
      // It counts as checked, so there is nothing to write, and no new time.
      expect([plan.files, plan.completed]).toEqual([[], []]);
      continue;
    }
    applyEdit(root, plan);
    expect(read(root, DAY)).toBe(day(after).replace("2026-01-01T00:00:00Z", "2027-01-02T03:04:05+00:00"));
  }
  const root = collection({ [DAY]: day("- [\u{1f7e1}] one\n") });
  applyEdit(root, planned(root, { status: "\u{1f7e2}" }));
  expect(read(root, DAY)).toContain("- [\u{1f7e2}] one\n");
  applyEdit(root, planned(root, { checked: false }));
  expect(read(root, DAY)).toContain("- [ ] one\n");
});

test("a refusal names its rule, and one because of another text has its own (ITM-20, ITM-22, RHT-160)", () => {
  const source = '{"kind":"self_field","field":"note_type"}';
  const region = (id: string, mode: string) =>
    `<!-- typedmark:expansion {"id":"${id}","mode":"${mode}","state":"materialized","source":${source},"render":{"item":"- [ ] \${value}"}} -->\n- [ ] day\n<!-- /typedmark:expansion -->\n`;
  const root = collection({ [DAY]: day(`- [ ] one\n\n\`\`\`\n- [ ] code\n\`\`\`\n${region("a", "manual")}${region("b", "once")}`) });
  const rules = (request: Partial<ItemStatusRequest>) => planned(root, request).unresolved.map(({ rule }) => rule);
  for (const status of ["", "xx", "[", "]", "\\", "`", "\n", "\r", "\ud83d", "\u23f8\ufe0f"]) expect([status, rules({ status })]).toEqual([status, ["ITM-20"]]);
  expect(rules({ status: "x", checked: true })).toEqual(["ITM-24"]);
  expect(rules({ status: undefined })).toEqual(["ITM-24"]);
  // In a code block, on another line, in a file that is gone or has another text.
  for (const request of [{ line: 8 }, { line: 6 }, { line: 4 }, { line: 99 }, { path: "Days/Two.md", digest: "" }, { digest: digest(new Uint8Array()) }])
    expect(rules(request)).toEqual([CHANGED_ITEM]);
  const said = (request: Partial<ItemStatusRequest>) => planned(root, request).unresolved.map(({ message }) => message);
  expect(said({ digest: digest(new Uint8Array()) })).toEqual(["Days/One.md changed since it was read. Read it or make the view again"]);
  expect(said({ path: "Days/Two.md", digest: "" })).toEqual(["Days/Two.md is not a note in the collection"]);
  expect(rules({ path: ".typedmark/schemas/day.md" })).toEqual([CHANGED_ITEM]);
  expect(rules({ line: 11 })).toEqual(["RHT-160"]);
  expect(rules({ line: 14 })).toEqual([]);
});

test("an interrupted write and a broken configuration come before the reasons of the note (ER-14, CM-537, FND-92)", () => {
  const unusable = (change: (root: string) => void) => {
    const root = collection({ [DAY]: day("- [x] one\n") });
    const seen = digest(readFileSync(join(root, DAY)));
    change(root);
    const reading = readingOf(root, schemaDirectory);
    const edit = planEdit(reading, { path: DAY, set: { note_type: "day" } });
    // Nothing to do, an old digest, and a note that is not there.
    for (const request of [{ digest: seen }, { digest: digest(new Uint8Array()) }, { digest: seen, path: "Days/None.md" }]) {
      const plan = planItemStatus(reading, { path: DAY, line: 5, checked: true, ...request });
      expect([plan.unresolved, plan.files]).toEqual([edit.unresolved, []]);
    }
    return edit.unresolved.map(({ rule }) => rule);
  };
  expect(unusable((root) => write(root, ".typedmark-update/journal.json", "{}"))).toEqual(["ER-14"]);
  expect(unusable((root) => write(root, "typedmark.md", "---\nname: [\n---\n"))).toEqual(["CM-537"]);
  expect(unusable((root) => write(root, "typedmark.md", read(root, "typedmark.md").replace("0.5.0", "0.9.0")))).toEqual(["FND-92"]);
});

test("the row of a copy in an expansion that is written again is read-only (RHT-160)", () => {
  const region = (id: string, mode: string) =>
    `<!-- typedmark:expansion {"id":"${id}","mode":"${mode}","state":"materialized","source":{"kind":"self_field","field":"note_type"},"render":{"item":"- [ ] \${value}"}} -->\n- [ ] day\n<!-- /typedmark:expansion -->\n`;
  const root = collection({ [DAY]: day(`- [ ] a\n\n${region("a", "manual")}${region("b", "once")}${region("c", "auto")}\n- [ ] z\n`) });
  const { rows } = viewInFolder(root, schemaDirectory, "items");
  expect(rows!.map(({ line, read_only }) => [line, read_only]).sort(([one], [other]) => Number(one) - Number(other))).toEqual([
    [5, undefined],
    [8, true],
    [11, undefined],
    [14, true],
    [17, undefined],
  ]);
  // The view and the writer say the same about each row.
  for (const { path, line, digest, read_only } of rows!)
    expect([line, planned(root, { path, line, digest }).unresolved.map(({ rule }) => rule)]).toEqual([line, read_only ? ["RHT-160"] : []]);
});

test("a view says which columns a person may change, and names the item of each row (CM-626, ITM-21)", () => {
  const root = collection({ [DAY]: day("- [ ] b\n- [ ] a\n"), "Days/Two.md": day("- [ ] c\n") });
  expect(validateCollection({ collectionRoot: root, schemaDirectory }).valid).toBe(true);
  const shown = viewInFolder(root, schemaDirectory, "items");
  expect(shown.fields).toEqual([
    { column: "done", label: "done", writable: "checked" },
    { column: "status", label: "status", writable: "status" },
    { column: "text", label: "text" },
  ]);
  const own = digest(readFileSync(join(root, DAY)));
  expect(shown.rows!.map(({ path, line, digest }) => [path, line, digest])).toEqual([
    [DAY, 6, own],
    [DAY, 5, own],
    ["Days/Two.md", 5, digest(readFileSync(join(root, "Days/Two.md")))],
  ]);
  const { path, line, digest: seen } = shown.rows![0]!;
  applyEdit(root, planItemStatus(readingOf(root, schemaDirectory), { path, line: line!, digest: seen!, checked: true }));
  expect(read(root, DAY)).toEndWith("- [ ] b\n- [x] a\n");
  // The rows are from before this write, so the next change needs new ones.
  const again = planItemStatus(readingOf(root, schemaDirectory), { path, line: 5, digest: seen!, checked: true });
  expect(again.unresolved.map(({ rule }) => rule)).toEqual([CHANGED_ITEM]);
  expect(viewInFolder(root, schemaDirectory, "cards").fields).toEqual([{ column: "text", label: "text" }]);
});

test("another program that writes between the plan and the write stops it (ITM-22, ER-14)", async () => {
  const root = collection({ [DAY]: day("- [ ] one\n") });
  const plan = planned(root, {});
  write(root, DAY, day("- [ ] new\n- [ ] one\n"));
  expect(() => applyEdit(root, plan)).toThrow(/ER-14: Days\/One\.md changed after the plan/u);
  expect(read(root, DAY)).toBe(day("- [ ] new\n- [ ] one\n"));
  // The writer of a vault takes the same plan.
  write(root, DAY, day("- [ ] one\n"));
  const reading = readingOf(root, schemaDirectory);
  const next = planned(root, {});
  const change = changeOf(reading, next);
  const files = Object.fromEntries(
    ["typedmark.md", ".typedmark/schemas/day.md", ".typedmark/views/items.md", ".typedmark/views/cards.md", DAY].map((path) => [path, read(root, path)]),
  );
  const vault = new Vault(files);
  expect(await new VaultWriter(vault, DEVICE).write(change, next.state)).toMatchObject({ kind: "written" });
  expect(vault.get(DAY)).toEndWith("- [x] one\n");
  const other = new Vault({ ...files, [DAY]: day("- [ ] One\n") });
  expect(await new VaultWriter(other, DEVICE).write(change, next.state)).toMatchObject({ kind: "refused", reason: { rule_id: "ER-14" } });
  expect(other.get(DAY)).toEndWith("- [ ] One\n");
});

test("the command shows the plan, and writes it with --write", () => {
  const root = collection({ [DAY]: day("- [ ] one\n") });
  const run = (...args: string[]) => {
    const { stdout, stderr, status } = spawnSync(
      process.execPath,
      [resolve(import.meta.dir, "../src/cli.ts"), "set-item", root, DAY, "--schemas", schemaDirectory, ...args],
      { encoding: "utf8" },
    );
    return { status, stderr, answer: stdout ? JSON.parse(stdout) : undefined };
  };
  const own = digest(readFileSync(join(root, DAY)));
  const files = [{ path: DAY, parts: [{ line: 3 }, { line: 5, old: ["- [ ] one"], new: ["- [x] one"] }] }];
  expect(run("--line", "5", "--digest", own, "--checked", "true")).toMatchObject({
    status: 0,
    answer: { unresolved: [], files: [DAY], diff: files, written: false },
  });
  // Nothing to do has another answer.
  expect(run("--line", "5", "--digest", own, "--checked", "false")).toMatchObject({
    status: 0,
    answer: { unresolved: [], files: [], diff: [], written: false },
  });
  const [neither, both] = [run("--line", "5", "--digest", own), run("--line", "5", "--digest", own, "--checked", "true", "--status", "x")];
  expect([neither.status, neither.stderr.trim()]).toEqual([2, "Say what the item gets: --checked true, --checked false, or --status with one character"]);
  expect([both.status, both.stderr.trim()]).toEqual([2, "Give --status or --checked, and not both"]);
  expect(run("--line", "one", "--digest", own, "--checked", "true")).toMatchObject({ status: 2 });
  expect(run("--line", "5", "--digest", own, "--status", "x", "--write")).toMatchObject({ status: 0, answer: { written: true } });
  expect(read(root, DAY)).toEndWith("- [x] one\n");
  expect(run("--line", "5", "--digest", own, "--checked", "false", "--write")).toMatchObject({
    status: 1,
    answer: { unresolved: [{ rule: "ITM-22" }], written: false },
  });
  const now = digest(readFileSync(join(root, DAY)));
  expect(run("--line", "5", "--digest", now, "--checked", "true", "--write")).toMatchObject({ status: 0, answer: { unresolved: [], written: false } });
}, 60_000);

test("a note without a type, or with frontmatter that nobody can read, changes in its body only", () => {
  const bare = "- [ ] one\r\n";
  const broken = "---\nnote_type: [day\nupdated_at: 2026-01-01T00:00:00Z\n---\n- [ ] one\n";
  const root = collection({ "Free.md": bare, "Broken.md": broken, "Page.md": "---\nupdated_at: 2026-01-01T00:00:00Z\n---\n[[Free]]\n- [ ] one\n" });
  for (const [path, line] of [
    ["Free.md", 1],
    ["Broken.md", 5],
    ["Page.md", 5],
  ] as const) {
    const before = read(root, path);
    const plan = planned(root, { path, line });
    expect([path, plan.unresolved]).toEqual([path, []]);
    applyEdit(root, plan);
    expect(read(root, path)).toBe(before.replace("[ ]", "[x]"));
  }
});
