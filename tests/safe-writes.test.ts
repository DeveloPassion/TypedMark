import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { applyEdit, applyRetype, applySuggestions } from "../src/folder-writes";
import { planSuggestions } from "../src/suggest-types";
import { viewInFolder } from "../src/folder-view";
import { validateCollection, readingOf } from "../src/folder";
import { planEdit, type EditRequest } from "../src/edits";
import { planRetype } from "../src/retype";
import { applyUpdate } from "../src/update";
import * as release from "./update-fixture";

const { schemaDirectory, snapshot } = release;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function folder(): string {
  const root = mkdtempSync(join(tmpdir(), "typedmark-safe-"));
  roots.push(root);
  return root;
}
function write(root: string, path: string, content: string | Buffer) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}
const CONFIG = (extra = "") => `---\nspecification_version: 0.1.0\nname: safe\ndescription: Safe writes.\n${extra}---\n`;
const TASK = (title: string, body = "", extra = "") => `---\nnote_type: task\ntitle: ${title}\n${extra}---\n${body}`;
function collection(notes: Record<string, string>, config = "", metadata = ".typedmark"): string {
  const root = folder();
  write(root, "typedmark.md", CONFIG(config));
  const schemas = {
    task: 'storage: {folder_pattern: Work, note_name_pattern: "{title}"}\nfrontmatter:\n  about: {type: link, format: note_link, nullable: true}',
    note: 'storage: {folder_pattern: Notes, note_name_pattern: "{title}"}\nfrontmatter:\n  about: {type: link, format: note_link, nullable: true}',
    project: 'storage: {folder_pattern: Projects, note_name_pattern: "{title}", note_folder: optional}',
  };
  for (const [type, schema] of Object.entries(schemas))
    write(root, `${metadata}/schemas/${type}.md`, `---\nspecification_version: 0.1.0\ndescription: ${type}.\n${schema}\n---\n`);
  for (const [path, content] of Object.entries(notes)) write(root, path, content);
  return root;
}
const plan = (root: string, request: EditRequest) => planEdit(readingOf(root, schemaDirectory), request);
const reasons = (root: string, path: string, renameTo: string) => plan(root, { path, renameTo }).unresolved.map(({ rule, message }) => `${rule} ${message}`);
function run(...args: string[]) {
  const result = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../src/cli.ts"), ...args, "--schemas", schemaDirectory]);
  return { code: result.exitCode, output: result.stdout.toString(), error: result.stderr.toString() };
}

