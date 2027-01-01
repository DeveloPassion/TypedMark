import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { bundleEngine, filesBelow, runEngine, schemaData } from "../scripts/check-engine";
import { diskFiles } from "../src/disk-files";
import type { EditPlan, OpenCollection, Reading } from "../src/engine";
import * as onDisk from "../src/engine";
import { readingOf, schemasIn } from "../src/folder";
import { applyEdit, applyRetype, applySuggestions } from "../src/folder-writes";
import { ignoresCase } from "../src/names";
import { WORK } from "../src/paths";
import { MemoryFiles, VaultWriter } from "../src/engine";
import { DEVICE, sorted, Vault } from "./vault-fixture";

type Engine = typeof onDisk;
const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
const registry = schemasIn(schemaDirectory);
let bundled: Engine;
const schemas = new Map<Engine, onDisk.SchemaRegistry>([[onDisk, registry]]);
beforeAll(async () => {
  bundled = runEngine(await bundleEngine()) as unknown as Engine;
  schemas.set(bundled, new bundled.SchemaRegistry(schemaData(schemaDirectory)));
});
const roots: string[] = [];
afterAll(() => roots.forEach((root) => fs.rmSync(root, { recursive: true, force: true })));

const HERE = { windows: false, folder: "" };
const runtime = { instant: () => "2026-12-29T10:00:00Z", uuid: () => "00000000-0000-4000-8000-000000000001" };
const LINK = "type: link, format: note_link, nullable: true";
const type = (name: string, storage: string, fields: string, more = "") =>
  `---\nspecification_version: 0.4.0\nnote_type: ${name}\ndescription: D.\nstorage: {${storage}}\n${more}frontmatter:\n${fields}---\n`;
const START: Record<string, string> = {
  "typedmark.md": `---\nspecification_version: 0.4.0\nname: files\ndescription: F.\nmandatory_tags: [own]\nexclude_paths: [Private/**, "**/skip/**", "**/*.secret.md"]\n---\n`,
  ".typedmark/schemas/project.md": type(
    "project",
    'folder_pattern: Projects, note_name_pattern: "{title}", note_folder: optional',
    "  code: {type: text, nullable: true}\n  budget: {type: integer, nullable: true}\n",
    "headings: {required_h2: [Goal]}\n",
  ),
  ".typedmark/schemas/task.md": type(
    "task",
    'folder_pattern: Tasks, note_name_pattern: "{title}"',
    `  status: {type: text, default_value: todo, allowed_values: [todo, done]}\n  parent: {${LINK}, targets: [project]}\n`,
  ),
  ".typedmark/schemas/person.md": type("person", 'folder_pattern: People, note_name_pattern: "{title}"', "  email: {type: text}\n"),
  "Projects/P/P.md":
    "---\nnote_type: project\ntitle: P\ntags: [own]\ncode: x\nbudget: 3\n---\n\n## Goal\n\nSee [[A]] and ![[plan.png]].\n\n## Notes\n\nText.\n",
  "Projects/P/Side.md": "About [the project](P.md) and [[Projects/P/P]].\n",
  "Projects/P/plan.png": "p",
  "Projects/P/deep/doc.pdf": "d",
  "Projects/P/skip/old.md": "old",
  "Projects/P/Mine.secret.md": "secret",
  "Projects/Q.md": "---\nnote_type: project\ntitle: Q\ntags: [own]\n---\n\n## Goal\n",
  "Tasks/P/A.md": '---\nnote_type: task\ntitle: A\ntags: [own]\nparent: "[[Projects/P/P]]"\n---\n\nBody.\n',
  "Tasks/B.md": "---\nnote_type: task\ntitle: B\nstatus: done\n---\n",
  "Tasks/P/Wrong.md": "---\nnote_type: task\ntitle: Wrong\n---\n",
  "People/Loose.md": "---\ntitle: Loose\nemail: loose@example.org\ntags: [own]\n---\nHi [[Q]].\n",
  "Inbox/Cafe\u0301.md": "[[Projects/P/P|the project]]\n",
  "Private/x.md": "[[Projects/P/P]]",
  "Sub/typedmark.md": "x",
  "Sub/y.md": "y",
  "Board.canvas": '{"nodes":[{"id":"1","type":"file","file":"Projects/P/P.md"}],"edges":[]}',
};

