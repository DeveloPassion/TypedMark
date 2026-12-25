import { afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schema, write } from "./update-fixture";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
export const folder = () => {
  const root = mkdtempSync(join(tmpdir(), "typedmark-compose-"));
  roots.push(root);
  return root;
};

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