describe("an edit is all or nothing (ER-14)", () => {
  const notes = {
    "Projects/A/A.md": "---\nnote_type: project\ntitle: A\n---\n![[one.png]]\n",
    "Projects/A/one.png": "1",
    "Projects/A/In/two.png": "2",
    "Work/T.md": TASK("T", "See [[A]].\n"),
  };
  const rename = { path: "Projects/A/A.md", set: { title: "B" } };

  test("a write that fails in the middle leaves every file as it was", () => {
    const root = collection(notes);
    const before = snapshot(root);
    const change = plan(root, rename);
    expect(change.unresolved).toEqual([]);
    // The second of these has a file as its folder.
    const late = ["New/x.md", "New/x.md/y.md"].map((path) => ({ path, content: "" }));
    expect(() => applyEdit(root, { ...change, files: [...change.files, ...late] })).toThrow("ER-14");
    expect(snapshot(root)).toEqual(before);
    expect(existsSync(join(root, "New"))).toBe(false);
    applyEdit(root, change);
    expect(Object.keys(snapshot(root)).filter((path) => !path.startsWith("."))).toEqual(
      expect.arrayContaining(["Projects/B/B.md", "Projects/B/In/two.png", "Projects/B/one.png", "Work/T.md"]),
    );
    expect(existsSync(join(root, "Projects/A"))).toBe(false);
  });

  test("a read-only note gets its link, and a file named like an old staging file stays", () => {
    const root = collection({ ...notes, "Work/T.md.typedmark-edit": "Mine." });
    chmodSync(join(root, "Work/T.md"), 0o444);
    applyEdit(root, plan(root, rename));
    expect(readFileSync(join(root, "Work/T.md"), "utf8")).toContain("[[B]]");
    expect(statSync(join(root, "Work/T.md")).mode & 0o200).toBe(0);
    expect(readFileSync(join(root, "Work/T.md.typedmark-edit"), "utf8")).toBe("Mine.");
    chmodSync(join(root, "Work/T.md"), 0o644);
  });

  test("a note that changes or goes away after the plan stops the write", () => {
    const changes: Array<[string, (root: string) => void]> = [
      ["Work/T.md", (root) => write(root, "Work/T.md", TASK("T", "Mine. [[A]]\n"))],
      ["Projects/A/A.md", (root) => write(root, "Projects/A/A.md", "---\nnote_type: project\ntitle: A\n---\nMine.\n")],
      ["Work/T.md", (root) => rmSync(join(root, "Work/T.md"))],
      ["Projects/A/one.png", (root) => rmSync(join(root, "Projects/A/one.png"))],
    ];
    for (const [path, change] of changes) {
      const root = collection(notes);
      const edit = plan(root, rename);
      change(root);
      const before = snapshot(root);
      expect(() => applyEdit(root, edit)).toThrow(path);
      expect(snapshot(root)).toEqual(before);
    }
  });

  test("a retype stops when its note changes after the plan, also when the note keeps its path", () => {
    for (const to of ["note", "project"]) {
      const root = collection({ "Notes/T.md": TASK("T") }, "");
      write(root, ".typedmark/schemas/task.md", readFileSync(join(root, ".typedmark/schemas/note.md"), "utf8"));
      const change = planRetype(readingOf(root, schemaDirectory), "Notes/T.md", to);
      expect(change.unresolved).toEqual([]);
      write(root, "Notes/T.md", TASK("T", "Mine.\n"));
      const before = snapshot(root);
      expect(() => applyRetype(root, change)).toThrow("Notes/T.md changed after the plan");
      expect(snapshot(root)).toEqual(before);
    }
  });

  test("an interrupted write stops the next plan", () => {
    const root = collection(notes);
    mkdirSync(join(root, ".typedmark-update"));
    expect(plan(root, rename).unresolved).toEqual([{ rule: "ER-14", message: expect.stringContaining("--recover") }]);
    expect(planRetype(readingOf(root, schemaDirectory), "Work/T.md", "note").unresolved).toEqual([
      { rule: "ER-14", message: expect.stringContaining("--recover") },
    ]);
    expect(JSON.parse(run("update", root, "--recover").output)).toEqual({ recovered: true });
    expect(plan(root, rename).unresolved).toEqual([]);
  });

  test("a note that moves stays read-only", () => {
    const root = collection(notes);
    chmodSync(join(root, "Projects/A/A.md"), 0o444);
    applyEdit(root, plan(root, rename));
    expect(statSync(join(root, "Projects/B/B.md")).mode & 0o200).toBe(0);
    chmodSync(join(root, "Projects/B/B.md"), 0o644);
  });

  test("a read-only note gets another type and stays read-only", () => {
    const root = collection({ "Work/T.md": TASK("T"), "Work/U.md": TASK("U") });
    for (const name of ["T", "U"]) chmodSync(join(root, `Work/${name}.md`), 0o444);
    const change = planRetype(readingOf(root, schemaDirectory), "Work/T.md", "note");
    expect(change.unresolved).toEqual([]);
    applyRetype(root, change);
    expect(readFileSync(join(root, "Notes/T.md"), "utf8")).toContain("note_type: note");
    expect(statSync(join(root, "Notes/T.md")).mode & 0o200).toBe(0);
    for (const path of ["Notes/T.md", "Work/U.md"]) chmodSync(join(root, path), 0o644);
  });

  test("a suggested type waits for the recovery too", () => {
    const root = collection(notes);
    mkdirSync(join(root, ".typedmark-update"));
    expect(() => applySuggestions(root, planSuggestions(readingOf(root, schemaDirectory), []))).toThrow("--recover");
  });

  test("a note that is not UTF-8 is not written again", () => {
    const root = collection({});
    write(root, "Inbox/A.md", Buffer.from([0x41, 0xff, 0x0a]));
    expect(reasons(root, "Inbox/A.md", "Inbox/B.md")).toEqual(["ER-14 Inbox/A.md is not valid UTF-8, so its text cannot be written again"]);
  });
});

