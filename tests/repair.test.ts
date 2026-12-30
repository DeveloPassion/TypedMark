import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { stringify } from "yaml";
import { applyRepair } from "../src/folder-writes";
import { ignoresCase } from "../src/names";
import { diskFiles } from "../src/disk-files";
import { validateCollection, schemasIn, readingOf } from "../src/folder";
import type { CollectionModel } from "../src/collection-model";
import { planRepairs } from "../src/edits";
import { planRepair, type RepairScope } from "../src/repair";

const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
const registry = schemasIn(schemaDirectory);
const cli = resolve(import.meta.dir, "../src/cli.ts");
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

type Data = Record<string, unknown>;
const link = (targets: string[], more: Data = {}) => ({ type: "link", format: "note_link", targets, nullable: true, ...more });
const TYPES: Record<string, Data> = {
  // The place follows from the title.
  project: { storage: { folder_pattern: "Projects", note_name_pattern: "{title}" }, mandatory_tags: ["project", "work"] },
  // The place follows from the project.
  task: { storage: { folder_pattern: "Tasks/{parent:name}" }, frontmatter: { parent: link(["project", "task"], { nullable: false }) } },
  // The name is free, and closed notes go to the archive.
  idea: {
    storage: { folder_pattern: "Ideas", note_name_suffix: { pattern: " (Idea)" }, archive: { folder_pattern: "Archive/{year}" } },
    frontmatter: {
      day: { type: "date", nullable: true },
      year: { type: "integer", from_date: { field: "day", part: "YYYY" }, nullable: true },
      label: { type: "text", computed: "Idea ${kind}", nullable: true },
      kind: { type: "text", const_value: "idea", default_value: "idea" },
      size: { type: "integer", default_value: 1, nullable: false },
    },
  },
  area: { storage: { folder_pattern: "Areas", note_folder: "required" } },
  log: { storage: { folder_pattern: "Logs" }, frontmatter: { updated_at: { type: "datetime", nullable: true } } },
};
const fm = (data: Data, body = "") => `---\n${stringify(data, { version: "1.2" })}---\n${body}`;
function collection(notes: Record<string, string>, config: Data = {}, types: Record<string, Data> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "typedmark-repair-"));
  roots.push(root);
  const extensions = { "typedmark:authoring": "0.1.0", "typedmark:expressions": "0.1.0", "typedmark:archive-markers": "0.1.0" };
  put(root, "typedmark.md", fm({ specification_version: "0.4.0", name: "repair", description: "R.", extensions, ...config }));
  for (const [name, type] of Object.entries({ ...TYPES, ...types }))
    put(root, `.typedmark/schemas/${name}.md`, fm({ specification_version: "0.4.0", description: "T.", ...type }));
  for (const [path, text] of Object.entries(notes)) put(root, path, text);
  return root;
}
function put(root: string, path: string, text: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}
const project = (title: string, body = "", more: Data = {}) => fm({ note_type: "project", title, tags: ["project", "work"], ...more }, body);
const plan = (root: string, scope: RepairScope = {}) => planRepair(readingOf(root, schemaDirectory, { registry }), scope);
const text = (root: string, path: string) => readFileSync(join(root, path), "utf8");
const findings = (root: string) => validateCollection({ collectionRoot: root, schemaDirectory }).results.map(({ path, rule_id }) => `${rule_id} ${path}`);
/** The files with their bytes, as the disk names them. */
function tree(root: string, folder = ""): Record<string, string> {
  return Object.assign(
    {},
    ...readdirSync(join(root, folder)).map((name) => {
      const path = folder + name;
      return statSync(join(root, path)).isDirectory() ? tree(root, `${path}/`) : { [path]: text(root, path) };
    }),
  );
}
/** Repair, and check that nothing with a fix is left and that a second repair does nothing. */
function repaired(root: string, scope: RepairScope = {}) {
  const done = plan(root, scope);
  expect(done.edit.unresolved).toEqual([]);
  applyRepair(root, done);
  const again = plan(root, scope);
  expect([again.repairs, again.edit.files, again.edit.unresolved]).toEqual([[], [], []]);
  expect(again.left).toEqual(done.left!);
  return done;
}

