import { expect, test } from "bun:test";
import { existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { ignoresCase } from "../src/names";
import { viewInFolder } from "../src/folder-view";
import { diskFiles } from "../src/disk-files";
import { validateCollection, validatedModel, schemasIn } from "../src/folder";
import { planAddition } from "../src/add-system";
import { composeSystems } from "../src/compose";
import { exportEffectiveSchema } from "../src/effective-schema";
import { renderPresentation } from "../src/present";
import { reportTranslations } from "../src/translation-report";
import { lookupTags, readTranslations, translator } from "../src/translations";
import { applyUpdate, planUpdate } from "../src/update";
import { applyUpgrade, planUpgrade } from "../src/upgrade";
import { composed, folder, instantiated, release, system } from "./compose-fixture";
import { read, schemaDirectory, write } from "./update-fixture";
import { LATEST_VERSION } from "../src/specification-lines";

const cli = resolve(import.meta.dir, "../src/cli.ts");
const EXTENSION = '"typedmark:translations": 0.1.0, ';
const artifact = (name: string, locale: string, texts: Array<[string, string]>, extra = "") =>
  `---\nspecification_version: 0.3.0\ntranslation: ${name}\nlocale: ${locale}\n${extra}texts:\n${texts
    .map(([text, translation]) => `  - {text: ${JSON.stringify(text)}, translation: ${JSON.stringify(translation)}}\n`)
    .join("")}---\n`;
const TRANSLATIONS = ".typedmark/translations";

/** A collection with a task board, a calendar, and the given files. */
function collection(files: Record<string, string> = {}, extensions = `${EXTENSION}"typedmark:queries": 0.1.0, "typedmark:views": 0.1.0`, config = "") {
  const root = folder();
  const query =
    "query:\n  specification_version: 0.3.0\n  note_types: [task]\n  select:\n    - {kind: path, as: path}\n    - {kind: field, field: status, as: status}\n    - {kind: field, field: due_on, as: due_on}\n    - {kind: field, field: area, as: area}\n";
  const all = {
    "typedmark.md": `---\nspecification_version: 0.3.0\nname: garden\ndescription: A garden.\nextensions: {${extensions}}\n${config}---\n`,
    ".typedmark/schemas/task.md":
      "---\nspecification_version: 0.3.0\nlabel: Task\ndescription: Something to do.\nguidance: {when_to_use: For work.}\nstorage: {folder_pattern: Tasks}\nx_vendor: {label: Vendor}\nfrontmatter:\n  status: {type: text, nullable: true, default_value: Task}\n  due_on: {type: date, nullable: true}\n  area: {type: text, nullable: true, label: Area}\n---\n",
    ".typedmark/views/board.md": `---\nspecification_version: 0.3.0\nview: board\ndescription: Board.\n${query}presentation:\n  layout: board\n  fields: [{column: path, label: Task}, {column: due_on}]\n  board:\n    column: status\n    columns: [{value: todo, label: To do}, {value: Task}]\n    lanes: {column: area}\n---\n`,
    ".typedmark/views/days.md": `---\nspecification_version: 0.3.0\nview: days\nlabel: Days\ndescription: Days.\n${query}presentation:\n  layout: calendar\n  fields: [{column: path}]\n  calendar:\n    dates: [{column: due_on}]\n    backlog: true\n---\n`,
    "Tasks/A.md": "---\nnote_type: task\nstatus: todo\n---\n",
    "Tasks/B.md": "---\nnote_type: task\nstatus: Task\n---\n",
    "Tasks/C.md": "---\nnote_type: task\nstatus: other\narea: home\n---\n",
    ...files,
  };
  for (const [path, content] of Object.entries(all)) write(root, path, content);
  return root;
}
const validate = (root: string) => validateCollection({ collectionRoot: root, schemaDirectory });
const findings = (root: string) => validate(root).results.map(({ rule_id, path }) => `${rule_id} ${path.replace(`${TRANSLATIONS}/`, "")}`);
const artifacts = (root: string) => readTranslations(diskFiles(root), ".typedmark", schemasIn(schemaDirectory)).artifacts.map(({ translation }) => translation);
const french = artifact("garden-fr", "fr", [
  ["Task", "Tâche"],
  ["board", "Tableau"],
  ["due_on", "Échéance"],
  ["To do", "À faire"],
  ["Other", "Autre"],
  ["None", "Aucun"],
  ["No such text", "Rien"],
]);
const board = (root: string, language?: string) => viewInFolder(root, schemaDirectory, "board", language);
const labels = (root: string, language?: string) => {
  const shown = board(root, language);
  return [
    shown.label,
    ...shown.fields.map((field) => field.label),
    ...shown.lanes!.map((lane) => `${lane.label}: ${lane.columns.map((column) => column.label)}`),
  ];
};

test("the lookup shortens a tag and never ends on a single character (TRN-14)", () => {
  expect(lookupTags("zh-Hant-CN-x-Private1")).toEqual(["zh-hant-cn-x-private1", "zh-hant-cn", "zh-hant", "zh"]);
});

test("fr-BE falls back to fr, tags ignore case, and the first identifier of a locale wins (TRN-14 to TRN-16)", () => {
  const entry = (name: string, locale: string, texts: Record<string, string>) => ({
    path: name,
    translation: name,
    locale,
    texts: Object.entries(texts).map(([text, translation]) => ({ text, translation })),
  });
  const find = translator(
    [
      entry("garden-fr", "fr", { Lunch: "Déjeuner", Task: "Tâche" }),
      entry("garden-fr-be", "fr-BE", { Lunch: "Dîner" }),
      entry("0-fr", "FR", { Task: "Boulot" }),
    ],
    "FR-be",
  );
  expect(["Lunch", " Task\t", "Other"].map(find)).toEqual(["Dîner", "Boulot", undefined]);
});

test("a language changes what a view shows from labels and identifiers, never a stored value (TRN-10, TRN-13, TRN-21)", () => {
  const root = collection({ [`${TRANSLATIONS}/garden-fr.md`]: french });
  expect(findings(root)).toEqual([]);
  expect(labels(root)).toEqual(["board", "Task", "due_on", "home: To do,Task,Other", "None: To do,Task"]);
  // "Task" is also a stored value: the column without a label keeps it.
  expect(labels(root, "fr-BE")).toEqual(["Tableau", "Tâche", "Échéance", "home: À faire,Task,Autre", "Aucun: À faire,Task"]);
  expect(labels(root, "de")).toEqual(labels(root));
  expect(board(root, "fr").lanes![0]!.value).toBe("home");
  const days = viewInFolder(root, schemaDirectory, "days", "fr");
  expect(renderPresentation(days)).toContain("## Backlog: Échéance");
  expect(renderPresentation(viewInFolder(root, schemaDirectory, "days"))).toContain("## Backlog: due_on");
  const exported = () => exportEffectiveSchema(validatedModel({ collectionRoot: root, schemaDirectory }), "task");
  const translated = exported();
  rmSync(join(root, `${TRANSLATIONS}/garden-fr.md`));
  expect(exported()).toEqual(translated);
});

test("view --language prints the translated labels, and says why a file is not used", () => {
  const root = collection({ [`${TRANSLATIONS}/garden-fr.md`]: french, [`${TRANSLATIONS}/bad.md`]: artifact("worse", "fr", [["Task", "X"]]) });
  const run = (language: string) => Bun.spawnSync(["bun", cli, "view", root, "board", "--schemas", schemaDirectory, "--language", language]);
  const result = run("fr");
  expect(result.stdout.toString()).toStartWith("Tableau (board)");
  expect(result.stderr.toString()).toContain("Notice: .typedmark/translations/bad.md: TRN-2");
  expect(run("fr_BE").exitCode).toBe(2);
});

test("each broken translation file has its rule, and none is used (TRN-2 to TRN-7, TRN-9, TRN-20)", () => {
  const raw = (name: string, rest: string) => `---\nspecification_version: 0.3.0\ntranslation: ${name}\nlocale: fr\n${rest}---\n`;
  const root = collection({
    [`${TRANSLATIONS}/name.md`]: artifact("other-name", "fr", [["Task", "Tâche"]]),
    [`${TRANSLATIONS}/missing.md`]: "---\nspecification_version: 0.3.0\ntranslation: missing\ntexts: [{text: a, translation: b}]\n---\n",
    [`${TRANSLATIONS}/blank-description.md`]: artifact("blank-description", "fr", [["a", "b"]], 'description: ""\n'),
    [`${TRANSLATIONS}/locale.md`]: artifact("locale", "fr_BE", [["a", "b"]]),
    [`${TRANSLATIONS}/empty.md`]: raw("empty", "texts: []\n"),
    [`${TRANSLATIONS}/twice.md`]: artifact("twice", "fr", [
      ["Task", "a"],
      ["Task\u0085", "b"],
    ]),
    // An entry with an unknown key, or without a text, is not compared.
    [`${TRANSLATIONS}/entry.md`]: raw("entry", "texts:\n  - {text: Task, translation: a}\n  - {text: Task, translation: b, note: c}\n"),
    [`${TRANSLATIONS}/blanks.md`]: artifact("blanks", "fr", [
      ["\u0085", "a"],
      ["\u0085", "b"],
    ]),
    [`${TRANSLATIONS}/yaml.md`]: "---\ntexts: [\n---\n",
    [`${TRANSLATIONS}/plain.md`]: "No frontmatter.\n",
    // U+FEFF is not white space, and vendor metadata stays.
    [`${TRANSLATIONS}/feff.md`]: artifact("feff", "fr", [["\ufeff", "a"]], "x_editor: {by: me}\n"),
  });
  const results = validate(root).results;
  expect(results.every(({ code }) => code === "invalid_translation")).toBe(true);
  const rules = findings(root).map((finding) => finding.split(" ").reverse().join(" "));
  expect(rules).toEqual([
    "blank-description.md TRN-4",
    "blanks.md TRN-6",
    "empty.md TRN-6",
    "entry.md TRN-6",
    "locale.md TRN-5",
    "missing.md TRN-3",
    "name.md TRN-2",
    "plain.md TRN-3",
    "twice.md TRN-7",
    expect.stringMatching(/^yaml\.md /u),
  ]);
  expect(artifacts(root)).toEqual(["feff"]);
});

test("a category that is off hides the finding, and the file is still not used (TRN-17)", () => {
  const files = { [`${TRANSLATIONS}/garden-fr.md`]: french.replace("garden-fr", "other") };
  const root = collection(files, undefined, "validation_defaults: {invalid_translation: off}\n");
  expect(validate(root)).toMatchObject({ valid: true, results: [] });
  expect(labels(root, "fr")).toEqual(labels(root));
  expect(reportTranslations(root, schemaDirectory, "fr").problems).toEqual([expect.objectContaining({ rule_id: "TRN-2" })]);
});

test("without the declaration there is one finding, and no translation is used (TRN-8, TRN-17)", () => {
  const root = collection(
    { [`${TRANSLATIONS}/garden-fr.md`]: french, [`${TRANSLATIONS}/other.md`]: artifact("other", "de", [["a", "b"]]) },
    '"typedmark:queries": 0.1.0, "typedmark:views": 0.1.0',
  );
  expect(validate(root)).toMatchObject({ evaluation: "complete", results: [{ rule_id: "EXT-16", path: "typedmark.md", extension: "typedmark:translations" }] });
  expect(labels(root, "fr")).toEqual(labels(root));
  expect(reportTranslations(root, schemaDirectory, "fr").problems).toEqual([expect.objectContaining({ rule_id: "EXT-16" })]);
});

test("an artifact of an unknown line is not used (FND-92)", () => {
  const root = collection({ [`${TRANSLATIONS}/garden-fr.md`]: french.replace("0.3.0", "9.0.0") });
  expect(validate(root)).toMatchObject({ evaluation: "incomplete", results: [{ code: "unsupported_specification_version", rule_id: "FND-92" }] });
  expect(artifacts(root)).toEqual([]);
});

test("the report lists the texts without a translation and the entries that match none (TRN-10, TRN-12, TRN-22)", () => {
  const root = collection(
    { [`${TRANSLATIONS}/garden-fr.md`]: french, [`${TRANSLATIONS}/garden-de.md`]: artifact("garden-de", "de", [["Gone", "Weg"]]) },
    `${EXTENSION}"typedmark:queries": 0.1.0, "typedmark:views": 0.1.0, "typedmark:systems": 0.1.0`,
    "version: 1.0.0\nscaffold: {notes: [{path: Tasks/D.md, note_type: task, values: {description: Scaffolded}}]}\n",
  );
  const result = Bun.spawnSync(["bun", cli, "translations", root, "--language", "fr-BE", "--schemas", schemaDirectory]);
  const report = JSON.parse(result.stdout.toString());
  expect(report).toEqual(reportTranslations(root, schemaDirectory, "fr-BE"));
  expect(report.unmatched).toEqual([{ path: `${TRANSLATIONS}/garden-fr.md`, text: "No such text" }]);
  expect(report.missing.map(({ text }: { text: string }) => text).sort()).toEqual(
    ["A garden.", "Area", "Board.", "Days", "Days.", "For work.", "Something to do.", "garden", "path", "status"].sort(),
  );
  expect(report.missing[0]).toEqual({ text: "garden", paths: ["typedmark.md"] });
});

const OWN = artifact("0-mine", "fr", [["Task", "Boulot"]]);
const french_ = (name: string, word: string) => ({
  [`${TRANSLATIONS}/${name}-fr.md`]: artifact(`${name}-fr`, "fr", [["Task", word]]),
});
const source = (name: string, word: string) => system(name, { extensions: EXTENSION, files: french_(name, word) });
const names = (root: string) => artifacts(root);

test("two systems with French files compose, and add brings one more (TRN-18)", async () => {
  const root = join(folder(), "mine");
  await composeSystems({
    sourceRoots: [source("garden", "Tâche"), source("meetings", "Réunion")],
    targetRoot: root,
    collectionName: "mine",
    description: "Mine.",
    schemaDirectory,
  });
  expect(names(root).sort()).toEqual(["garden-fr", "meetings-fr"]);
  const plan = planAddition({ collectionRoot: root, systemRoot: source("books", "Livre"), schemaDirectory });
  expect(plan.unresolved).toEqual([]);
  applyUpdate(root, plan);
  expect(names(root).sort()).toEqual(["books-fr", "garden-fr", "meetings-fr"]);
});

test("a user's own French file survives update, and a release brings one without a history operation (TRN-19)", async () => {
  const old = release("garden");
  const next = release("garden", { extensions: EXTENSION, files: french_("garden", "Tâche") }, []);
  const root = await instantiated(old, {});
  write(root, "typedmark.md", read(root, "typedmark.md").replace("extensions: {", 'extensions: {"typedmark:translations": 0.1.0, '));
  write(root, `${TRANSLATIONS}/0-mine.md`, OWN);
  const plan = planUpdate({ collectionRoot: root, fromRoot: old, toRoot: next, schemaDirectory });
  expect(plan.unresolved).toEqual([]);
  applyUpdate(root, plan);
  expect(read(root, `${TRANSLATIONS}/0-mine.md`)).toBe(OWN);
  expect(names(root).sort()).toEqual(["0-mine", "garden-fr"]);
  // The next release removes its file and the declaration; the user's own stays declared.
  const last = release("garden", { files: {} }, []);
  write(last, "typedmark.md", read(last, "typedmark.md").replace("version: 1.1.0", "version: 1.2.0"));
  write(last, ".typedmark/history.md", `${read(last, ".typedmark/history.md").replace(/---\n$/u, "")}  - version: 1.2.0\n    changes: []\n---\n`);
  const after = planUpdate({ collectionRoot: root, fromRoot: next, toRoot: last, schemaDirectory });
  expect(after.unresolved).toEqual([]);
  applyUpdate(root, after);
  expect(existsSync(join(root, `${TRANSLATIONS}/garden-fr.md`))).toBe(false);
  expect(read(root, `${TRANSLATIONS}/0-mine.md`)).toBe(OWN);
  expect(validate(root).results).toEqual([]);
});

test("upgrade raises the translation files of an earlier line with the rest", async () => {
  const root = await composed([source("garden", "Tâche"), source("meetings", "Réunion")]);
  write(root, `${TRANSLATIONS}/0-mine.md`, OWN.replace("0.3.0", "0.2.0"));
  const plan = planUpgrade(root, schemaDirectory);
  expect(plan).toMatchObject({ to: LATEST_VERSION, unresolved: [] });
  applyUpgrade(root, plan);
  expect(readFileSync(join(root, `${TRANSLATIONS}/0-mine.md`), "utf8")).toContain(`specification_version: ${LATEST_VERSION}`);
});

test("a release that drops the declaration leaves it for a file of the user in a folder of another case", async () => {
  const old = release("garden", { extensions: EXTENSION, files: french_("garden", "Tâche") });
  const next = release("garden", { files: {} }, []);
  const root = await instantiated(old, {});
  write(root, `${TRANSLATIONS}/0-mine.md`, OWN);
  renameSync(join(root, TRANSLATIONS), join(root, ".typedmark/tmp"));
  renameSync(join(root, ".typedmark/tmp"), join(root, ".typedmark/Translations"));
  const plan = planUpdate({ collectionRoot: root, fromRoot: old, toRoot: next, schemaDirectory });
  // A disk that tells the cases apart stops here: that folder is none of the format there.
  if (!ignoresCase(diskFiles(root))) return;
  expect(plan.unresolved).toEqual([]);
  applyUpdate(root, plan);
  expect(read(root, "typedmark.md")).toContain("typedmark:translations");
  expect(read(root, ".typedmark/Translations/0-mine.md")).toBe(OWN);
});

test("a backlog of a column named like a property of every object shows its name", () => {
  const root = collection({ [`${TRANSLATIONS}/garden-fr.md`]: french });
  const view = read(root, ".typedmark/views/days.md")
    .replace("as: due_on}", "as: constructor}")
    .replace("dates: [{column: due_on}]", "dates: [{column: constructor}, {column: status, label: To do}]")
    .replace("field: status, as: status}", "field: due_on, as: status}");
  write(root, ".typedmark/views/days.md", view);
  const shown = renderPresentation(viewInFolder(root, schemaDirectory, "days", "fr"));
  expect(shown).toContain("## Backlog: constructor\n");
  expect(shown).toContain("## Backlog: À faire\n");
});

test("a translation stays on its line in the text of a view, and keeps its characters in the JSON", () => {
  const forged = "Tableau\n## Fake\u001b[2J\u2028x";
  const root = collection({
    [`${TRANSLATIONS}/garden-fr.md`]: artifact("garden-fr", "fr", [
      ["board", forged],
      ["To do", forged],
    ]),
  });
  const shown = board(root, "fr");
  expect(shown.label).toBe(forged);
  const text = renderPresentation(shown);
  expect(text).toStartWith("Tableau ## Fake [2J x (board)\n");
  expect(text).toContain("## Tableau ## Fake [2J x (");
  expect(text).not.toContain("\n## Fake");
});
