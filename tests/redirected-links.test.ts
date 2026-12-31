import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { planAddition } from "../src/add-system";
import { readCollectionModel } from "../src/folder";
import { resolveNoteLink, parseNoteLink } from "../src/note-links";
import { instantiateSystem } from "../src/system";
import { applyUpdate, planUpdate } from "../src/update";
import { applyUpgrade, planUpgrade } from "../src/upgrade";

const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
const cli = resolve(import.meta.dir, "../src/cli.ts");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function folder(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "typedmark-redirected-"));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) write(root, path, text);
  return root;
}
function write(root: string, path: string, text: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}
const read = (root: string, path: string) => readFileSync(join(root, path), "utf8");

interface Release {
  version: string;
  line: string;
  task?: string[];
  tasks?: string;
  /** Each task has a folder of its own. */
  own?: boolean;
  changes?: string[];
  name?: string;
  other?: string;
}
const EXTENSIONS = '{"typedmark:systems": 0.1.0, "typedmark:expansion": 0.1.0, "typedmark:expressions": 0.1.0}';
const PARENT = "parent: {type: link, format: note_link, validate_exists: true, targets: [project, task], nullable: true}";
const NEXT = 'next: {type: link, format: note_link, default_value: "[[Kickoff.md]]"}';
const type = (line: string, name: string, folder: string, fields: string[], more = "") =>
  `---\nspecification_version: ${line}\nnote_type: ${name}\ndescription: A ${name}.\nstorage: {folder_pattern: ${folder}, note_name_pattern: "{title}"${more}}\nfrontmatter:\n${fields.map((field) => `  ${field}\n`).join("")}---\n`;
const TITLE = "title: {type: text, not_blank: true}";
/** A system with projects and tasks. */
function system({ version, line, task = [TITLE, PARENT, NEXT], tasks = "Tasks", changes = [], name = "actions", own }: Release) {
  const history = ["project", "task"].flatMap((name) => [`{op: add_note_type, note_type: ${name}}`, `{op: add_field, note_type: ${name}, field: title}`]);
  const list = (entries: string[]) => entries.map((entry) => `      - ${entry}\n`).join("");
  return folder({
    "typedmark.md": `---\nspecification_version: ${line}\nextensions: ${EXTENSIONS}\nname: ${name}\ndescription: Actions.\nversion: ${version}\nscaffold: {}\n---\n`,
    ".typedmark/history.md": `---\nspecification_version: ${line}\nhistory:\n  - version: 0.4.0\n    changes:\n${list([...history, "{op: add_field, note_type: task, field: parent}", "{op: add_field, note_type: task, field: next}"])}${changes.length ? `  - version: ${version}\n    changes:\n${list(changes)}` : `  - version: ${version}\n    changes: []\n`.repeat(version === "0.4.0" ? 0 : 1)}---\n`,
    ".typedmark/schemas/project.md": type(line, "project", "Projects", [TITLE]),
    ".typedmark/schemas/task.md": type(line, "task", tasks, task, own ? ", note_folder: required" : ""),
  });
}
const old = () => system({ version: "0.4.0", line: "0.4.0" });
const next = (more: Partial<Release> = {}) => system({ version: "0.5.0", line: "0.5.0", ...more });

const marker = (shown: string) =>
  `<!-- typedmark:expansion {"id":"own","mode":"auto","state":"materialized","source":{"kind":"note_field","note":"[[Kickoff.md]]","field":"title"},"render":{"item":"\${value}"}} -->\n${shown}\n<!-- /typedmark:expansion -->\n`;
/** A project with an alias that is the file name of a task. */
const NOTES = {
  "Projects/Launch.md": "---\nnote_type: project\ntitle: Launch\naliases: [Kickoff.md]\n---\n",
  "Tasks/Kickoff.md": '---\nnote_type: task\ntitle: Kickoff\nnext: "[[Launch]]"\n---\n',
  "Tasks/Invite.md": '---\nnote_type: task\ntitle: Invite\nparent: "[[Kickoff.md]]"\nnext: "[[Launch]]"\n---\nSee [[Kickoff.md|the start]] and [[Kickoff]].\n',
};
async function collection(from: string, notes: Record<string, string> = NOTES) {
  const root = join(folder({}), "mine");
  await instantiateSystem({ sourceRoot: from, targetRoot: root, collectionName: "mine", schemaDirectory });
  for (const [path, text] of Object.entries(notes)) write(root, path, text);
  return root;
}
const update = (root: string, from: string, to: string, options = {}) =>
  planUpdate({ collectionRoot: root, fromRoot: from, toRoot: to, schemaDirectory, options });