function collection(files = START): string {
  const root = fs.mkdtempSync(join(tmpdir(), "typedmark-files-"));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    fs.mkdirSync(dirname(join(root, path)), { recursive: true });
    fs.writeFileSync(join(root, path), content);
  }
  fs.mkdirSync(join(root, "Empty"));
  // No privilege is necessary for this kind of link on Windows.
  fs.symlinkSync(join(root, "People"), join(root, "Projects/P/linked"), "junction");
  return root;
}

/** The collection in memory, walked as a plugin walks a vault. */
function walked(engine: Engine, root: string): OpenCollection {
  const files = new engine.MemoryFiles([], { ignoresCase: ignoresCase(diskFiles(root)) });
  const open = new engine.OpenCollection(schemas.get(engine)!, files);
  const scope = engine.scopeOf(new Uint8Array(fs.readFileSync(join(root, "typedmark.md"))));
  const walk = (folder: string) => {
    for (const { name, kind } of diskFiles(root).list(folder)) {
      const path = folder ? `${folder}/${name}` : name;
      if (!folder && engine.isWork(name)) continue;
      if (kind === "file") open.set(path, scope.excludes(path, "file") ? undefined : new Uint8Array(fs.readFileSync(join(root, path))));
      else if (kind === "link") open.mark(path, "link");
      else if (scope.excludes(path, "folder")) open.mark(path, "unlisted");
      else {
        open.mark(path, "folder");
        walk(path);
      }
    }
  };
  walk("");
  return open;
}
const windows = process.platform === "win32";

const plans: Record<string, (engine: Engine, reading: Reading) => EditPlan | undefined> = {
  "an edit": ({ planEdit }, reading) => planEdit(reading, { path: "Tasks/B.md", set: { status: "todo", parent: "[[Q]]" }, runtime }),
  "a rename with links and carried files": ({ planEdit }, reading) => planEdit(reading, { path: "Projects/P/P.md", renameTo: "Projects/Z/Z.md", runtime }),
  "a rename of the folder to another case": ({ planEdit }, reading) => planEdit(reading, { path: "Projects/P/P.md", renameTo: "projects/P/P.md", runtime }),
  "a rename into an excluded folder": ({ planEdit }, reading) => planEdit(reading, { path: "Tasks/B.md", renameTo: "Private/B.md", runtime }),
  "a rename through a link": ({ planEdit }, reading) => planEdit(reading, { path: "Tasks/B.md", renameTo: "Projects/P/linked/B.md", runtime }),
  "a rename into a nested collection": ({ planEdit }, reading) => planEdit(reading, { path: "Tasks/B.md", renameTo: "Sub/B.md", runtime }),
  "a rename onto an excluded file": ({ planEdit }, reading) => planEdit(reading, { path: "Projects/P/P.md", renameTo: "Projects/P/Mine.secret.md", runtime }),
  "a repair": ({ planRepair }, reading) => planRepair(reading).edit,
  "a new note": ({ planCreate }, reading) => planCreate(reading, { noteType: "task", values: { title: "New", parent: "[[P]]", tags: ["own"] }, runtime }).edit,
  "a retype": ({ planRetype }, reading) =>
    planRetype(reading, "Projects/P/P.md", "task", { runtime, accept: ["Tasks/P/A.md", "Tasks/P/Wrong.md"], values: { parent: "[[Q]]" } }).edit,
  "a retype the other way": ({ planRetype }, reading) => planRetype(reading, "Tasks/P/A.md", "project", { runtime }).edit,
  "a first type": ({ planRetype }, reading) => planRetype(reading, "People/Loose.md", "person", { runtime }).edit,
};

