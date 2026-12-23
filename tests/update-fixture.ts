import { afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { instantiateSystem } from "../src/system";
import { planUpdate, type UpdateOptions } from "../src/update";

export const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

export const HISTORY = [
  "  - version: 0.1.0",
  "    changes:",
  "      - {op: add_note_type, note_type: person}",
  "      - {op: add_field, note_type: person, field: title}",
  "      - {op: add_field, note_type: person, field: email}",
  "      - {op: add_note_type, note_type: task}",
  "      - {op: add_field, note_type: task, field: title}",
  "      - {op: add_field, note_type: task, field: owner}",
  "      - {op: add_field, note_type: task, field: due}",
  "      - {op: add_field, note_type: task, field: effort}",
];
export const CHANGES = [
  "      - {op: add_field, note_type: task, field: place}",
  "      - {op: rename_field, note_type: task, from: due, to: due_date}",
  "      - {op: remove_field, note_type: person, field: email}",
];

export function write(root: string, path: string, content: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}
export const read = (root: string, path: string) => readFileSync(join(root, path), "utf8");

export function schema(type: string, storage: string, fields: string[]) {
  return `---\nspecification_version: 0.1.0\nnote_type: ${type}\ndescription: A ${type}.\nstorage: ${storage}\nfrontmatter:\n${fields.map((field) => `  ${field}\n`).join("")}---\n`;
}
export const PERSON = ["title: {type: text, not_blank: true}", "email: {type: text, nullable: true}"];
export const TASK = [
  "title: {type: text, not_blank: true}",
  "owner: {type: link, format: note_link, validate_exists: true, targets: [person], nullable: true}",
  "due: {type: date, nullable: true}",
  "effort: {type: integer, nullable: true}",
];
export const STORAGE = { person: '{folder_pattern: People, note_name_pattern: "{title}"}', task: '{folder_pattern: Tasks, note_name_pattern: "{title}"}' };

export interface Release {
  version?: string;
  person?: string[];
  task?: string[];
  storage?: Partial<typeof STORAGE>;
  changes?: string[];
  config?: string;
  history?: string[];
}
export function system(release: Release = {}): string {
  const root = mkdtempSync(join(tmpdir(), "typedmark-update-system-"));
  roots.push(root);
  const { version = "0.1.0", changes } = release;
  write(
    root,
    "typedmark.md",
    `---\nspecification_version: 0.1.0\nextensions: {"typedmark:systems": 0.1.0}\nname: tasks\ndescription: Tasks.\nversion: ${version}\n${release.config ?? ""}scaffold:\n  folders: [Tasks]\n---\n`,
  );
  const history = release.history ?? [...HISTORY, ...(changes ? [`  - version: ${version}`, "    changes:", ...changes] : [])];
  if (history.length) write(root, ".typedmark/history.md", `---\nspecification_version: 0.1.0\nhistory:\n${history.join("\n")}\n---\n`);
  write(root, ".typedmark/schemas/person.md", schema("person", release.storage?.person ?? STORAGE.person, release.person ?? PERSON));
  write(root, ".typedmark/schemas/task.md", schema("task", release.storage?.task ?? STORAGE.task, release.task ?? TASK));
  return root;
}
export const second = (release: Release = {}) =>
  system({
    version: "0.2.0",
    person: PERSON.slice(0, 1),
    task: [...TASK.slice(0, 2), "due_date: {type: date, nullable: true}", TASK[3]!, "place: {type: text, default_value: desk}"],
    changes: CHANGES,
    ...release,
  });

export const ANN = "---\nnote_type: person\ntitle: Ann\n---\nMet in 2020.\n";
export const CALL = '---\nnote_type: task\ntitle: Call\nowner: "[[People/Ann]]"\n# Agreed on the phone\ndue: 2026-12-24 # morning\n---\nAsk [[Ann]] first.\n';
export async function collection(from: string, notes: Record<string, string> = { "People/Ann.md": ANN, "Tasks/Call.md": CALL }) {
  const parent = mkdtempSync(join(tmpdir(), "typedmark-update-"));
  roots.push(parent);
  const root = join(parent, "mine");
  await instantiateSystem({ sourceRoot: from, targetRoot: root, collectionName: "mine", schemaDirectory });
  for (const [path, content] of Object.entries(notes)) write(root, path, content);
  return root;
}
export const plan = (collectionRoot: string, fromRoot: string, toRoot: string, options?: UpdateOptions) =>
  planUpdate({ collectionRoot, fromRoot, toRoot, schemaDirectory, options });
export const problems = (result: ReturnType<typeof plan>) => result.unresolved.map(({ rule, message }) => `${rule} ${message}`);
export function snapshot(root: string, prefix = ""): Record<string, string> {
  return Object.assign(
    {},
    ...readdirSync(join(root, prefix), { withFileTypes: true }).map((entry) =>
      entry.isDirectory() ? snapshot(root, `${prefix}${entry.name}/`) : { [prefix + entry.name]: read(root, prefix + entry.name) },
    ),
  );
}