/** What a link of a note reaches now. */
function reached(root: string, path: string, link: string) {
  const found = resolveNoteLink(parseNoteLink(link)!, path, readCollectionModel({ collectionRoot: root, schemaDirectory, mode: "instantiated_collection" }));
  return "path" in found ? found.path : undefined;
}
const turned = { path: "Tasks/Invite.md", before: "Projects/Launch.md", after: "Tasks/Kickoff.md" };
const BOTH = [
  { ...turned, link: "[[Kickoff.md]]", field: "parent" },
  { ...turned, link: "[[Kickoff.md|the start]]" },
];

test("an update lists each link that reaches another file after it, in both orders with upgrade (NL-18, FND-96)", async () => {
  const [from, to] = [old(), next()];
  // The update first: it raises the types, so the links turn at that moment, and nothing is left for the upgrade.
  const root = await collection(from, { ...NOTES, "Loose.md": "[[Kickoff.md]]\n" });
  expect(reached(root, "Tasks/Invite.md", "[[Kickoff.md]]")).toBe("Projects/Launch.md");
  const first = update(root, from, to);
  expect(first.unresolved).toEqual([]);
  expect(first.links).toEqual(BOTH);
  expect(first.warnings.join()).toContain("before this update or after it");
  applyUpdate(root, first);
  expect(reached(root, "Tasks/Invite.md", "[[Kickoff.md]]")).toBe("Tasks/Kickoff.md");
  // A note without a type reads its links by the line of the collection, so only the upgrade turns this one.
  const rest = planUpgrade(root, schemaDirectory);
  expect(rest.links).toEqual([{ ...turned, path: "Loose.md", link: "[[Kickoff.md]]" }]);
  applyUpgrade(root, rest);
  expect(reached(root, "Loose.md", "[[Kickoff.md]]")).toBe("Tasks/Kickoff.md");

  // The upgrade first: it lists all of them, and the update has none.
  const other = await collection(from, { ...NOTES, "Loose.md": "[[Kickoff.md]]\n" });
  const raise = planUpgrade(other, schemaDirectory);
  expect(raise.links).toEqual([...rest.links, ...BOTH]);
  applyUpgrade(other, raise);
  const second = update(other, from, to);
  expect([second.unresolved, second.links, second.warnings]).toEqual([[], [], []]);
});

test("the command prints the links", async () => {
  const [from, to] = [old(), next()];
  const root = await collection(from);
  const { stdout } = spawnSync(process.execPath, [cli, "update", root, "--from", from, "--to", to, "--schemas", schemaDirectory]);
  expect(JSON.parse(stdout.toString())).toMatchObject({ links: BOTH, written: false });
});

test("a default value and a note that moves are in the list with their places", async () => {
  const from = old();
  const to = next({ tasks: "Work", changes: ["{op: change_storage, note_type: task}"] });
  const root = await collection(from, {
    ...NOTES,
    // Without a value for `next`, so the default of the type counts, once for all these notes.
    "Tasks/One.md": "---\nnote_type: task\ntitle: One\n---\n",
    "Tasks/Two.md": "---\nnote_type: task\ntitle: Two\n---\n",
  });
  const plan = update(root, from, to);
  expect(plan.unresolved).toEqual([]);
  expect(plan.moves).toHaveLength(4);
  expect(plan.links).toEqual([
    ...BOTH.map((link) => ({ ...link, after: "Work/Kickoff.md" })),
    { path: "Tasks/One.md", link: "[[Kickoff.md]]", field: "next", type: "task", before: "Projects/Launch.md", after: "Work/Kickoff.md" },
  ]);
  applyUpdate(root, plan);
  expect(reached(root, "Work/Invite.md", "[[Kickoff.md]]")).toBe("Work/Kickoff.md");
});

