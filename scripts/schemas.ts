import { cpSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

/*
 * The JSON Schemas that come with the command line: an exact copy of the ones in a checkout of the
 * specification, which stays their source.
 */

export const isSchema = (name: string) => name.endsWith(".schema.json");

if (import.meta.main) {
  const index = process.argv.indexOf("--spec");
  const source = resolve(index < 0 ? "../TypedMarkSpecification" : process.argv[index + 1]!, "schema/json-schema");
  const target = resolve(import.meta.dirname, "../schemas");
  const names = readdirSync(source).filter(isSchema);
  if (!names.length) throw new Error(`${source} has no JSON Schemas`);
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target);
  for (const name of names) cpSync(join(source, name), join(target, name));
  console.log(`Copied ${names.length} schemas from ${source}`);
}