test("one plan has every fix of every note, and the rest of each note stays", () => {
  const source = '---\nnote_type: idea\n# From Ana\nday: "2025-03-04"\nyear: 2024\nlabel: old\nkind: thing\nid: null\nsize: null\n---\nText.\n';
  const root = collection({ "Ideas/A (Idea).md": source, "Projects/P.md": "---\nnote_type: project\ntags: [home] # mine\n---\nBody.\n" });
  const { repairs, skipped, left, edit } = repaired(root);
  expect(repairs.map(({ path, rule_id, fix }) => [path, rule_id, fix])).toEqual(
    expect.arrayContaining([
      ["Ideas/A (Idea).md", "FDR-213", { kind: "set_field", field: "kind", value: "idea" }],
      // The value comes from the corrected kind, and not from the one in the report.
      ["Ideas/A (Idea).md", "FDR-234", { kind: "set_field", field: "label", value: "Idea idea" }],
      ["Ideas/A (Idea).md", "FDR-298", { kind: "set_field", field: "year", value: 2025 }],
      ["Ideas/A (Idea).md", "MN-99", { kind: "unset_field", field: "id" }],
      ["Projects/P.md", "MN-128", { kind: "add_tag", tag: "work" }],
    ]),
  );
  expect(repairs).toHaveLength(7);
  expect([skipped, left, edit.moves]).toEqual([[], [], []]);
  expect(text(root, "Ideas/A (Idea).md")).toBe('---\nnote_type: idea\n# From Ana\nday: "2025-03-04"\nyear: 2025\nlabel: Idea idea\nkind: idea\n---\nText.\n');
  expect(text(root, "Projects/P.md")).toBe("---\nnote_type: project\ntags: [ home, project, work ] # mine\n---\nBody.\n");
  expect(findings(root)).toEqual([]);
});

test("CRLF, a byte-order mark, and the comments of a list stay", () => {
  const source = "\ufeff---\r\nnote_type: project\r\ntags:\r\n  # the first\r\n  - 'home' # mine\r\n---\r\nBody.\r\n";
  const root = collection({ "Projects/P.md": source });
  repaired(root);
  expect(text(root, "Projects/P.md")).toBe(source.replace("# mine\r\n", "# mine\r\n  - project\r\n  - work\r\n"));
});

test("tags that are null, or absent with a default, become a list (MN-129, MN-313)", () => {
  const types = { project: { ...TYPES.project, frontmatter: { tags: { type: "tags", default_value: ["mine"] } } } };
  const root = collection({ "Projects/A.md": "---\nnote_type: project\ntags: null\n---\n", "Projects/B.md": "---\nnote_type: project\n---\n" }, {}, types);
  repaired(root);
  for (const name of ["A", "B"]) expect(text(root, `Projects/${name}.md`)).toBe("---\nnote_type: project\ntags:\n  - mine\n  - project\n  - work\n---\n");
});

test("a note goes to its place, and links and dependent notes follow it", () => {
  const root = collection({
    "Inbox/Launch.md": project("Launch", "See [[Tasks/Launch/T]].\n"),
    "Tasks/Launch/T.md": fm({ note_type: "task", parent: "[[Launch]]" }, "Part of [the plan](../../Inbox/Launch.md).\n"),
    "Inbox/Idea.md": fm({ note_type: "idea" }, "For [[Inbox/Launch]].\n"),
  });
  const { repairs } = repaired(root);
  expect(repairs.map(({ path, fix }) => [path, fix])).toEqual([
    ["Inbox/Idea.md", { kind: "move_note", path: "Ideas/Idea (Idea).md" }],
    ["Inbox/Launch.md", { kind: "move_note", path: "Projects/Launch.md" }],
  ]);
  expect(text(root, "Tasks/Launch/T.md")).toContain("(../../Projects/Launch.md)");
  expect(text(root, "Ideas/Idea (Idea).md")).toContain("[[Projects/Launch]]");
  expect(findings(root)).toEqual([]);
});

test("a chain of misplaced notes settles in one plan (ER-13)", () => {
  // The project gets another name, so the report has another place for the first task than the plan.
  const types = { project: { ...TYPES.project, storage: { folder_pattern: "Projects", note_name_pattern: "{title}" } } };
  const root = collection(
    {
      "Inbox/Old.md": project("New"),
      "Inbox/T1.md": fm({ note_type: "task", parent: "[[Old]]" }),
      "Tasks/New/T2.md": fm({ note_type: "task", parent: "[[Old]]" }),
      "Tasks/Old/T3.md": fm({ note_type: "task", parent: "[[Old]]" }),
      "Inbox/T4.md": fm({ note_type: "task", parent: "[[T1]]" }),
    },
    {},
    types,
  );
  const { repairs, edit } = repaired(root);
  expect(Object.fromEntries(edit.moves.map(({ from, to }) => [from, to]))).toEqual({
    "Inbox/Old.md": "Projects/New.md",
    "Inbox/T1.md": "Tasks/New/T1.md",
    "Tasks/Old/T3.md": "Tasks/New/T3.md",
    "Inbox/T4.md": "Tasks/T1/T4.md",
  });
  expect(repairs.map(({ path, fix }) => [path, "path" in fix && fix.path])).toEqual([
    ["Inbox/Old.md", "Projects/New.md"],
    ["Inbox/T1.md", "Tasks/New/T1.md"],
    ["Inbox/T4.md", "Tasks/T1/T4.md"],
  ]);
  expect(text(root, "Tasks/New/T2.md")).toContain("[[New]]");
  expect(findings(root)).toEqual([]);
});