describe("a plan through the bundle, with files in memory, is the one from the folder", () => {
  const root = collection();
  /** The answer of each planner, and not only the part that a writer needs. */
  const answers: Record<string, (engine: Engine, reading: Reading) => unknown> = {
    ...plans,
    "the answer of a repair": ({ planRepair }, reading) => planRepair(reading, { type: "task", skip: ["Tasks/B.md"] }),
    "the answer of a creation": ({ planCreate }, reading) => planCreate(reading, { noteType: "project", values: { title: "Q" }, runtime }),
    "the answer of a creation without a name": ({ planCreate }, reading) => planCreate(reading, { noteType: "person", values: {}, runtime }),
    "the answer of a retype": ({ planRetype }, reading) => planRetype(reading, "Projects/P/P.md", "person", { runtime }),
    "the types that fit": ({ suggestTypes }, reading) => suggestTypes(reading),
    "the write of these types": ({ planSuggestions, suggestTypes }, reading) =>
      planSuggestions(
        reading,
        suggestTypes(reading).map((one) => ({ ...one, confidence: "high" as const })),
      ),
    "the findings of an edit": ({ findingsOfEdit, planEdit }, reading) =>
      findingsOfEdit(reading, "Tasks/B.md", planEdit(reading, { path: "Tasks/B.md", set: { status: "never" }, runtime }), ["status"]),
    "the diff of a rename": ({ diffOf, planEdit }, reading) =>
      diffOf(reading, planEdit(reading, { path: "Projects/P/P.md", renameTo: "Projects/Z/Z.md", runtime }), "Projects/Z/Z.md"),
    "another name for the metadata directory": ({ planMetadataDirectory }, reading) => planMetadataDirectory(reading, "Types"),
    "a name for the metadata directory that is taken": ({ planMetadataDirectory }, reading) => planMetadataDirectory(reading, "tasks"),
    "the change of a rename": ({ changeOf, planEdit }, reading) => {
      const change = changeOf(reading, planEdit(reading, { path: "Projects/P/P.md", renameTo: "Projects/Z/Z.md", runtime }));
      const text = (bytes?: Uint8Array) => bytes && new TextDecoder().decode(bytes);
      return {
        ...change,
        files: change.files.map((file) => ({ ...file, content: text(file.content), before: text(file.before) })),
        removed: change.removed.map((file) => ({ ...file, before: text(file.before) })),
      };
    },
  };
  test.each(Object.keys(answers))("%s", (name) => {
    const reading = walked(bundled, root).reading({ windows, folder: root });
    const [memory, disk] = [answers[name]!(bundled, reading), answers[name]!(onDisk, readingOf(root, schemaDirectory, { registry }))];
    expect(memory).toEqual(disk);
    expect(disk).not.toBeUndefined();
  });

  test("the plans are about what they say", () => {
    const reading = readingOf(root, schemaDirectory, { registry });
    const of = (name: string) => plans[name]!(onDisk, reading)!;
    const renamed = of("a rename with links and carried files");
    expect(renamed.unresolved).toEqual([]);
    expect(renamed.carried.map(({ to }) => to)).toEqual(["Projects/Z/deep/doc.pdf", "Projects/Z/plan.png"]);
    expect(renamed.leftBehind).toEqual(["Projects/P/Mine.secret.md", "Projects/P/linked", "Projects/P/skip"]);
    expect(renamed.notRewritten).toEqual(["Board.canvas"]);
    expect(of("a rename through a link").unresolved).toEqual([
      { rule: "ER-14", message: "Projects/P/linked/B.md cannot be used: Projects/P/linked is a link to another folder" },
    ]);
    expect(of("a rename into a nested collection").unresolved[0]!.message).toContain("Sub is a collection of its own");
    for (const name of ["a repair", "a new note", "a retype", "a retype the other way", "a first type"]) {
      expect(of(name).unresolved).toEqual([]);
      expect(of(name).files.length).toBeGreaterThan(0);
    }
  });
});

