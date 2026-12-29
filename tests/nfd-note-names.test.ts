import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { applyEdit, applyRetype, applySuggestions } from "../src/folder-writes";
import { validateCollection, readingOf } from "../src/folder";
import { type AddOptions, planAddition } from "../src/add-system";
import { planEdit, type EditRequest } from "../src/edits";
import { namesOnDisk } from "../src/names-on-disk";
import { planRetype } from "../src/retype";
import { suggestTypes, planSuggestions } from "../src/suggest-types";
import { recoverFiles } from "../src/journal";
import { applyUpdate } from "../src/update";
import * as release from "./update-fixture";

const { schemaDirectory, snapshot, write } = release;
/** One name in its two forms: composed (NFC), and with combining accents (NFD). */
const CAFE = "Caf\u00e9",
  CAFE_NFD = "Cafe\u0301";
const THE = "Th\u00e9",
  THE_NFD = "The\u0301";
const ETE = "\u00c9t\u00e9",
  ETE_NFD = "E\u0301te\u0301";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function folder(): string {
  const root = mkdtempSync(join(tmpdir(), "typedmark-names-"));
  roots.push(root);
  return root;
}
/** macOS finds a file under each form of its name, so one name cannot be two files there. */
const keepsForms = (() => {
  const root = mkdtempSync(join(tmpdir(), "typedmark-names-"));
  try {
    writeFileSync(join(root, CAFE_NFD), "");
    return !existsSync(join(root, CAFE)) && snapshot(root)[CAFE_NFD] === "";
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
})();

const SCHEMAS: Record<string, string> = {
  task: 'storage: {folder_pattern: Work, note_name_pattern: "{title}"}\nfrontmatter:\n  about: {type: link, format: note_link, nullable: true}',
  note: 'storage: {folder_pattern: Work, note_name_pattern: "{title}"}\nfrontmatter:\n  about: {type: link, format: note_link, nullable: true}',
  strict: 'storage: {folder_pattern: Work, note_name_pattern: "{title}"}\nheadings: {require_h1_title: true}',
  project: 'storage: {folder_pattern: Projects, note_name_pattern: "{title}", note_folder: optional}',
};
const TASK = (title: string, body = "", extra = "") => `---\nnote_type: task\ntitle: ${title}\n${extra}---\n${body}`;
function collection(notes: Record<string, string>): string {
  const root = folder();
  write(root, "typedmark.md", "---\nspecification_version: 0.1.0\nname: names\ndescription: Names on the disk.\n---\n");
  for (const [type, schema] of Object.entries(SCHEMAS))
    write(root, `.typedmark/schemas/${type}.md`, `---\nspecification_version: 0.1.0\ndescription: ${type}.\n${schema}\n---\n`);
  for (const [path, content] of Object.entries(notes)) write(root, path, content);
  return root;
}
/** The files below the root without the schemas, by the names that they have on the disk. */
const files = (root: string) =>
  Object.fromEntries(Object.entries(snapshot(root)).filter(([path]) => !path.startsWith(".typedmark/") && path !== "typedmark.md"));
const errors = (root: string) => validateCollection({ collectionRoot: root, schemaDirectory }).results.filter(({ severity }) => severity === "error");
function edit(root: string, request: EditRequest) {
  const plan = planEdit(readingOf(root, schemaDirectory), request);
  expect(plan.unresolved).toEqual([]);
  applyEdit(root, plan);
  expect(errors(root)).toEqual([]);
  return plan;
}

describe.if(keepsForms)("notes with a decomposed name", () => {
  test("a retype that keeps the path writes the file that is there", () => {
    const root = collection({ [`Work/${CAFE_NFD}.md`]: TASK(CAFE, "Text.\n"), "Work/Other.md": TASK("Other") });
    const plan = planRetype(readingOf(root, schemaDirectory), `Work/${CAFE_NFD}.md`, "note");
    expect(plan.unresolved).toEqual([]);
    expect(plan.targetPath).toBe(`Work/${CAFE}.md`);
    applyRetype(root, plan);
    expect(Object.keys(files(root)).sort()).toEqual([`Work/${CAFE_NFD}.md`, "Work/Other.md"]);
    expect(files(root)[`Work/${CAFE_NFD}.md`]).toContain("note_type: note");
    expect(errors(root)).toEqual([]);
  });

  test("an error on the re-typed note itself is no error on another note (RT-11)", () => {
    const root = collection({ [`Work/${CAFE_NFD}.md`]: TASK(CAFE) });
    const plan = planRetype(readingOf(root, schemaDirectory), `Work/${CAFE}.md`, "strict", { accept: [`Work/${CAFE}.md`] });
    expect(plan.unresolved).toHaveLength(1);
    expect(plan.affected).toEqual([]);
    expect(() => applyRetype(root, plan)).toThrow("unresolved");
  });

  test("a retype that moves the note removes the old file", () => {
    const root = collection({
      [`Work/${CAFE_NFD}.md`]: TASK(CAFE),
      [`Work/${THE_NFD}.md`]: TASK(THE, `See [[Work/${CAFE}]].\n`),
    });
    const plan = planRetype(readingOf(root, schemaDirectory), `Work/${CAFE}.md`, "project");
    expect(plan.unresolved).toEqual([]);
    applyRetype(root, plan);
    expect(Object.keys(files(root)).sort()).toEqual([`Projects/${CAFE}.md`, `Work/${THE_NFD}.md`].sort());
    expect(files(root)[`Work/${THE_NFD}.md`]).toBe(TASK(THE, `See [[Projects/${CAFE}]].\n`));
  });

  test("a move removes the old file and writes the new name composed", () => {
    const root = collection({ [`Work/${CAFE_NFD}.md`]: TASK(CAFE), "Work/Other.md": TASK("Other", `See [[${CAFE_NFD}]].\n`) });
    const plan = edit(root, { path: `Work/${CAFE}.md`, set: { title: THE_NFD } });
    expect(plan.moves).toEqual([{ from: `Work/${CAFE}.md`, to: `Work/${THE}.md` }]);
    expect(Object.keys(files(root)).sort()).toEqual(["Work/Other.md", `Work/${THE}.md`]);
    expect(files(root)["Work/Other.md"]).toBe(TASK("Other", `See [[${THE}]].\n`));
  });

  test("a rename takes both paths in each form", () => {
    const root = collection({ [`Inbox/${CAFE_NFD}.md`]: "Free.\n" });
    const plan = edit(root, { path: `Inbox/${CAFE_NFD}.md`, renameTo: `Inbox/${THE_NFD}.md` });
    expect(plan.moves).toEqual([{ from: `Inbox/${CAFE}.md`, to: `Inbox/${THE}.md` }]);
    expect(files(root)).toEqual({ [`Inbox/${THE}.md`]: "Free.\n" });
    // The other form of the same name is no other path.
    expect(planEdit(readingOf(root, schemaDirectory), { path: `Inbox/${THE}.md`, renameTo: `Inbox/${THE_NFD}.md` })).toMatchObject({ moves: [], files: [] });
  });

  test("an edit works beside another such note, and leaves it alone", () => {
    const root = collection({ [`Work/${CAFE_NFD}.md`]: TASK(CAFE, "Text.\n"), "Work/Other.md": TASK("Other") });
    edit(root, { path: "Work/Other.md", set: { about: null } });
    expect(files(root)).toEqual({ [`Work/${CAFE_NFD}.md`]: TASK(CAFE, "Text.\n"), "Work/Other.md": TASK("Other", "", "about: null\n") });
    // An edit in place keeps the name on the disk too.
    edit(root, { path: `Work/${CAFE}.md`, set: { about: "[[Other]]" } });
    expect(Object.keys(files(root)).sort()).toEqual([`Work/${CAFE_NFD}.md`, "Work/Other.md"]);
    expect(files(root)[`Work/${CAFE_NFD}.md`]).toContain("[[Other]]");
  });

  test("a rename rewrites the links inside such a note, in its own file", () => {
    const links = (name: string) => TASK(CAFE, `See [[${name}]] and [it](${name}.md).\n`, `about: "[[${name}]]"\n`);
    const root = collection({ [`Work/${CAFE_NFD}.md`]: links("Other"), "Work/Other.md": TASK("Other") });
    const plan = edit(root, { path: "Work/Other.md", set: { title: "Next" } });
    expect(plan.rewrites).toEqual([{ path: `Work/${CAFE}.md`, links: 3 }]);
    expect(files(root)).toEqual({ [`Work/${CAFE_NFD}.md`]: links("Next"), "Work/Next.md": TASK("Next") });
  });

  test("a note in a decomposed folder stays there, and a new name goes into that folder", () => {
    const root = collection({ [`${ETE_NFD}/${CAFE_NFD}/Plan.md`]: "One.\n", [`${ETE_NFD}/${THE}.md`]: "See [[Plan]].\n" });
    edit(root, { path: `${ETE}/${CAFE}/Plan.md`, renameTo: `${ETE}/${CAFE}/${THE}.md` });
    expect(files(root)).toEqual({
      [`${ETE_NFD}/${CAFE_NFD}/${THE}.md`]: "One.\n",
      [`${ETE_NFD}/${THE}.md`]: `See [[${ETE}/${CAFE}/${THE}]].\n`,
    });
    // An emptied folder goes, under the name that it has.
    edit(root, { path: `${ETE}/${CAFE}/${THE}.md`, renameTo: "Out.md" });
    expect(existsSync(join(root, ETE_NFD, CAFE_NFD))).toBe(false);
    expect(Object.keys(files(root)).sort()).toEqual([`${ETE_NFD}/${THE}.md`, "Out.md"].sort());
  });

  test("a note folder moves with its other files", () => {
    const root = collection({
      [`Projects/${CAFE_NFD}/${CAFE_NFD}.md`]: `---\nnote_type: project\ntitle: ${CAFE}\n---\n![[${THE}.png]]\n`,
      [`Projects/${CAFE_NFD}/${ETE_NFD}/${THE_NFD}.png`]: "image",
    });
    const plan = edit(root, { path: `Projects/${CAFE}/${CAFE}.md`, set: { title: "Bar" } });
    expect(plan.carried).toEqual([{ from: `Projects/${CAFE}/${ETE}/${THE}.png`, to: `Projects/Bar/${ETE}/${THE}.png` }]);
    expect(Object.keys(files(root)).sort()).toEqual(["Projects/Bar/Bar.md", `Projects/Bar/${ETE}/${THE}.png`]);
    expect(existsSync(join(root, "Projects", CAFE_NFD))).toBe(false);
  });

  test("a note that takes the path of a leaving one writes one file", () => {
    const root = collection({ "Inbox/A.md": "A.\n", [`Inbox/${CAFE_NFD}.md`]: "Coffee.\n" });
    edit(root, { path: "Inbox/A.md", renameTo: `Inbox/${CAFE}.md`, alsoRename: [{ from: `Inbox/${CAFE}.md`, to: `Inbox/${THE}.md` }] });
    expect(files(root)).toEqual({ [`Inbox/${CAFE_NFD}.md`]: "A.\n", [`Inbox/${THE}.md`]: "Coffee.\n" });
  });

  test("a target that a folder has in the other form is taken (ER-14)", () => {
    const root = collection({ "Inbox/A.md": "A.\n", [`Other/${CAFE_NFD}.md/x.png`]: "Mine.\n" });
    const plan = planEdit(readingOf(root, schemaDirectory), { path: "Inbox/A.md", renameTo: `Other/${CAFE}.md` });
    expect(plan.unresolved).toEqual([{ rule: "ER-14", message: `Other/${CAFE}.md is taken` }]);
  });

  test.if(sep === "\\")("a path with backslashes is the path with slashes", () => {
    const root = collection({ "Inbox/A.md": "A.\n", [`Inbox/${CAFE_NFD}.md`]: "Coffee.\n", [`${ETE_NFD}/${THE}.md`]: "Tea.\n" });
    expect(planEdit(readingOf(root, schemaDirectory), { path: "Inbox\\A.md", renameTo: `Inbox\\${CAFE}.md` }).unresolved).toEqual([
      { rule: "ER-14", message: expect.stringContaining(`would both be at Inbox/${CAFE}.md`) },
    ]);
    edit(root, { path: "Inbox\\A.md", renameTo: `${ETE}\\A.md` });
    expect(Object.keys(files(root)).sort()).toEqual([`${ETE_NFD}/A.md`, `${ETE_NFD}/${THE}.md`, `Inbox/${CAFE_NFD}.md`].sort());
  });

  test("a target that a file takes after the plan stops the write (ER-14)", () => {
    for (const name of [CAFE, CAFE_NFD]) {
      const root = collection({ "Inbox/A.md": "A.\n" });
      const plan = planEdit(readingOf(root, schemaDirectory), { path: "Inbox/A.md", renameTo: `Inbox/${CAFE}.md` });
      write(root, `Inbox/${name}.md`, "Mine.\n");
      const before = snapshot(root);
      expect(() => applyEdit(root, plan)).toThrow("is taken; nothing was written");
      expect(snapshot(root)).toEqual(before);
    }
  });

  test("a name in another case is the same name where the disk ignores case", () => {
    const root = collection({ "Inbox/A.md": "A.\n", [`${ETE_NFD}/${CAFE_NFD}.md`]: "Coffee.\n" });
    const ignoresCase = existsSync(join(root, "inbox"));
    const plan = planEdit(readingOf(root, schemaDirectory), { path: "Inbox/A.md", renameTo: `${ETE.toLowerCase()}/${CAFE.toLowerCase()}.md` });
    expect(plan.unresolved.length > 0).toBe(ignoresCase);
  });

  test("a suggested type is stored in the file that is there", () => {
    const root = collection({ [`Work/${CAFE_NFD}.md`]: TASK(CAFE).replace("task", "taks") });
    expect(applySuggestions(root, planSuggestions(readingOf(root, schemaDirectory), suggestTypes(readingOf(root, schemaDirectory)))).applied).toEqual([
      `Work/${CAFE}.md`,
    ]);
    expect(files(root)).toEqual({ [`Work/${CAFE_NFD}.md`]: TASK(CAFE) });
  });
});

describe.if(keepsForms)("one name in both forms", () => {
  const both = { [`Work/${CAFE}.md`]: TASK(CAFE, "One.\n"), [`Work/${CAFE_NFD}.md`]: TASK(CAFE, "Two.\n"), "Work/Other.md": TASK("Other") };
  const issue = { rule: "ER-14", message: expect.stringContaining(`Work/${CAFE}.md is the path of 2 files`) };

  test("each writer stops before it writes", () => {
    const root = collection(both);
    const before = snapshot(root);
    for (const request of [
      { path: `Work/${CAFE}.md`, set: { title: "Next" } },
      { path: "Work/Other.md", set: { title: "Next" } },
    ]) {
      const plan = planEdit(readingOf(root, schemaDirectory), request);
      expect(plan.unresolved).toEqual([issue]);
      expect(plan.files).toEqual([]);
      expect(() => applyEdit(root, plan)).toThrow("ER-14");
    }
    for (const path of [`Work/${CAFE}.md`, "Work/Other.md"]) {
      const plan = planRetype(readingOf(root, schemaDirectory), path, "note");
      expect(plan.unresolved).toEqual([issue]);
      expect(() => applyRetype(root, plan)).toThrow("unresolved");
    }
    const suggestions = [{ path: `Work/${CAFE}.md`, confidence: "high" as const, candidates: [{ type: "note", score: 1, reasons: [] }] }];
    expect(applySuggestions(root, planSuggestions(readingOf(root, schemaDirectory), suggestions)).applied).toEqual([]);
    expect(snapshot(root)).toEqual(before);
  });

  test("a second form that appears after the plan stops the write", () => {
    const root = collection({ [`Work/${CAFE_NFD}.md`]: TASK(CAFE), "Work/Other.md": TASK("Other") });
    const plan = planEdit(readingOf(root, schemaDirectory), { path: `Work/${CAFE}.md`, set: { title: "Next" } });
    write(root, `Work/${CAFE}.md`, TASK(CAFE));
    const before = snapshot(root);
    expect(() => applyEdit(root, plan)).toThrow("2 files");
    expect(snapshot(root)).toEqual(before);
  });

  test("a link and a nested collection are not the folder of the collection", () => {
    for (const other of ["link to the folder", "link to another folder", "nested collection"]) {
      const root = collection({ [`${ETE_NFD}/A.md`]: "A.\n", "Inbox/N.md": "See [[A]].\n" });
      const outside = folder();
      if (other === "nested collection") {
        write(root, `${ETE}/typedmark.md`, "---\nspecification_version: 0.1.0\nname: nested\ndescription: Nested.\n---\n");
        write(root, `${ETE}/A.md`, "Another A.\n");
      } else symlinkSync(other === "link to the folder" ? join(root, ETE_NFD) : outside, join(root, ETE), "junction");
      const nested = existsSync(join(root, ETE, "typedmark.md"));
      edit(root, { path: "Inbox/N.md", renameTo: "Inbox/O.md" });
      edit(root, { path: "Inbox/O.md", renameTo: `${ETE}/O.md` });
      expect(readFileSync(join(root, ETE_NFD, "O.md"), "utf8")).toBe("See [[A]].\n");
      expect(readFileSync(join(root, ETE_NFD, "A.md"), "utf8")).toBe("A.\n");
      if (nested) expect(existsSync(join(root, ETE, "O.md"))).toBe(false);
      expect(snapshot(outside)).toEqual({});
    }
  });

  test("a folder is not the note, and a file is not the folder", () => {
    const root = collection({ [`Work/${CAFE_NFD}.md`]: TASK(CAFE), [`${ETE_NFD}/A.md`]: "A.\n", "Inbox/N.md": "N.\n", [ETE]: "A file." });
    mkdirSync(join(root, `Work/${CAFE}.md`));
    edit(root, { path: "Inbox/N.md", renameTo: `${ETE}/N.md` });
    expect(Object.keys(files(root)).sort()).toEqual([ETE, `${ETE_NFD}/A.md`, `${ETE_NFD}/N.md`, `Work/${CAFE_NFD}.md`].sort());
  });

  test("a folder in both forms is no problem when each path is one file", () => {
    const root = collection({ [`${ETE}/A.md`]: "A.\n", [`${ETE_NFD}/B.md`]: "See [[A]].\n" });
    edit(root, { path: `${ETE}/A.md`, renameTo: `${ETE}/C.md` });
    expect(files(root)).toEqual({ [`${ETE}/C.md`]: "A.\n", [`${ETE_NFD}/B.md`]: "See [[C]].\n" });
  });
});

describe.if(keepsForms)("update and add", () => {
  const CALL = `Tasks/${CAFE_NFD}.md`;
  const call = release.CALL.replace("title: Call", `title: ${CAFE}`).replace("People/Ann", `People/${THE}`).replace("[[Ann]]", `[[${THE}]]`);
  const ann = release.ANN.replace("title: Ann", `title: ${THE}`);
  const notes = { [`People/${THE_NFD}.md`]: ann, [CALL]: call };
  const mine = (root: string) => Object.keys(files(root)).sort();

  test("an update migrates such a note in its own file", async () => {
    const [from, to] = [release.system(), release.second()];
    const root = await release.collection(from, notes);
    const plan = release.plan(root, from, to);
    expect(release.problems(plan)).toEqual([]);
    applyUpdate(root, plan);
    expect(mine(root)).toEqual([CALL, `People/${THE_NFD}.md`].sort());
    expect(files(root)[CALL]).toBe(call.replace("due:", "due_date:").replace("# morning\n", "# morning\nplace: desk\n"));
  });

  const contacts = () =>
    release.system({
      version: "0.2.0",
      storage: { person: '{folder_pattern: Contacts, note_name_pattern: "{title}"}' },
      changes: ["      - {op: change_storage, note_type: person}"],
    });
  test("an update moves such a note, and puts it back under its own name after a failure", async () => {
    const [from, to] = [release.system(), contacts()];
    const root = await release.collection(from, notes);
    const before = snapshot(root);
    const plan = release.plan(root, from, to);
    expect(release.problems(plan)).toEqual([]);
    // The second write fails, because a folder is in its place.
    const broken = { ...plan, files: [...plan.files, { path: `Contacts/${THE}.md/x.md`, content: Buffer.from("") }] };
    expect(() => applyUpdate(root, broken)).toThrow();
    expect(snapshot(root)).toEqual(before);
    applyUpdate(root, plan);
    expect(mine(root)).toEqual([`Contacts/${THE}.md`, CALL].sort());
    expect(files(root)[CALL]).toBe(call.replace(`[[People/${THE}]]`, `[[Contacts/${THE}]]`));
  });

  test("an interrupted update is recovered under the names on the disk", async () => {
    const [from, to] = [release.system(), contacts()];
    const root = await release.collection(from, notes);
    const before = snapshot(root);
    const plan = release.plan(root, from, to);
    // A process that stops after the writes: the work folder is still there.
    const work = join(root, ".typedmark-update");
    const kept = join(folder(), "work");
    const stop = { ...plan, removed: [...plan.removed, { path: "gone.md", before: "" }] };
    expect(() => applyUpdate(root, stop)).toThrow("gone.md changed");
    mkdirSync(kept);
    const entries = [...plan.files.map(({ path, before }) => ({ path, before })), ...plan.removed];
    entries.forEach(({ path, before }, index) => before !== undefined && writeFileSync(join(kept, `${index}.old`), readFileSync(join(root, path))));
    applyUpdate(root, plan);
    const after = plan.files.map(({ path, content }) => ({ path, content }));
    const digest = (content: Buffer) => new Bun.CryptoHasher("sha256").update(content).digest("hex");
    writeFileSync(
      join(kept, "journal.json"),
      JSON.stringify({ entries: entries.map((entry, index) => ({ ...entry, after: after[index] && digest(after[index]!.content) })), folders: ["Contacts"] }),
    );
    renameSync(kept, work);
    recoverFiles(root);
    expect(snapshot(root)).toEqual(before);
  });

  test("an update sees a hidden file and a hidden folder that have the other form", async () => {
    const config = 'exclude_paths: [".git/**", "Contacts/*.md"]\n';
    const from = release.system({ config }),
      to = release.system({
        config,
        version: "0.2.0",
        storage: { person: `{folder_pattern: "${ETE}", note_name_pattern: "{title}"}` },
        changes: ["      - {op: change_storage, note_type: person}"],
      });
    const root = await release.collection(from, notes);
    mkdirSync(join(root, ETE_NFD));
    const plan = release.plan(root, from, to);
    expect(release.problems(plan)).toEqual([]);
    write(root, `${ETE_NFD}/${THE_NFD}.md`, "Later.\n");
    const before = snapshot(root);
    expect(() => applyUpdate(root, plan)).toThrow("is taken; nothing was written");
    expect(snapshot(root)).toEqual(before);
    rmSync(join(root, ETE_NFD, `${THE_NFD}.md`));
    applyUpdate(root, plan);
    expect(mine(root)).toEqual([`${ETE_NFD}/${THE}.md`, CALL].sort());
  });

  const other = () => {
    const root = folder();
    write(
      root,
      "typedmark.md",
      `---\nspecification_version: 0.1.0\nextensions: {"typedmark:systems": 0.1.0}\nname: places\ndescription: Places.\nversion: 0.1.0\nmandatory_tags: [mine]\nscaffold:\n  notes: [{path: "${ETE}/${CAFE}.md", note_type: place}]\n---\n`,
    );
    const place = release.schema("place", `{folder_pattern: "${ETE}"}`, ["title: {type: text, nullable: true}"]);
    write(root, ".typedmark/schemas/place.md", place);
    return root;
  };
  const add = (collectionRoot: string, options?: AddOptions) => planAddition({ collectionRoot, systemRoot: other(), schemaDirectory, options });

  test("a system adds its tags to such a note in its own file", async () => {
    const root = await release.collection(release.system(), notes);
    const plan = add(root);
    expect(plan.unresolved).toEqual([]);
    expect(plan.tagged.sort()).toEqual([`People/${THE}.md`, `Tasks/${CAFE}.md`]);
    applyUpdate(root, plan);
    expect(mine(root)).toEqual([CALL, `People/${THE_NFD}.md`].sort());
    for (const content of Object.values(files(root))) expect(content).toContain("mine");
  });

  test("a starter note finds its folder and its place in each form", async () => {
    const root = await release.collection(release.system(), { [`${ETE_NFD}/A.md`]: "Free.\n" });
    const plan = add(root, { starters: true });
    expect(plan.unresolved).toEqual([]);
    applyUpdate(root, plan);
    expect(mine(root)).toEqual([`${ETE_NFD}/A.md`, `${ETE_NFD}/${CAFE}.md`].sort());
    const taken = await release.collection(release.system(), { [`${ETE_NFD}/${CAFE_NFD}.md`]: "Free.\n" });
    expect(add(taken, { starters: true }).starters).toEqual([{ path: `${ETE}/${CAFE}.md`, action: "taken" }]);
  });

  test("a note in both forms stops an update and an addition", async () => {
    const [from, to] = [release.system(), release.second()];
    const root = await release.collection(from, { ...notes, [CALL.normalize("NFC")]: call });
    const message = expect.stringContaining(`Tasks/${CAFE}.md is the path of 2 files`);
    for (const plan of [release.plan(root, from, to), add(root)]) {
      expect(plan.unresolved).toEqual([{ rule: "ER-14", message }]);
      expect(plan.files).toEqual([]);
    }
  });
});

test("names without another form are taken as they are, and each folder is read once", () => {
  const root = collection({ "Work/A.md": "", [`Work/${CAFE}.md`]: "" });
  const disk = namesOnDisk(root);
  for (const path of ["Work/A.md", "Work/New.md", "New/Sub/A.md", "Work/A.md/x.md", "typedmark.md"]) expect(disk.of(path)).toBe(path);
  expect(disk.of(`Work/${CAFE}.md`).normalize("NFC")).toBe(`Work/${CAFE}.md`);
  // The folder is known, so what changes in it later does not matter to this reading.
  write(root, "Work/Later.md", "");
  expect(disk.forms("Work/Later.md")).toEqual(["Work/Later.md"]);
  expect(dirname(disk.of(`${ETE}/${THE}.md`))).toBe(ETE);
});