test("two notes exchange their paths", () => {
  const root = collection({ "Projects/A.md": project("B", "See [[A]].\n"), "Projects/B.md": project("A", "First.\n"), "Notes.md": "[[A]] [[B]]\n" });
  repaired(root);
  expect(text(root, "Projects/B.md")).toBe(project("B", "See [[B]].\n"));
  expect(text(root, "Projects/A.md")).toBe(project("A", "First.\n"));
  expect(text(root, "Notes.md")).toBe("[[B]] [[A]]\n");
});

test("a name or a folder gets another case only", () => {
  const root = collection({ "Projects/launch.md": project("Launch"), "ideas/x (Idea).md": fm({ note_type: "idea" }) });
  repaired(root);
  const paths = Object.keys(tree(root));
  expect(paths).toEqual(expect.arrayContaining(["Projects/Launch.md", "Ideas/x (Idea).md"]));
  expect(paths).toHaveLength(8);
});

test("two folders that differ only in their case are one on a disk that ignores it", () => {
  const files = {
    "Projects/Sun.md": project("Sun"),
    "Ideas/sun.md": fm({ note_type: "idea" }),
    "Inbox/A.md": fm({ note_type: "task", parent: "[[Projects/Sun]]" }),
    "Inbox/B.md": fm({ note_type: "task", parent: "[[Ideas/sun]]" }),
    "Inbox/C.md": fm({ note_type: "task", parent: "[[Projects/Sun]]" }),
  };
  const types = {
    idea: { storage: { folder_pattern: "Ideas" } },
    task: { storage: { folder_pattern: "Tasks/{parent:name}" }, frontmatter: { parent: link(["project", "idea"], { nullable: false }) } },
  };
  const root = collection(files, {}, types);
  const { skipped, edit } = repaired(root);
  const kept = { from: "Inbox/B.md", to: "Tasks/sun/B.md" };
  const moved = ["A", "C"].map((name) => ({ from: `Inbox/${name}.md`, to: `Tasks/Sun/${name}.md` }));
  if (ignoresCase(diskFiles(root))) {
    expect(edit.moves).toEqual(moved);
    expect(skipped.map(({ path, reason }) => [path, reason])).toEqual([
      [kept.from, "Tasks/sun/B.md cannot be used: Tasks/Sun/A.md is in the same folder on this disk, which has one name"],
    ]);
  } else expect(edit.moves).toEqual(expect.arrayContaining([...moved, kept]));
});

test("a note brings the rest of its folder (ER-16)", () => {
  const root = collection({ "Inbox/Home/Home.md": fm({ note_type: "area" }, "![[plan.png]]\n"), "Inbox/Home/plan.png": "p", "Inbox/Home/deep/x.txt": "x" });
  const { edit } = repaired(root);
  expect(edit.carried).toHaveLength(2);
  expect(tree(root)).toMatchObject({ "Areas/Home/Home.md": expect.any(String), "Areas/Home/plan.png": "p", "Areas/Home/deep/x.txt": "x" });
});

test("a note whose place is not free stays, and the reason is in the plan", () => {
  const root = collection({
    "Inbox/One (Idea).md": fm({ note_type: "idea", size: null }),
    "Other/One (Idea).md": fm({ note_type: "idea" }),
    "Inbox/Two (Idea).md": fm({ note_type: "idea" }),
    "Ideas/Two (Idea).md": fm({ note_type: "idea" }),
    "Inbox/Three (Idea).md": fm({ note_type: "idea" }),
    // The project stays, so another one cannot take its path.
    "Projects/A.md": project("Taken"),
    "Projects/Taken.md": project("Taken"),
    "Projects/B.md": project("A"),
  });
  const { repairs, skipped, left } = repaired(root);
  const both = (one: string, two: string, at: string) => `${one}.md and ${two}.md would both be at ${at}.md`;
  expect(skipped.map(({ path, reason }) => [path, reason])).toEqual([
    ["Inbox/One (Idea).md", both("Other/One (Idea)", "Inbox/One (Idea)", "Ideas/One (Idea)")],
    ["Inbox/Two (Idea).md", both("Inbox/Two (Idea)", "Ideas/Two (Idea)", "Ideas/Two (Idea)")],
    ["Other/One (Idea).md", both("Other/One (Idea)", "Inbox/One (Idea)", "Ideas/One (Idea)")],
    ["Projects/A.md", both("Projects/Taken", "Projects/A", "Projects/Taken")],
    ["Projects/B.md", both("Projects/B", "Projects/A", "Projects/A")],
  ]);
  // The other fix of a note that stays is done.
  expect(repairs.map(({ path, rule_id }) => [path, rule_id])).toEqual([
    ["Inbox/One (Idea).md", "MN-99"],
    ["Inbox/Three (Idea).md", "NTS-146"],
  ]);
  expect(left!.map(({ path }) => path).sort()).toEqual(skipped.map(({ path }) => path).sort());
  expect(text(root, "Inbox/One (Idea).md")).not.toContain("size");
});