describe("a target stays in the collection (ER-14)", () => {
  const notes = { "Work/T.md": TASK("T"), "Inbox/N.md": "See [[T]].\n" };

  test("a path that leads out of the collection stops the plan", () => {
    const root = collection(notes, 'exclude_paths: ["Hidden/**"]\n');
    const cases: Record<string, string> = {
      "../moved.md": "it is outside the collection",
      "Inbox/../../moved.md": "it is outside the collection",
      "/moved.md": "it must be a path from the root of the collection",
      "Inbox/moved.txt": "the name of a note ends in .md",
      "Inbox/moved.MD": "the name of a note ends in .md",
      "Inbox/typedmark.md": "this name is for the configuration of a collection",
      ".typedmark/moved.md": ".typedmark does not hold notes",
      ".typedmark-update/moved.md": ".typedmark-update does not hold notes",
      "Hidden/In/moved.md": "the collection excludes this path",
    };
    for (const [target, reason] of Object.entries(cases))
      expect([target, ...reasons(root, "Inbox/N.md", target)]).toEqual([
        target,
        expect.stringMatching(new RegExp(`^ER-14 .* cannot be used: ${reason}$`, "u")),
      ]);
    const result = run("rename", root, "Inbox/N.md", "../moved.md", "--write");
    expect(result.code).toBe(1);
    expect(JSON.parse(result.output)).toMatchObject({ written: false, unresolved: [{ rule: "ER-14" }] });
    expect(existsSync(join(root, "../moved.md"))).toBe(false);
  });

  test.if(sep === "\\")("a name that Windows reads as something else stops the plan", () => {
    const root = collection(notes);
    for (const target of ["Inbox/T.md:x.md", "Inbox/con.md", "Inbox /N.md", "In./N.md", "Inbox/a?.md"])
      expect([target, ...reasons(root, "Inbox/N.md", target)]).toEqual([target, `ER-14 ${target} cannot be used: Windows does not keep this name`]);
    expect(reasons(root, "Inbox/N.md", "C:\\moved.md")).toEqual([expect.stringContaining("it must be a path from the root")]);
  });

  test("a folder that is a link, a file, or a collection of its own stops the plan and the write", () => {
    const blocks: Record<string, (root: string) => void> = {
      "Else is a link to another folder": (root) => symlinkSync(folder(), join(root, "Else"), "junction"),
      "Else is a collection of its own": (root) => write(root, "Else/typedmark.md", CONFIG()),
      "Else is a file": (root) => write(root, "Else", ""),
    };
    for (const [reason, block] of Object.entries(blocks)) {
      const root = collection(notes);
      const early = plan(root, { path: "Inbox/N.md", renameTo: "Else/In/N.md" });
      expect(early.unresolved).toEqual([]);
      block(root);
      expect(reasons(root, "Inbox/N.md", "Else/In/N.md")).toEqual([`ER-14 Else/In/N.md cannot be used: ${reason}`]);
      expect(() => applyEdit(root, early)).toThrow(`${reason}; nothing was written`);
      expect(readFileSync(join(root, "Inbox/N.md"), "utf8")).toBe(notes["Inbox/N.md"]);
    }
  });

  test("a retype and an edit do not file a note through a link", () => {
    const root = collection({ "Work/T.md": TASK("T") });
    const outside = folder();
    symlinkSync(outside, join(root, "Notes"), "junction");
    const message = "Notes/T.md cannot be used: Notes is a link to another folder";
    expect(planRetype(readingOf(root, schemaDirectory), "Work/T.md", "note").unresolved).toEqual([{ rule: "ER-14", message }]);
    rmSync(join(root, "Work"), { recursive: true });
    write(
      root,
      ".typedmark/schemas/task.md",
      readFileSync(join(root, ".typedmark/schemas/task.md"), "utf8")
        .replace("folder_pattern: Work", 'folder_pattern: "{about}"')
        .replace("type: link, format: note_link", "type: text"),
    );
    write(root, "Else/T.md", TASK("T", "", "about: Else\n"));
    expect(plan(root, { path: "Else/T.md", set: { about: "Notes" } }).unresolved).toEqual([{ rule: "ER-14", message }]);
    expect(snapshot(outside)).toEqual({});
  });

  test("an update does not file a note through a link, and keeps a moved note read-only", async () => {
    const [from, to] = [
      release.system(),
      release.system({
        version: "0.2.0",
        storage: { person: '{folder_pattern: Contacts, note_name_pattern: "{title}"}' },
        changes: ["      - {op: change_storage, note_type: person}"],
      }),
    ];
    const root = await release.collection(from, { "People/Ann.md": release.ANN });
    symlinkSync(folder(), join(root, "Contacts"), "junction");
    const change = release.plan(root, from, to);
    expect(change.unresolved).toEqual([{ rule: "ER-14", message: "Contacts/Ann.md cannot be written: Contacts is a link to another folder" }]);
    expect(change.files).toEqual([]);
    rmSync(join(root, "Contacts"), { recursive: true });
    chmodSync(join(root, "People/Ann.md"), 0o444);
    applyUpdate(root, release.plan(root, from, to));
    expect(statSync(join(root, "Contacts/Ann.md")).mode & 0o200).toBe(0);
    chmodSync(join(root, "Contacts/Ann.md"), 0o644);
  });

  test("a folder or a note in another case is no second name for it", () => {
    const root = collection({ ...notes, "Hidden/x.md": "" }, 'exclude_paths: ["Hidden/**"]\n');
    const ignoresCase = existsSync(join(root, "inbox"));
    expect(reasons(root, "Inbox/N.md", "hidden/N.md")).toEqual(
      ignoresCase ? ["ER-14 hidden/N.md cannot be used: the name of the folder hidden on the disk is Hidden"] : [],
    );
    expect(reasons(root, "Inbox/N.md", "work/N.md")).toHaveLength(ignoresCase ? 1 : 0);
    expect(reasons(root, "Inbox/N.md", "Work/t.md")).toHaveLength(ignoresCase ? 1 : 0);
  });

  test("a rename can change only the case of a note (ER-7)", () => {
    const root = collection({ ...notes, "Inbox/M.md": "[[N]] and [[Inbox/N]]\n" });
    const change = plan(root, { path: "Inbox/N.md", renameTo: "Inbox/n.md" });
    expect(change).toMatchObject({ unresolved: [], moves: [{ from: "Inbox/N.md", to: "Inbox/n.md" }] });
    applyEdit(root, change);
    expect(readdirSync(join(root, "Inbox")).sort()).toEqual(["M.md", "n.md"]);
    expect(readFileSync(join(root, "Inbox/M.md"), "utf8")).toBe("[[n]] and [[Inbox/n]]\n");
    expect(existsSync(join(root, ".typedmark-update"))).toBe(false);
  });

  test("a note folder changes its case as a whole", () => {
    const project = (title: string) => `---\nnote_type: project\ntitle: ${title}\n---\n![[one.png]]\n`;
    const files = { "Projects/launch/launch.md": project("launch"), "Projects/launch/one.png": "1", "Projects/launch/In/two.png": "2", "M.md": "[[launch]]\n" };
    const root = collection(files);
    const ignoresCase = existsSync(join(root, "projects"));
    if (ignoresCase) mkdirSync(join(root, "Projects/launch/None/Deep"), { recursive: true });
    const whole = plan(root, { path: "Projects/launch/launch.md", set: { title: "Launch" } });
    expect(whole).toMatchObject({ unresolved: [], leftBehind: [] });
    applyEdit(root, whole);
    if (ignoresCase) {
      expect(readdirSync(join(root, "Projects/Launch/None"))).toEqual(["Deep"]);
      rmSync(join(root, "Projects/Launch/None"), { recursive: true });
    }
    expect(readdirSync(join(root, "Projects"))).toEqual(["Launch"]);
    expect(readdirSync(join(root, "Projects/Launch")).sort()).toEqual(["In", "Launch.md", "one.png"]);
    expect(readFileSync(join(root, "Projects/Launch/In/two.png"), "utf8")).toBe("2");
    expect(readFileSync(join(root, "M.md"), "utf8")).toBe("[[Launch]]\n");
    expect(validateCollection({ collectionRoot: root, schemaDirectory }).results).toEqual([]);

    // Another note keeps the old path, so the folder cannot change.
    const shared = collection({ "Inbox/N.md": "", "Inbox/M.md": "" });
    if (existsSync(join(shared, "inbox"))) expect(reasons(shared, "Inbox/N.md", "inbox/N.md")).toEqual([expect.stringContaining("on the disk is Inbox")]);

    // Neither can an excluded file, a link, or a file that came after the plan.
    const excluded = collection({ "Inbox/N.md": "", "Inbox/k.secret": "" }, 'exclude_paths: ["**/*.secret"]\n');
    if (existsSync(join(excluded, "inbox"))) {
      expect(reasons(excluded, "Inbox/N.md", "inbox/N.md")).toEqual(["ER-14 inbox cannot be used: Inbox/k.secret would stay in the folder Inbox"]);
      rmSync(join(excluded, "Inbox/k.secret"));
      mkdirSync(join(excluded, "Inbox/Empty/In/Deep"), { recursive: true });
      const change = plan(excluded, { path: "Inbox/N.md", renameTo: "inbox/N.md" });
      writeFileSync(join(excluded, "Inbox/late.md"), "");
      expect(() => applyEdit(excluded, change)).toThrow("Inbox/late.md would stay in the folder Inbox");
      rmSync(join(excluded, "Inbox/late.md"));
      applyEdit(excluded, change);
      expect(readdirSync(excluded)).toContain("inbox");
      expect(readdirSync(join(excluded, "inbox"))).toEqual(["Empty", "N.md"]);
      expect(existsSync(join(excluded, "inbox/Empty/In/Deep"))).toBe(true);
    }

    // Two files that differ only in case cannot be in one folder.
    const twins = collection({ "Projects/x/x.md": project("x"), "Projects/x/Alpha.md": "" });
    const both = plan(twins, { path: "Projects/x/x.md", set: { title: "alpha" } });
    expect(both.unresolved).toHaveLength(existsSync(join(twins, "projects")) ? 1 : 0);
  });

  test("a folder can change its case when its note gets another name", () => {
    const root = collection({ ...notes, "inbox/Sub/n.md": "[[T]]\n", "M.md": "[[n]] and [[inbox/Sub/n]]\n" });
    rmSync(join(root, "Inbox/N.md"));
    if (!readdirSync(root).includes("inbox")) renameSync(join(root, "Inbox"), join(root, "inbox"));
    const change = plan(root, { path: "inbox/Sub/n.md", renameTo: "Inbox/sub/Other.md" });
    expect(change.unresolved).toEqual([]);
    applyEdit(root, change);
    expect(readdirSync(root)).toContain("Inbox");
    expect(readdirSync(join(root, "Inbox"))).toEqual(["sub"]);
    expect(readdirSync(join(root, "Inbox/sub"))).toEqual(["Other.md"]);
    expect(readFileSync(join(root, "M.md"), "utf8")).toBe("[[Other]] and [[Inbox/sub/Other]]\n");

    // A note that stays keeps the folder as it is.
    const shared = collection({ "inbox/n.md": "", "inbox/m.md": "" });
    if (existsSync(join(shared, "Inbox"))) expect(reasons(shared, "inbox/n.md", "Inbox/Other.md")).toEqual([expect.stringContaining("on the disk is inbox")]);
  });

  test("two files that the disk keeps apart do not stop an edit, also when they have one lowercase form", () => {
    const pairs = [
      ["Inbox/Stra\u00dfe.md", "Inbox/STRA\u1e9eE.md"],
      ["Inbox/\u00c9.md", `Inbox/${"\u00e9".normalize("NFD")}.md`],
    ];
    for (const [one, two] of pairs as Array<[string, string]>) {
      const root = collection({ ...notes, "Inbox/M.md": "" });
      write(root, one, "1\n");
      if (existsSync(join(root, two))) continue; // This disk has one place for both.
      write(root, two, "2\n");
      const change = plan(root, { path: "Work/T.md", set: { title: "U" } });
      expect(change.unresolved).toEqual([]);
      applyEdit(root, change);
      expect(readFileSync(join(root, "Inbox/N.md"), "utf8")).toBe("See [[U]].\n");
      expect([readFileSync(join(root, one), "utf8"), readFileSync(join(root, two), "utf8")]).toEqual(["1\n", "2\n"]);
      // A note that moves cannot take the name of either.
      for (const taken of [one, two]) expect(reasons(root, "Inbox/M.md", taken).length).toBeGreaterThan(0);
    }

    // They stay apart in a note folder that moves, when each keeps its name.
    const project = "---\nnote_type: project\ntitle: x\n---\n";
    const root = collection({ "Projects/x/x.md": project, "Projects/x/stra\u00dfe.png": "1" });
    if (existsSync(join(root, "Projects/x/STRA\u1e9eE.png"))) return;
    write(root, "Projects/x/STRA\u1e9eE.png", "2");
    const change = plan(root, { path: "Projects/x/x.md", set: { title: "Other" } });
    expect(change.unresolved).toEqual([]);
    applyEdit(root, change);
    expect(readFileSync(join(root, "Projects/Other/stra\u00dfe.png"), "utf8")).toBe("1");
    expect(readFileSync(join(root, "Projects/Other/STRA\u1e9eE.png"), "utf8")).toBe("2");
  });

  test("a note folder that moves names what the collection does not read (ER-18)", () => {
    const root = collection(
      {
        "Projects/A/A.md": "---\nnote_type: project\ntitle: A\n---\n",
        "Projects/A/one.png": "1",
        "Projects/A/In/k.secret": "k",
        "Projects/A/In/n.md": "",
        "Projects/A/lib/x/1.secret": "",
        "Projects/A/lib/2.secret": "",
      },
      'exclude_paths: ["**/*.secret"]\n',
    );
    mkdirSync(join(root, "Projects/A/None"));
    symlinkSync(folder(), join(root, "Projects/A/Far"), "junction");
    const change = plan(root, { path: "Projects/A/A.md", set: { title: "B" } });
    expect(change).toMatchObject({ unresolved: [], leftBehind: ["Projects/A/Far", "Projects/A/In/k.secret", "Projects/A/None", "Projects/A/lib"] });
  });

  test("each spelling of a path is the same path", () => {
    const root = collection(notes);
    expect(plan(root, { path: "./Inbox//N.md", renameTo: "./Inbox/../Else//N.md" })).toMatchObject({
      moves: [{ from: "Inbox/N.md", to: "Else/N.md" }],
      unresolved: [],
    });
    expect(plan(root, { path: "Inbox/N.md", renameTo: "Inbox/./N.md" })).toMatchObject({ moves: [], files: [], unresolved: [] });
  });
});