test("the change of a plan is what the writer leaves on the disk", () => {
  const written: string[] = [];
  const check = (root: string, engine: Engine, plan: Parameters<Engine["changeOf"]>[1], write: () => void) => {
    const change = engine.changeOf(walked(engine, root).reading(HERE), plan);
    const expected = new Map(filesBelow(root));
    const take = (path: string) => {
      const content = expected.get(path)!;
      expected.delete(path);
      return content;
    };
    // Each step, in an order in which no place is taken.
    for (const { path, before } of change.files) if (before) expect(expected.get(path)).toEqual(before);
    for (const { path, before } of change.removed) expect(take(path)).toEqual(before);
    const carried = change.carried.map(({ from, to }) => [to, take(from)] as const);
    for (const [path, content] of [...carried, ...change.files.map((file) => [file.path, file.content] as const)]) expected.set(path, content);
    const recased = [...expected].map(([path, content]): [string, Uint8Array] => {
      const folder = change.recased.findLast(({ from }) => path.startsWith(`${from}/`));
      return [folder ? folder.to + path.slice(folder.from.length) : path, content];
    });
    write();
    const sorted = (files: Iterable<[string, Uint8Array]>) => [...files].sort(([left], [right]) => (left < right ? -1 : 1));
    expect(sorted(filesBelow(root))).toEqual(sorted(recased));
  };
  for (const [name, planned] of Object.entries(plans)) {
    const root = collection();
    const plan = planned(bundled, walked(bundled, root).reading({ windows, folder: root }));
    if (!plan || plan.unresolved.length) continue;
    check(root, bundled, plan, () => applyEdit(root, plan));
    written.push(name);
  }
  expect(written).toEqual(
    expect.arrayContaining([
      "an edit",
      "a rename with links and carried files",
      "a repair",
      "a new note",
      "a retype",
      "a retype the other way",
      "a first type",
    ]),
  );

  const root = collection();
  const reading = readingOf(root, schemaDirectory, { registry });
  const plan = onDisk.planSuggestions(
    reading,
    onDisk.suggestTypes(reading).map((one) => ({ ...one, confidence: "high" })),
  );
  expect(plan.applied).toEqual(["People/Loose.md"]);
  check(root, onDisk, plan.write, () => applySuggestions(root, plan));
});

test("a vault and a folder have the same files after the same plan", async () => {
  let written = 0;
  for (const planned of Object.values(plans)) {
    const root = collection();
    const vault = new Vault({}, { ignoresCase: ignoresCase(diskFiles(root)) });
    for (const [path, content] of filesBelow(root)) vault.put(path, content);
    // The app shows a name in NFC, and the plan has it from there.
    const files = new MemoryFiles([], vault.options);
    for (const [path, { content }] of vault.items) if (path) content ? files.set(path.normalize("NFC"), content) : files.mark(path.normalize("NFC"), "folder");
    const reading = new onDisk.OpenCollection(registry, files).reading({ windows, folder: root });
    const [plan, own] = [planned(onDisk, reading), planned(onDisk, readingOf(root, schemaDirectory, { registry }))];
    if (!plan || !own || own.unresolved.length) continue;
    applyEdit(root, own);
    expect(await new VaultWriter(vault, DEVICE).write(onDisk.changeOf(reading, plan), plan.state)).toEqual({ kind: "written" });
    const texts = filesBelow(root).map(([path, content]) => [path.normalize("NFC"), new TextDecoder().decode(content)] as const);
    expect(vault.files()).toEqual(sorted(Object.fromEntries(texts)));
    written++;
  }
  expect(written).toBeGreaterThan(6);
});

test("a change stops when a file is not the one of the plan", () => {
  const open = walked(bundled, collection());
  const plan = bundled.planEdit(open.reading(HERE), { path: "Projects/P/P.md", renameTo: "Projects/Z/Z.md", runtime });
  const change = () => bundled.changeOf(open.reading(HERE), plan);
  expect(change().removed.map(({ path }) => path)).toContain("Projects/P/P.md");
  open.set("Projects/P/P.md", new TextEncoder().encode("another text"));
  expect(change).toThrow("Projects/P/P.md changed after the plan; nothing was written");
  open.delete("Projects/P/P.md");
  expect(change).toThrow("Projects/P/P.md changed after the plan; nothing was written");
});

test("a state in memory tells what changed after a plan", () => {
  const open = walked(bundled, collection());
  const plan = bundled.planEdit(open.reading(HERE), { path: "Tasks/B.md", set: { status: "todo" }, runtime });
  const look = () => bundled.refuseChanged(plan.state, bundled.collectionState(open.reading(HERE).files));
  look();
  open.set("People/Loose.md", new TextEncoder().encode("mine"));
  expect(look).toThrow("The collection changed after the plan: People/Loose.md. Make the plan again; nothing was written");
});

