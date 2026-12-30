import { expect, test } from "bun:test";
import { readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { MemoryFiles } from "../src/collection-files";
import { collectionState } from "../src/collection-state";
import { schemasIn } from "../src/folder";
import { ignoresCase } from "../src/names";
import { stableFiles } from "../src/snapshot";
import { readModel } from "../src/validator";
import { diskFiles } from "../src/disk-files";
import { planAddition } from "../src/add-system";
import { composeSystems } from "../src/compose";
import { formatPaths } from "../src/names-on-disk";
import { instantiateSystem } from "../src/system";
import { applyUpdate, planUpdate } from "../src/update";
import { folder } from "./compose-fixture";
import { read, schemaDirectory, write } from "./update-fixture";

const probe = folder();
write(probe, "typedmark.md", "");
/** On a disk that keeps names of two cases apart, a folder `Views` is not the one of the views. */
const folds = ignoresCase(diskFiles(probe));
const onThisDisk = test.skipIf(!folds);

const VERSION = "specification_version: 0.3.0\n";
const EXTENSIONS = ["systems", "reuse", "automation", "queries", "views", "translations"].map((name) => `"typedmark:${name}": 0.1.0`).join(", ");
/** One file in each governed folder; `word` is what a release or a user changes. */
function files(name: string, word: string): Record<string, string> {
  const artifact = (body: string) => `---\n${VERSION}${body}---\n`;
  return {
    [`schemas/${name}.md`]: artifact(`note_type: ${name}\ndescription: ${word}.\nstorage: {folder_pattern: ${name}s}\n`),
    [`property-sets/${name}-set.md`]: artifact(`property_set: ${name}-set\ndescription: Set.\nfrontmatter:\n  nick: {type: text, nullable: true}\n`),
    [`automations/${name}-tag.md`]: artifact(
      `automation: ${name}-tag\ndescription: ${word}.\ntrigger: {kind: event, event: note.created}\nscope: {note_types: [${name}]}\nactions: [{kind: add_tag, tag: new}]\n`,
    ),
    [`datasets/${name}-all.md`]: artifact(
      `dataset: ${name}-all\ndescription: ${word}.\nrow_identity: path\nquery: {${VERSION.trim()}, note_types: [${name}], select: [{kind: path, as: path}]}\n`,
    ),
    [`views/${name}-list.md`]: artifact(
      `view: ${name}-list\ndescription: ${word}.\ndataset: ${name}-all\npresentation: {layout: list, fields: [{column: path}]}\n`,
    ),
    [`translations/${name}-fr.md`]: artifact(`translation: ${name}-fr\nlocale: fr\ntexts: [{text: Task, translation: ${word}}]\n`),
    [`templates/${name}.md`]: `---\nnote_type: ${name}\n---\nBody.\n`,
  };
}
const FOLDERS = ["schemas", "property-sets", "automations", "datasets", "views", "translations", "templates"];
const capital = (name: string) => name[0]!.toUpperCase() + name.slice(1);

/** A system of the given release, with its folders spelled as `spelled` says. */
function system(name: string, version: string, word: string, spelled = (folder: string) => folder): string {
  const root = folder();
  write(root, "typedmark.md", `---\n${VERSION}name: ${name}\ndescription: S.\nversion: ${version}\nextensions: {${EXTENSIONS}}\nscaffold: {}\n---\n`);
  for (const [path, content] of Object.entries(files(name, word))) {
    const [directory, file] = path.split("/") as [string, string];
    write(root, `.typedmark/${spelled(directory)}/${file}`, content);
  }
  const later = version === "1.0.0" ? "" : `  - version: ${version}\n    changes: []\n`;
  write(
    root,
    `.typedmark/${spelled("history.md")}`,
    `---\n${VERSION}history:\n  - version: 1.0.0\n    changes:\n      - {op: add_note_type, note_type: ${name}}\n${later}---\n`,
  );
  return root;
}
const rename = (root: string, from: string, to: string) => {
  renameSync(join(root, from), join(root, `${from}.tmp`));
  renameSync(join(root, `${from}.tmp`), join(root, to));
};
/** Every name of a collection as the disk lists it. */
const names = (root: string) =>
  readdirSync(root, { recursive: true })
    .map((path) => String(path).replaceAll("\\", "/"))
    .sort();
const changed = (path: string) => !/^(?:templates|property-sets)\//u.test(path);
/** The collection with every folder of the format, its history and its configuration spelled in another case. */
function respelled(root: string) {
  for (const directory of FOLDERS) rename(root, `.typedmark/${directory}`, `.typedmark/${capital(directory)}`);
  rename(root, "typedmark.md", "TypedMark.md");
}

onThisDisk("update finds the files of the user in folders of another case, and keeps every name", async () => {
  const [old, next] = [system("a", "1.0.0", "Old"), system("a", "1.1.0", "New")];
  const root = join(folder(), "mine");
  await instantiateSystem({ sourceRoot: old, targetRoot: root, collectionName: "mine", schemaDirectory });
  const mine = Object.entries(files("a", "Mine")).map(([path, content]) => [path, path.startsWith("templates/") ? `${content}Mine.\n` : content] as const);
  for (const [path, content] of mine) write(root, `.typedmark/${path}`, path.startsWith("property-sets/") ? content.replace("Set.", "Mine.") : content);
  respelled(root);
  rename(root, ".typedmark/history.md", ".typedmark/History.md");
  const before = names(root);
  const plan = (keep: string[] = [], take: string[] = []) =>
    planUpdate({ collectionRoot: root, fromRoot: old, toRoot: next, schemaDirectory, options: { keep, take } });
  const asked = mine.map(([path]) => `.typedmark/${path}`).filter((path) => changed(path.slice(".typedmark/".length)));
  expect(
    plan()
      .artifacts.filter(({ action }) => action === "conflict")
      .map(({ path }) => path)
      .sort(),
  ).toEqual(asked.sort());

  const kept = plan(asked);
  expect(kept.unresolved).toEqual([]);
  applyUpdate(root, kept);
  expect(names(root)).toEqual(before);
  for (const [path] of mine) expect(read(root, `.typedmark/${path}`)).toContain("Mine");
  expect(read(root, ".typedmark/History.md")).toContain("version: 1.1.0");
});

onThisDisk("update writes the version that the user takes under the name on the disk", async () => {
  const [old, next] = [system("a", "1.0.0", "Old"), system("a", "1.1.0", "New")];
  const root = join(folder(), "mine");
  await instantiateSystem({ sourceRoot: old, targetRoot: root, collectionName: "mine", schemaDirectory });
  respelled(root);
  const before = names(root);
  const plan = planUpdate({ collectionRoot: root, fromRoot: old, toRoot: next, schemaDirectory });
  expect(plan.unresolved).toEqual([]);
  applyUpdate(root, plan);
  expect(names(root)).toEqual(before);
  for (const path of Object.keys(files("a", "New")).filter(changed)) expect(read(root, `.typedmark/${path}`)).toContain("New");
});

onThisDisk("add asks about each file of the user in folders of another case, and keeps every name", async () => {
  const root = join(folder(), "mine");
  await instantiateSystem({ sourceRoot: system("b", "1.0.0", "Old"), targetRoot: root, collectionName: "mine", schemaDirectory });
  for (const [path, content] of Object.entries(files("a", "Mine"))) write(root, `.typedmark/${path}`, content);
  respelled(root);
  const before = names(root);
  const addition = system("a", "1.0.0", "New");
  const plan = (keep: string[] = []) => planAddition({ collectionRoot: root, systemRoot: addition, schemaDirectory, options: { keep } });
  const asked = Object.keys(files("a", "Mine"))
    .filter(changed)
    .map((path) => `.typedmark/${path}`);
  expect(
    plan()
      .artifacts.filter(({ action }) => action === "conflict")
      .map(({ path }) => path)
      .sort(),
  ).toEqual(asked.sort());
  const kept = plan(asked);
  expect(kept.unresolved).toEqual([]);
  applyUpdate(root, kept);
  for (const path of Object.keys(files("a", "Mine"))) expect(read(root, `.typedmark/${path}`)).toBe(files("a", "Mine")[path]!);
  expect(names(root).filter((path) => before.includes(path))).toEqual(before);
  // What arrives goes into the folders that exist.
  expect(
    names(root)
      .filter((path) => path.startsWith(".typedmark/") && !path.includes("licenses") && !path.endsWith("history.md"))
      .filter((path) => /^\.typedmark\/[a-z]/u.test(path)),
  ).toEqual([]);
});

onThisDisk("compose and instantiate give the folders of a system the names of the format", async () => {
  const spelled = system("a", "1.0.0", "One", capital);
  const [composedRoot, instantiatedRoot] = [join(folder(), "composed"), join(folder(), "instantiated")];
  await composeSystems({
    sourceRoots: [spelled, system("b", "1.0.0", "Two")],
    targetRoot: composedRoot,
    collectionName: "mine",
    description: "Mine.",
    schemaDirectory,
  });
  await instantiateSystem({ sourceRoot: spelled, targetRoot: instantiatedRoot, collectionName: "mine", schemaDirectory });
  for (const root of [composedRoot, instantiatedRoot]) for (const path of Object.keys(files("a", "One"))) expect(names(root)).toContain(`.typedmark/${path}`);
});

test("update and add stop before they write a name beside one that differs in case only", async () => {
  const none = (version: string, texts: boolean) => {
    const root = system("a", version, "Old");
    if (!texts) rename(root, ".typedmark/templates/a.md", ".typedmark/templates/other.md");
    return root;
  };
  const [old, next] = [none("1.0.0", false), none("1.1.0", true)];
  write(next, ".typedmark/history.md", read(next, ".typedmark/history.md").replace("changes: []", "changes: [{op: change_template, note_type: a}]"));
  const root = join(folder(), "mine");
  await instantiateSystem({ sourceRoot: old, targetRoot: root, collectionName: "mine", schemaDirectory });
  write(root, ".typedmark/templates/A.md", "Mine.\n");
  const plan = planUpdate({ collectionRoot: root, fromRoot: old, toRoot: next, schemaDirectory });
  expect(plan.unresolved.map(({ rule }) => rule)).toContain("SCE-54");
  expect(read(root, ".typedmark/templates/A.md")).toBe("Mine.\n");
});

onThisDisk("a folder in another case is found in a metadata directory of another Unicode form", () => {
  const [root, composed, decomposed] = [folder(), "M\u00e9ta", "Me\u0301ta"];
  write(root, "typedmark.md", "");
  write(root, `${decomposed}/Views/mine.md`, "");
  const names = formatPaths(root, composed);
  for (const spelling of [composed, decomposed]) expect(names.logical(`${spelling}/Views/mine.md`)).toBe(`${composed}/views/mine.md`);
  expect(names.disk(`${composed}/views/mine.md`)).toBe(`${decomposed}/Views/mine.md`);
});

test("a note about TypedMark takes no folder out of the collection", () => {
  const type =
    "---\nspecification_version: 0.4.0\nnote_type: task\ndescription: D.\nstorage: {folder_pattern: Tasks}\nfrontmatter:\n  code: {type: text}\n---\n";
  const make = (name: string, content: string | Buffer) => {
    const root = folder();
    write(root, "typedmark.md", "---\nspecification_version: 0.4.0\nname: mine\ndescription: D.\n---\n");
    write(root, ".typedmark/schemas/task.md", type);
    write(root, "Tasks/A.md", "---\nnote_type: task\n---\n[[B]]\n");
    write(root, `Tasks/${name}`, String(content));
    return root;
  };
  const registry = schemasIn(schemaDirectory);
  /** The notes of the collection from the folder, from a snapshot, and from memory. */
  const seen = (root: string, name: string) => {
    const paths = ["typedmark.md", ".typedmark/schemas/task.md", "Tasks/A.md", `Tasks/${name}`];
    const memory = new MemoryFiles(
      paths.map((path) => [path, Buffer.from(read(root, path))] as const),
      { ignoresCase: folds },
    );
    const models = [diskFiles(root), stableFiles(root).files(), memory].map((files) => readModel(files, registry));
    const states = [diskFiles(root), memory].map((files) => [...collectionState(files).keys()].filter((path) => path.startsWith("Tasks/")));
    return [...models.map(({ documents }) => documents.map(({ path }) => path).filter((path) => path.startsWith("Tasks/"))), ...states];
  };
  const about = "---\ntitle: TypedMark\n---\nIts files have `specification_version: 0.4.0`.\n";
  for (const text of [
    about,
    "---\ntitle: T\n---\nspecification_version: 0.4.0\n",
    "---\ntitle: T\n--- \r\nspecification_version: 0.4.0\n",
    "",
    "No frontmatter.\nspecification_version: 0.4.0\n",
  ])
    for (const one of seen(make("TypedMark.md", text), "TypedMark.md")) expect(one).toEqual(["Tasks/A.md", "Tasks/TypedMark.md"]);
  // The configuration of a collection counts, also with a mistake in it, and the exact name always does.
  const kept = folds ? [] : ["Tasks/A.md", "Tasks/TypedMark.md"];
  for (const text of ["---\nspecification_version: 0.4.0\nname: inner\n---\n", '\uFEFF---\r\nname: "inner\r\nspecification_version: 0.4.0\r\n---\r\n'])
    for (const one of seen(make("TypedMark.md", text), "TypedMark.md")) expect(one).toEqual(kept);
  for (const one of seen(make("typedmark.md", about), "typedmark.md")) expect(one).toEqual([]);
});