test("the rename command moves a note without a type, and an assignment still needs one (ER-7, ER-12)", () => {
  const root = collection({ "Inbox/N.md": "Free.\n", "Work/T.md": TASK("T", "See [[N]].\n") });
  const renamed = run("rename", root, "Inbox/N.md", "Inbox/O.md", "--write");
  expect([renamed.code, renamed.error]).toEqual([0, ""]);
  expect(JSON.parse(renamed.output)).toMatchObject({ moves: [{ from: "Inbox/N.md", to: "Inbox/O.md" }], written: true });
  expect(JSON.parse(renamed.output).read).toBeUndefined();
  expect(readFileSync(join(root, "Work/T.md"), "utf8")).toContain("[[O]]");
  expect(plan(root, { path: "Inbox/O.md", set: { about: null } }).unresolved).toContainEqual({ rule: "ER-12", message: "Inbox/O.md is not a managed note" });
});

test("a retype works beside a link, and in a collection that is reached through one", () => {
  const root = collection({ "Work/T.md": TASK("T") });
  const outside = folder();
  write(outside, "Far.md", TASK("Far"));
  symlinkSync(outside, join(root, "Shared"), "junction");
  const change = planRetype(readingOf(root, schemaDirectory), "Work/T.md", "note");
  expect(change).toMatchObject({ unresolved: [], targetPath: "Notes/T.md" });
  applyRetype(root, change);
  expect(existsSync(join(root, "Notes/T.md"))).toBe(true);
  expect(snapshot(outside)).toEqual({ "Far.md": TASK("Far") });
});