test("a file that the collection does not read keeps its place too", () => {
  const root = collection({ "Inbox/P.md": project("P"), "Projects/P.md": "private\n", "Inbox/Q.md": project("Q") }, { exclude_paths: ["Projects/P.md"] });
  const { skipped } = repaired(root);
  expect(skipped).toEqual([expect.objectContaining({ path: "Inbox/P.md", reason: expect.stringContaining("Projects/P.md cannot be used") })]);
  expect(text(root, "Projects/P.md")).toBe("private\n");
  expect(existsSync(join(root, "Projects/Q.md"))).toBe(true);
  // A file in the place of the folder stops each note.
  const blocked = collection({ "Inbox/P.md": project("P"), Projects: "a file" });
  expect(repaired(blocked).skipped).toEqual([expect.objectContaining({ reason: "Projects/P.md cannot be used: Projects is a file" })]);
});

test("the archive has its own place, which can read a repaired value (ER-12)", () => {
  const archived = { note_type: "idea", archived: true, day: "2025-03-04" };
  const root = collection({ "Ideas/A (Idea).md": fm({ ...archived, year: 2025 }), "Archive/2024/B.md": fm({ ...archived, year: 2024 }) });
  const { edit } = repaired(root);
  expect(edit.moves).toEqual([
    { from: "Archive/2024/B.md", to: "Archive/2025/B.md" },
    { from: "Ideas/A (Idea).md", to: "Archive/2025/A (Idea).md" },
  ]);
  expect(findings(root)).toEqual([]);
});

test("the time of the last write changes only on a note that the repair changes (MN-303, MN-304)", () => {
  const old = "2026-01-01T00:00:00Z";
  const log = fm({ note_type: "log", updated_at: old });
  const root = collection({ "Inbox/A.md": log, "Inbox/B.md": log, "Logs/B.md": log, "Logs/C.md": `${log}[[Inbox/A]]\n` });
  repaired(root);
  expect(text(root, "Logs/A.md")).not.toContain(old);
  for (const path of ["Inbox/B.md", "Logs/B.md", "Logs/C.md"]) expect(text(root, path)).toContain(old);
});

test("the scope chooses notes and rules", () => {
  const files = {
    "Inbox/P.md": fm({ note_type: "project", title: "P", tags: [] }),
    "Inbox/Q.md": fm({ note_type: "project", title: "Q", tags: [] }),
    "Inbox/I.md": fm({ note_type: "idea", id: null }),
  };
  const chosen = (scope: RepairScope) => {
    const { repairs, left, edit } = plan(collection(files), scope);
    expect(edit.unresolved).toEqual([]);
    return [[...new Set(repairs.map(({ path }) => path))], [...new Set(repairs.map(({ rule_id }) => rule_id))].sort(), left!.length];
  };
  expect(chosen({ note: "P" })).toEqual([["Inbox/P.md"], ["MN-128", "NTS-146"], 0]);
  expect(chosen({ type: "idea" })).toEqual([["Inbox/I.md"], ["MN-99", "NTS-146"], 0]);
  expect(chosen({ rules: ["MN-99"] })).toEqual([["Inbox/I.md"], ["MN-99"], 7]);
  expect(chosen({ type: "project", skip: ["Inbox/Q.md"], rules: ["MN-128"] })).toEqual([["Inbox/P.md"], ["MN-128"], 1]);
  expect(chosen({ field: "id" })).toEqual([["Inbox/I.md"], ["MN-99"], 7]);
  expect(chosen({ field: "nothing" })).toEqual([[], [], 8]);
  const root = collection(files);
  expect(() => plan(root, { note: "Nobody" })).toThrow("Nobody");
  expect(() => plan(root, { type: "nothing" })).toThrow("The collection has no type nothing");
  expect(() => plan(root, { skip: ["Inbox/Z.md"] })).toThrow("The collection has no note Inbox/Z.md");
  expect(() => plan(root, { rules: ["mn128"] })).toThrow('"mn128" is no rule');
});

test("a note, a rule, a field, and a tag choose exactly one finding", () => {
  const root = collection({
    "Inbox/P.md": fm({ note_type: "project", id: null, title: "P", tags: [] }),
    "Inbox/I.md": fm({ note_type: "idea", kind: "no", size: null, day: "2024-02-03", year: 1, label: "no" }),
  });
  const { repairs } = plan(root);
  const fields = repairs.map(({ path, field }) => `${path} ${field}`);
  expect(fields.sort()).toEqual(
    ["I.md kind", "I.md label", "I.md size", "I.md undefined", "I.md year", "P.md id", "P.md tags", "P.md tags", "P.md undefined"].map(
      (name) => `Inbox/${name}`,
    ),
  );
  for (const { path, rule_id, field, fix } of repairs) {
    const one = plan(root, { note: path, rules: [rule_id], field, tag: fix.kind === "add_tag" ? fix.tag : undefined });
    expect(one.repairs).toMatchObject([{ path, rule_id, fix: { kind: fix.kind } }]);
    expect(one.repairs[0]!.field).toBe(field);
    expect(one.skipped).toEqual([]);
  }
  expect(plan(root, { tag: "work" }).repairs).toEqual([{ path: "Inbox/P.md", rule_id: "MN-128", field: "tags", fix: { kind: "add_tag", tag: "work" } }]);
});

