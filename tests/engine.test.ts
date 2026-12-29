import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { viewInFolder } from "../src/folder-view";
import { bundleEngine, filesBelow, runEngine, schemaData } from "../scripts/check-engine";
import { schemasIn, validatedModel } from "../src/folder";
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
  expect(await refusal("export const own = (text: string) => Buffer.from(text);")).toBe("The engine uses Buffer of Node");
  expect(await refusal(`export const own = () => typeof process !== "undefined" && process.platform;`)).toBe("The engine uses process of Node");
  // A name of its own is no use of the one of Node.
  expect(await refusal("export const own = (process: { platform: string }) => process.platform;")).toBe("");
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
    const own = open.reading();
    const model = validatedModel({ collectionRoot: root, schemaDirectory }, { registry: schemas });
    const language = { language: "fr" };
    expect(answer(() => engine.describeCollection(own.model, language))).toBe(answer(() => describeCollection(model, language)));
    for (const { path } of model.documents) expect(answer(() => engine.readNote(own.model, path))).toBe(answer(() => readNote(model, path)));
    for (const file of filesBelow(root).flatMap(([path]) => /^\.typedmark\/views\/(.+)\.md$/u.exec(path)?.[1] ?? [])) {
      const shown = answer(() => engine.presentView(own, file, "fr"));
      expect(shown).toBe(answer(() => viewInFolder(root, schemaDirectory, file, "fr", undefined, { registry: schemas })));
      if (!shown.startsWith("refused")) views++;
    }
  }
  expect(views).toBeGreaterThan(5);
});
