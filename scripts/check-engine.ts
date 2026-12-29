import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "acorn";
import { build } from "esbuild";
import { compareValidationReports, getCapabilities } from "../src/adapter";
import { readJson } from "../src/utf8";
import { selectVectorCapabilities, type VectorContext } from "../src/vector-context";
import type { ValidationReport } from "../src/types";

/*
 * The border of the engine: `src/engine.ts` goes into one file for a browser, without a stand-in
 * for Node, and that file gives the golden reports with the collections in memory.
 */

/** The oldest system that Obsidian supports on a phone. Its WebKit refuses a complete file for one expression that it cannot read. */
const TARGET = "ios16.4";
/** The last edition of ECMAScript whose syntax that system reads completely, also in a regular expression. */
const EDITION = 2023;
/** What Bun has and a worker of a browser has not. Each free use gets this name, which no other text has. */
const MISSING_NAMES = ["Buffer", "Bun", "process", "global", "window", "document", "__dirname", "__filename", "setImmediate", "clearImmediate"];
const mark = (name: string) => `MISSING_${name}`;

export async function bundleEngine(entry = resolve(import.meta.dir, "../src/engine.ts")): Promise<string> {
  // For a browser, esbuild finds no module of Node, and stops with the places that ask for one.
  const { outputFiles } = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: "iife",
    globalName: "engine",
    platform: "browser",
    target: TARGET,
    // Otherwise it makes a call of such an expression, which fails only when it runs.
    supported: { "regexp-set-notation": true },
    logLevel: "silent",
    define: Object.fromEntries(MISSING_NAMES.map((name) => [name, mark(name)])),
  });
  const code = outputFiles[0]!.text;
  const used = MISSING_NAMES.filter((name) => code.includes(mark(name)));
  if (used.length) throw new Error(`The engine uses ${used.join(", ")}, which a worker of a browser does not have`);
  // For a call with such a name, esbuild adds a function of its own, or leaves the import as it is.
  if (/\bvar __require = |[^.\w]import\(/.test(code)) throw new Error("The engine loads a module by a name that is known only when it runs");
  parse(code, { ecmaVersion: EDITION });
  return code;
}

type Engine = typeof import("../src/engine");

/** The bundle as a worker runs it: a name that is missing there stands for nothing, also as a part of `globalThis`. */
export function runEngine(code: string): Engine {
  const nothing = Object.fromEntries([...MISSING_NAMES, "require"].map((name) => [name, { value: undefined }]));
  const names = ["globalThis", "self", ...Object.keys(nothing)];
  const scope: unknown = Object.create(globalThis, nothing);
  return new Function(...names, `${code}\nreturn engine;`)(scope, scope) as Engine;
}

/** Every file below a folder, as an editor gives it: a path from the root and the bytes. */
export function filesBelow(root: string, folder = ""): Array<[path: string, content: Uint8Array]> {
  return readdirSync(join(root, folder), { withFileTypes: true }).flatMap((entry) => {
    const path = folder ? `${folder}/${entry.name}` : entry.name;
    return entry.isDirectory() ? filesBelow(root, path) : entry.isFile() ? [[path, new Uint8Array(readFileSync(join(root, path)))]] : [];
  });
}

export const schemaData = (directory: string): Array<[name: string, schema: unknown]> =>
  readdirSync(directory)
    .filter((name) => name.endsWith(".schema.json"))
    .map((name) => [name, readJson(join(directory, name))]);

export function checkVectors(
  engine: Engine,
  specificationRoot: string,
): { passed: number; skipped: number; failed: Array<{ name: string; difference: string }> } {
  const golden = join(specificationRoot, "schema", "fixtures", "golden");
  const registry = new engine.SchemaRegistry(schemaData(join(specificationRoot, "schema", "json-schema")));
  const result = { passed: 0, skipped: 0, failed: [] as Array<{ name: string; difference: string }> };
  const edition = engine.readModel(new engine.MemoryFiles(filesBelow(join(golden, "core-valid", "collection"))), registry).config
    .specification_version as string;
  for (const { name } of readdirSync(golden, { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
    const expected = readJson(join(golden, name, "expected-validation-report.json")) as ValidationReport;
    const files = new engine.MemoryFiles(filesBelow(join(golden, name, "collection")));
    const context = join(golden, name, "vector.json");
    const selection = selectVectorCapabilities(
      expected.required_extensions,
      getCapabilities().extensions,
      existsSync(context) ? (readJson(context) as VectorContext) : {},
    );
    if (selection.skip) {
      result.skipped++;
      continue;
    }
    const options = { mode: expected.mode, supportedExtensions: selection.supportedExtensions, referenceEdition: edition };
    const [difference] = compareValidationReports(expected, engine.readModel(files, registry, options).report);
    if (difference) result.failed.push({ name, difference });
    else result.passed++;
  }
  return result;
}

if (import.meta.main) {
  const index = Bun.argv.indexOf("--spec");
  const specificationRoot = resolve(index < 0 ? "../TypedMarkSpecification" : Bun.argv[index + 1]!);
  const code = await bundleEngine();
  const { passed, skipped, failed } = checkVectors(runEngine(code), specificationRoot);
  for (const { name, difference } of failed) console.error(`${name}: ${difference}`);
  console.log(
    `The engine for a browser has ${Math.round(code.length / 1000)} KB. Golden vectors: ${passed} passed, ${skipped} skipped, ${failed.length} failed.`,
  );
  if (failed.length || !passed) process.exitCode = 1;
}