/** What a repair leaves out, with the reason, and that all the rest is done. */
const skippedOf = ({ skipped }: ReturnType<typeof plan>) => skipped.map(({ path, fix, reason }) => [path, fix.kind, reason]);

test("a repair that would bring a new error, or another type, is left out, and the other ones are done (ER-34)", () => {
  // The mandatory tag of a sheet makes a log of it.
  const types = { log: { ...TYPES.log, storage: { folder_pattern: "Logs" } }, sheet: { storage: { folder_pattern: "Sheets" }, mandatory_tags: ["sheet"] } };
  const mapped = {
    note_type_mappings: [
      { kind: "tag", tag: "sheet", note_type: "log" },
      { kind: "folder", folder: "Sheets/", note_type: "sheet" },
      { kind: "frontmatter_field", field: "note_type" },
    ],
  };
  const root = collection({ "Sheets/A.md": fm({ title: "A" }), "Projects/P.md": fm({ note_type: "project", tags: [] }) }, mapped, types);
  const typed = repaired(root);
  expect(skippedOf(typed)).toEqual([["Sheets/A.md", "add_tag", "Sheets/A.md would become a note of the type log"]]);
  expect(typed.repairs.map(({ path }) => path)).toEqual(["Projects/P.md", "Projects/P.md"]);
  // A constant that must be unique is an error on the second note only after the repair.
  const only = { log: { storage: { folder_pattern: "Logs" }, frontmatter: { slot: { type: "text", const_value: "one", unique: true, nullable: true } } } };
  const twice = collection({ "Logs/A.md": fm({ note_type: "log", slot: "one" }), "Logs/B.md": fm({ note_type: "log", slot: "two" }) }, {}, only);
  expect(skippedOf(repaired(twice))).toEqual([["Logs/B.md", "set_field", "Logs/B.md: slot duplicates Logs/A.md"]]);
});

test("the repair that causes an error on another note is found, also without a link between them", () => {
  // The error is on B, which has no fix, and A causes it.
  const types = {
    log: {
      storage: { folder_pattern: "Logs" },
      mandatory_tags: ["log"],
      frontmatter: { slot: { type: "text", const_value: "one", unique: true, nullable: true } },
    },
  };
  const log = (slot: string | null, tags = ["log"]) => fm({ note_type: "log", tags, slot });
  const root = collection(
    { "Logs/A.md": log("two"), "Logs/B.md": log("one"), ...Object.fromEntries(["C", "D", "E", "F"].map((name) => [`Logs/${name}.md`, log(null, [])])) },
    {},
    types,
  );
  const done = repaired(root);
  expect(skippedOf(done)).toEqual([["Logs/A.md", "set_field", "Logs/B.md: slot duplicates Logs/A.md"]]);
  expect(done.repairs.map(({ path }) => path)).toEqual(["Logs/C.md", "Logs/D.md", "Logs/E.md", "Logs/F.md"]);
});

test("a move that makes a dead link reach a wrong note is left out, and another reason for a wrong place is no new error", () => {
  const types = { idea: { storage: { folder_pattern: "Ideas" }, frontmatter: { ref: link(["idea"]) } } };
  const root = collection(
    {
      "Inbox/P.md": project("P"),
      "Inbox/Q.md": project("Q"),
      "Ideas/I.md": fm({ note_type: "idea", ref: "[[Projects/P]]" }),
    },
    {},
    types,
  );
  const done = repaired(root);
  expect(done.edit.moves).toEqual([{ from: "Inbox/Q.md", to: "Projects/Q.md" }]);
  expect(skippedOf(done)).toEqual([["Inbox/P.md", "move_note", "Ideas/I.md: FDR-160: [[Projects/P]] reaches a note of type project; allowed: idea"]]);
  // The project of the task has no note before the repair, and after it the task is in a wrong place.
  const alive = collection({ "Inbox/P.md": project("P"), "Inbox/T.md": fm({ note_type: "task", parent: "[[Projects/P]]" }) });
  const first = plan(alive);
  expect([first.edit.unresolved, first.skipped, first.edit.moves]).toEqual([[], [], [{ from: "Inbox/P.md", to: "Projects/P.md" }]]);
  expect(first.left).toMatchObject([{ path: "Inbox/T.md", fix: { kind: "move_note", path: "Tasks/P/T.md" } }]);
});