test("a move alone, or a file that moves beside its note, is no link to list", async () => {
  const from = system({ version: "0.4.0", line: "0.5.0", own: true });
  const to = next({ tasks: "Work", own: true, changes: ["{op: change_storage, note_type: task}"] });
  const root = await collection(from, {
    "Projects/Launch.md": NOTES["Projects/Launch.md"],
    "Tasks/Kickoff/Kickoff.md": '---\nnote_type: task\ntitle: Kickoff\nnext: "[[Launch]]"\n---\n[[plan.pdf]] [[Kickoff.md]]\n',
    "Tasks/Kickoff/plan.pdf": "A plan.",
  });
  const plan = update(root, from, to);
  expect([plan.unresolved, plan.moves, plan.links]).toEqual([[], [{ from: "Tasks/Kickoff/Kickoff.md", to: "Work/Kickoff/Kickoff.md" }], []]);
  applyUpdate(root, plan);
  expect(reached(root, "Work/Kickoff/Kickoff.md", "[[plan.pdf]]")).toBe("Work/Kickoff/plan.pdf");
});

test("a field with another name keeps its link in the list", async () => {
  const from = old();
  const to = next({ task: [TITLE, PARENT.replace("parent", "part_of"), NEXT], changes: ["{op: rename_field, note_type: task, from: parent, to: part_of}"] });
  const root = await collection(from);
  const plan = update(root, from, to);
  expect(plan.links).toEqual(BOTH);
  // The fields of the type change, so the update stops for the stored link, as it did before (ER-10).
  expect(plan.unresolved).toMatchObject([{ rule: "ER-10", message: expect.stringContaining("would go to Tasks/Kickoff.md instead of Projects/Launch.md") }]);
});

test("an update that stops lists them too, with what to write in a marker (RHT-164)", async () => {
  const [from, to] = [old(), next()];
  const text = `---\nnote_type: task\ntitle: Shown\nnext: "[[Launch]]"\n---\n${marker("Launch")}`;
  const root = await collection(from, { ...NOTES, "Tasks/Shown.md": text });
  const plan = update(root, from, to);
  expect(plan.files).toEqual([]);
  expect(plan.links).toEqual([...BOTH, { ...turned, path: "Tasks/Shown.md", link: "[[Kickoff.md]]", expansion: "own" }]);
  expect(plan.unresolved).toEqual([
    {
      rule: "RHT-164",
      message: expect.stringContaining(
        ". Its link [[Kickoff.md]] reaches Tasks/Kickoff.md after the update. To keep Projects/Launch.md, write [[Projects/Launch]] in its start marker, and update then",
      ),
    },
  ]);
  write(root, "Tasks/Shown.md", text.replace("[[Kickoff.md]]", "[[Projects/Launch]]"));
  expect(update(root, from, to)).toMatchObject({ unresolved: [], links: BOTH });
});

test("a system that raises a type stops for a link that it turns, and lists each one (ER-10, NL-18)", async () => {
  const from = old();
  const root = await collection(from, { ...NOTES, "Tasks/One.md": `---\nnote_type: task\ntitle: One\n---\n${marker("Launch")}` });
  const same = system({ version: "0.5.0", line: "0.5.0", name: "others" });
  const options = { take: [".typedmark/schemas/task.md"] };
  const plan = () => planAddition({ collectionRoot: root, systemRoot: same, schemaDirectory, options });
  const { unresolved, links } = plan();
  const own = [
    { ...turned, path: "Tasks/One.md", link: "[[Kickoff.md]]", field: "next", type: "task" },
    { ...turned, path: "Tasks/One.md", link: "[[Kickoff.md]]", expansion: "own" },
  ];
  expect(links).toEqual([...BOTH, ...own]);
  expect(unresolved.map(({ rule }) => rule)).toEqual(["ER-10", "RHT-164"]);
  expect(unresolved[1]!.message).toContain(
    "reaches Tasks/Kickoff.md after the addition. To keep Projects/Launch.md, write [[Projects/Launch]] in its start marker, and add the system then",
  );
  // With the paths in the notes, only the default value of the type is left, and the plan names it.
  write(root, "Tasks/Invite.md", read(root, "Tasks/Invite.md").replaceAll("[[Kickoff.md", "[[Projects/Launch"));
  write(root, "Tasks/One.md", read(root, "Tasks/One.md").replaceAll("[[Kickoff.md", "[[Projects/Launch"));
  expect(plan()).toMatchObject({ unresolved: [], links: [own[0]] });
});