describe("reports have normalized paths (CR-33)", () => {
  const CAFE = "Caf\u00e9",
    CAFE_NFD = "Cafe\u0301";
  const paths = (root: string) => validateCollection({ collectionRoot: root, schemaDirectory }).results.map(({ rule_id, path }) => `${rule_id} ${path}`);

  test("a finding on a note and on an artifact has the composed path", () => {
    const root = collection({ [`Work/${CAFE_NFD}.md`]: TASK(CAFE, "", "about: 3\n") }, `metadata_directory: ${CAFE}\n`, CAFE_NFD);
    write(root, `${CAFE_NFD}/schemas/broken.md`, "---\nspecification_version: 0.1.0\n---\n");
    const found = paths(root);
    expect(found.some((line) => line.endsWith(` Work/${CAFE}.md`))).toBe(true);
    expect(found.some((line) => line.endsWith(` ${CAFE}/schemas/broken.md`))).toBe(true);
    expect(found.filter((line) => line !== line.normalize("NFC"))).toEqual([]);
  });

  test("a saved view is found in a metadata directory with the other form", () => {
    const config = `metadata_directory: ${CAFE}\nextensions: {"typedmark:queries": 0.1.0, "typedmark:views": 0.1.0}\n`;
    const root = collection({ "Work/T.md": TASK("T") }, config, CAFE_NFD);
    write(
      root,
      `${CAFE_NFD}/views/all.md`,
      "---\nspecification_version: 0.1.0\nview: all\ndescription: All tasks.\nquery:\n  specification_version: 0.1.0\n  note_types: [task]\n  select: [{kind: path, as: path}]\npresentation:\n  layout: table\n  fields: [{column: path}]\n---\n",
    );
    expect(viewInFolder(root, schemaDirectory, "all")).toMatchObject({ view: "all", rows: [{ path: "Work/T.md" }] });
  });

  test("validate gives a notice for a note that exists in both forms, outside the report", () => {
    const root = collection({ [`Inbox/${CAFE}.md`]: "One.\n", [`Inbox/${CAFE_NFD}.md`]: "Two.\n" });
    const both = Object.keys(snapshot(root)).filter((path) => path.startsWith("Inbox/")).length === 2;
    const { code, output, error } = run("validate", root);
    expect([code, JSON.parse(output).results]).toEqual([0, []]);
    expect(error.includes(`Notice: Inbox/${CAFE}.md is the path of 2 files`)).toBe(both);
  });
});
