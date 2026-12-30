import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { viewInFolder } from "../src/folder-view";
import { exportEffectiveSchema } from "../src/effective-schema";
import { bundleEngine, filesBelow, runEngine, schemaData } from "../scripts/check-engine";
import { schemasIn, validatedModel } from "../src/folder";
import { parseMarkdown } from "../src/frontmatter";
import { describeCollection, readNote } from "../src/read";

const specification = resolve(import.meta.dir, "../../TypedMarkSpecification/schema");
const schemaDirectory = join(specification, "json-schema");
const golden = (name: string) => join(specification, "fixtures/golden", name, "collection");
const folder = mkdtempSync(join(tmpdir(), "typedmark-engine-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const refusal = async (code: string): Promise<string> => {
  const entry = join(folder, "entry.ts");
  writeFileSync(entry, code);
  try {
    await bundleEngine(entry);
    return "";
  } catch (error) {
    return (error as Error).message;
  }
};

test("the bundle refuses what only Node has", async () => {
  expect(await refusal("export const own = 1;")).toBe("");
  expect(await refusal(`export { readFileSync } from "node:fs";`)).toContain("node:fs");
  expect(await refusal(`export { join } from "path";`)).toContain(`"path"`);
  expect(await refusal("export const own = (text: string) => Buffer.from(text);")).toContain("uses Buffer,");
  expect(await refusal(`export const own = () => typeof process !== "undefined" && process.platform;`)).toContain("uses process,");
  expect(await refusal("declare const document: any; export const own = () => document.title;")).toContain("uses document,");
  expect(await refusal("export const own = (name: string) => import(name);")).toContain("known only when it runs");
  expect(await refusal("declare const require: any; export const own = (name: string) => require(name);")).toContain("known only when it runs");
  // A name of its own is no use of the one of Node.
  expect(await refusal("export const own = (process: { platform: string }) => process.platform;")).toBe("");
});

test("the bundle refuses a regular expression that iOS 16.4 cannot read", async () => {
  for (const expression of ["/(?i:a)b/u", "/(?<own>a)|(?<own>b)/u", "/[\\p{L}--[a-z]]/v"])
    expect(await refusal(`export const own = (text: string) => ${expression}.test(text);`)).toContain("Invalid regular expression");
  expect(await refusal("export const own = (text: string) => /(?<=a)(?<own>b)/u.test(text);")).toBe("");
});

test("the bundle finds no name of Node behind globalThis", async () => {
  const entry = join(folder, "entry.ts");
  writeFileSync(entry, "export const own = () => typeof (globalThis as any).process + typeof (globalThis as any).Buffer;");
  expect((runEngine(await bundleEngine(entry)) as unknown as { own(): string }).own()).toBe("undefinedundefined");
});

test("a value with the tag !!binary is the same with and without Node", async () => {
  const engine = runEngine(await bundleEngine());
  const open = new engine.OpenCollection(new engine.SchemaRegistry(schemaData(schemaDirectory)), new engine.MemoryFiles(filesBelow(golden("core-valid"))));
  const both = (yaml: string) => {
    const text = `---\n${yaml}\n---\n`;
    open.set("Inbox/own.md", new TextEncoder().encode(text));
    return { data: parseMarkdown(text).data, stored: engine.readNote(open.model(), "Inbox/own.md").stored };
  };
  for (const value of ["SGk=", "S*Gk=", "_-8=", "SGk", "SGkaa", "data:x;base64,SGk=", "SG\u00a0k=", "SGkg\nSGkg", ""]) {
    const { data, stored } = both(`own: !!binary ${JSON.stringify(value)}`);
    const bytes = Buffer.from(value, "base64");
    expect(JSON.stringify(data)).toBe(JSON.stringify({ own: bytes }));
    expect(stored).toEqual({ own: bytes.toString("base64") });
  }
  expect(both("? !!binary SGk=\n: 1")).toEqual({ data: { Hi: 1 }, stored: { Hi: 1 } });
});

test("the engine for a browser gives the answers of a folder, for each note and each view", async () => {
  const engine = runEngine(await bundleEngine());
  const [data, schemas] = [schemaData(schemaDirectory), schemasIn(schemaDirectory)];
  const answer = (find: () => unknown) => {
    try {
      return JSON.stringify(find());
    } catch (error) {
      return `refused: ${(error as Error).message}`;
    }
  };
  let views = 0;
  for (const name of ["tree-view-valid", "tree-rollups-valid", "calendar-views-valid", "task-items-valid", "task-items-invalid", "translations-valid"]) {
    const root = golden(name);
    const open = new engine.OpenCollection(new engine.SchemaRegistry(data));
    for (const [path, content] of filesBelow(root)) open.set(path, /\.md$/iu.test(path) ? content : undefined);
    const own = open.model();
    const model = validatedModel({ collectionRoot: root, schemaDirectory }, { registry: schemas });
    const language = { language: "fr" };
    expect(answer(() => engine.describeCollection(own, language))).toBe(answer(() => describeCollection(model, language)));
    for (const { path } of model.documents) expect(answer(() => engine.readNote(own, path))).toBe(answer(() => readNote(model, path)));
    for (const type of model.schemas.keys())
      expect(answer(() => engine.exportEffectiveSchema(own, type))).toBe(answer(() => exportEffectiveSchema(model, type)));
    for (const file of filesBelow(root).flatMap(([path]) => /^\.typedmark\/views\/(.+)\.md$/u.exec(path)?.[1] ?? [])) {
      const shown = answer(() => open.present(file, "fr"));
      expect(shown).toBe(answer(() => viewInFolder(root, schemaDirectory, file, "fr", undefined, { registry: schemas })));
      if (!shown.startsWith("refused")) views++;
    }
  }
  expect(views).toBeGreaterThan(5);
});

test("a form gets the fields of a type with their limits, and the note that a link reaches", async () => {
  const engine = runEngine(await bundleEngine());
  const fm = (yaml: string) => new TextEncoder().encode(`---\nspecification_version: 0.4.0\ndescription: D.\n${yaml}---\n`);
  const files = new engine.MemoryFiles([
    ["typedmark.md", fm("name: form\nextensions: {typedmark:reuse: 0.1.0}\nvocabularies: {levels: {values: [low, high]}}\n")],
    [".typedmark/schemas/base.md", fm("abstract: true\nfrontmatter: {size: {type: integer, min: 1, max: 5, nullable: true}}\n")],
    [
      ".typedmark/schemas/task.md",
      fm(
        "extends: base\nstorage: {folder_pattern: Tasks}\nfrontmatter:\n  level: {type: text, allowed_values_from: levels, nullable: true}\n  after: {type: link, format: note_link, targets: [task], nullable: true}\n",
      ),
    ],
    [".typedmark/schemas/idea.md", fm("storage: {folder_pattern: Ideas}\n")],
    ["Tasks/One.md", new TextEncoder().encode("---\nnote_type: task\n---\n")],
    ["Ideas/One.md", new TextEncoder().encode("---\nnote_type: idea\n---\n")],
  ]);
  const model = new engine.OpenCollection(new engine.SchemaRegistry(schemaData(schemaDirectory)), files).model();
  const { fields } = engine.exportEffectiveSchema(model, "task");
  const hints = (name: string) => engine.hintsOf(fields[name].definition, model.config.vocabularies);
  expect(hints("size")).toEqual({ type: "integer", min: 1, max: 5 });
  expect(hints("level")).toEqual({ type: "text", allowed_values: ["low", "high"], allowed_values_from: "levels" });
  expect([fields.size.origin.kind, fields.tags]).toEqual([
    "ancestor",
    { definition: { type: "tags", nullable: false, default_value: [] }, origin: { kind: "core" } },
  ]);

  const link = engine.parseNoteLink("[[One|first]]")!;
  expect(link).toMatchObject({ target: "One", displayText: "first" });
  expect(() => engine.resolveNoteLink(link, "Home.md", model)).toThrow("NL-19");
  const { targets } = fields.after.definition;
  expect(engine.resolveNoteLink(link, "Home.md", model, engine.admittedBy(model, targets))).toEqual({ kind: "note", path: "Tasks/One.md" });
  expect(engine.resolveNoteLink(engine.parseNoteLink("[[Nobody]]")!, "Home.md", model)).toEqual({ kind: "unresolved" });
});