test("a repaired note stays when a note that follows it has no free place", () => {
  const task = fm({ note_type: "task", parent: "[[Projects/Old]]" });
  const root = collection({
    "Projects/Old.md": project("New"),
    "Tasks/Old/T.md": task,
    "Tasks/New/T.md": "A file in the way.\n",
    "Inbox/P.md": project("P"),
  });
  const done = repaired(root);
  expect(done.edit.moves).toEqual([{ from: "Inbox/P.md", to: "Projects/P.md" }]);
  expect(skippedOf(done)).toEqual([["Projects/Old.md", "move_note", "Tasks/Old/T.md and Tasks/New/T.md would both be at Tasks/New/T.md"]]);
  expect(text(root, "Tasks/Old/T.md")).toBe(task);
});

test("a note gets nothing when one of its new values needs a place that is not free", () => {
  const types = { idea: { ...TYPES.idea, storage: { folder_pattern: "Ideas/{year}" } } };
  const idea = (day: string, year: number) => fm({ note_type: "idea", day, year, size: null });
  const root = collection(
    {
      "Ideas/2025/A.md": fm({ note_type: "idea", day: "2025-01-02", year: 2025 }),
      "Ideas/2020/A.md": idea("2025-01-02", 2020),
      "Ideas/2020/B.md": idea("2025-01-02", 2020),
    },
    {},
    types,
  );
  const before = text(root, "Ideas/2020/A.md");
  const done = repaired(root);
  const taken = "Ideas/2025/A.md and Ideas/2020/A.md would both be at Ideas/2025/A.md";
  expect(skippedOf(done).sort()).toEqual([
    ["Ideas/2020/A.md", "set_field", taken],
    ["Ideas/2020/A.md", "unset_field", taken],
  ]);
  expect([text(root, "Ideas/2020/A.md"), done.edit.moves]).toEqual([before, [{ from: "Ideas/2020/B.md", to: "Ideas/2025/B.md" }]]);
});

test("a note that cannot be written is left out, and the other ones are done (ER-1, ER-5)", () => {
  const types = { log: { ...TYPES.log, mandatory_tags: ["log"] } };
  const config = {
    note_type_mappings: [
      { kind: "folder", folder: "In/", note_type: "log" },
      { kind: "frontmatter_field", field: "note_type" },
    ],
  };
  const notes = {
    "In/Bare.md": "Only text.\n",
    "Logs/Anchor.md": "---\nnote_type: log\ntags: &t []\nother: *t\n---\n",
    "Logs/Flow.md": "---\n{note_type: log, tags: []}\n---\n",
    "Logs/Indented.md": "---\n  note_type: log\n  tags: []\n---\n",
    "Logs/Right.md": fm({ note_type: "log", tags: [] }),
  };
  const root = collection(notes, config, types);
  const done = repaired(root);
  expect(done.repairs.map(({ path }) => path)).toEqual(["Logs/Right.md"]);
  expect(skippedOf(done)).toEqual([
    ["In/Bare.md", "add_tag", "The note has no frontmatter block, and a repair does not add one"],
    ["In/Bare.md", "move_note", "In/Bare.md: The note has no frontmatter block"],
    ["Logs/Anchor.md", "add_tag", "Logs/Anchor.md: Changing tags, updated_at would also change another key of the frontmatter"],
    ["Logs/Flow.md", "add_tag", "Logs/Flow.md: The frontmatter is not a block mapping"],
    ["Logs/Indented.md", "add_tag", "Logs/Indented.md: The frontmatter is indented"],
  ]);
  for (const [path, before] of Object.entries(notes)) if (path !== "Logs/Right.md") expect(text(root, path)).toBe(before);
});

test("a move that is not needed any more is in skipped, with the reason", () => {
  // The task is where its project puts it, once that project has its new name.
  const root = collection({ "Inbox/Q.md": project("P"), "Tasks/P/T.md": fm({ note_type: "task", parent: "[[Inbox/Q]]" }) });
  expect(skippedOf(repaired(root))).toEqual([["Tasks/P/T.md", "move_note", "The note is in the right place after the repair without a move"]]);
});

test("a chain of notes that all stay needs two plans, and one complete reading", () => {
  // Each note needs the path of the next one, and the last place is taken.
  const root = collection({
    ...Object.fromEntries(Array.from({ length: 60 }, (_, index) => [`Projects/N${index}.md`, project(`N${index + 1}`)])),
    "Projects/N60.md": "A file.\n",
  });
  const moves = ({ notes }: CollectionModel) => new Map(notes.map(({ path }) => [path, { set: {}, refile: true, complete: false }]));
  const { held, plans } = planRepairs(readingOf(root, schemaDirectory, { registry }), moves);
  expect([held.size, plans]).toEqual([60, { all: 2, complete: 1 }]);
});

