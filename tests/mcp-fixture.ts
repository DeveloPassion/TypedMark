import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { stringify } from "yaml";
import type { Written } from "../src/mcp/catalog";
import { LIMITS, Sandbox, type CodeError, type Limits } from "../src/mcp/sandbox";
import { toolsOf } from "../src/mcp/tools";
import { OpenCollection } from "../src/open-collection";
import { SchemaRegistry } from "../src/schema-registry";

export const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
const registry = new SchemaRegistry(schemaDirectory);
export const cliPath = resolve(import.meta.dir, "../src/cli.ts");

type Data = Record<string, unknown>;
const roots: string[] = [];
const sandboxes: Sandbox[] = [];
export function cleanUp() {
  for (const sandbox of sandboxes.splice(0)) sandbox.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}
export function folder() {
  const root = mkdtempSync(join(tmpdir(), "typedmark-mcp-"));
  roots.push(root);
  return root;
}
export const markdown = (data: Data, body = "") => `---\n${stringify(data, { version: "1.2" })}---\n${body}`;
export function write(root: string, path: string, content: string | Data) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), typeof content === "string" ? content : markdown(content));
}
const version = { specification_version: "0.4.0" };
export const task = (data: Data = {}, body = "") => markdown({ note_type: "task", title: "A", ...data }, body);

/** Projects and tasks with a saved view, beside the files of a test. The examples of the catalog use its names. */
export function collection(files: Record<string, string | Data> = {}) {
  const root = folder();
  write(root, "typedmark.md", {
    ...version,
    name: "serving",
    description: "Serving.",
    extensions: { "typedmark:queries": "0.1.0", "typedmark:views": "0.1.0" },
  });
  const types: Record<string, Data> = {
    project: { storage: { folder_pattern: "Projects", note_name_pattern: "{title}" }, frontmatter: { title: { type: "text" } } },
    task: {
      storage: { folder_pattern: "Tasks", note_name_pattern: "{title}" },
      frontmatter: {
        title: { type: "text" },
        status: { type: "text", default_value: "open" },
        note: { type: "text", nullable: true },
        size: { type: "integer", nullable: true },
        project: { type: "link", format: "note_link", targets: ["project"], nullable: true },
      },
    },
    memo: { storage: { folder_pattern: "Memos" }, frontmatter: {} },
    filed: { storage: { folder_pattern: "Filed/{place}", note_name_pattern: "{title}" }, frontmatter: { title: { type: "text" }, place: { type: "text" } } },
  };
  for (const [type, schema] of Object.entries(types)) write(root, `.typedmark/schemas/${type}.md`, { ...version, description: `A ${type}.`, ...schema });
  const all: typeof files = {
    ".typedmark/views/open.md": {
      ...version,
      view: "open",
      description: "What is left.",
      query: { ...version, note_types: ["task"], select: [{ kind: "field", field: "title", as: "title" }] },
      presentation: { layout: "table", fields: [{ column: "title" }] },
    },
    "Projects/House.md": markdown({ note_type: "project", title: "House" }),
    "Tasks/Call Ana.md": task({ title: "Call Ana", note: "Soon", project: "[[House]]" }, "\nHer number is in [[House]].\n"),
    "Tasks/Paint.md": task({ title: "Paint", status: "done" }, "\nAfter [[Call Ana]].\n"),
    ...files,
  };
  for (const [path, content] of Object.entries(all)) write(root, path, content);
  return root;
}

export interface Executed {
  result?: any;
  error?: CodeError;
  logs?: string[];
  written?: Written[];
  notice?: string;
}
/** The two tools on a collection, without the protocol. */
export function served(collectionRoot: string, { writes = false, ...limits }: { writes?: boolean } & Partial<Limits> = {}) {
  const sandbox = new Sandbox({ ...LIMITS, ...limits });
  sandboxes.push(sandbox);
  const logged: string[] = [];
  const [search, execute] = toolsOf({ collectionRoot, schemaDirectory, open: new OpenCollection(registry), writes }, sandbox, (text) => logged.push(text));
  const never = new AbortController().signal;
  return {
    logged,
    tools: [search!, execute!],
    search: async (query: string, limit?: number) =>
      (await search!.call({ query, ...(limit === undefined ? {} : { limit }) }, never))!.structuredContent as Record<string, any>,
    execute: async (code: string, signal = never) => (await execute!.call({ code }, signal))?.structuredContent as Executed,
  };
}