test("no planner starts beside another write", () => {
  const reading = walked(bundled, collection()).reading({ ...HERE, interrupted: "A write was interrupted" });
  const stopped = [{ rule: "ER-14", message: "A write was interrupted" }];
  const { planCreate, planEdit, planRepair, planRetype, planSuggestions } = bundled;
  expect(planEdit(reading, { path: "Tasks/B.md", set: { status: "todo" } }).unresolved).toEqual(stopped);
  expect(planCreate(reading, { noteType: "person", values: { title: "N", email: "n" } }).unresolved).toEqual(stopped);
  expect(planRepair(reading).edit.unresolved).toEqual(stopped);
  expect(planRetype(reading, "Tasks/B.md", "person").unresolved).toEqual(stopped);
  expect(() => planSuggestions(reading, [])).toThrow("ER-14: A write was interrupted");
});

test("a retype writes nothing, and makes no copy", () => {
  const root = collection();
  const spies = (["mkdtempSync", "mkdirSync", "cpSync", "copyFileSync", "writeFileSync", "renameSync", "unlinkSync"] as const).map((name) => spyOn(fs, name));
  try {
    const plan = onDisk.planRetype(readingOf(root, schemaDirectory, { registry }), "Projects/P/P.md", "task", {
      runtime,
      accept: ["Tasks/P/A.md", "Tasks/P/Wrong.md"],
      values: { parent: "[[Q]]" },
    });
    expect(plan.unresolved).toEqual([]);
    expect(plan.moves[0]).toEqual({ from: "Projects/P/P.md", to: "Tasks/P.md" });
    expect(spies.map((spy) => spy.mock.calls.length)).toEqual(spies.map(() => 0));
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});

describe("on a disk that ignores case", () => {
  const encoded = Object.entries(START).map(([path, text]) => [path, new TextEncoder().encode(text)] as const);
  const opened = (ignoresCase: boolean) => new onDisk.OpenCollection(registry, new onDisk.MemoryFiles(encoded, { ignoresCase }));
  const rename = (open: OpenCollection, path: string, renameTo: string) => onDisk.planEdit(open.reading(HERE), { path, renameTo, runtime });

  test("a rename changes the case of a folder, and only when all of it goes along", () => {
    const open = opened(true);
    for (const path of ["Projects/Q.md", "Projects/P/skip", "Projects/P/Mine.secret.md"]) open.delete(path);
    const moved = { path: "Projects/P/P.md", renameTo: "projects/P/P.md" };
    expect(rename(open, moved.path, moved.renameTo)).toMatchObject({ unresolved: [], recased: [{ from: "Projects", to: "projects" }] });
    // An empty folder goes along, and one that nobody listed can hold something.
    open.mark("Projects/Old", "folder");
    expect(rename(open, moved.path, moved.renameTo).unresolved).toEqual([]);
    for (const [path, kind] of [
      ["Projects/skip", "unlisted"],
      ["Projects/way", "link"],
    ] as const) {
      open.mark(path, kind);
      expect(rename(open, moved.path, moved.renameTo).unresolved[0]!.message).toContain(`${path} would stay in the folder Projects`);
      open.delete(path);
    }
    expect(rename(opened(false), "Tasks/B.md", "tasks/B.md")).toMatchObject({ unresolved: [], moves: [{ from: "Tasks/B.md", to: "tasks/B.md" }] });
    expect(rename(opened(false), "Tasks/B.md", "tasks/B.md").recased).toBeUndefined();
  });

  test("an emptied folder keeps its name until the caller says that it is gone", () => {
    const open = opened(true);
    open.mark("Later", "folder");
    open.set("Later/One.md", new TextEncoder().encode("one"));
    open.delete("Later/One.md");
    expect(rename(open, "Inbox/Cafe\u0301.md", "later/C.md").unresolved[0]!.message).toBe(
      "later/C.md cannot be used: the name of the folder later on the disk is Later",
    );
    open.delete("Later");
    expect(rename(open, "Inbox/Cafe\u0301.md", "later/C.md").unresolved).toEqual([]);
  });

  test("a letter outside ASCII has two cases too", () => {
    const open = opened(true);
    open.set("\u00c9t\u00e9/One.md", new TextEncoder().encode("one"));
    expect(rename(open, "Tasks/B.md", "\u00e9t\u00e9/B.md").unresolved[0]!.message).toBe(
      "\u00e9t\u00e9/B.md cannot be used: the name of the folder \u00e9t\u00e9 on the disk is \u00c9t\u00e9",
    );
    expect(rename(open, "\u00c9t\u00e9/One.md", "\u00e9t\u00e9/One.md")).toMatchObject({
      unresolved: [],
      recased: [{ from: "\u00c9t\u00e9", to: "\u00e9t\u00e9" }],
    });
    // One letter never stands for two, and a name of the format has only letters in ASCII.
    const files = new onDisk.MemoryFiles([["stra\u00dfe.md"], ["\u017fchemas.md"]], { ignoresCase: true });
    expect([files.exists("STRA\u1e9eE.md"), files.exists("STRASSE.md"), files.exists("schemas.md")]).toEqual([false, false, false]);
  });
});

test("files in memory know folders, links, and folders that nobody listed", () => {
  const files = new onDisk.MemoryFiles([["a/one.md"], ["b/two.md"]]);
  files.mark("empty", "folder");
  files.mark("a", "folder");
  files.mark("closed", "unlisted");
  files.mark("way", "link");
  expect(files.list("").map(({ name, kind }) => `${name}: ${kind}`)).toEqual(["a: folder", "b: folder", "closed: folder", "empty: folder", "way: link"]);
  expect(files.list("empty")).toEqual([]);
  // A folder that was only the way to a file goes with it.
  for (const path of ["a/one.md", "b/two.md"]) expect(files.delete(path)).toBe(true);
  expect([files.kind("a"), files.kind("b")]).toEqual(["folder", undefined]);
  for (const path of ["closed", "way"]) {
    // Nobody knows what is there, so nothing gets a place in it, and it is no empty folder.
    files.set(`${path}/in.md`, new Uint8Array());
    files.mark(`${path}/sub`, "folder");
    for (const ask of [() => files.list(path), () => files.read(path)]) {
      let error: unknown;
      try {
        ask();
      } catch (thrown) {
        error = thrown;
      }
      expect(onDisk.reasonOf(error)).toBeDefined();
    }
    expect([files.exists(`${path}/in.md`), files.exists(path), files.has(path)]).toEqual([false, true, false]);
  }
  // The walk after a change of the exclusions lists the folder.
  files.mark("closed", "folder");
  files.set("closed/in.md", new Uint8Array());
  expect(files.list("closed")).toEqual([{ name: "in.md", kind: "file" }]);
  files.mark("closed", "unlisted");
  expect(files.exists("closed/in.md")).toBe(false);
  for (const path of ["closed", "way", "empty", "a"]) expect(files.delete(path)).toBe(true);
  expect(files.list("")).toEqual([]);
});

test("a collection that came from a folder gives no reading, because it does not have everything", () => {
  const open = new onDisk.OpenCollection(registry).load({ files: () => new onDisk.MemoryFiles([]), blockedPaths: new Set(), fingerprint: "1" });
  expect(() => open.reading(HERE)).toThrow("comes from a folder");
  expect(() => open.mark("A", "folder")).toThrow("comes from a folder");
});

test("the configuration tells what to read", () => {
  const { isWork, scopeOf } = onDisk;
  const scope = scopeOf(
    new TextEncoder().encode('---\nmetadata_directory: Types\nexclude_paths: [Private/**, "**/*.tmp.md", "Types/**", typedmark.md]\n---\n'),
  );
  expect(scope.metadata).toBe("Types");
  expect([scope.excludes("Private", "folder"), scope.excludes("Private/x.md", "file"), scope.excludes("A/n.tmp.md", "file")]).toEqual([true, true, true]);
  expect([scope.excludes("A", "folder"), scope.excludes("A/n.md", "file"), scope.excludes(".git", "folder")]).toEqual([false, false, false]);
  // No pattern leaves out what the collection is made of.
  for (const path of ["typedmark.md", "Types", "Types/schemas/a.md"]) expect([scope.governs(path), scope.excludes(path, "file")]).toEqual([true, false]);
  expect([scope.governs("Typesetting"), scope.governs("A/typedmark.md"), scope.governs(".typedmark")]).toEqual([false, false, false]);
  for (const broken of [undefined, new TextEncoder().encode("---\nmetadata_directory: [\n---\n"), new Uint8Array([255])]) {
    const standard = scopeOf(broken);
    expect([standard.metadata, standard.excludes(".git", "folder"), standard.excludes("A.md", "file")]).toEqual([".typedmark", true, false]);
  }
  expect([WORK, `${WORK}-1a2b`, "Notes"].map(isWork)).toEqual([true, true, false]);
});

test("a plan that is refused gives no change", () => {
  const reading = walked(bundled, collection()).reading(HERE);
  const taken = bundled.planEdit(reading, { path: "Tasks/B.md", renameTo: "Tasks/P/A.md", runtime });
  expect(taken.unresolved).not.toEqual([]);
  expect([taken.files, taken.removed]).toEqual([[], []]);
  expect(() => bundled.changeOf(reading, taken)).toThrow("The plan has unresolved issues; nothing was written");
  // Another note points to this one through a field for its type, and nobody accepted that.
  const retype = bundled.planRetype(reading, "Projects/P/P.md", "task", { runtime, values: { parent: "[[Q]]" } });
  expect(retype.affected.map(({ path }) => path)).toContain("Tasks/P/A.md");
  expect(retype.unresolved).toHaveLength(1);
  expect([retype.edit, retype.content]).toEqual([undefined, undefined]);
});

test("a file whose content nobody gave is no empty file", () => {
  const open = walked(bundled, collection());
  const rename = () => bundled.planEdit(open.reading(HERE), { path: "Tasks/B.md", renameTo: "Tasks/C.md", runtime }).unresolved;
  open.set("Board.canvas");
  expect(rename).toThrow("nobody gave its content, open 'Board.canvas'");
  open.set("Board.canvas", new Uint8Array());
  expect(rename()).toEqual([]);
  open.set("Private/Board.canvas");
  open.set("Projects/P/plan.png");
  expect(rename()).toEqual([]);
  open.set("People/Loose.md");
  expect(() => open.model()).toThrow("nobody gave its content, open 'People/Loose.md'");
});

test("a change of a type behind a link stops the write (ER-14)", () => {
  const root = collection();
  const behind = fs.mkdtempSync(join(tmpdir(), "typedmark-behind-"));
  roots.push(behind);
  fs.cpSync(join(root, ".typedmark/schemas"), behind, { recursive: true });
  fs.rmSync(join(root, ".typedmark/schemas"), { recursive: true });
  fs.symlinkSync(behind, join(root, ".typedmark/schemas"), "junction");
  const reading = () => readingOf(root, schemaDirectory, { registry });
  const edit = onDisk.planEdit(reading(), { path: "Tasks/B.md", set: { status: "todo" }, runtime });
  const retype = onDisk.planRetype(reading(), "Projects/Q.md", "task", { runtime, accept: ["People/Loose.md"] });
  expect([edit.unresolved, retype.unresolved]).toEqual([[], []]);
  const file = join(behind, "task.md");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("folder_pattern: Tasks", "folder_pattern: Works"));
  for (const write of [() => applyEdit(root, edit), () => applyRetype(root, retype)])
    expect(write).toThrow("The collection changed after the plan: .typedmark/schemas/task.md.");
  expect(fs.readFileSync(join(root, "Tasks/B.md"), "utf8")).toBe(START["Tasks/B.md"]!);
  // Files in memory follow no link, and the reason says so.
  expect(() => bundled.planEdit(walked(bundled, root).reading(HERE), { path: "Tasks/B.md", set: { status: "todo" } })).toThrow("it is a link");
});