test("many links to moved notes in a note that cannot be written stop only those moves", () => {
  const names = Array.from({ length: 25 }, (_, index) => `N${index}`);
  const root = collection({ ...Object.fromEntries([...names, "Free"].map((name) => [`Inbox/${name}.md`, project(name)])) });
  // One byte that is not UTF-8.
  writeFileSync(join(root, "Hub.md"), Buffer.from(`Caf\u00e9\n${names.map((name) => `[[Inbox/${name}]]\n`).join("")}`, "latin1"));
  const done = repaired(root);
  expect(done.edit.moves).toEqual([{ from: "Inbox/Free.md", to: "Projects/Free.md" }]);
  expect(new Set(skippedOf(done).map(([, , reason]) => reason))).toEqual(new Set(["Hub.md is not valid UTF-8, so its text cannot be written again"]));
});

test("only the links in the value that cannot be written are a cause", () => {
  const body = "See [[Inbox/InBody]].\n";
  const root = collection({
    ...Object.fromEntries(["InList", "Later", "InBody"].map((name) => [`Inbox/${name}.md`, project(name)])),
    "Hub.md": `---\nx: [0.12345678901234567890, "[[Inbox/InList]]"]\ny: "[[Inbox/Later]]"\n---\n${body}`,
  });
  expect(skippedOf(repaired(root))).toEqual([
    ["Inbox/InList.md", "move_note", "Hub.md: x must be written again, and the number 0.12345678901234567890 would lose digits"],
  ]);
});

test("derived values that must be unique stop only the notes that need the same value (FDR-83)", () => {
  const types = { log: { storage: { folder_pattern: "Logs" }, frontmatter: { slug: { type: "text", computed: "s ${title}", unique: true, nullable: true } } } };
  const log = (title: string, slug: string) => fm({ note_type: "log", title, slug });
  const eight = Array.from({ length: 8 }, (_, index) => index);
  const pairs = collection(
    {
      ...Object.fromEntries(
        eight.flatMap((index) => [
          [`Logs/a${index}.md`, log(`D${index}`, `old ${index}`)],
          [`Logs/z${index}.md`, log(`D${index}`, `s D${index}`)],
        ]),
      ),
      "Logs/Free.md": log("Free", "old"),
      "Inbox/P.md": project("P"),
    },
    {},
    types,
  );
  const first = repaired(pairs);
  expect(first.repairs.map(({ path }) => path)).toEqual(["Inbox/P.md", "Logs/Free.md"]);
  expect(skippedOf(first)).toEqual(eight.map((index) => [`Logs/a${index}.md`, "set_field", `Logs/z${index}.md: slug duplicates Logs/a${index}.md`]));
  // Each note needs the value that the next one has, and the last value is taken.
  const chain = collection({ "Logs/a.md": log("B", "s A"), "Logs/b.md": log("C", "s B"), "Logs/c.md": log("C", "s C"), "Inbox/P.md": project("P") }, {}, types);
  const second = repaired(chain);
  expect(second.repairs.map(({ path }) => path)).toEqual(["Inbox/P.md"]);
  expect(skippedOf(second)).toEqual([
    ["Logs/a.md", "set_field", "Logs/a.md: slug would be the same as in Logs/b.md, which keeps its value"],
    ["Logs/b.md", "set_field", "Logs/c.md: slug duplicates Logs/b.md"],
  ]);
});

test("a note whose place reads the place of a note that stays goes to its place beside it", () => {
  const types = {
    task: { storage: { folder_pattern: "{parent:folder}/Tasks" }, frontmatter: { parent: link(["project", "task"], { nullable: false }) } },
  };
  const root = collection(
    {
      "Inbox/P.md": project("Q"),
      "Projects/Q.md": "In the way.\n",
      "Inbox/T.md": fm({ note_type: "task", parent: "[[P]]" }),
      "Projects/Tasks/T.md": "In the way too.\n",
    },
    {},
    types,
  );
  const done = repaired(root);
  expect(done.edit.moves).toEqual([{ from: "Inbox/T.md", to: "Inbox/Tasks/T.md" }]);
  expect(skippedOf(done).map(([path]) => path)).toEqual(["Inbox/P.md"]);
});

test("a place is judged again when the note that it depends on stays for another reason", () => {
  const types = {
    task: { storage: { folder_pattern: "{parent:folder}/Tasks" }, frontmatter: { parent: link(["project", "task"], { nullable: false }) } },
  };
  // The place beside the project is taken only while the project moves, and a link stops that move.
  const notes = { "Inbox/P.md": project("P"), "Inbox/T.md": fm({ note_type: "task", parent: "[[P]]" }), "Projects/Tasks/T.md": "In the way.\n" };
  const root = collection({ ...notes, "Hub.md": '---\nx: [0.12345678901234567890, "[[Inbox/P]]"]\n---\n' }, {}, types);
  const done = repaired(root);
  expect(done.edit.moves).toEqual([{ from: "Inbox/T.md", to: "Inbox/Tasks/T.md" }]);
  expect(skippedOf(done)).toEqual([["Inbox/P.md", "move_note", "Hub.md: x must be written again, and the number 0.12345678901234567890 would lose digits"]]);
});

