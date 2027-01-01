import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SCHEMAS } from "../src/program";
import { isSchema } from "../scripts/schemas";

const specification = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
test("the schemas that come with the program are the ones of the specification, byte for byte", () => {
  const read = (folder: string) =>
    readdirSync(folder)
      .sort()
      .map((name) => [name, readFileSync(join(folder, name), "base64")] as const);
  // `bun run schemas` copies them again.
  expect(read(SCHEMAS).map(([name]) => name)).toEqual(readdirSync(specification).filter(isSchema).sort());
  expect(read(SCHEMAS)).toEqual(read(specification).filter(([name]) => isSchema(name)));
});

test("a command without --schemas answers as one with the folder of the specification", () => {
  const root = mkdtempSync(join(tmpdir(), "typedmark-schemas-"));
  try {
    const example = resolve(import.meta.dir, "../../TypedMarkExample");
    for (const name of [".typedmark", "typedmark.md"]) cpSync(join(example, name), join(root, name), { recursive: true });
    const run = (...args: string[]) => {
      const { exitCode, stdout, stderr } = Bun.spawnSync(["bun", resolve(import.meta.dir, "../src/cli.ts"), "effective-schema", root, "note", ...args]);
      return { exitCode, stdout: stdout.toString(), stderr: stderr.toString() };
    };
    const answer = run();
    expect([answer.exitCode, answer.stderr]).toEqual([0, ""]);
    expect(run("--schemas", specification)).toEqual(answer);
    expect(run("--schemas", root).stderr).toContain("typedmark.schema.json is missing");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
