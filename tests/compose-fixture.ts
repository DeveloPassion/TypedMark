import { afterEach, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getCapabilities } from "../src/adapter";
import { composeSystems } from "../src/compose";
import { instantiateSystem } from "../src/system";
import { read, schema, schemaDirectory, write } from "./update-fixture";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
export const folder = () => {
  const root = mkdtempSync(join(tmpdir(), "typedmark-compose-"));
  roots.push(root);
  return root;
};

const EXAMPLE = resolve(import.meta.dir, "../../TypedMarkExample");
/** The version that the checkout of the example system has. */
export const EXAMPLE_VERSION = /^version: (.+?)\r?$/mu.exec(read(EXAMPLE, "typedmark.md"))![1]!;
/** The example system as it is, and with line 0.1 in each file: an old line has to combine with a new one, also when the example is new. */
export const EXAMPLES: ("example as it is" | "example at line 0.1")[] = ["example as it is", "example at line 0.1"];
export function example(line: (typeof EXAMPLES)[number]): string {
  if (line === "example as it is") return EXAMPLE;
  const root = folder();
  for (const path of ["typedmark.md", ".typedmark/schemas/note.md", ".typedmark/templates/note.md", ".typedmark/views/notes.md"])
    write(root, path, read(EXAMPLE, path).replace(/^( *specification_version: ).*?(\r?)$/gmu, "$10.1.0$2"));
  return root;
}

export const TITLE = "title: {type: text, not_blank: true}";
const storage = (name: string) => `{folder_pattern: ${name}, note_name_pattern: "{title}"}`;
export const type = (name: string, fields: string[] = [], extra = "") =>
  schema(name, storage(`${name}s`), [TITLE, ...fields]).replace("frontmatter:\n", `${extra}frontmatter:\n`);
export const propertySet = (name: string, field: string) =>
  `---\nspecification_version: 0.1.0\nproperty_set: ${name}\ndescription: Shared fields.\nfrontmatter:\n  ${field}\n---\n`;
export const REUSE = '"typedmark:reuse": 0.1.0, ';

/** A system with one type of its own, unless `files` says otherwise. Null leaves a file out. */
export function system(name: string, options: { config?: string; extensions?: string; scaffold?: string; files?: Record<string, string | null> } = {}): string {
  const root = folder();
  const config = `---\nspecification_version: 0.1.0\nextensions: {${options.extensions ?? ""}"typedmark:systems": 0.1.0}\nname: "${name}"\ndescription: A system.\nversion: 1.0.0\n${options.config ?? ""}scaffold: ${options.scaffold ?? "{}"}\n---\n`;
  write(root, "typedmark.md", config);
  for (const [path, content] of Object.entries({ [`.typedmark/schemas/${name}.md`]: type(name), ...options.files }))
    if (content !== null) write(root, path, content);
  return root;
}

export type Options = NonNullable<Parameters<typeof system>[1]>;
/** A release of a system: the type `name`, the given files, and a history with the given changes after 1.0.0. */
export function release(name: string, options: Options = {}, changes?: string[]): string {
  const added = Object.entries(options.files ?? {}).flatMap(([path, content]) => {
    const declared = /schemas\/(.+)\.md$/u.exec(path)?.[1];
    return content && declared && declared !== name ? [declared] : [];
  });
  const base = [name, ...added].flatMap((type) => [`{op: add_note_type, note_type: ${type}}`, `{op: add_field, note_type: ${type}, field: title}`]);
  const entry = (version: string, list: string[]) =>
    `  - version: ${version}\n    changes:${list.length ? `\n${list.map((op) => `      - ${op}\n`).join("")}` : " []\n"}`;
  const history = `---\nspecification_version: 0.1.0\nhistory:\n${entry("1.0.0", base)}${changes ? entry("1.1.0", changes) : ""}---\n`;
  const root = system(name, { ...options, files: { ".typedmark/history.md": history, ...options.files } });
  if (changes) write(root, "typedmark.md", read(root, "typedmark.md").replace("version: 1.0.0", "version: 1.1.0"));
  return root;
}
export async function instantiated(from: string, files: Record<string, string> = {}): Promise<string> {
  const root = join(folder(), "mine");
  await instantiateSystem({ sourceRoot: from, targetRoot: root, collectionName: "mine", schemaDirectory });
  for (const [path, content] of Object.entries(files)) write(root, path, content);
  return root;
}
export async function composed(sources: string[], files: Record<string, string> = {}): Promise<string> {
  const root = join(folder(), "mine");
  await composeSystems({ sourceRoots: sources, targetRoot: root, collectionName: "mine", description: "Mine.", schemaDirectory });
  for (const [path, content] of Object.entries(files)) write(root, path, content);
  return root;
}

/** A template that lists the notes of a type, with its extensions. */
export const LISTING = '"typedmark:queries": 0.1.0, "typedmark:expansion": 0.1.0, "typedmark:expressions": 0.1.0, ';
export const listing = (noteType: string) => {
  const query = { specification_version: "0.1.0", note_types: [noteType], select: [{ kind: "path", as: "path" }] };
  const descriptor = { id: "all", mode: "manual", state: "pending", source: { kind: "query", query, column: "path" }, render: { item: "- ${value}" } };
  return `<!-- typedmark:expansion ${JSON.stringify(descriptor)} -->\n<!-- /typedmark:expansion -->\n`;
};

/** A test that needs a validator for line 0.2 of the specification. */
export const test02 = test.skipIf(!Object.hasOwn(getCapabilities().core, "0.2"));
/** Raise every version of a system or collection, as the upgrade command does. */
export function line02(root: string, prefix = ""): string {
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const path = `${prefix}${entry.name}`;
    if (entry.isDirectory()) line02(root, `${path}/`);
    else if (!path.includes("licenses/")) write(root, path, raise(read(root, path)));
  }
  return root;
}
export const raise = (text: string) => text.replace(/(specification_version"?: ?"?)0\.1\.0/gu, "$10.2.0");