test("a repair names the files that stay in the folder of a note with another name (ER-18)", () => {
  const root = collection({
    "Areas/House/Home.md": fm({ note_type: "area" }),
    "Areas/House/plan.txt": "x",
    "Inbox/Garden.md": fm({ note_type: "area" }),
    "Inbox/b.txt": "x",
  });
  const done = plan(root);
  expect(done.edit.moves.map(({ to }) => to)).toEqual(["Areas/Home/Home.md", "Areas/Garden/Garden.md"]);
  expect(done.edit.leftBehind).toEqual(["Areas/House/plan.txt"]);
});

test("a fix that a repair cannot do is left out with its reason", () => {
  const paired = (folder: string, field: string, target: string, inverse: string) => ({
    storage: { folder_pattern: folder },
    relationships: { belongs_to: { allowed_note_types: {} }, related_to: { allowed_note_types: { [target]: {} } } },
    frontmatter: {
      [field]: {
        type: "list",
        items: { type: "link", format: "note_link", targets: [target] },
        relationship_kind: "related_to",
        inverse,
        default_value: [],
      },
    },
  });
  const types = { idea: paired("Ideas", "logs", "log", "ideas"), log: paired("Logs", "ideas", "idea", "logs") };
  const config = {
    note_type_mappings: [
      { kind: "folder", folder: "Projects/", note_type: "project" },
      { kind: "frontmatter_field", field: "note_type" },
    ],
  };
  const root = collection({ "Projects/Bare.md": "Only text.\n", "Ideas/A.md": fm({ note_type: "idea", logs: null }) }, config, types);
  const { repairs, skipped } = repaired(root);
  expect(repairs).toEqual([]);
  expect(skipped.map(({ path, fix, reason }) => [path, fix.kind, reason])).toEqual([
    ["Ideas/A.md", "unset_field", "The notes that logs links to change with it. Use edit for this field"],
    ["Projects/Bare.md", "add_tag", "The note has no frontmatter block, and a repair does not add one"],
    ["Projects/Bare.md", "add_tag", "The note has no frontmatter block, and a repair does not add one"],
  ]);
});

test("a change after the plan stops the write (ER-14)", () => {
  const root = collection({ "Inbox/P.md": project("P"), "Logs/A.md": fm({ note_type: "log" }) });
  const stale = plan(root);
  put(root, "Logs/A.md", fm({ note_type: "log" }, "More.\n"));
  const before = tree(root);
  expect(() => applyRepair(root, stale)).toThrow("The collection changed after the plan: Logs/A.md");
  expect(tree(root)).toEqual(before);
});

test("a value that must not change has no repair (FDR-98)", () => {
  const types = { log: { storage: { folder_pattern: "Logs" }, frontmatter: { size: { type: "integer", const_value: 1, immutable: true, nullable: true } } } };
  const root = collection({ "Logs/A.md": fm({ note_type: "log", size: 2 }) }, {}, types);
  const { repairs, edit } = plan(root);
  expect([repairs, edit.files, edit.unresolved]).toEqual([[], [], []]);
});

async function run(...args: string[]) {
  const child = Bun.spawn(["bun", cli, ...args, "--schemas", schemaDirectory], { stdout: "pipe", stderr: "pipe" });
  const [out, error] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code: await child.exited, error: error.trim(), ...(out ? { answer: JSON.parse(out) } : {}) };
}

test("repair previews, writes with --write, and has nothing to do after it", async () => {
  const root = collection({ "Inbox/P.md": fm({ note_type: "project", title: "P", tags: [] }) });
  const before = tree(root);
  const preview = await run("repair", root);
  expect(preview).toMatchObject({ code: 0, error: "", answer: { skipped: [], left: [], unresolved: [], findings: [], written: false } });
  expect(preview.answer.repairs).toHaveLength(3);
  expect(tree(root)).toEqual(before);
  const one = await run("repair", root, "--field", "tags", "--tag", "work");
  expect(one.answer.repairs).toMatchObject([{ field: "tags", fix: { tag: "work" } }]);
  expect(await run("repair", root, "--rule", "MN-128", "--rule", "NTS-146", "--write")).toMatchObject({ code: 0, answer: { written: true } });
  expect(text(root, "Projects/P.md")).toContain("- project\n  - work");
  expect(await run("repair", root, "--write")).toMatchObject({ code: 0, answer: { repairs: [], moves: [], unresolved: [], written: false } });
  const unknown = await run("repair", root, "--note", "Nobody");
  expect([unknown.code, JSON.parse(unknown.error)]).toEqual([1, { message: expect.stringContaining("Nobody") }]);
}, 60_000);
